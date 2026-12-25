import * as Network from 'expo-network';

import { repositories } from '@/database/repositories';
import type { RemoteSyncPullBundle } from '@/database/repositories/syncRepository';
import { clearAllStoredImages } from '@/services/images/localImageStorage';
import { getSupabaseClient } from '@/services/supabase/client';
import type { SyncOutboxRow } from '@/types/database';
import type {
  AccountType,
  BudgetPeriod,
  CategoryType,
  DateFormatPreference,
  GenderOption,
  SavingsPotOperationType,
  SyncConflictReasonCode,
  SyncEntityType,
  SyncStateSnapshot,
  TaxConflictSnapshot,
  TaxType,
  ThemePreference,
  TransactionTaxSyncRecord,
  TransactionType,
  TransferKind,
} from '@/types/models';
import {
  normalizeDateOfBirthValue,
  reconcileLocalAndRemoteProfile,
  type RemoteProfileSnapshot,
  sanitizeSelectableGender,
} from '@/utils/profile';
import {
  MAX_TAX_CUSTOM_NAME_KEY_LENGTH,
  MAX_TAX_CUSTOM_NAME_LENGTH,
  RESERVED_TAX_TYPE_KEYS,
  buildTaxCustomNameKey,
  classifyTaxSyncError,
  normalizeTaxCustomName,
  sortTaxComponentsForSnapshot,
} from '@/utils/tax';

import {
  ensureLocalMediaForRemotePath,
  resolveRemotePathForLocalImage,
  syncPendingMediaForUser,
} from './mediaSyncService';

const KEYSET_PAGE_SIZE = 200;
const PUSH_BATCH_SIZE = 100;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

export type AccountLinkCheckResult =
  | { status: 'ready' }
  | { status: 'needs_link' }
  | {
      status: 'account_mismatch';
      previousUserId: string;
      previousUserEmail: string | null;
      hasLocalData: boolean;
      pendingOutboxCount: number;
    };

export interface SyncRunResult {
  status: 'synced' | 'offline' | 'skipped' | 'error';
  pushedCount: number;
  pulledCount: number;
  error?: string;
}

export const ENTITY_PUSH_ORDER: readonly SyncEntityType[] = [
  'profile',
  'settings',
  'account',
  'savings_pot',
  'category',
  'payment_method',
  'tag',
  'budget',
  'transaction',
  'transaction_tax',
  'transfer',
  'savings_pot_operation',
  'transaction_tag',
];

const MISSING_TAX_TABLE_DEFER_MS = 15 * 60 * 1000;

function serializeTaxForRemote(userId: string, tax: TransactionTaxSyncRecord) {
  let customName: string | null = null;
  let customNameKey: string | null = null;
  if (tax.taxType === 'other' && tax.customName) {
    customName = normalizeTaxCustomName(tax.customName);
    customNameKey = buildTaxCustomNameKey(customName);
  }
  return {
    user_id: userId,
    id: tax.id,
    transaction_id: tax.transactionId,
    tax_type: tax.taxType,
    custom_name: customName,
    custom_name_key: customNameKey,
    amount_minor: tax.amountMinor,
    sort_order: tax.sortOrder,
    deleted_at: tax.deletedAt,
    created_at: tax.createdAt,
    updated_at: tax.updatedAt,
  };
}

/**
 * Serializes a single tax component for the `public.replace_transaction_taxes` RPC.
 * Deliberately omits `user_id` because the SECURITY INVOKER RPC derives ownership
 * from `auth.uid()` on the server.
 */
export function serializeTaxComponentForRpc(tax: TransactionTaxSyncRecord) {
  let customName: string | null = null;
  let customNameKey: string | null = null;
  if (tax.taxType === 'other' && tax.customName) {
    customName = normalizeTaxCustomName(tax.customName);
    customNameKey = buildTaxCustomNameKey(customName);
  }
  return {
    id: tax.id,
    tax_type: tax.taxType,
    custom_name: customName,
    custom_name_key: customNameKey,
    amount_minor: tax.amountMinor,
    sort_order: tax.sortOrder,
    deleted_at: tax.deletedAt,
    created_at: tax.createdAt,
    updated_at: tax.updatedAt,
  };
}

/**
 * Builds the deterministic complete component array for `replace_transaction_taxes`:
 * includes all active local rows for the transaction plus all pending tombstoned
 * rows referenced by outbound sync items, preserving IDs and timestamps.
 */
export function buildCompleteTaxReplacementComponents(
  allLocalTaxesForTx: readonly TransactionTaxSyncRecord[],
  pendingTaxesForTx: readonly TransactionTaxSyncRecord[],
): TransactionTaxSyncRecord[] {
  const byId = new Map<string, TransactionTaxSyncRecord>();
  for (const tax of allLocalTaxesForTx) {
    if (tax.deletedAt === null) {
      byId.set(tax.id, tax);
    }
  }
  for (const pending of pendingTaxesForTx) {
    if (pending.deletedAt !== null) {
      byId.set(pending.id, pending);
    } else if (!byId.has(pending.id)) {
      byId.set(pending.id, pending);
    }
  }
  return sortTaxComponentsForSnapshot(Array.from(byId.values())).map((tax) => {
    if (tax.taxType === 'other' && tax.customName) {
      const normalizedName = normalizeTaxCustomName(tax.customName);
      return {
        ...tax,
        customName: normalizedName,
        customNameKey: buildTaxCustomNameKey(normalizedName),
      };
    }
    return {
      ...tax,
      customName: null,
      customNameKey: null,
    };
  });
}

/**
 * Computes the sorted distinct set of active remote tax row IDs that this client
 * believes currently exist for a transaction based on its last synchronized baseline.
 *
 * Rules:
 * - Includes all IDs recorded in `remoteBaselineIds` (including rows currently edited
 *   or pending-deleted locally, because they are still active remotely until pushed).
 * - Includes active local rows with NO pending outbox item (covers pre-baseline
 *   rows synced before the baseline table was populated).
 * - Never includes unsynced newly created local rows (pending locally and absent
 *   from `remoteBaselineIds`) or already-synced local tombstones.
 */
export function buildExpectedActiveTaxIds(
  remoteBaselineIds: readonly string[],
  localTaxesForTx: readonly TransactionTaxSyncRecord[],
  pendingTaxIds: ReadonlySet<string>,
): string[] {
  const expected = new Set<string>();
  for (const id of remoteBaselineIds) {
    if (id.trim().length > 0) expected.add(id);
  }
  for (const tax of localTaxesForTx) {
    if (tax.deletedAt === null && !pendingTaxIds.has(tax.id)) {
      expected.add(tax.id);
    }
  }
  return Array.from(expected).sort();
}

type SupabaseRpcClient = {
  rpc?: (
    fn: string,
    args: Record<string, unknown>,
  ) => Promise<{ data?: unknown; error: { code?: string; status?: number; message?: string } | null }>;
};

function computeNextRetryIso(retryCount: number): string {
  const delayMs = Math.min(BASE_BACKOFF_MS * Math.pow(2, retryCount), MAX_BACKOFF_MS);
  return new Date(Date.now() + delayMs).toISOString();
}

function isDefaultAccountUniqueConflictError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  const msg = (error.message ?? '').toLowerCase();
  return (
    error.code === '23505' ||
    msg.includes('idx_accounts_user_unique_default_currency') ||
    msg.includes('unique_default_currency')
  );
}

let inFlightSyncPromise: Promise<SyncRunResult> | null = null;

export async function inspectAccountLinkState(
  userId: string,
): Promise<AccountLinkCheckResult> {
  const syncState = await repositories.sync.getSyncState();
  if (!syncState.linkedUserId) {
    return { status: 'needs_link' };
  }
  if (syncState.linkedUserId === userId) {
    return { status: 'ready' };
  }

  const hasLocalData = await repositories.sync.hasUserFinancialData();
  const pendingOutboxCount = await repositories.sync.getPendingOutboxCount(
    syncState.linkedUserId,
  );
  return {
    status: 'account_mismatch',
    previousUserId: syncState.linkedUserId,
    previousUserEmail: syncState.linkedUserEmail,
    hasLocalData,
    pendingOutboxCount,
  };
}

export async function checkRemoteAccountExists(userId: string): Promise<boolean | null> {
  const supabase = getSupabaseClient();
  if (!supabase) return null;

  try {
    const { data: profileRows, error: profileErr } = await supabase
      .from('profiles')
      .select('user_id')
      .eq('user_id', userId)
      .limit(1);
    if (profileErr) return null;
    if ((profileRows ?? []).length > 0) return true;

    const { data: settingsRows, error: settingsErr } = await supabase
      .from('user_settings')
      .select('user_id')
      .eq('user_id', userId)
      .limit(1);
    if (settingsErr) return null;
    return (settingsRows ?? []).length > 0;
  } catch {
    return null;
  }
}

export async function fetchRemoteProfileRow(
  userId: string,
): Promise<RemoteProfileSnapshot | null> {
  const supabase = getSupabaseClient();
  if (!supabase) return null;

  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('*')
      .eq('user_id', userId)
      .limit(1);
    if (error) return null;
    const row = (data?.[0] as RemoteProfileRow | undefined) ?? null;
    if (!row) return null;

    return {
      profileName: row.display_name ?? null,
      profileBio: row.bio ?? null,
      gender: sanitizeSelectableGender(row.gender) ?? row.gender ?? null,
      dateOfBirth: normalizeDateOfBirthValue(row.date_of_birth),
      googleName: row.google_name ?? null,
      googleEmail: row.google_email ?? null,
      googleAvatarUrl: row.google_avatar_url ?? null,
      profileCompletedAt: row.profile_completed_at ?? null,
      updatedAt: row.updated_at ?? null,
    };
  } catch {
    return null;
  }
}

export async function linkLocalWorkspaceToUser(params: {
  userId: string;
  email: string | null;
}): Promise<SyncRunResult> {
  const check = await inspectAccountLinkState(params.userId);
  if (check.status === 'account_mismatch') {
    throw new Error(
      'This device already holds financial data from a different signed-in Google account.',
    );
  }

  // Reconcile existing remote profile data BEFORE linking & enqueuing local profile,
  // so a new/empty local workspace never pushes null profile fields over saved cloud data.
  const remoteProfile = await fetchRemoteProfileRow(params.userId);
  if (remoteProfile) {
    const localSettings = await repositories.settings.get();
    const patch = reconcileLocalAndRemoteProfile({
      localSettings,
      remoteProfile,
    });
    if (Object.keys(patch).length > 0) {
      await repositories.settings.update(patch);
    }
  }

  await repositories.sync.updateSyncState({
    linkedUserId: params.userId,
    linkedUserEmail: params.email,
    syncStatus: 'syncing',
    lastError: null,
  });

  await repositories.sync.enqueueFullWorkspaceForMigration(params.userId);
  const result = await runSyncCycle(params.userId);
  if (result.status === 'synced') {
    await repositories.sync.updateSyncState({
      migrationCompletedAt: new Date().toISOString(),
    });
  }
  return result;
}

export async function switchWorkspaceAccountAndSync(params: {
  userId: string;
  email: string | null;
}): Promise<SyncRunResult> {
  clearAllStoredImages();
  await repositories.sync.resetWorkspaceForAccountSwitch({
    userId: params.userId,
    email: params.email,
  });
  const result = await runSyncCycle(params.userId);
  if (result.status === 'synced') {
    await repositories.sync.updateSyncState({
      migrationCompletedAt: new Date().toISOString(),
    });
  }
  return result;
}

async function pushOutboxForUser(userId: string): Promise<number> {
  const supabase = getSupabaseClient();
  if (!supabase) return 0;

  let totalPushed = 0;
  let deferredTransactionTaxMissing = false;

  while (true) {
    const batch = await repositories.sync.getPendingOutbox(userId, PUSH_BATCH_SIZE);
    if (batch.length === 0) break;

    const snapshot = await repositories.sync.getSnapshotForOutbox(batch);
    let madeProgressInBatch = false;
    const handledTaxOutboxIds = new Set<string>();
    const pendingParentUpdateTxIds = new Set<string>();
    let deferredTaxTransientError: Error | null = null;

    const recordRemoteTaxConflict = async (params: {
      entityType: 'transaction_tax' | 'transaction';
      entityId: string;
      transactionId: string;
      outboxIds: readonly string[];
      reasonCode: SyncConflictReasonCode;
      message: string;
      localTaxesForTx: readonly TransactionTaxSyncRecord[];
    }) => {
      let remoteSnapshot: TaxConflictSnapshot | null = null;
      let remoteTxRow: RemoteTransactionRow | null = null;
      let remoteTaxRows: TransactionTaxSyncRecord[] = [];
      try {
        const [{ data: rTxData }, { data: rTaxData }] = await Promise.all([
          supabase
            .from('transactions')
            .select('*')
            .eq('user_id', userId)
            .eq('id', params.transactionId)
            .limit(1),
          supabase
            .from('transaction_taxes')
            .select('*')
            .eq('user_id', userId)
            .eq('transaction_id', params.transactionId)
            .is('deleted_at', null),
        ]);
        remoteTxRow = (rTxData?.[0] as RemoteTransactionRow | undefined) ?? null;
        remoteTaxRows = ((rTaxData ?? []) as RemoteTransactionTaxRow[]).map((rt) => ({
          id: rt.id,
          transactionId: rt.transaction_id,
          taxType: rt.tax_type,
          customName: rt.custom_name ? normalizeTaxCustomName(rt.custom_name) : null,
          customNameKey: rt.custom_name ? buildTaxCustomNameKey(rt.custom_name) : null,
          amountMinor: Number(rt.amount_minor),
          sortOrder: Number(rt.sort_order ?? 0),
          deletedAt: rt.deleted_at,
          createdAt: rt.created_at,
          updatedAt: rt.updated_at,
        }));
        remoteSnapshot = {
          schemaVersion: 1,
          offendingEntityId: params.entityId,
          transaction: remoteTxRow
            ? {
                id: remoteTxRow.id,
                type: remoteTxRow.type,
                amountMinor: Number(remoteTxRow.amount_minor),
                currencyCode: remoteTxRow.currency_code,
                updatedAt: remoteTxRow.updated_at,
                deletedAt: remoteTxRow.deleted_at,
              }
            : null,
          taxComponents: sortTaxComponentsForSnapshot(remoteTaxRows),
        };
      } catch {
        // Remote fetch best-effort; conflict still preserves full local rejected payload
      }

      const localParent = snapshot.transactionsById.get(params.transactionId);
      const localActiveTaxes = sortTaxComponentsForSnapshot(
        params.localTaxesForTx.filter((t) => t.deletedAt === null),
      );
      const localSnapshot: TaxConflictSnapshot = {
        schemaVersion: 1,
        offendingEntityId: params.entityId,
        transaction: localParent
          ? {
              id: localParent.id,
              type: localParent.type,
              amountMinor: localParent.amountMinor,
              currencyCode: localParent.currencyCode,
              updatedAt: localParent.updatedAt,
              deletedAt: localParent.deletedAt,
            }
          : null,
        taxComponents:
          localActiveTaxes.length > 0
            ? localActiveTaxes
            : sortTaxComponentsForSnapshot([...params.localTaxesForTx]),
      };

      if (repositories.sync.applyPushTaxRejectionAtomic) {
        await repositories.sync.applyPushTaxRejectionAtomic({
          outboxIds: params.outboxIds,
          conflict: {
            entityType: params.entityType,
            entityId: params.entityId,
            transactionId: params.transactionId,
            direction: 'push_rejected',
            reasonCode: params.reasonCode,
            message: params.message,
            localPayload: localSnapshot,
            remotePayload: remoteSnapshot,
          },
          authoritativeRemoteTransaction: null,
          authoritativeRemoteTaxes: [],
        });
      } else {
        for (const id of params.outboxIds) {
          await repositories.sync.markOutboxFailed(
            id,
            params.message,
            computeNextRetryIso(0),
          );
        }
      }
    };

    const fetchRemoteTransactionTaxSnapshot = async (
      txId: string,
    ): Promise<{
      remoteTx: RemoteTransactionRow | null;
      remoteTaxes: TransactionTaxSyncRecord[];
      actualActiveIds: string[];
    }> => {
      const [{ data: rTxData, error: rTxErr }, { data: rTaxData, error: rTaxErr }] =
        await Promise.all([
          supabase
            .from('transactions')
            .select('*')
            .eq('user_id', userId)
            .eq('id', txId)
            .limit(1),
          supabase
            .from('transaction_taxes')
            .select('*')
            .eq('user_id', userId)
            .eq('transaction_id', txId),
        ]);
      if (rTxErr) throw new Error(rTxErr.message || 'Failed pulling parent transaction');
      if (rTaxErr) throw new Error(rTaxErr.message || 'Failed pulling transaction taxes');

      const remoteTx = (rTxData?.[0] as RemoteTransactionRow | undefined) ?? null;
      const remoteTaxes: TransactionTaxSyncRecord[] = [];
      const actualActiveSet = new Set<string>();
      for (const rt of (rTaxData ?? []) as RemoteTransactionTaxRow[]) {
        if (rt.deleted_at === null) {
          actualActiveSet.add(rt.id);
        }
        let customName: string | null = null;
        let customNameKey: string | null = null;
        if (rt.tax_type === 'other' && rt.custom_name) {
          customName = normalizeTaxCustomName(rt.custom_name);
          customNameKey = buildTaxCustomNameKey(customName);
        }
        remoteTaxes.push({
          id: rt.id,
          transactionId: rt.transaction_id,
          taxType: rt.tax_type,
          customName,
          customNameKey,
          amountMinor: Number(rt.amount_minor),
          sortOrder: Number(rt.sort_order ?? 0),
          deletedAt: rt.deleted_at,
          createdAt: rt.created_at,
          updatedAt: rt.updated_at,
        });
      }
      return {
        remoteTx,
        remoteTaxes,
        actualActiveIds: Array.from(actualActiveSet).sort(),
      };
    };

    const markTaxOutboxFailedPreserving = async (
      outboxItems: readonly SyncOutboxRow[],
      message: string,
    ) => {
      for (const item of outboxItems) {
        await repositories.sync.markOutboxFailed(
          item.id,
          message,
          computeNextRetryIso(item.retry_count),
        );
      }
    };

    const executeReplaceWithConcurrencyGuard = async (params: {
      txId: string;
      entityType: 'transaction' | 'transaction_tax';
      entityId: string;
      pendingOutboxItems: readonly SyncOutboxRow[];
      initialComponents: readonly TransactionTaxSyncRecord[];
      expectedActiveIds: readonly string[];
      newAmountMinor: number | null;
      newType: TransactionType | null;
      rpcClient: SupabaseRpcClient;
    }): Promise<
      | { status: 'succeeded' }
      | { status: 'missing_table' }
      | { status: 'transient'; message: string }
      | { status: 'conflict_preserved'; message: string }
      | { status: 'conflict_recorded' }
    > => {
      const pendingIds = params.pendingOutboxItems.map((i) => i.id);
      const runRpc = async (
        comps: readonly TransactionTaxSyncRecord[],
        expectedIds: readonly string[],
      ) =>
        params.rpcClient.rpc!('replace_transaction_taxes', {
          p_transaction_id: params.txId,
          p_components: comps.map(serializeTaxComponentForRpc),
          p_new_amount_minor: params.newAmountMinor,
          p_new_type: params.newType,
          p_expected_active_ids: [...expectedIds].sort(),
        });

      const firstRes = await runRpc(params.initialComponents, params.expectedActiveIds);
      if (!firstRes.error) {
        if (repositories.sync.replaceRemoteActiveTaxIds) {
          await repositories.sync.replaceRemoteActiveTaxIds(
            params.txId,
            params.initialComponents.filter((c) => c.deletedAt === null).map((c) => c.id),
          );
        }
        return { status: 'succeeded' };
      }

      const firstCls = classifyTaxSyncError(firstRes.error);
      if (firstCls.kind === 'missing_table') {
        return { status: 'missing_table' };
      }
      if (firstCls.kind === 'transient') {
        const msg = firstRes.error.message || 'Temporary tax replacement sync failure';
        await markTaxOutboxFailedPreserving(params.pendingOutboxItems, msg);
        return { status: 'transient', message: msg };
      }
      if (firstCls.kind === 'permanent_conflict') {
        await recordRemoteTaxConflict({
          entityType: params.entityType,
          entityId: params.entityId,
          transactionId: params.txId,
          outboxIds: pendingIds,
          reasonCode: firstCls.reasonCode,
          message:
            firstRes.error.message ||
            'Tax replacement conflicted with synced transaction data.',
          localTaxesForTx: params.initialComponents,
        });
        return { status: 'conflict_recorded' };
      }

      // Snapshot mismatch: remote active tax set changed concurrently.
      // Pull authoritative remote rows for this transaction, update the baseline,
      // safely merge via applyRemoteBundle, and retry ONCE only if no remote row
      // can be silently lost and no validation/slot conflict exists.
      let pulled: {
        remoteTx: RemoteTransactionRow | null;
        remoteTaxes: TransactionTaxSyncRecord[];
        actualActiveIds: string[];
      };
      try {
        pulled = await fetchRemoteTransactionTaxSnapshot(params.txId);
      } catch (pullErr) {
        const msg =
          pullErr instanceof Error
            ? pullErr.message
            : 'Failed pulling latest tax components after snapshot mismatch';
        await markTaxOutboxFailedPreserving(params.pendingOutboxItems, msg);
        return { status: 'transient', message: msg };
      }

      if (repositories.sync.replaceRemoteActiveTaxIds) {
        await repositories.sync.replaceRemoteActiveTaxIds(params.txId, pulled.actualActiveIds);
      }

      const conflictsBefore = repositories.sync.getOpenSyncConflictsForTransaction
        ? new Set(
            (await repositories.sync.getOpenSyncConflictsForTransaction(params.txId)).map(
              (c) => c.id,
            ),
          )
        : new Set<string>();

      const bundleForTx: RemoteSyncPullBundle = {
        categories: [],
        paymentMethods: [],
        tags: [],
        budgets: [],
        transactions: pulled.remoteTx
          ? [
              {
                id: pulled.remoteTx.id,
                type: pulled.remoteTx.type,
                title: pulled.remoteTx.title,
                amountMinor: Number(pulled.remoteTx.amount_minor),
                currencyCode: pulled.remoteTx.currency_code,
                accountId: pulled.remoteTx.account_id ?? null,
                categoryId: pulled.remoteTx.category_id,
                categoryNameSnapshot: pulled.remoteTx.category_name_snapshot ?? 'Category',
                paymentMethodId: pulled.remoteTx.payment_method_id,
                paymentMethod: pulled.remoteTx.payment_method ?? 'Cash',
                transactionDate: pulled.remoteTx.transaction_date,
                note: pulled.remoteTx.note,
                deletedAt: pulled.remoteTx.deleted_at,
                createdAt: pulled.remoteTx.created_at,
                updatedAt: pulled.remoteTx.updated_at,
              },
            ]
          : [],
        transactionTags: [],
        transactionTaxes: pulled.remoteTaxes,
      };
      await repositories.sync.applyRemoteBundle(bundleForTx);

      const conflictsAfter = repositories.sync.getOpenSyncConflictsForTransaction
        ? await repositories.sync.getOpenSyncConflictsForTransaction(params.txId)
        : [];
      const newPullConflict = conflictsAfter.find((c) => !conflictsBefore.has(c.id));

      const refreshedLocal = repositories.sync.getAllTaxRecordsForTransactions
        ? await repositories.sync.getAllTaxRecordsForTransactions([params.txId])
        : [...params.initialComponents];
      const remoteTombstonedIds = new Set(
        pulled.remoteTaxes.filter((t) => t.deletedAt !== null).map((t) => t.id),
      );
      const pendingTombstones = params.initialComponents.filter((c) => c.deletedAt !== null);
      const pendingTombstoneIds = new Set(pendingTombstones.map((c) => c.id));
      const preservedLocalActives = params.initialComponents.filter(
        (c) => c.deletedAt === null && !remoteTombstonedIds.has(c.id),
      );
      const retryComponents = buildCompleteTaxReplacementComponents(refreshedLocal, [
        ...preservedLocalActives,
        ...pendingTombstones,
      ]);
      const retryAccountedIds = new Set(
        retryComponents
          .filter((c) => c.deletedAt === null || pendingTombstoneIds.has(c.id))
          .map((c) => c.id),
      );
      const missingRemoteIds = pulled.actualActiveIds.filter((id) => !retryAccountedIds.has(id));

      // Validate target parent, active sum, and slot uniqueness before retrying
      const localParent = snapshot.transactionsById.get(params.txId);
      const targetAmount =
        params.newAmountMinor ??
        (pulled.remoteTx ? Number(pulled.remoteTx.amount_minor) : localParent?.amountMinor ?? 0);
      const targetType =
        params.newType ?? (pulled.remoteTx?.type ?? localParent?.type ?? 'expense');
      const retryActives = retryComponents.filter((c) => c.deletedAt === null);
      const retrySum = retryActives.reduce((sum, c) => sum + c.amountMinor, 0);
      const seenStd = new Set<string>();
      const seenCustom = new Set<string>();
      let duplicateReason: 'tax_duplicate_standard' | 'tax_duplicate_custom_name' | null = null;
      for (const comp of retryActives) {
        if (comp.taxType === 'other') {
          const key = comp.customNameKey ?? '';
          if (seenCustom.has(key)) {
            duplicateReason = 'tax_duplicate_custom_name';
            break;
          }
          seenCustom.add(key);
        } else {
          if (seenStd.has(comp.taxType)) {
            duplicateReason = 'tax_duplicate_standard';
            break;
          }
          seenStd.add(comp.taxType);
        }
      }

      const cannotAutoRetryReason = newPullConflict
        ? newPullConflict.reasonCode
        : missingRemoteIds.length > 0
          ? 'tax_duplicate_standard'
          : duplicateReason
            ? duplicateReason
            : retryActives.length > 0 && targetType !== 'income' && targetType !== 'expense'
              ? 'tax_parent_inactive_or_invalid_type'
              : retryActives.length > 0 && retrySum > targetAmount
                ? 'tax_sum_exceeds_total'
                : null;

      if (cannotAutoRetryReason !== null) {
        const msg =
          newPullConflict?.message ||
          (missingRemoteIds.length > 0
            ? 'Remote tax components changed concurrently and could not be safely auto-merged.'
            : cannotAutoRetryReason === 'tax_sum_exceeds_total'
              ? 'Combined local and remote tax components exceed the transaction total.'
              : 'Local and remote tax components collided after concurrent edit.');
        // Preserve original outbox items (marked failed with backoff) AND durable conflict record
        await markTaxOutboxFailedPreserving(params.pendingOutboxItems, msg);
        if (!newPullConflict) {
          await recordRemoteTaxConflict({
            entityType: params.entityType,
            entityId: params.entityId,
            transactionId: params.txId,
            outboxIds: [],
            reasonCode: cannotAutoRetryReason,
            message: msg,
            localTaxesForTx: params.initialComponents,
          });
        }
        return { status: 'conflict_preserved', message: msg };
      }

      // Safe single retry with exact freshly-pulled remote active IDs
      const retryRes = await runRpc(retryComponents, pulled.actualActiveIds);
      if (!retryRes.error) {
        if (repositories.sync.replaceRemoteActiveTaxIds) {
          await repositories.sync.replaceRemoteActiveTaxIds(
            params.txId,
            retryComponents.filter((c) => c.deletedAt === null).map((c) => c.id),
          );
        }
        return { status: 'succeeded' };
      }

      const retryCls = classifyTaxSyncError(retryRes.error);
      if (retryCls.kind === 'missing_table') {
        return { status: 'missing_table' };
      }
      if (retryCls.kind === 'snapshot_mismatch' || retryCls.kind === 'transient') {
        const msg =
          retryRes.error.message ||
          'Concurrent tax update detected again; retrying on next sync cycle.';
        await markTaxOutboxFailedPreserving(params.pendingOutboxItems, msg);
        return { status: 'transient', message: msg };
      }

      // Preserve outbox entries + conflict record on permanent conflict during mismatch retry
      const msg =
        retryRes.error.message || 'Tax replacement conflicted after merging remote changes.';
      await markTaxOutboxFailedPreserving(params.pendingOutboxItems, msg);
      await recordRemoteTaxConflict({
        entityType: params.entityType,
        entityId: params.entityId,
        transactionId: params.txId,
        outboxIds: [],
        reasonCode: retryCls.reasonCode,
        message: msg,
        localTaxesForTx: retryComponents,
      });
      return { status: 'conflict_preserved', message: msg };
    };

    // Group in strict parent-before-child dependency order
    for (const entityType of ENTITY_PUSH_ORDER) {
      const group = batch.filter((item) => item.entity_type === entityType);
      if (group.length === 0) continue;

      if (entityType === 'transaction_tax' && deferredTransactionTaxMissing) {
        const deferAt = new Date(Date.now() + MISSING_TAX_TABLE_DEFER_MS).toISOString();
        if (repositories.sync.deferOutboxItems) {
          await repositories.sync.deferOutboxItems(
            group.map((g) => g.id),
            deferAt,
          );
        }
        continue;
      }

      try {
        if (entityType === 'profile' && snapshot.settings) {
          const avatarRemotePath = await resolveRemotePathForLocalImage(
            snapshot.settings.profileAvatar,
            repositories.sync,
          );
          const { error } = await supabase.from('profiles').upsert(
            {
              user_id: userId,
              display_name: snapshot.settings.profileName,
              bio: snapshot.settings.profileBio,
              avatar_remote_path: avatarRemotePath,
              google_name: snapshot.settings.googleName,
              google_email: snapshot.settings.googleEmail,
              google_avatar_url: snapshot.settings.googleAvatarUrl,
              gender: snapshot.settings.gender,
              date_of_birth: snapshot.settings.dateOfBirth,
              profile_completed_at: snapshot.settings.profileCompletedAt,
              updated_at: snapshot.settings.updatedAt,
            },
            { onConflict: 'user_id' },
          );
          if (error) throw new Error(error.message);
        } else if (entityType === 'settings' && snapshot.settings) {
          const { error } = await supabase.from('user_settings').upsert(
            {
              user_id: userId,
              currency_code: snapshot.settings.currencyCode,
              opening_balance_minor: snapshot.settings.openingBalanceMinor,
              opening_balance_currency_code:
                snapshot.settings.openingBalanceCurrencyCode,
              theme: snapshot.settings.theme,
              date_format: snapshot.settings.dateFormat,
              onboarding_completed: snapshot.settings.onboardingCompleted,
              currency_initialized: snapshot.settings.currencyInitialized,
              show_home_budget_shortcut:
                snapshot.settings.showHomeBudgetShortcut,
              updated_at: snapshot.settings.updatedAt,
            },
            { onConflict: 'user_id' },
          );
          if (error) throw new Error(error.message);
        } else if (entityType === 'account') {
          const rows = group
            .map((item) => snapshot.accountsById.get(item.entity_id))
            .filter((acc): acc is NonNullable<typeof acc> => Boolean(acc))
            .map((acc) => ({
              user_id: userId,
              id: acc.id,
              name: acc.name,
              type: acc.type,
              is_savings_account: acc.type === 'credit_card' ? false : acc.isSavingsAccount,
              currency_code: acc.currencyCode,
              opening_balance_minor: acc.type === 'credit_card' ? 0 : acc.openingBalanceMinor,
              opening_debt_minor: acc.type === 'credit_card' ? acc.openingDebtMinor : 0,
              credit_limit_minor: acc.type === 'credit_card' ? acc.creditLimitMinor : null,
              icon: acc.icon,
              color: acc.color,
              include_in_net_worth: acc.includeInNetWorth,
              is_default: acc.type === 'credit_card' ? false : acc.isDefault,
              is_archived: acc.isArchived,
              sort_order: acc.sortOrder,
              deleted_at: acc.deletedAt,
              created_at: acc.createdAt,
              updated_at: acc.updatedAt,
            }));
          // Push non-default / tombstoned accounts before defaults so partial unique index never collides
          const nonDefaults = rows.filter((r) => !r.is_default || r.deleted_at !== null);
          const defaults = rows.filter((r) => r.is_default && r.deleted_at === null);
          if (nonDefaults.length > 0) {
            const { error } = await supabase
              .from('accounts')
              .upsert(nonDefaults, { onConflict: 'user_id,id' });
            if (error) throw new Error(error.message);
          }
          if (defaults.length > 0) {
            const { error } = await supabase
              .from('accounts')
              .upsert(defaults, { onConflict: 'user_id,id' });
            if (error) {
              if (!isDefaultAccountUniqueConflictError(error)) {
                throw new Error(error.message);
              }
              // Reconcile conflicting remote default(s) across devices so push/pull never deadlocks
              const { data: remoteDefaultRows, error: remoteFetchErr } = await supabase
                .from('accounts')
                .select('*')
                .eq('user_id', userId)
                .eq('is_default', true);
              if (remoteFetchErr) throw new Error(remoteFetchErr.message);

              const activeRemoteDefaults = ((remoteDefaultRows ?? []) as RemoteAccountRow[]).filter(
                (r) => !r.deleted_at,
              );

              for (const localDef of defaults) {
                const cur = localDef.currency_code.trim().toUpperCase();
                const remoteConflict = activeRemoteDefaults.find(
                  (r) =>
                    r.currency_code.trim().toUpperCase() === cur &&
                    r.id !== localDef.id,
                );

                if (!remoteConflict) {
                  const { error: singleErr } = await supabase
                    .from('accounts')
                    .upsert([localDef], { onConflict: 'user_id,id' });
                  if (singleErr) throw new Error(singleErr.message);
                  continue;
                }

                const localWins =
                  remoteConflict.type === 'credit_card' ||
                  localDef.updated_at > remoteConflict.updated_at;

                if (localWins) {
                  const { server_updated_at: _omit, ...remoteWithoutServerStamp } = remoteConflict;
                  const { error: demoteErr } = await supabase
                    .from('accounts')
                    .upsert(
                      [
                        {
                          ...remoteWithoutServerStamp,
                          user_id: userId,
                          is_default: false,
                          updated_at: localDef.updated_at,
                        },
                      ],
                      { onConflict: 'user_id,id' },
                    );
                  if (demoteErr) throw new Error(demoteErr.message);

                  const { error: pushWinErr } = await supabase
                    .from('accounts')
                    .upsert([localDef], { onConflict: 'user_id,id' });
                  if (pushWinErr) throw new Error(pushWinErr.message);
                } else {
                  const demotedLocal = {
                    ...localDef,
                    is_default: false,
                  };
                  const { error: pushDemotedErr } = await supabase
                    .from('accounts')
                    .upsert([demotedLocal], { onConflict: 'user_id,id' });
                  if (pushDemotedErr) throw new Error(pushDemotedErr.message);

                  await repositories.sync.demoteAccountDefaultFromSync(
                    localDef.id,
                    remoteConflict.updated_at,
                  );
                }
              }
            }
          }
        } else if (entityType === 'savings_pot') {
          const rows = group
            .map((item) => snapshot.savingsPotsById.get(item.entity_id))
            .filter((pot): pot is NonNullable<typeof pot> => Boolean(pot))
            .map((pot) => ({
              user_id: userId,
              id: pot.id,
              name: pot.name,
              description: pot.description,
              icon: pot.icon,
              color: pot.color,
              currency_code: pot.currencyCode,
              target_amount_minor: pot.targetAmountMinor,
              target_date: pot.targetDate,
              linked_account_id: pot.linkedAccountId,
              sort_order: pot.sortOrder,
              is_archived: pot.isArchived,
              deleted_at: pot.deletedAt,
              created_at: pot.createdAt,
              updated_at: pot.updatedAt,
            }));
          if (rows.length > 0) {
            const { error } = await supabase
              .from('savings_pots')
              .upsert(rows, { onConflict: 'user_id,id' });
            if (error) throw new Error(error.message);
          }
        } else if (entityType === 'category') {
          const rows = [];
          for (const item of group) {
            const cat = snapshot.categoriesById.get(item.entity_id);
            if (!cat) continue;
            const imageRemotePath = await resolveRemotePathForLocalImage(
              cat.imageUri,
              repositories.sync,
            );
            rows.push({
              user_id: userId,
              id: cat.id,
              name: cat.name,
              type: cat.type,
              parent_id: cat.parentId,
              icon: cat.icon,
              color: cat.color,
              image_remote_path: imageRemotePath,
              is_default: cat.isDefault,
              is_archived: cat.isArchived,
              deleted_at: cat.deletedAt,
              created_at: cat.createdAt,
              updated_at: cat.updatedAt,
            });
          }
          // Parents before children so same-user FK fk_categories_parent_same_user succeeds
          const roots = rows.filter((r) => !r.parent_id);
          const children = rows.filter((r) => Boolean(r.parent_id));
          if (roots.length > 0) {
            const { error } = await supabase
              .from('categories')
              .upsert(roots, { onConflict: 'user_id,id' });
            if (error) throw new Error(error.message);
          }
          if (children.length > 0) {
            const { error } = await supabase
              .from('categories')
              .upsert(children, { onConflict: 'user_id,id' });
            if (error) throw new Error(error.message);
          }
        } else if (entityType === 'payment_method') {
          const rows = [];
          for (const item of group) {
            const pm = snapshot.paymentMethodsById.get(item.entity_id);
            if (!pm) continue;
            const imageRemotePath = await resolveRemotePathForLocalImage(
              pm.imageUri,
              repositories.sync,
            );
            rows.push({
              user_id: userId,
              id: pm.id,
              name: pm.name,
              icon: pm.icon,
              image_remote_path: imageRemotePath,
              is_builtin: pm.isBuiltin,
              is_archived: pm.isArchived,
              deleted_at: pm.deletedAt,
              created_at: pm.createdAt,
              updated_at: pm.updatedAt,
            });
          }
          if (rows.length > 0) {
            const { error } = await supabase
              .from('payment_methods')
              .upsert(rows, { onConflict: 'user_id,id' });
            if (error) throw new Error(error.message);
          }
        } else if (entityType === 'tag') {
          const rows = group
            .map((item) => snapshot.tagsById.get(item.entity_id))
            .filter((t): t is NonNullable<typeof t> => Boolean(t))
            .map((t) => ({
              user_id: userId,
              id: t.id,
              name: t.name,
              color: t.color,
              is_archived: t.isArchived,
              deleted_at: t.deletedAt,
              created_at: t.createdAt,
              updated_at: t.updatedAt,
            }));
          if (rows.length > 0) {
            const { error } = await supabase
              .from('tags')
              .upsert(rows, { onConflict: 'user_id,id' });
            if (error) throw new Error(error.message);
          }
        } else if (entityType === 'budget') {
          const rows = group
            .map((item) => snapshot.budgetsById.get(item.entity_id))
            .filter((b): b is NonNullable<typeof b> => Boolean(b))
            .map((b) => ({
              user_id: userId,
              id: b.id,
              amount_minor: b.amountMinor,
              currency_code: b.currencyCode,
              period: b.period,
              month: b.month,
              year: b.year,
              start_date: b.startDate,
              category_id: b.categoryId,
              deleted_at: b.deletedAt,
              created_at: b.createdAt,
              updated_at: b.updatedAt,
            }));
          if (rows.length > 0) {
            const { error } = await supabase
              .from('budgets')
              .upsert(rows, { onConflict: 'user_id,id' });
            if (error) throw new Error(error.message);
          }
        } else if (entityType === 'transaction') {
          const rows = group
            .map((item) => snapshot.transactionsById.get(item.entity_id))
            .filter((tx): tx is NonNullable<typeof tx> => Boolean(tx))
            .map((tx) => ({
              user_id: userId,
              id: tx.id,
              type: tx.type,
              title: tx.title,
              amount_minor: tx.amountMinor,
              currency_code: tx.currencyCode,
              account_id: tx.accountId ?? null,
              category_id: tx.categoryId,
              category_name_snapshot: tx.categoryNameSnapshot,
              payment_method_id: tx.paymentMethodId,
              payment_method: tx.paymentMethod,
              transaction_date: tx.transactionDate,
              note: tx.note,
              deleted_at: tx.deletedAt,
              created_at: tx.createdAt,
              updated_at: tx.updatedAt,
            }));
          if (rows.length > 0) {
            for (const row of rows) {
              if (row.deleted_at === null) {
                pendingParentUpdateTxIds.add(row.id);
              }
            }
            const { error } = await supabase
              .from('transactions')
              .upsert(rows, { onConflict: 'user_id,id' });
            if (error) {
              // If remote trigger trg_transactions_pot_spend_guard blocked the transaction
              // transition/deletion because the pending pot_op tombstone hasn't been pushed yet,
              // push matching tombstoned savings_pot_operations (both in this batch and queued in later batches)
              // first, then retry transactions upsert.
              const txIdsInBatch = new Set(rows.map((r) => r.id));
              const inBatchOps = batch
                .filter((item) => item.entity_type === 'savings_pot_operation')
                .map((item) => snapshot.savingsPotOperationsById.get(item.entity_id))
                .filter(
                  (op): op is NonNullable<typeof op> =>
                    Boolean(
                      op &&
                        op.deletedAt !== null &&
                        op.transactionId &&
                        txIdsInBatch.has(op.transactionId),
                    ),
                );
              const crossBatchOps =
                repositories.sync.getPendingTombstonedPotSpendOpsForTransactions
                  ? await repositories.sync.getPendingTombstonedPotSpendOpsForTransactions(
                      userId,
                      Array.from(txIdsInBatch),
                    )
                  : [];
              const mergedById = new Map<string, (typeof inBatchOps)[number]>();
              for (const op of [...inBatchOps, ...crossBatchOps]) {
                mergedById.set(op.id, op);
              }
              const tombstoneOps = Array.from(mergedById.values()).map((op) => ({
                user_id: userId,
                id: op.id,
                operation_type: op.operationType,
                source_pot_id: op.sourcePotId,
                destination_pot_id: op.destinationPotId,
                source_account_id: op.sourceAccountId,
                transaction_id: op.transactionId ?? null,
                amount_minor: op.amountMinor,
                currency_code: op.currencyCode,
                operation_date: op.operationDate,
                note: op.note,
                deleted_at: op.deletedAt,
                created_at: op.createdAt,
                updated_at: op.updatedAt,
              }));

              const txErrorText = (error.message ?? '').toLowerCase();
              const isTaxGuardError =
                txErrorText.includes('tax') || txErrorText.includes('trg_transactions_guard_active_taxes');

              if (tombstoneOps.length > 0) {
                const { error: tombstoneErr } = await supabase
                  .from('savings_pot_operations')
                  .upsert(tombstoneOps, { onConflict: 'user_id,id' });
                if (tombstoneErr) throw new Error(tombstoneErr.message);
              }

              // Atomic parent shrink/type-change + tax replacement via replace_transaction_taxes RPC
              let pushedTaxRecovery = false;
              const rpcClient = supabase as unknown as SupabaseRpcClient;
              if (isTaxGuardError && typeof rpcClient.rpc === 'function') {
                const activeParentRows = rows.filter((r) => r.deleted_at === null);
                const activeParentIds = activeParentRows.map((r) => r.id);
                if (activeParentIds.length > 0) {
                  const crossBatchPending =
                    repositories.sync.getPendingTaxOutboxForTransactions
                      ? await repositories.sync.getPendingTaxOutboxForTransactions(
                          userId,
                          activeParentIds,
                        )
                      : { outboxItems: [], taxes: [] };
                  const allLocalTaxes =
                    repositories.sync.getAllTaxRecordsForTransactions
                      ? await repositories.sync.getAllTaxRecordsForTransactions(activeParentIds)
                      : Array.from(snapshot.transactionTaxesById.values()).filter((t) =>
                          activeParentIds.includes(t.transactionId),
                        );

                  const remoteBaselineMap = repositories.sync.getRemoteActiveTaxIds
                    ? await repositories.sync.getRemoteActiveTaxIds(activeParentIds)
                    : new Map<string, string[]>();

                  for (const parentRow of activeParentRows) {
                    const inBatchTaxItems = batch
                      .filter((item) => item.entity_type === 'transaction_tax')
                      .map((item) => ({
                        item,
                        tax: snapshot.transactionTaxesById.get(item.entity_id),
                      }))
                      .filter(
                        (
                          entry,
                        ): entry is { item: SyncOutboxRow; tax: TransactionTaxSyncRecord } =>
                          Boolean(entry.tax && entry.tax.transactionId === parentRow.id),
                      );
                    const pendingItemById = new Map<string, SyncOutboxRow>();
                    const pendingTaxById = new Map<string, TransactionTaxSyncRecord>();
                    for (const entry of inBatchTaxItems) {
                      pendingItemById.set(entry.item.id, entry.item);
                      pendingTaxById.set(entry.tax.id, entry.tax);
                    }
                    for (const tax of crossBatchPending.taxes) {
                      if (tax.transactionId === parentRow.id) {
                        pendingTaxById.set(tax.id, tax);
                      }
                    }
                    for (const ob of crossBatchPending.outboxItems) {
                      if (pendingTaxById.has(ob.entity_id)) {
                        pendingItemById.set(ob.id, ob);
                      }
                    }

                    // Only replace remotely when this parent actually has pending tax changes
                    if (pendingItemById.size === 0) continue;

                    const pendingItemsForParent = Array.from(pendingItemById.values());
                    const pendingIdsForParent = pendingItemsForParent.map((i) => i.id);
                    const localForParent = allLocalTaxes.filter(
                      (t) => t.transactionId === parentRow.id,
                    );
                    const components = buildCompleteTaxReplacementComponents(
                      localForParent,
                      Array.from(pendingTaxById.values()),
                    );
                    const expectedActiveIds = buildExpectedActiveTaxIds(
                      remoteBaselineMap.get(parentRow.id) ?? [],
                      localForParent,
                      new Set(pendingTaxById.keys()),
                    );

                    const outcome = await executeReplaceWithConcurrencyGuard({
                      txId: parentRow.id,
                      entityType: 'transaction',
                      entityId: parentRow.id,
                      pendingOutboxItems: pendingItemsForParent,
                      initialComponents: components,
                      expectedActiveIds,
                      newAmountMinor: parentRow.amount_minor,
                      newType: parentRow.type,
                      rpcClient,
                    });

                    if (outcome.status === 'succeeded') {
                      await repositories.sync.removeOutboxItems(pendingIdsForParent);
                      for (const id of pendingIdsForParent) {
                        handledTaxOutboxIds.add(id);
                      }
                      totalPushed += pendingIdsForParent.length;
                      madeProgressInBatch = true;
                      pushedTaxRecovery = true;
                      continue;
                    }
                    if (outcome.status === 'missing_table') {
                      deferredTransactionTaxMissing = true;
                      const deferAt = new Date(
                        Date.now() + MISSING_TAX_TABLE_DEFER_MS,
                      ).toISOString();
                      if (repositories.sync.deferOutboxItems) {
                        await repositories.sync.deferOutboxItems(pendingIdsForParent, deferAt);
                      }
                      for (const id of pendingIdsForParent) {
                        handledTaxOutboxIds.add(id);
                      }
                      break;
                    }
                    if (outcome.status === 'transient' || outcome.status === 'conflict_preserved') {
                      for (const id of pendingIdsForParent) {
                        handledTaxOutboxIds.add(id);
                      }
                      throw new Error(outcome.message);
                    }

                    for (const id of pendingIdsForParent) {
                      handledTaxOutboxIds.add(id);
                    }
                    madeProgressInBatch = true;
                  }
                }
              }

              // Tombstone-first retry for soft-deleted parents (or when RPC unavailable)
              if (
                !pushedTaxRecovery &&
                !deferredTransactionTaxMissing &&
                (isTaxGuardError || tombstoneOps.length === 0)
              ) {
                const inBatchTaxTombstones = batch
                  .filter((item) => item.entity_type === 'transaction_tax')
                  .map((item) => snapshot.transactionTaxesById.get(item.entity_id))
                  .filter(
                    (tax): tax is TransactionTaxSyncRecord =>
                      Boolean(tax && tax.deletedAt !== null && txIdsInBatch.has(tax.transactionId)),
                  );
                const crossBatchTaxTombstones =
                  repositories.sync.getPendingTombstonedTaxesForTransactions
                    ? await repositories.sync.getPendingTombstonedTaxesForTransactions(
                        userId,
                        Array.from(txIdsInBatch),
                      )
                    : [];
                const mergedTaxes = new Map<string, TransactionTaxSyncRecord>();
                for (const t of [...inBatchTaxTombstones, ...crossBatchTaxTombstones]) {
                  mergedTaxes.set(t.id, t);
                }
                if (mergedTaxes.size > 0) {
                  const taxPayload = Array.from(mergedTaxes.values()).map((t) =>
                    serializeTaxForRemote(userId, t),
                  );
                  const { error: taxTombstoneErr } = await supabase
                    .from('transaction_taxes')
                    .upsert(taxPayload, { onConflict: 'user_id,id' });
                  if (taxTombstoneErr) {
                    const cls = classifyTaxSyncError(taxTombstoneErr);
                    if (cls.kind === 'missing_table') {
                      deferredTransactionTaxMissing = true;
                    } else if (cls.kind === 'transient') {
                      throw new Error(taxTombstoneErr.message);
                    }
                  } else {
                    if (repositories.sync.upsertRemoteActiveTaxId) {
                      for (const t of mergedTaxes.values()) {
                        await repositories.sync.upsertRemoteActiveTaxId(
                          t.transactionId,
                          t.id,
                          false,
                        );
                      }
                    }
                    pushedTaxRecovery = true;
                  }
                }
              }

              if (tombstoneOps.length === 0 && !pushedTaxRecovery) {
                throw new Error(error.message);
              }

              const { error: retryErr } = await supabase
                .from('transactions')
                .upsert(rows, { onConflict: 'user_id,id' });
              if (retryErr) throw new Error(retryErr.message);
            }
          }
        } else if (entityType === 'transaction_tax') {
          const remainingGroup = group.filter((item) => !handledTaxOutboxIds.has(item.id));
          if (remainingGroup.length === 0) {
            continue;
          }

          // Group remaining pending tax items by parent transaction ID
          const entriesByTxId = new Map<
            string,
            { item: SyncOutboxRow; tax: TransactionTaxSyncRecord }[]
          >();
          const orphanOutboxIds: string[] = [];
          for (const item of remainingGroup) {
            const tax = snapshot.transactionTaxesById.get(item.entity_id);
            if (!tax) {
              orphanOutboxIds.push(item.id);
              continue;
            }
            const list = entriesByTxId.get(tax.transactionId) ?? [];
            list.push({ item, tax });
            entriesByTxId.set(tax.transactionId, list);
          }

          if (orphanOutboxIds.length > 0) {
            await repositories.sync.removeOutboxItems(orphanOutboxIds);
            totalPushed += orphanOutboxIds.length;
            madeProgressInBatch = true;
          }

          const txIdsToProcess = Array.from(entriesByTxId.keys());
          const rpcClient = supabase as unknown as SupabaseRpcClient;
          const hasRpc = typeof rpcClient.rpc === 'function';

          const crossBatchPending =
            hasRpc && repositories.sync.getPendingTaxOutboxForTransactions
              ? await repositories.sync.getPendingTaxOutboxForTransactions(userId, txIdsToProcess)
              : { outboxItems: [], taxes: [] };
          const allLocalTaxes =
            repositories.sync.getAllTaxRecordsForTransactions
              ? await repositories.sync.getAllTaxRecordsForTransactions(txIdsToProcess)
              : Array.from(snapshot.transactionTaxesById.values()).filter((t) =>
                  txIdsToProcess.includes(t.transactionId),
                );
          const remoteBaselineMap = repositories.sync.getRemoteActiveTaxIds
            ? await repositories.sync.getRemoteActiveTaxIds(txIdsToProcess)
            : new Map<string, string[]>();

          for (let txIdx = 0; txIdx < txIdsToProcess.length; txIdx += 1) {
            const txId = txIdsToProcess[txIdx]!;
            const mergedEntriesByOutboxId = new Map<
              string,
              { item: SyncOutboxRow; tax: TransactionTaxSyncRecord }
            >();
            for (const entry of entriesByTxId.get(txId) ?? []) {
              if (!handledTaxOutboxIds.has(entry.item.id)) {
                mergedEntriesByOutboxId.set(entry.item.id, entry);
              }
            }
            const crossTaxesById = new Map<string, TransactionTaxSyncRecord>();
            for (const tax of crossBatchPending.taxes) {
              if (tax.transactionId === txId) {
                crossTaxesById.set(tax.id, tax);
              }
            }
            for (const ob of crossBatchPending.outboxItems) {
              if (handledTaxOutboxIds.has(ob.id)) continue;
              const tax = crossTaxesById.get(ob.entity_id);
              if (tax) {
                mergedEntriesByOutboxId.set(ob.id, { item: ob, tax });
              }
            }

            const txEntries = Array.from(mergedEntriesByOutboxId.values());
            if (txEntries.length === 0) continue;

            const txOutboxIds = txEntries.map((e) => e.item.id);
            const deferRemainingTxGroups = async (currentIds: readonly string[]) => {
              deferredTransactionTaxMissing = true;
              const toDefer = new Set<string>(currentIds);
              for (let j = txIdx + 1; j < txIdsToProcess.length; j += 1) {
                const laterTxId = txIdsToProcess[j]!;
                for (const laterEntry of entriesByTxId.get(laterTxId) ?? []) {
                  if (!handledTaxOutboxIds.has(laterEntry.item.id)) {
                    toDefer.add(laterEntry.item.id);
                  }
                }
              }
              const deferAt = new Date(Date.now() + MISSING_TAX_TABLE_DEFER_MS).toISOString();
              if (repositories.sync.deferOutboxItems && toDefer.size > 0) {
                await repositories.sync.deferOutboxItems(Array.from(toDefer), deferAt);
              }
            };

            const localForTx = allLocalTaxes.filter((t) => t.transactionId === txId);
            const shouldUseRpc =
              hasRpc &&
              (txEntries.length >= 2 || pendingParentUpdateTxIds.has(txId));

            if (shouldUseRpc) {
              const components = buildCompleteTaxReplacementComponents(
                localForTx,
                txEntries.map((e) => e.tax),
              );
              const expectedActiveIds = buildExpectedActiveTaxIds(
                remoteBaselineMap.get(txId) ?? [],
                localForTx,
                new Set(txEntries.map((e) => e.tax.id)),
              );
              const outcome = await executeReplaceWithConcurrencyGuard({
                txId,
                entityType: 'transaction_tax',
                entityId: txEntries[0]!.tax.id,
                pendingOutboxItems: txEntries.map((e) => e.item),
                initialComponents: components,
                expectedActiveIds,
                newAmountMinor: null,
                newType: null,
                rpcClient,
              });

              if (outcome.status === 'succeeded') {
                await repositories.sync.removeOutboxItems(txOutboxIds);
                for (const id of txOutboxIds) {
                  handledTaxOutboxIds.add(id);
                }
                totalPushed += txOutboxIds.length;
                madeProgressInBatch = true;
                continue;
              }
              if (outcome.status === 'missing_table') {
                await deferRemainingTxGroups(txOutboxIds);
                break;
              }
              if (outcome.status === 'transient' || outcome.status === 'conflict_preserved') {
                deferredTaxTransientError = new Error(outcome.message);
                continue;
              }

              for (const id of txOutboxIds) {
                handledTaxOutboxIds.add(id);
              }
              madeProgressInBatch = true;
              continue;
            }

            // Ordinary single-row insert/update/tombstone (or fallback client without RPC):
            // push via upsert so concurrent additions from another device are preserved.
            const tombstones = txEntries.filter((e) => e.tax.deletedAt !== null);
            const actives = txEntries.filter((e) => e.tax.deletedAt === null);
            const orderedEntries = [...tombstones, ...actives];

            for (let eIdx = 0; eIdx < orderedEntries.length; eIdx += 1) {
              const entry = orderedEntries[eIdx]!;
              const { error: rowErr } = await supabase
                .from('transaction_taxes')
                .upsert([serializeTaxForRemote(userId, entry.tax)], {
                  onConflict: 'user_id,id',
                });
              if (!rowErr) {
                if (repositories.sync.upsertRemoteActiveTaxId) {
                  await repositories.sync.upsertRemoteActiveTaxId(
                    txId,
                    entry.tax.id,
                    entry.tax.deletedAt === null,
                  );
                }
                await repositories.sync.removeOutboxItems([entry.item.id]);
                handledTaxOutboxIds.add(entry.item.id);
                totalPushed += 1;
                madeProgressInBatch = true;
                continue;
              }

              const rowCls = classifyTaxSyncError(rowErr);
              if (rowCls.kind === 'missing_table') {
                const remainingIds = orderedEntries
                  .slice(eIdx)
                  .map((e) => e.item.id);
                await deferRemainingTxGroups(remainingIds);
                txIdx = txIdsToProcess.length;
                break;
              }
              if (rowCls.kind === 'transient' || rowCls.kind === 'snapshot_mismatch') {
                const msg = rowErr.message || 'Temporary tax sync failure';
                await repositories.sync.markOutboxFailed(
                  entry.item.id,
                  msg,
                  computeNextRetryIso(entry.item.retry_count),
                );
                deferredTaxTransientError = new Error(msg);
                continue;
              }

              const localTaxesForTx =
                localForTx.filter((t) => t.deletedAt === null).length > 0
                  ? localForTx
                  : [entry.tax];
              await recordRemoteTaxConflict({
                entityType: 'transaction_tax',
                entityId: entry.tax.id,
                transactionId: txId,
                outboxIds: [entry.item.id],
                reasonCode: rowCls.reasonCode,
                message:
                  rowErr.message ||
                  'Tax component conflicted with synced transaction data.',
                localTaxesForTx,
              });
              handledTaxOutboxIds.add(entry.item.id);
              madeProgressInBatch = true;
            }
          }

          continue;
        } else if (entityType === 'transfer') {
          const rows = group
            .map((item) => snapshot.transfersById.get(item.entity_id))
            .filter((tr): tr is NonNullable<typeof tr> => Boolean(tr))
            .map((tr) => ({
              user_id: userId,
              id: tr.id,
              kind: tr.kind,
              from_account_id: tr.fromAccountId,
              to_account_id: tr.toAccountId,
              amount_minor: tr.amountMinor,
              currency_code: tr.currencyCode,
              transfer_date: tr.transferDate,
              note: tr.note,
              deleted_at: tr.deletedAt,
              created_at: tr.createdAt,
              updated_at: tr.updatedAt,
            }));
          if (rows.length > 0) {
            const { error } = await supabase
              .from('transfers')
              .upsert(rows, { onConflict: 'user_id,id' });
            if (error) throw new Error(error.message);
          }
        } else if (entityType === 'savings_pot_operation') {
          const rows = group
            .map((item) => snapshot.savingsPotOperationsById.get(item.entity_id))
            .filter((op): op is NonNullable<typeof op> => Boolean(op))
            .map((op) => ({
              user_id: userId,
              id: op.id,
              operation_type: op.operationType,
              source_pot_id: op.sourcePotId,
              destination_pot_id: op.destinationPotId,
              source_account_id: op.sourceAccountId,
              transaction_id: op.transactionId ?? null,
              amount_minor: op.amountMinor,
              currency_code: op.currencyCode,
              operation_date: op.operationDate,
              note: op.note,
              deleted_at: op.deletedAt,
              created_at: op.createdAt,
              updated_at: op.updatedAt,
            }));
          if (rows.length > 0) {
            const { error } = await supabase
              .from('savings_pot_operations')
              .upsert(rows, { onConflict: 'user_id,id' });
            if (error) throw new Error(error.message);
          }
        } else if (entityType === 'transaction_tag') {
          const rows = group
            .map((item) => snapshot.txTagsByKey.get(item.entity_id))
            .filter((tt): tt is NonNullable<typeof tt> => Boolean(tt))
            .map((tt) => ({
              user_id: userId,
              transaction_id: tt.transactionId,
              tag_id: tt.tagId,
              deleted_at: tt.deletedAt,
              updated_at: tt.updatedAt,
            }));
          if (rows.length > 0) {
            const { error } = await supabase
              .from('transaction_tags')
              .upsert(rows, { onConflict: 'user_id,transaction_id,tag_id' });
            if (error) throw new Error(error.message);
          }
        }

        await repositories.sync.removeOutboxItems(group.map((g) => g.id));
        totalPushed += group.length;
        madeProgressInBatch = true;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Push failed';
        for (const item of group) {
          await repositories.sync.markOutboxFailed(
            item.id,
            message,
            computeNextRetryIso(item.retry_count),
          );
        }
        throw err;
      }
    }

    if (deferredTaxTransientError) {
      throw deferredTaxTransientError;
    }

    if (batch.length < PUSH_BATCH_SIZE || !madeProgressInBatch) break;
  }

  return totalPushed;
}

interface RemoteProfileRow {
  display_name: string | null;
  bio: string | null;
  avatar_remote_path: string | null;
  google_name: string | null;
  google_email: string | null;
  google_avatar_url: string | null;
  gender: GenderOption | null;
  date_of_birth: string | null;
  profile_completed_at: string | null;
  updated_at: string;
  server_updated_at: string;
}

interface RemoteSettingsRow {
  currency_code: string;
  opening_balance_minor: number;
  opening_balance_currency_code: string;
  theme: ThemePreference;
  date_format: DateFormatPreference;
  onboarding_completed: boolean;
  currency_initialized: boolean;
  show_home_budget_shortcut: boolean;
  updated_at: string;
  server_updated_at: string;
}

interface RemoteAccountRow {
  id: string;
  name: string;
  type: AccountType;
  is_savings_account: boolean;
  currency_code: string;
  opening_balance_minor: number;
  opening_debt_minor: number;
  credit_limit_minor: number | null;
  icon: string | null;
  color: string | null;
  include_in_net_worth: boolean;
  is_default: boolean;
  is_archived: boolean;
  sort_order: number | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  server_updated_at: string;
}

interface RemoteCategoryRow {
  id: string;
  name: string;
  type: CategoryType;
  parent_id: string | null;
  icon: string | null;
  color: string | null;
  image_remote_path: string | null;
  is_default: boolean;
  is_archived: boolean;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  server_updated_at: string;
}

interface RemotePaymentMethodRow {
  id: string;
  name: string;
  icon: string | null;
  image_remote_path: string | null;
  is_builtin: boolean;
  is_archived: boolean;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  server_updated_at: string;
}

interface RemoteTagRow {
  id: string;
  name: string;
  color: string | null;
  is_archived: boolean;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  server_updated_at: string;
}

interface RemoteBudgetRow {
  id: string;
  amount_minor: number;
  currency_code: string;
  period: BudgetPeriod;
  month: number;
  year: number;
  start_date: string | null;
  category_id: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  server_updated_at: string;
}

interface RemoteTransactionRow {
  id: string;
  type: TransactionType;
  title: string;
  amount_minor: number;
  currency_code: string;
  account_id?: string | null;
  category_id: string | null;
  category_name_snapshot: string | null;
  payment_method_id: string | null;
  payment_method: string | null;
  transaction_date: string;
  note: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  server_updated_at: string;
}

interface RemoteTransactionTagRow {
  transaction_id: string;
  tag_id: string;
  deleted_at: string | null;
  updated_at: string;
  server_updated_at: string;
}

interface RemoteTransactionTaxRow {
  id: string;
  transaction_id: string;
  tax_type: TaxType;
  custom_name: string | null;
  custom_name_key: string | null;
  amount_minor: number;
  sort_order: number | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  server_updated_at: string;
}

interface RemoteTransferRow {
  id: string;
  kind: TransferKind;
  from_account_id: string;
  to_account_id: string;
  amount_minor: number;
  currency_code: string;
  transfer_date: string;
  note: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  server_updated_at: string;
}

interface RemoteSavingsPotRow {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  color: string | null;
  currency_code: string;
  target_amount_minor: number | null;
  target_date: string | null;
  linked_account_id: string | null;
  sort_order: number | null;
  is_archived: boolean;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  server_updated_at: string;
}

interface RemoteSavingsPotOperationRow {
  id: string;
  operation_type: SavingsPotOperationType;
  source_pot_id: string | null;
  destination_pot_id: string | null;
  source_account_id: string;
  transaction_id?: string | null;
  amount_minor: number;
  currency_code: string;
  operation_date: string;
  note: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  server_updated_at: string;
}

function isMissingOptionalTableError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('does not exist') ||
    lower.includes('could not find the table') ||
    lower.includes('pgrst205') ||
    lower.includes('42p01')
  );
}

async function fetchKeysetIdPages<T extends { id: string; server_updated_at: string }>(
  tableName: string,
  userId: string,
  initialCursor: { serverUpdatedAt: string; id: string } | undefined,
): Promise<{
  rows: T[];
  nextCursor: { serverUpdatedAt: string; id: string } | undefined;
}> {
  const supabase = getSupabaseClient();
  if (!supabase) return { rows: [], nextCursor: initialCursor };

  const collected: T[] = [];
  let cursor = initialCursor;

  while (true) {
    let query = supabase
      .from(tableName)
      .select('*')
      .eq('user_id', userId)
      .order('server_updated_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(KEYSET_PAGE_SIZE);

    if (cursor) {
      query = query.or(
        `server_updated_at.gt.${cursor.serverUpdatedAt},and(server_updated_at.eq.${cursor.serverUpdatedAt},id.gt.${cursor.id})`,
      );
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Failed pulling ${tableName}: ${error.message}`);
    }
    const page = (data ?? []) as T[];
    if (page.length === 0) break;

    collected.push(...page);
    const last = page[page.length - 1];
    cursor = {
      serverUpdatedAt: last.server_updated_at,
      id: last.id,
    };

    if (page.length < KEYSET_PAGE_SIZE) break;
  }

  return { rows: collected, nextCursor: cursor };
}

async function pullRemoteForUser(
  userId: string,
  syncState: SyncStateSnapshot,
): Promise<{
  pulledCount: number;
  nextCursors: Record<string, { serverUpdatedAt: string; id: string }>;
}> {
  const supabase = getSupabaseClient();
  if (!supabase) {
    return { pulledCount: 0, nextCursors: syncState.cursors };
  }

  const nextCursors = { ...syncState.cursors };
  const bundle: RemoteSyncPullBundle = {
    accounts: [],
    savingsPots: [],
    categories: [],
    paymentMethods: [],
    tags: [],
    transactions: [],
    transactionTaxes: [],
    transfers: [],
    savingsPotOperations: [],
    transactionTags: [],
    budgets: [],
  };

  let pulledCount = 0;

  // 1. profiles (1:1 per user)
  const profileCursor = nextCursors.profiles?.serverUpdatedAt;
  let profileQuery = supabase
    .from('profiles')
    .select('*')
    .eq('user_id', userId)
    .limit(1);
  if (profileCursor) {
    profileQuery = profileQuery.gt('server_updated_at', profileCursor);
  }
  const { data: profileData, error: profileErr } = await profileQuery;
  if (profileErr) throw new Error(`Failed pulling profile: ${profileErr.message}`);
  const profileRow = (profileData?.[0] as RemoteProfileRow | undefined) ?? null;
  if (profileRow) {
    pulledCount += 1;
    const localAvatarPath = await ensureLocalMediaForRemotePath({
      userId,
      remotePath: profileRow.avatar_remote_path,
      entityType: 'profile',
      entityId: 'self',
      syncRepo: repositories.sync,
    });
    bundle.profile = {
      profileName: profileRow.display_name,
      profileBio: profileRow.bio,
      profileAvatarPath: localAvatarPath,
      gender: profileRow.gender,
      dateOfBirth: profileRow.date_of_birth,
      googleName: profileRow.google_name,
      googleEmail: profileRow.google_email,
      googleAvatarUrl: profileRow.google_avatar_url,
      profileCompletedAt: profileRow.profile_completed_at,
      updatedAt: profileRow.updated_at,
    };
    nextCursors.profiles = { serverUpdatedAt: profileRow.server_updated_at, id: userId };
  }

  // 2. user_settings (1:1 per user)
  const settingsCursor = nextCursors.user_settings?.serverUpdatedAt;
  let settingsQuery = supabase
    .from('user_settings')
    .select('*')
    .eq('user_id', userId)
    .limit(1);
  if (settingsCursor) {
    settingsQuery = settingsQuery.gt('server_updated_at', settingsCursor);
  }
  const { data: settingsData, error: settingsErr } = await settingsQuery;
  if (settingsErr) throw new Error(`Failed pulling settings: ${settingsErr.message}`);
  const settingsRow = (settingsData?.[0] as RemoteSettingsRow | undefined) ?? null;
  if (settingsRow) {
    pulledCount += 1;
    bundle.settings = {
      currencyCode: settingsRow.currency_code,
      openingBalanceMinor: Number(settingsRow.opening_balance_minor),
      openingBalanceCurrencyCode: settingsRow.opening_balance_currency_code,
      theme: settingsRow.theme,
      dateFormat: settingsRow.date_format,
      onboardingCompleted: settingsRow.onboarding_completed,
      currencyInitialized: settingsRow.currency_initialized,
      showHomeBudgetShortcut: settingsRow.show_home_budget_shortcut,
      updatedAt: settingsRow.updated_at,
    };
    nextCursors.user_settings = { serverUpdatedAt: settingsRow.server_updated_at, id: userId };
  }

  // 2b. accounts (must precede transactions for FK integrity)
  const accountPull = await fetchKeysetIdPages<RemoteAccountRow>(
    'accounts',
    userId,
    nextCursors.accounts,
  );
  bundle.accounts = accountPull.rows.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    isSavingsAccount: Boolean(row.is_savings_account),
    currencyCode: row.currency_code,
    openingBalanceMinor: Number(row.opening_balance_minor ?? 0),
    openingDebtMinor: Number(row.opening_debt_minor ?? 0),
    creditLimitMinor:
      row.credit_limit_minor !== null && row.credit_limit_minor !== undefined
        ? Number(row.credit_limit_minor)
        : null,
    icon: row.icon ?? 'wallet',
    color: row.color ?? '#10B981',
    includeInNetWorth: row.include_in_net_worth !== false,
    isDefault: Boolean(row.is_default),
    isArchived: Boolean(row.is_archived),
    sortOrder: Number(row.sort_order ?? 0),
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
  if (accountPull.nextCursor) nextCursors.accounts = accountPull.nextCursor;
  pulledCount += accountPull.rows.length;

  // 2c. savings_pots (must follow accounts and precede savings_pot_operations)
  try {
    const potPull = await fetchKeysetIdPages<RemoteSavingsPotRow>(
      'savings_pots',
      userId,
      nextCursors.savings_pots,
    );
    bundle.savingsPots = potPull.rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description ?? null,
      icon: row.icon ?? 'wallet',
      color: row.color ?? '#10B981',
      currencyCode: row.currency_code,
      targetAmountMinor:
        row.target_amount_minor !== null && row.target_amount_minor !== undefined
          ? Number(row.target_amount_minor)
          : null,
      targetDate: row.target_date ?? null,
      linkedAccountId: row.linked_account_id ?? null,
      sortOrder: Number(row.sort_order ?? 0),
      isArchived: Boolean(row.is_archived),
      deletedAt: row.deleted_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
    if (potPull.nextCursor) nextCursors.savings_pots = potPull.nextCursor;
    pulledCount += potPull.rows.length;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (!isMissingOptionalTableError(msg)) {
      throw err;
    }
  }

  // 3. categories
  const catPull = await fetchKeysetIdPages<RemoteCategoryRow>(
    'categories',
    userId,
    nextCursors.categories,
  );
  for (const row of catPull.rows) {
    const localImage = await ensureLocalMediaForRemotePath({
      userId,
      remotePath: row.image_remote_path,
      entityType: 'category',
      entityId: row.id,
      syncRepo: repositories.sync,
    });
    bundle.categories.push({
      id: row.id,
      name: row.name,
      type: row.type,
      parentId: row.parent_id,
      icon: row.icon ?? 'pricetag',
      color: row.color ?? '#059669',
      imageUri: localImage,
      isDefault: row.is_default,
      isArchived: row.is_archived,
      deletedAt: row.deleted_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  if (catPull.nextCursor) {
    nextCursors.categories = catPull.nextCursor;
  }
  pulledCount += catPull.rows.length;

  // 4. payment_methods
  const pmPull = await fetchKeysetIdPages<RemotePaymentMethodRow>(
    'payment_methods',
    userId,
    nextCursors.payment_methods,
  );
  for (const row of pmPull.rows) {
    const localImage = await ensureLocalMediaForRemotePath({
      userId,
      remotePath: row.image_remote_path,
      entityType: 'payment_method',
      entityId: row.id,
      syncRepo: repositories.sync,
    });
    bundle.paymentMethods.push({
      id: row.id,
      name: row.name,
      icon: row.icon ?? 'wallet',
      imageUri: localImage,
      isBuiltin: row.is_builtin,
      isArchived: row.is_archived,
      deletedAt: row.deleted_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  if (pmPull.nextCursor) {
    nextCursors.payment_methods = pmPull.nextCursor;
  }
  pulledCount += pmPull.rows.length;

  // 5. tags
  const tagPull = await fetchKeysetIdPages<RemoteTagRow>('tags', userId, nextCursors.tags);
  bundle.tags = tagPull.rows.map((row) => ({
    id: row.id,
    name: row.name,
    color: row.color ?? '#10B981',
    isArchived: row.is_archived,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
  if (tagPull.nextCursor) nextCursors.tags = tagPull.nextCursor;
  pulledCount += tagPull.rows.length;

  // 6. budgets
  const budgetPull = await fetchKeysetIdPages<RemoteBudgetRow>(
    'budgets',
    userId,
    nextCursors.budgets,
  );
  bundle.budgets = budgetPull.rows.map((row) => ({
    id: row.id,
    amountMinor: Number(row.amount_minor),
    currencyCode: row.currency_code,
    period: row.period,
    month: row.month,
    year: row.year,
    startDate: row.start_date,
    categoryId: row.category_id,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
  if (budgetPull.nextCursor) nextCursors.budgets = budgetPull.nextCursor;
  pulledCount += budgetPull.rows.length;

  // 7. transactions
  const txPull = await fetchKeysetIdPages<RemoteTransactionRow>(
    'transactions',
    userId,
    nextCursors.transactions,
  );
  bundle.transactions = txPull.rows.map((row) => ({
    id: row.id,
    type: row.type,
    title: row.title,
    amountMinor: Number(row.amount_minor),
    currencyCode: row.currency_code,
    accountId: row.account_id ?? null,
    categoryId: row.category_id,
    categoryNameSnapshot: row.category_name_snapshot ?? 'Category',
    paymentMethodId: row.payment_method_id,
    paymentMethod: row.payment_method ?? 'Cash',
    transactionDate: row.transaction_date,
    note: row.note,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
  if (txPull.nextCursor) nextCursors.transactions = txPull.nextCursor;
  pulledCount += txPull.rows.length;

  // 7a. transaction_taxes (optional table until Supabase migration 012 is deployed)
  try {
    const taxPull = await fetchKeysetIdPages<RemoteTransactionTaxRow>(
      'transaction_taxes',
      userId,
      nextCursors.transaction_taxes,
    );
    bundle.transactionTaxes = taxPull.rows
      .map((row): TransactionTaxSyncRecord | null => {
        let customName: string | null = null;
        let customNameKey: string | null = null;
        if (row.tax_type === 'other') {
          const cleaned = normalizeTaxCustomName(row.custom_name ?? '');
          if (!cleaned || cleaned.length > MAX_TAX_CUSTOM_NAME_LENGTH) return null;
          const key = buildTaxCustomNameKey(cleaned);
          if (key.length > MAX_TAX_CUSTOM_NAME_KEY_LENGTH || RESERVED_TAX_TYPE_KEYS.has(key)) {
            return null;
          }
          customName = cleaned;
          customNameKey = key;
        }
        return {
          id: row.id,
          transactionId: row.transaction_id,
          taxType: row.tax_type,
          customName,
          customNameKey,
          amountMinor: Number(row.amount_minor),
          sortOrder: Number(row.sort_order ?? 0),
          deletedAt: row.deleted_at,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      })
      .filter((item): item is TransactionTaxSyncRecord => item !== null);
    if (taxPull.nextCursor) nextCursors.transaction_taxes = taxPull.nextCursor;
    pulledCount += taxPull.rows.length;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (!isMissingOptionalTableError(msg)) {
      throw err;
    }
  }

  // 7b. transfers
  try {
    const transferPull = await fetchKeysetIdPages<RemoteTransferRow>(
      'transfers',
      userId,
      nextCursors.transfers,
    );
    bundle.transfers = transferPull.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      fromAccountId: row.from_account_id,
      toAccountId: row.to_account_id,
      amountMinor: Number(row.amount_minor),
      currencyCode: row.currency_code,
      transferDate: row.transfer_date,
      note: row.note,
      deletedAt: row.deleted_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
    if (transferPull.nextCursor) nextCursors.transfers = transferPull.nextCursor;
    pulledCount += transferPull.rows.length;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (!isMissingOptionalTableError(msg)) {
      throw err;
    }
  }

  // 7c. savings_pot_operations
  try {
    const potOpPull = await fetchKeysetIdPages<RemoteSavingsPotOperationRow>(
      'savings_pot_operations',
      userId,
      nextCursors.savings_pot_operations,
    );
    bundle.savingsPotOperations = potOpPull.rows.map((row) => ({
      id: row.id,
      operationType: row.operation_type,
      sourcePotId: row.source_pot_id ?? null,
      destinationPotId: row.destination_pot_id ?? null,
      sourceAccountId: row.source_account_id,
      transactionId: row.transaction_id ?? null,
      amountMinor: Number(row.amount_minor),
      currencyCode: row.currency_code,
      operationDate: row.operation_date,
      note: row.note ?? null,
      deletedAt: row.deleted_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
    if (potOpPull.nextCursor) {
      nextCursors.savings_pot_operations = potOpPull.nextCursor;
    }
    pulledCount += potOpPull.rows.length;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (!isMissingOptionalTableError(msg)) {
      throw err;
    }
  }

  // 8. transaction_tags (composite PK: transaction_id, tag_id)
  let ttCursor = nextCursors.transaction_tags;
  while (true) {
    let ttQuery = supabase
      .from('transaction_tags')
      .select('*')
      .eq('user_id', userId)
      .order('server_updated_at', { ascending: true })
      .order('transaction_id', { ascending: true })
      .order('tag_id', { ascending: true })
      .limit(KEYSET_PAGE_SIZE);

    if (ttCursor) {
      const [cursorTxId = '', cursorTagId = ''] = ttCursor.id.split(':');
      if (cursorTxId && cursorTagId) {
        ttQuery = ttQuery.or(
          `server_updated_at.gt.${ttCursor.serverUpdatedAt},and(server_updated_at.eq.${ttCursor.serverUpdatedAt},transaction_id.gt.${cursorTxId}),and(server_updated_at.eq.${ttCursor.serverUpdatedAt},transaction_id.eq.${cursorTxId},tag_id.gt.${cursorTagId})`,
        );
      } else {
        ttQuery = ttQuery.gt('server_updated_at', ttCursor.serverUpdatedAt);
      }
    }

    const { data, error } = await ttQuery;
    if (error) throw new Error(`Failed pulling transaction_tags: ${error.message}`);
    const page = (data ?? []) as RemoteTransactionTagRow[];
    if (page.length === 0) break;

    for (const row of page) {
      bundle.transactionTags.push({
        transactionId: row.transaction_id,
        tagId: row.tag_id,
        deletedAt: row.deleted_at,
        updatedAt: row.updated_at,
      });
    }
    pulledCount += page.length;
    const last = page[page.length - 1];
    const nextStamp = {
      serverUpdatedAt: last.server_updated_at,
      id: `${last.transaction_id}:${last.tag_id}`,
    };
    const samePageLoop =
      ttCursor &&
      ttCursor.serverUpdatedAt === nextStamp.serverUpdatedAt &&
      ttCursor.id === nextStamp.id;
    ttCursor = nextStamp;
    if (page.length < KEYSET_PAGE_SIZE || samePageLoop) break;
  }
  if (ttCursor) {
    nextCursors.transaction_tags = ttCursor;
  }

  if (pulledCount > 0) {
    await repositories.sync.applyRemoteBundle(bundle);
  }

  return { pulledCount, nextCursors };
}

export async function runSyncCycle(userId: string): Promise<SyncRunResult> {
  if (inFlightSyncPromise) {
    return inFlightSyncPromise;
  }

  const execute = async (): Promise<SyncRunResult> => {
    const supabase = getSupabaseClient();
    if (!supabase) {
      return { status: 'skipped', pushedCount: 0, pulledCount: 0 };
    }

    const syncState = await repositories.sync.getSyncState();
    if (syncState.linkedUserId && syncState.linkedUserId !== userId) {
      const msg = 'Account mismatch guard prevented syncing across different accounts.';
      await repositories.sync.updateSyncState({
        syncStatus: 'needs_account_switch',
        lastError: msg,
      });
      return { status: 'error', pushedCount: 0, pulledCount: 0, error: msg };
    }

    const net = await Network.getNetworkStateAsync();
    if (!net.isConnected || net.isInternetReachable === false) {
      await repositories.sync.updateSyncState({
        syncStatus: 'offline',
      });
      return { status: 'offline', pushedCount: 0, pulledCount: 0 };
    }

    await repositories.sync.updateSyncState({
      syncStatus: 'syncing',
      lastError: null,
    });

    try {
      // Restart recovery & bounded resolved-conflict cleanup (never prunes open conflicts)
      await repositories.sync.resetStaleProcessingOutbox?.();
      await repositories.sync.pruneResolvedSyncConflicts?.(30);
      await syncPendingMediaForUser(userId, repositories.sync);
      const pushedCount = await pushOutboxForUser(userId);
      const refreshedState = await repositories.sync.getSyncState();
      const { pulledCount, nextCursors } = await pullRemoteForUser(
        userId,
        refreshedState,
      );

      const nowIso = new Date().toISOString();
      await repositories.sync.updateSyncState({
        cursors: nextCursors,
        lastSyncedAt: nowIso,
        migrationCompletedAt: syncState.migrationCompletedAt ?? nowIso,
        lastError: null,
        syncStatus: 'idle',
      });

      return { status: 'synced', pushedCount, pulledCount };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Sync failed.';
      await repositories.sync.updateSyncState({
        syncStatus: 'error',
        lastError: message,
      });
      return { status: 'error', pushedCount: 0, pulledCount: 0, error: message };
    }
  };

  inFlightSyncPromise = execute().finally(() => {
    inFlightSyncPromise = null;
  });

  return inFlightSyncPromise;
}

export async function waitForInFlightSync(): Promise<void> {
  if (!inFlightSyncPromise) return;
  try {
    await inFlightSyncPromise;
  } catch {
    // Non-fatal wait before teardown
  }
}

export function getOutboxEntityLabel(item: SyncOutboxRow): string {
  return `${item.entity_type}:${item.entity_id}`;
}
