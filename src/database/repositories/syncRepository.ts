import { DEFAULT_CURRENCY_CODE } from '@/constants/currencies';
import type { SqlDatabaseAdapter } from '@/database/driver';
import { seedDefaultSettings } from '@/database/migrations/001_initial';
import {
  seedDefaultCurrencies,
  seedDefaultPaymentMethods,
  seedV2DefaultCategoriesSafely,
} from '@/database/migrations/002_v2_redesign';
import { ensureDefaultCashAccountRow } from '@/database/migrations/006_v6_accounts';
import type {
  AccountRow,
  AppSettingsRow,
  BudgetRow,
  CategoryRow,
  EntitlementCacheRow,
  ISyncRepository,
  MediaSyncMapRow,
  PaymentMethodRow,
  SavingsPotOperationRow,
  SavingsPotRow,
  SyncConflictRow,
  SyncOutboxRow,
  SyncStateRow,
  TagRow,
  TransactionRow,
  TransactionTagRow,
  TransactionTaxRow,
  TransferRow,
} from '@/types/database';
import type {
  Account,
  AppSettings,
  Budget,
  Category,
  PaymentMethodRecord,
  SavingsPot,
  SavingsPotOperation,
  SyncConflictDirection,
  SyncConflictReasonCode,
  SyncConflictRecord,
  SyncConflictResolution,
  SyncEntityType,
  SyncOperationType,
  SyncStateSnapshot,
  Tag,
  TaxConflictSnapshot,
  Transaction,
  TransactionTaxSyncRecord,
  Transfer,
  UserEntitlement,
} from '@/types/models';
import {
  MAX_TAX_CUSTOM_NAME_KEY_LENGTH,
  MAX_TAX_CUSTOM_NAME_LENGTH,
  RESERVED_TAX_TYPE_KEYS,
  buildSyncConflictId,
  buildTaxCustomNameKey,
  computeConflictPayloadHash,
  normalizeTaxCustomName,
  sortTaxComponentsForSnapshot,
} from '@/utils/tax';
import { generateUUID } from '@/utils/uuid';

import {
  mapAccountRow,
  mapBudgetRow,
  mapCategoryRow,
  mapPaymentMethodRow,
  mapSavingsPotOperationRow,
  mapSavingsPotRow,
  mapSettingsRow,
  mapSyncConflictRow,
  mapTagRow,
  mapTransactionRow,
  mapTransactionTaxRow,
  mapTransferRow,
} from './mappers';
import { hasColumn, hasTable } from './schemaHelpers';
import { runInSerializedTransaction } from './writeLock';

export interface OutboxEnqueueInput {
  entityType: SyncEntityType;
  entityId: string;
  operation: SyncOperationType;
  payloadJson?: string | null;
  localUpdatedAt: string;
}

export interface RemoteSyncPullBundle {
  profile?: {
    profileName: string | null;
    profileBio: string | null;
    profileAvatarPath: string | null;
    gender: AppSettings['gender'];
    dateOfBirth: string | null;
    googleName: string | null;
    googleEmail: string | null;
    googleAvatarUrl: string | null;
    profileCompletedAt: string | null;
    updatedAt: string;
  } | null;
  settings?: {
    currencyCode: string;
    openingBalanceMinor: number;
    openingBalanceCurrencyCode: string;
    theme: AppSettings['theme'];
    dateFormat: AppSettings['dateFormat'];
    onboardingCompleted: boolean;
    currencyInitialized: boolean;
    showHomeBudgetShortcut: boolean;
    updatedAt: string;
  } | null;
  accounts?: (Account & { deletedAt: string | null })[];
  savingsPots?: (SavingsPot & { deletedAt: string | null })[];
  categories: (Category & { deletedAt: string | null })[];
  paymentMethods: (PaymentMethodRecord & { deletedAt: string | null })[];
  tags: (Tag & { deletedAt: string | null })[];
  transactions: (Omit<Transaction, 'tagIds'> & { deletedAt: string | null })[];
  transactionTaxes?: TransactionTaxSyncRecord[];
  transfers?: (Transfer & { deletedAt: string | null })[];
  savingsPotOperations?: (SavingsPotOperation & { deletedAt: string | null })[];
  transactionTags: {
    transactionId: string;
    tagId: string;
    deletedAt: string | null;
    updatedAt: string;
  }[];
  budgets: (Budget & { deletedAt: string | null })[];
}

function normalizeIncomingTaxRecord(
  raw: TransactionTaxSyncRecord,
): TransactionTaxSyncRecord | null {
  if (!raw.id || !raw.transactionId) return null;
  if (
    raw.taxType !== 'cgst' &&
    raw.taxType !== 'sgst' &&
    raw.taxType !== 'igst' &&
    raw.taxType !== 'other'
  ) {
    return null;
  }
  if (!Number.isSafeInteger(raw.amountMinor) || raw.amountMinor < 0) return null;
  const sortOrder =
    Number.isInteger(raw.sortOrder) && raw.sortOrder >= 0 ? raw.sortOrder : 0;

  // Always recompute canonical customName & customNameKey — never trust incoming keys.
  let customName: string | null = null;
  let customNameKey: string | null = null;
  if (raw.taxType === 'other') {
    const cleaned = normalizeTaxCustomName(raw.customName ?? '');
    if (!cleaned || cleaned.length > MAX_TAX_CUSTOM_NAME_LENGTH) return null;
    const key = buildTaxCustomNameKey(cleaned);
    if (key.length > MAX_TAX_CUSTOM_NAME_KEY_LENGTH || RESERVED_TAX_TYPE_KEYS.has(key)) {
      return null;
    }
    customName = cleaned;
    customNameKey = key;
  }

  return {
    id: raw.id,
    transactionId: raw.transactionId,
    taxType: raw.taxType,
    customName,
    customNameKey,
    amountMinor: raw.amountMinor,
    sortOrder,
    deletedAt: raw.deletedAt ?? null,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function mapTaxRowToSyncRecord(row: TransactionTaxRow): TransactionTaxSyncRecord {
  const mapped = mapTransactionTaxRow(row);
  return {
    ...mapped,
    deletedAt: row.deleted_at ?? null,
  };
}

async function buildLocalTaxConflictSnapshot(
  db: SqlDatabaseAdapter,
  transactionId: string,
  offendingEntityId: string,
): Promise<TaxConflictSnapshot> {
  const txRow = await db.getFirstAsync<TransactionRow>(
    'SELECT * FROM transactions WHERE id = ? LIMIT 1',
    transactionId,
  );
  const taxRows = (await hasTable(db, 'transaction_taxes'))
    ? await db.getAllAsync<TransactionTaxRow>(
        'SELECT * FROM transaction_taxes WHERE transaction_id = ? AND deleted_at IS NULL ORDER BY sort_order ASC, created_at ASC, id ASC',
        transactionId,
      )
    : [];

  return {
    schemaVersion: 1,
    offendingEntityId,
    transaction: txRow
      ? {
          id: txRow.id,
          type: txRow.type,
          amountMinor: txRow.amount_minor,
          currencyCode: (txRow.currency_code ?? DEFAULT_CURRENCY_CODE).trim().toUpperCase(),
          updatedAt: txRow.updated_at,
          deletedAt: txRow.deleted_at ?? null,
        }
      : null,
    taxComponents: sortTaxComponentsForSnapshot(taxRows.map(mapTaxRowToSyncRecord)),
  };
}

interface UpsertConflictInput {
  entityType: 'transaction_tax' | 'transaction';
  entityId: string;
  transactionId: string;
  direction: SyncConflictDirection;
  reasonCode: SyncConflictReasonCode;
  message: string;
  localPayload: TaxConflictSnapshot;
  remotePayload: TaxConflictSnapshot | null;
  timestamp?: string;
}

async function upsertSyncConflictRowInTx(
  db: SqlDatabaseAdapter,
  input: UpsertConflictInput,
): Promise<SyncConflictRecord | null> {
  if (!(await hasTable(db, 'sync_conflicts'))) {
    return null;
  }
  const now = input.timestamp ?? new Date().toISOString();
  const payloadHash = computeConflictPayloadHash(input.localPayload);
  const conflictId = buildSyncConflictId({
    direction: input.direction,
    entityType: input.entityType,
    entityId: input.entityId,
    reasonCode: input.reasonCode,
    payloadHash,
  });
  const localJson = JSON.stringify(input.localPayload);
  const remoteJson = input.remotePayload ? JSON.stringify(input.remotePayload) : null;

  // Partial unique index idx_sync_conflicts_open_unique deduplicates open conflicts
  // per (entity_type, entity_id, direction). Preserve the original rejected local_payload_json
  // and created_at until explicit user resolution.
  await db.runAsync(
    `INSERT INTO sync_conflicts (
      id, entity_type, entity_id, transaction_id, direction, reason_code,
      message, local_payload_json, remote_payload_json, payload_hash,
      status, resolution, attempt_count, created_at, updated_at, resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, 1, ?, ?, NULL)
    ON CONFLICT(entity_type, entity_id, direction) WHERE status = 'open'
    DO UPDATE SET
      reason_code = excluded.reason_code,
      message = excluded.message,
      remote_payload_json = COALESCE(excluded.remote_payload_json, sync_conflicts.remote_payload_json),
      attempt_count = sync_conflicts.attempt_count + 1,
      updated_at = excluded.updated_at`,
    conflictId,
    input.entityType,
    input.entityId,
    input.transactionId,
    input.direction,
    input.reasonCode,
    input.message.slice(0, 500),
    localJson,
    remoteJson,
    payloadHash,
    now,
    now,
  );

  const row = await db.getFirstAsync<SyncConflictRow>(
    `SELECT * FROM sync_conflicts
     WHERE entity_type = ? AND entity_id = ? AND direction = ? AND status = 'open'
     LIMIT 1`,
    input.entityType,
    input.entityId,
    input.direction,
  );
  return row ? mapSyncConflictRow(row) : null;
}

export async function enqueueOutboxChangeIfLinked(
  db: SqlDatabaseAdapter,
  input: OutboxEnqueueInput,
): Promise<void> {
  const syncRow = await db.getFirstAsync<Pick<SyncStateRow, 'linked_user_id'>>(
    'SELECT linked_user_id FROM sync_state WHERE id = 1 LIMIT 1',
  );
  const userId = syncRow?.linked_user_id;
  if (!userId) {
    return;
  }

  const now = new Date().toISOString();
  const outboxId = generateUUID();

  await db.runAsync(
    `INSERT INTO sync_outbox (
      id, workspace_user_id, entity_type, entity_id, operation,
      payload_json, local_updated_at, retry_count, next_retry_at, last_error, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, 'pending', ?)
    ON CONFLICT(COALESCE(workspace_user_id, ''), entity_type, entity_id)
    DO UPDATE SET
      operation = excluded.operation,
      payload_json = excluded.payload_json,
      local_updated_at = excluded.local_updated_at,
      retry_count = 0,
      next_retry_at = NULL,
      last_error = NULL,
      status = 'pending'`,
    outboxId,
    userId,
    input.entityType,
    input.entityId,
    input.operation,
    input.payloadJson ?? null,
    input.localUpdatedAt,
    now,
  );
}

export async function trackLocalMediaPendingUpload(
  db: SqlDatabaseAdapter,
  params: {
    localPath: string;
    entityType: 'profile' | 'category' | 'payment_method';
    entityId: string;
    userId?: string | null;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await db.runAsync(
    `INSERT INTO media_sync_map (
      local_path, entity_type, entity_id, remote_path, user_id, content_hash, sync_state, updated_at
    ) VALUES (?, ?, ?, NULL, ?, NULL, 'pending_upload', ?)
    ON CONFLICT(local_path) DO UPDATE SET
      entity_type = excluded.entity_type,
      entity_id = excluded.entity_id,
      user_id = COALESCE(excluded.user_id, media_sync_map.user_id),
      sync_state = 'pending_upload',
      updated_at = excluded.updated_at`,
    params.localPath,
    params.entityType,
    params.entityId,
    params.userId ?? null,
    now,
  );
}

export async function markLocalMediaPendingDelete(
  db: SqlDatabaseAdapter,
  localPath: string,
): Promise<void> {
  const now = new Date().toISOString();
  await db.runAsync(
    `UPDATE media_sync_map
     SET sync_state = 'pending_delete', updated_at = ?
     WHERE local_path = ?`,
    now,
    localPath,
  );
}

function parseCursors(raw: string | null | undefined): Record<string, { serverUpdatedAt: string; id: string }> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, { serverUpdatedAt: string; id: string }> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v && typeof v === 'object') {
        const rec = v as Record<string, unknown>;
        if (typeof rec.serverUpdatedAt === 'string' && typeof rec.id === 'string') {
          result[k] = { serverUpdatedAt: rec.serverUpdatedAt, id: rec.id };
        }
      }
    }
    return result;
  } catch {
    return {};
  }
}

function parseIsoTimestampMs(value: string | null | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function compareChronologicalDesc(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  const aMs = parseIsoTimestampMs(a);
  const bMs = parseIsoTimestampMs(b);
  if (aMs !== bMs) {
    return bMs - aMs;
  }
  const aStr = a ?? '';
  const bStr = b ?? '';
  if (aStr === bStr) return 0;
  return aStr < bStr ? 1 : -1;
}

function compareCodePointDesc(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? 1 : -1;
}

export class SQLiteSyncRepository implements ISyncRepository {
  constructor(private readonly getDb: () => Promise<SqlDatabaseAdapter>) {}

  async getSyncState(): Promise<SyncStateSnapshot> {
    const db = await this.getDb();
    let row = await db.getFirstAsync<SyncStateRow>('SELECT * FROM sync_state WHERE id = 1 LIMIT 1');
    if (!row) {
      await db.runAsync(
        `INSERT OR IGNORE INTO sync_state (
          id, linked_user_id, linked_user_email, migration_completed_at,
          last_synced_at, last_error, sync_status, cursors_json, anonymous_install_id
        ) VALUES (1, NULL, NULL, NULL, NULL, NULL, 'idle', '{}', ?)`,
        generateUUID(),
      );
      row = await db.getFirstAsync<SyncStateRow>('SELECT * FROM sync_state WHERE id = 1 LIMIT 1');
    }
    if (!row) {
      throw new Error('Failed to load sync state.');
    }

    let installId = row.anonymous_install_id?.trim() || '';
    if (!installId) {
      installId = generateUUID();
      await db.runAsync(
        'UPDATE sync_state SET anonymous_install_id = ? WHERE id = 1',
        installId,
      );
    }

    return {
      linkedUserId: row.linked_user_id ?? null,
      linkedUserEmail: row.linked_user_email ?? null,
      migrationCompletedAt: row.migration_completed_at ?? null,
      lastSyncedAt: row.last_synced_at ?? null,
      lastError: row.last_error ?? null,
      syncStatus: row.sync_status ?? 'idle',
      cursors: parseCursors(row.cursors_json),
      anonymousInstallId: installId,
    };
  }

  async updateSyncState(patch: Partial<SyncStateSnapshot>): Promise<SyncStateSnapshot> {
    const current = await this.getSyncState();
    const db = await this.getDb();
    const next: SyncStateSnapshot = {
      ...current,
      ...patch,
      cursors: patch.cursors !== undefined ? patch.cursors : current.cursors,
    };

    await db.runAsync(
      `UPDATE sync_state
       SET linked_user_id = ?,
           linked_user_email = ?,
           migration_completed_at = ?,
           last_synced_at = ?,
           last_error = ?,
           sync_status = ?,
           cursors_json = ?,
           anonymous_install_id = ?
       WHERE id = 1`,
      next.linkedUserId,
      next.linkedUserEmail,
      next.migrationCompletedAt,
      next.lastSyncedAt,
      next.lastError,
      next.syncStatus,
      JSON.stringify(next.cursors),
      next.anonymousInstallId,
    );
    return next;
  }

  async getPendingOutbox(userId: string, limit = 100): Promise<SyncOutboxRow[]> {
    const db = await this.getDb();
    const now = new Date().toISOString();
    return db.getAllAsync<SyncOutboxRow>(
      `SELECT o.*
       FROM sync_outbox o
       LEFT JOIN categories c
         ON o.entity_type = 'category' AND o.entity_id = c.id
       WHERE o.workspace_user_id = ?
         AND o.status IN ('pending', 'failed')
         AND (o.next_retry_at IS NULL OR o.next_retry_at <= ?)
       ORDER BY
         CASE o.entity_type
           WHEN 'profile' THEN 1
           WHEN 'settings' THEN 2
           WHEN 'account' THEN 3
           WHEN 'savings_pot' THEN 4
           WHEN 'category' THEN 5
           WHEN 'payment_method' THEN 6
           WHEN 'tag' THEN 7
           WHEN 'budget' THEN 8
           WHEN 'transaction' THEN 9
           WHEN 'transaction_tax' THEN 10
           WHEN 'transfer' THEN 11
           WHEN 'savings_pot_operation' THEN 12
           WHEN 'transaction_tag' THEN 13
           ELSE 99
         END ASC,
         CASE
           WHEN o.entity_type = 'category' AND c.parent_id IS NOT NULL THEN 1
           ELSE 0
         END ASC,
         o.created_at ASC,
         o.id ASC
       LIMIT ?`,
      userId,
      now,
      limit,
    );
  }

  async getPendingOutboxCount(userId?: string | null): Promise<number> {
    const db = await this.getDb();
    const row = userId
      ? await db.getFirstAsync<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM sync_outbox WHERE workspace_user_id = ?',
          userId,
        )
      : await db.getFirstAsync<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM sync_outbox');
    return row?.cnt ?? 0;
  }

  async markOutboxFailed(id: string, error: string, nextRetryAt: string): Promise<void> {
    const db = await this.getDb();
    await db.runAsync(
      `UPDATE sync_outbox
       SET status = 'failed',
           retry_count = retry_count + 1,
           next_retry_at = ?,
           last_error = ?
       WHERE id = ?`,
      nextRetryAt,
      error.slice(0, 500),
      id,
    );
  }

  async deferOutboxItems(ids: readonly string[], nextRetryAt: string): Promise<void> {
    if (ids.length === 0) return;
    const db = await this.getDb();
    const placeholders = ids.map(() => '?').join(', ');
    await db.runAsync(
      `UPDATE sync_outbox
       SET status = 'pending',
           next_retry_at = ?,
           last_error = NULL
       WHERE id IN (${placeholders})`,
      nextRetryAt,
      ...ids,
    );
  }

  async resetStaleProcessingOutbox(): Promise<void> {
    const db = await this.getDb();
    await db.runAsync(
      "UPDATE sync_outbox SET status = 'pending' WHERE status = 'processing'",
    );
  }

  async removeOutboxItems(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const db = await this.getDb();
    const placeholders = ids.map(() => '?').join(', ');
    await db.runAsync(`DELETE FROM sync_outbox WHERE id IN (${placeholders})`, ...ids);
  }

  async clearOutboxForOtherUser(activeUserId: string): Promise<void> {
    const db = await this.getDb();
    await db.runAsync(
      'DELETE FROM sync_outbox WHERE workspace_user_id IS NOT NULL AND workspace_user_id != ?',
      activeUserId,
    );
  }

  async enqueueFullWorkspaceForMigration(userId: string): Promise<void> {
    const db = await this.getDb();
    const now = new Date().toISOString();
    const hasPotsTable = await hasTable(db, 'savings_pots');
    const hasPotOpsTable = await hasTable(db, 'savings_pot_operations');
    const hasTaxesTable = await hasTable(db, 'transaction_taxes');
    const settingsRow = await db.getFirstAsync<AppSettingsRow>(
      'SELECT * FROM app_settings WHERE id = 1 LIMIT 1',
    );
    const accounts = await db.getAllAsync<AccountRow>('SELECT * FROM accounts');
    const savingsPots = hasPotsTable
      ? await db.getAllAsync<SavingsPotRow>('SELECT * FROM savings_pots')
      : [];
    const categories = await db.getAllAsync<CategoryRow>('SELECT * FROM categories');
    const pms = await db.getAllAsync<PaymentMethodRow>('SELECT * FROM payment_methods');
    const tags = await db.getAllAsync<TagRow>('SELECT * FROM tags');
    const transactions = await db.getAllAsync<TransactionRow>('SELECT * FROM transactions');
    const transactionTaxes = hasTaxesTable
      ? await db.getAllAsync<TransactionTaxRow>('SELECT * FROM transaction_taxes')
      : [];
    const transfers = await db.getAllAsync<TransferRow>('SELECT * FROM transfers');
    const savingsPotOperations = hasPotOpsTable
      ? await db.getAllAsync<SavingsPotOperationRow>('SELECT * FROM savings_pot_operations')
      : [];
    const txTags = await db.getAllAsync<TransactionTagRow>('SELECT * FROM transaction_tags');
    const budgets = await db.getAllAsync<BudgetRow>('SELECT * FROM budgets');

    await runInSerializedTransaction(db, async () => {
      const enqueue = async (
        entityType: SyncEntityType,
        entityId: string,
        operation: SyncOperationType,
        localUpdatedAt: string,
      ) => {
        await db.runAsync(
          `INSERT INTO sync_outbox (
            id, workspace_user_id, entity_type, entity_id, operation,
            payload_json, local_updated_at, retry_count, next_retry_at, last_error, status, created_at
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, 0, NULL, NULL, 'pending', ?)
          ON CONFLICT(COALESCE(workspace_user_id, ''), entity_type, entity_id)
          DO UPDATE SET
            operation = excluded.operation,
            local_updated_at = excluded.local_updated_at,
            status = 'pending',
            next_retry_at = NULL`,
          generateUUID(),
          userId,
          entityType,
          entityId,
          operation,
          localUpdatedAt,
          now,
        );
      };

      if (settingsRow) {
        await enqueue('profile', 'self', 'upsert', settingsRow.updated_at || now);
        await enqueue('settings', 'self', 'upsert', settingsRow.updated_at || now);
      }

      // Non-default accounts first, active default accounts next
      const orderedAccounts = [...accounts].sort((a, b) => {
        if (a.is_default !== b.is_default) {
          return (a.is_default ?? 0) - (b.is_default ?? 0);
        }
        return a.created_at.localeCompare(b.created_at);
      });
      for (const acc of orderedAccounts) {
        await enqueue(
          'account',
          acc.id,
          acc.deleted_at ? 'delete' : 'upsert',
          acc.deleted_at ?? acc.updated_at,
        );
      }

      for (const pot of savingsPots) {
        await enqueue(
          'savings_pot',
          pot.id,
          pot.deleted_at ? 'delete' : 'upsert',
          pot.deleted_at ?? pot.updated_at,
        );
      }

      // Root categories first, then child categories
      const orderedCats = [...categories].sort((a, b) => {
        if (!a.parent_id && b.parent_id) return -1;
        if (a.parent_id && !b.parent_id) return 1;
        return 0;
      });
      for (const c of orderedCats) {
        await enqueue('category', c.id, c.deleted_at ? 'delete' : 'upsert', c.deleted_at ?? c.updated_at);
      }
      for (const pm of pms) {
        await enqueue('payment_method', pm.id, pm.deleted_at ? 'delete' : 'upsert', pm.deleted_at ?? pm.updated_at);
      }
      for (const tag of tags) {
        await enqueue('tag', tag.id, tag.deleted_at ? 'delete' : 'upsert', tag.deleted_at ?? tag.updated_at);
      }
      for (const b of budgets) {
        await enqueue('budget', b.id, b.deleted_at ? 'delete' : 'upsert', b.deleted_at ?? b.updated_at);
      }
      for (const tx of transactions) {
        await enqueue('transaction', tx.id, tx.deleted_at ? 'delete' : 'upsert', tx.deleted_at ?? tx.updated_at);
      }
      for (const tax of transactionTaxes) {
        await enqueue(
          'transaction_tax',
          tax.id,
          tax.deleted_at ? 'delete' : 'upsert',
          tax.deleted_at ?? tax.updated_at,
        );
      }
      for (const tr of transfers) {
        await enqueue('transfer', tr.id, tr.deleted_at ? 'delete' : 'upsert', tr.deleted_at ?? tr.updated_at);
      }
      for (const op of savingsPotOperations) {
        await enqueue(
          'savings_pot_operation',
          op.id,
          op.deleted_at ? 'delete' : 'upsert',
          op.deleted_at ?? op.updated_at,
        );
      }
      for (const tt of txTags) {
        await enqueue(
          'transaction_tag',
          `${tt.transaction_id}:${tt.tag_id}`,
          tt.deleted_at ? 'delete' : 'upsert',
          tt.deleted_at ?? tt.updated_at ?? now,
        );
      }
    });
  }

  async getSnapshotForOutbox(items: readonly SyncOutboxRow[]): Promise<{
    settings: AppSettings | null;
    accountsById: Map<string, Account & { deletedAt: string | null }>;
    savingsPotsById: Map<string, SavingsPot & { deletedAt: string | null }>;
    categoriesById: Map<string, Category & { deletedAt: string | null }>;
    paymentMethodsById: Map<string, PaymentMethodRecord & { deletedAt: string | null }>;
    tagsById: Map<string, Tag & { deletedAt: string | null }>;
    transactionsById: Map<string, Omit<Transaction, 'tagIds'> & { deletedAt: string | null }>;
    transactionTaxesById: Map<string, TransactionTaxSyncRecord>;
    transfersById: Map<string, Transfer & { deletedAt: string | null }>;
    savingsPotOperationsById: Map<string, SavingsPotOperation & { deletedAt: string | null }>;
    txTagsByKey: Map<string, { transactionId: string; tagId: string; deletedAt: string | null; updatedAt: string }>;
    budgetsById: Map<string, Budget & { deletedAt: string | null }>;
  }> {
    const db = await this.getDb();
    const settingsRow = await db.getFirstAsync<AppSettingsRow>(
      'SELECT * FROM app_settings WHERE id = 1 LIMIT 1',
    );
    const settings = settingsRow ? mapSettingsRow(settingsRow) : null;
    const fallbackCurrency = settings?.currencyCode ?? 'USD';

    const accountsById = new Map<string, Account & { deletedAt: string | null }>();
    const savingsPotsById = new Map<string, SavingsPot & { deletedAt: string | null }>();
    const categoriesById = new Map<string, Category & { deletedAt: string | null }>();
    const paymentMethodsById = new Map<string, PaymentMethodRecord & { deletedAt: string | null }>();
    const tagsById = new Map<string, Tag & { deletedAt: string | null }>();
    const transactionsById = new Map<string, Omit<Transaction, 'tagIds'> & { deletedAt: string | null }>();
    const transactionTaxesById = new Map<string, TransactionTaxSyncRecord>();
    const transfersById = new Map<string, Transfer & { deletedAt: string | null }>();
    const savingsPotOperationsById = new Map<
      string,
      SavingsPotOperation & { deletedAt: string | null }
    >();
    const txTagsByKey = new Map<
      string,
      { transactionId: string; tagId: string; deletedAt: string | null; updatedAt: string }
    >();
    const budgetsById = new Map<string, Budget & { deletedAt: string | null }>();

    const accountIds = items.filter((i) => i.entity_type === 'account').map((i) => i.entity_id);
    if (accountIds.length > 0) {
      const ph = accountIds.map(() => '?').join(', ');
      const rows = await db.getAllAsync<AccountRow>(`SELECT * FROM accounts WHERE id IN (${ph})`, ...accountIds);
      for (const r of rows) {
        accountsById.set(r.id, { ...mapAccountRow(r), deletedAt: r.deleted_at ?? null });
      }
    }

    const catIds = items.filter((i) => i.entity_type === 'category').map((i) => i.entity_id);
    if (catIds.length > 0) {
      const ph = catIds.map(() => '?').join(', ');
      const rows = await db.getAllAsync<CategoryRow>(`SELECT * FROM categories WHERE id IN (${ph})`, ...catIds);
      for (const r of rows) {
        categoriesById.set(r.id, { ...mapCategoryRow(r), deletedAt: r.deleted_at ?? null });
      }
    }

    const pmIds = items.filter((i) => i.entity_type === 'payment_method').map((i) => i.entity_id);
    if (pmIds.length > 0) {
      const ph = pmIds.map(() => '?').join(', ');
      const rows = await db.getAllAsync<PaymentMethodRow>(`SELECT * FROM payment_methods WHERE id IN (${ph})`, ...pmIds);
      for (const r of rows) {
        paymentMethodsById.set(r.id, { ...mapPaymentMethodRow(r), deletedAt: r.deleted_at ?? null });
      }
    }

    const tagIds = items.filter((i) => i.entity_type === 'tag').map((i) => i.entity_id);
    if (tagIds.length > 0) {
      const ph = tagIds.map(() => '?').join(', ');
      const rows = await db.getAllAsync<TagRow>(`SELECT * FROM tags WHERE id IN (${ph})`, ...tagIds);
      for (const r of rows) {
        tagsById.set(r.id, { ...mapTagRow(r), deletedAt: r.deleted_at ?? null });
      }
    }

    const txIds = items.filter((i) => i.entity_type === 'transaction').map((i) => i.entity_id);
    if (txIds.length > 0) {
      const ph = txIds.map(() => '?').join(', ');
      const rows = await db.getAllAsync<TransactionRow>(`SELECT * FROM transactions WHERE id IN (${ph})`, ...txIds);
      for (const r of rows) {
        const mapped = mapTransactionRow(r, fallbackCurrency, []);
        transactionsById.set(r.id, { ...mapped, deletedAt: r.deleted_at ?? null });
      }
    }

    const taxIds = items.filter((i) => i.entity_type === 'transaction_tax').map((i) => i.entity_id);
    if (taxIds.length > 0 && (await hasTable(db, 'transaction_taxes'))) {
      const ph = taxIds.map(() => '?').join(', ');
      const rows = await db.getAllAsync<TransactionTaxRow>(
        `SELECT * FROM transaction_taxes WHERE id IN (${ph})`,
        ...taxIds,
      );
      for (const r of rows) {
        const mapped = mapTaxRowToSyncRecord(r);
        // Recompute canonical custom name/key before outbound sync serialization
        if (mapped.taxType === 'other' && mapped.customName) {
          mapped.customName = normalizeTaxCustomName(mapped.customName);
          mapped.customNameKey = buildTaxCustomNameKey(mapped.customName);
        }
        transactionTaxesById.set(r.id, mapped);
      }
    }

    const transferIds = items.filter((i) => i.entity_type === 'transfer').map((i) => i.entity_id);
    if (transferIds.length > 0) {
      const ph = transferIds.map(() => '?').join(', ');
      const rows = await db.getAllAsync<TransferRow>(`SELECT * FROM transfers WHERE id IN (${ph})`, ...transferIds);
      for (const r of rows) {
        transfersById.set(r.id, { ...mapTransferRow(r), deletedAt: r.deleted_at ?? null });
      }
    }

    const potIds = items.filter((i) => i.entity_type === 'savings_pot').map((i) => i.entity_id);
    if (potIds.length > 0 && (await hasTable(db, 'savings_pots'))) {
      const ph = potIds.map(() => '?').join(', ');
      const rows = await db.getAllAsync<SavingsPotRow>(
        `SELECT * FROM savings_pots WHERE id IN (${ph})`,
        ...potIds,
      );
      for (const r of rows) {
        savingsPotsById.set(r.id, { ...mapSavingsPotRow(r), deletedAt: r.deleted_at ?? null });
      }
    }

    const potOpIds = items
      .filter((i) => i.entity_type === 'savings_pot_operation')
      .map((i) => i.entity_id);
    if (potOpIds.length > 0 && (await hasTable(db, 'savings_pot_operations'))) {
      const ph = potOpIds.map(() => '?').join(', ');
      const rows = await db.getAllAsync<SavingsPotOperationRow>(
        `SELECT * FROM savings_pot_operations WHERE id IN (${ph})`,
        ...potOpIds,
      );
      for (const r of rows) {
        savingsPotOperationsById.set(r.id, {
          ...mapSavingsPotOperationRow(r),
          deletedAt: r.deleted_at ?? null,
        });
      }
    }

    const budgetIds = items.filter((i) => i.entity_type === 'budget').map((i) => i.entity_id);
    if (budgetIds.length > 0) {
      const ph = budgetIds.map(() => '?').join(', ');
      const rows = await db.getAllAsync<BudgetRow>(`SELECT * FROM budgets WHERE id IN (${ph})`, ...budgetIds);
      for (const r of rows) {
        budgetsById.set(r.id, { ...mapBudgetRow(r, fallbackCurrency), deletedAt: r.deleted_at ?? null });
      }
    }

    for (const item of items) {
      if (item.entity_type !== 'transaction_tag') continue;
      const [transactionId, tagId] = item.entity_id.split(':');
      if (!transactionId || !tagId) continue;
      const row = await db.getFirstAsync<TransactionTagRow>(
        'SELECT * FROM transaction_tags WHERE transaction_id = ? AND tag_id = ? LIMIT 1',
        transactionId,
        tagId,
      );
      if (row) {
        txTagsByKey.set(item.entity_id, {
          transactionId: row.transaction_id,
          tagId: row.tag_id,
          deletedAt: row.deleted_at ?? null,
          updatedAt: row.updated_at ?? item.local_updated_at,
        });
      }
    }

    return {
      settings,
      accountsById,
      savingsPotsById,
      categoriesById,
      paymentMethodsById,
      tagsById,
      transactionsById,
      transactionTaxesById,
      transfersById,
      savingsPotOperationsById,
      txTagsByKey,
      budgetsById,
    };
  }

  async getPendingTombstonedPotSpendOpsForTransactions(
    userId: string,
    transactionIds: readonly string[],
  ): Promise<(SavingsPotOperation & { deletedAt: string | null })[]> {
    if (transactionIds.length === 0) return [];
    const db = await this.getDb();
    if (
      !(await hasTable(db, 'savings_pot_operations')) ||
      !(await hasColumn(db, 'savings_pot_operations', 'transaction_id'))
    ) {
      return [];
    }
    const ph = transactionIds.map(() => '?').join(', ');
    const rows = await db.getAllAsync<SavingsPotOperationRow>(
      `SELECT spo.*
       FROM savings_pot_operations spo
       INNER JOIN sync_outbox ob
         ON ob.entity_type = 'savings_pot_operation'
        AND ob.entity_id = spo.id
       WHERE ob.workspace_user_id = ?
         AND ob.status IN ('pending', 'failed')
         AND spo.operation_type = 'expense_spend'
         AND spo.deleted_at IS NOT NULL
         AND spo.transaction_id IN (${ph})`,
      userId,
      ...transactionIds,
    );
    return rows.map((r) => ({
      ...mapSavingsPotOperationRow(r),
      deletedAt: r.deleted_at ?? null,
    }));
  }

  async getPendingTombstonedTaxesForTransactions(
    userId: string,
    transactionIds: readonly string[],
  ): Promise<TransactionTaxSyncRecord[]> {
    if (transactionIds.length === 0) return [];
    const db = await this.getDb();
    if (!(await hasTable(db, 'transaction_taxes'))) {
      return [];
    }
    const ph = transactionIds.map(() => '?').join(', ');
    const rows = await db.getAllAsync<TransactionTaxRow>(
      `SELECT tt.*
       FROM transaction_taxes tt
       INNER JOIN sync_outbox ob
         ON ob.entity_type = 'transaction_tax'
        AND ob.entity_id = tt.id
       WHERE ob.workspace_user_id = ?
         AND ob.status IN ('pending', 'failed')
         AND tt.deleted_at IS NOT NULL
         AND tt.transaction_id IN (${ph})`,
      userId,
      ...transactionIds,
    );
    return rows.map(mapTaxRowToSyncRecord);
  }

  async getAllTaxRecordsForTransactions(
    transactionIds: readonly string[],
  ): Promise<TransactionTaxSyncRecord[]> {
    if (transactionIds.length === 0) return [];
    const db = await this.getDb();
    if (!(await hasTable(db, 'transaction_taxes'))) {
      return [];
    }
    const ph = transactionIds.map(() => '?').join(', ');
    const rows = await db.getAllAsync<TransactionTaxRow>(
      `SELECT *
       FROM transaction_taxes
       WHERE transaction_id IN (${ph})
       ORDER BY transaction_id ASC, sort_order ASC, id ASC`,
      ...transactionIds,
    );
    return rows.map((r) => {
      const mapped = mapTaxRowToSyncRecord(r);
      if (mapped.taxType === 'other' && mapped.customName) {
        mapped.customName = normalizeTaxCustomName(mapped.customName);
        mapped.customNameKey = buildTaxCustomNameKey(mapped.customName);
      }
      return mapped;
    });
  }

  async getPendingTaxOutboxForTransactions(
    userId: string,
    transactionIds: readonly string[],
  ): Promise<{ outboxItems: SyncOutboxRow[]; taxes: TransactionTaxSyncRecord[] }> {
    if (transactionIds.length === 0) return { outboxItems: [], taxes: [] };
    const db = await this.getDb();
    if (!(await hasTable(db, 'transaction_taxes'))) {
      return { outboxItems: [], taxes: [] };
    }
    const ph = transactionIds.map(() => '?').join(', ');
    const outboxItems = await db.getAllAsync<SyncOutboxRow>(
      `SELECT ob.*
       FROM sync_outbox ob
       INNER JOIN transaction_taxes tt
         ON tt.id = ob.entity_id
       WHERE ob.workspace_user_id = ?
         AND ob.entity_type = 'transaction_tax'
         AND ob.status IN ('pending', 'failed')
         AND tt.transaction_id IN (${ph})
       ORDER BY ob.created_at ASC, ob.id ASC`,
      userId,
      ...transactionIds,
    );
    if (outboxItems.length === 0) {
      return { outboxItems: [], taxes: [] };
    }
    const taxRows = await db.getAllAsync<TransactionTaxRow>(
      `SELECT tt.*
       FROM transaction_taxes tt
       INNER JOIN sync_outbox ob
         ON ob.entity_type = 'transaction_tax'
        AND ob.entity_id = tt.id
       WHERE ob.workspace_user_id = ?
         AND ob.status IN ('pending', 'failed')
         AND tt.transaction_id IN (${ph})
       ORDER BY tt.transaction_id ASC, tt.sort_order ASC, tt.id ASC`,
      userId,
      ...transactionIds,
    );
    const taxes = taxRows.map((r) => {
      const mapped = mapTaxRowToSyncRecord(r);
      if (mapped.taxType === 'other' && mapped.customName) {
        mapped.customName = normalizeTaxCustomName(mapped.customName);
        mapped.customNameKey = buildTaxCustomNameKey(mapped.customName);
      }
      return mapped;
    });
    return { outboxItems, taxes };
  }

  private async ensureRemoteActiveTaxBaselineTable(db: SqlDatabaseAdapter): Promise<void> {
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS transaction_tax_remote_active (
        transaction_id TEXT NOT NULL,
        tax_id TEXT NOT NULL,
        PRIMARY KEY (transaction_id, tax_id)
      );
    `);
  }

  async getRemoteActiveTaxIds(
    transactionIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (transactionIds.length === 0) return result;
    const db = await this.getDb();
    await this.ensureRemoteActiveTaxBaselineTable(db);
    const ph = transactionIds.map(() => '?').join(', ');
    const rows = await db.getAllAsync<{ transaction_id: string; tax_id: string }>(
      `SELECT transaction_id, tax_id
       FROM transaction_tax_remote_active
       WHERE transaction_id IN (${ph})
       ORDER BY transaction_id ASC, tax_id ASC`,
      ...transactionIds,
    );
    for (const row of rows) {
      const list = result.get(row.transaction_id) ?? [];
      list.push(row.tax_id);
      result.set(row.transaction_id, list);
    }
    return result;
  }

  async replaceRemoteActiveTaxIds(
    transactionId: string,
    activeIds: readonly string[],
  ): Promise<void> {
    const db = await this.getDb();
    await this.ensureRemoteActiveTaxBaselineTable(db);
    const deduped = Array.from(new Set(activeIds.filter((id) => id.trim().length > 0))).sort();
    await runInSerializedTransaction(db, async () => {
      await db.runAsync(
        'DELETE FROM transaction_tax_remote_active WHERE transaction_id = ?',
        transactionId,
      );
      for (const taxId of deduped) {
        await db.runAsync(
          `INSERT OR REPLACE INTO transaction_tax_remote_active (transaction_id, tax_id)
           VALUES (?, ?)`,
          transactionId,
          taxId,
        );
      }
    });
  }

  async upsertRemoteActiveTaxId(
    transactionId: string,
    taxId: string,
    isActive: boolean,
  ): Promise<void> {
    const db = await this.getDb();
    await this.ensureRemoteActiveTaxBaselineTable(db);
    if (isActive) {
      await db.runAsync(
        `INSERT OR REPLACE INTO transaction_tax_remote_active (transaction_id, tax_id)
         VALUES (?, ?)`,
        transactionId,
        taxId,
      );
    } else {
      await db.runAsync(
        `DELETE FROM transaction_tax_remote_active
         WHERE transaction_id = ? AND tax_id = ?`,
        transactionId,
        taxId,
      );
    }
  }

  async getOpenSyncConflicts(): Promise<SyncConflictRecord[]> {
    const db = await this.getDb();
    if (!(await hasTable(db, 'sync_conflicts'))) return [];
    const rows = await db.getAllAsync<SyncConflictRow>(
      `SELECT * FROM sync_conflicts
       WHERE status = 'open'
       ORDER BY created_at DESC, id ASC`,
    );
    return rows
      .map(mapSyncConflictRow)
      .filter((record): record is SyncConflictRecord => record !== null);
  }

  async getOpenSyncConflictsForTransaction(transactionId: string): Promise<SyncConflictRecord[]> {
    const db = await this.getDb();
    if (!(await hasTable(db, 'sync_conflicts'))) return [];
    const rows = await db.getAllAsync<SyncConflictRow>(
      `SELECT * FROM sync_conflicts
       WHERE transaction_id = ? AND status = 'open'
       ORDER BY created_at DESC, id ASC`,
      transactionId,
    );
    return rows
      .map(mapSyncConflictRow)
      .filter((record): record is SyncConflictRecord => record !== null);
  }

  async recordSyncConflict(input: UpsertConflictInput): Promise<SyncConflictRecord | null> {
    const db = await this.getDb();
    let result: SyncConflictRecord | null = null;
    await runInSerializedTransaction(db, async () => {
      result = await upsertSyncConflictRowInTx(db, input);
    });
    return result;
  }

  async applyPushTaxRejectionAtomic(params: {
    outboxIds: readonly string[];
    conflict: UpsertConflictInput;
    authoritativeRemoteTransaction?: (Omit<Transaction, 'tagIds'> & { deletedAt: string | null }) | null;
    authoritativeRemoteTaxes?: TransactionTaxSyncRecord[];
  }): Promise<SyncConflictRecord | null> {
    const db = await this.getDb();
    let recorded: SyncConflictRecord | null = null;

    await runInSerializedTransaction(db, async () => {
      recorded = await upsertSyncConflictRowInTx(db, params.conflict);

      const hasTaxesTable = await hasTable(db, 'transaction_taxes');
      if (hasTaxesTable && params.authoritativeRemoteTaxes) {
        for (const rawTax of params.authoritativeRemoteTaxes) {
          if (rawTax.deletedAt === null) continue;
          const normalized = normalizeIncomingTaxRecord(rawTax);
          if (!normalized) continue;
          await db.runAsync(
            `UPDATE transaction_taxes SET deleted_at = ?, updated_at = ? WHERE id = ?`,
            normalized.deletedAt,
            normalized.updatedAt,
            normalized.id,
          );
        }
      }

      if (params.authoritativeRemoteTransaction) {
        const tx = params.authoritativeRemoteTransaction;
        const existing = await db.getFirstAsync<Pick<TransactionRow, 'id'>>(
          'SELECT id FROM transactions WHERE id = ? LIMIT 1',
          tx.id,
        );
        if (existing) {
          await db.runAsync(
            `UPDATE transactions
             SET type = ?, amount_minor = ?, currency_code = ?, deleted_at = ?, updated_at = ?
             WHERE id = ?`,
            tx.type,
            tx.amountMinor,
            tx.currencyCode,
            tx.deletedAt,
            tx.updatedAt,
            tx.id,
          );
        }
      }

      if (params.outboxIds.length > 0) {
        const ph = params.outboxIds.map(() => '?').join(', ');
        await db.runAsync(`DELETE FROM sync_outbox WHERE id IN (${ph})`, ...params.outboxIds);
      }
    });

    return recorded;
  }

  async resolveSyncConflict(params: {
    conflictId: string;
    resolution: SyncConflictResolution;
    updatedAt?: string;
  }): Promise<SyncConflictRecord> {
    const db = await this.getDb();
    let resolvedRecord: SyncConflictRecord | null = null;

    await runInSerializedTransaction(db, async () => {
      if (!(await hasTable(db, 'sync_conflicts'))) {
        throw new Error('Conflict storage is unavailable.');
      }
      const row = await db.getFirstAsync<SyncConflictRow>(
        'SELECT * FROM sync_conflicts WHERE id = ? LIMIT 1',
        params.conflictId,
      );
      if (!row) {
        throw new Error('Sync conflict record not found.');
      }
      if (row.status === 'resolved') {
        throw new Error('This conflict has already been resolved.');
      }

      const conflict = mapSyncConflictRow(row);
      if (!conflict) {
        throw new Error('Sync conflict payload is unreadable and cannot be resolved automatically.');
      }
      const now = params.updatedAt ?? new Date().toISOString();
      const hasTaxesTable = await hasTable(db, 'transaction_taxes');

      if (params.resolution === 'kept_remote') {
        if (!conflict.remotePayload) {
          throw new Error('No synced remote snapshot is available to keep.');
        }
        const remote = conflict.remotePayload;
        const normalizedRemoteTaxes: TransactionTaxSyncRecord[] = [];
        const seenRemoteStd = new Set<string>();
        const seenRemoteCustom = new Set<string>();
        let remoteActiveSum = 0;

        for (const rawTax of remote.taxComponents) {
          const norm = normalizeIncomingTaxRecord(rawTax);
          if (!norm) {
            throw new Error('Synced remote tax snapshot contains an invalid component.');
          }
          if (norm.transactionId !== conflict.transactionId) {
            throw new Error('Synced remote tax snapshot references a different transaction.');
          }
          if (norm.deletedAt === null) {
            if (norm.taxType === 'other' && norm.customNameKey) {
              if (seenRemoteCustom.has(norm.customNameKey)) {
                throw new Error(
                  `Synced remote tax snapshot contains duplicate custom tax "${norm.customName}".`,
                );
              }
              seenRemoteCustom.add(norm.customNameKey);
            } else {
              if (seenRemoteStd.has(norm.taxType)) {
                throw new Error(
                  `Synced remote tax snapshot contains duplicate ${norm.taxType.toUpperCase()} component.`,
                );
              }
              seenRemoteStd.add(norm.taxType);
            }
            remoteActiveSum += norm.amountMinor;
          }
          normalizedRemoteTaxes.push(norm);
        }

        const remoteHasActiveTaxes = seenRemoteStd.size > 0 || seenRemoteCustom.size > 0;
        let existingTxRow: Pick<TransactionRow, 'id' | 'type' | 'amount_minor' | 'deleted_at'> | null =
          null;
        if (remote.transaction) {
          if (remote.transaction.id !== conflict.transactionId) {
            throw new Error('Synced remote transaction snapshot does not match this conflict.');
          }
          existingTxRow = await db.getFirstAsync<
            Pick<TransactionRow, 'id' | 'type' | 'amount_minor' | 'deleted_at'>
          >(
            'SELECT id, type, amount_minor, deleted_at FROM transactions WHERE id = ? LIMIT 1',
            remote.transaction.id,
          );
          if (!existingTxRow) {
            throw new Error('Parent transaction no longer exists locally.');
          }
          if (remoteHasActiveTaxes) {
            if (remote.transaction.deletedAt !== null) {
              throw new Error(
                'Synced remote snapshot has active taxes on a deleted transaction.',
              );
            }
            if (remote.transaction.type !== 'income' && remote.transaction.type !== 'expense') {
              throw new Error(
                'Synced remote snapshot has active taxes on an unsupported transaction type.',
              );
            }
            if (remoteActiveSum > remote.transaction.amountMinor) {
              throw new Error(
                'Synced remote tax breakdown exceeds the remote transaction total.',
              );
            }
          }
        } else if (remoteHasActiveTaxes) {
          existingTxRow = await db.getFirstAsync<
            Pick<TransactionRow, 'id' | 'type' | 'amount_minor' | 'deleted_at'>
          >(
            'SELECT id, type, amount_minor, deleted_at FROM transactions WHERE id = ? LIMIT 1',
            conflict.transactionId,
          );
          if (!existingTxRow || existingTxRow.deleted_at !== null) {
            throw new Error('Parent transaction is missing or deleted locally.');
          }
          if (existingTxRow.type !== 'income' && existingTxRow.type !== 'expense') {
            throw new Error(
              'Tax breakdown is only supported for income and expense transactions.',
            );
          }
          if (remoteActiveSum > existingTxRow.amount_minor) {
            throw new Error(
              'Synced remote tax breakdown exceeds the current transaction total.',
            );
          }
        }

        if (hasTaxesTable) {
          const localActiveRows = await db.getAllAsync<TransactionTaxRow>(
            'SELECT * FROM transaction_taxes WHERE transaction_id = ? AND deleted_at IS NULL',
            conflict.transactionId,
          );
          const remoteActiveById = new Map<string, TransactionTaxSyncRecord>();
          for (const rt of normalizedRemoteTaxes) {
            if (rt.deletedAt === null) remoteActiveById.set(rt.id, rt);
          }

          // Phase 1: staged release — soft-delete local active rows not kept active in remote
          // OR whose unique slot (tax_type / custom_name_key) changed (handles 2-way and N-way
          // slot swaps safely without ID churn). Lower retained same-slot rows whose amount shrunk
          // so Phase 2 parent updates never trip trg_tx_guard_active_taxes.
          for (const lr of localActiveRows) {
            const rt = remoteActiveById.get(lr.id);
            const slotChanged =
              rt !== undefined &&
              (rt.taxType !== lr.tax_type ||
                (rt.customNameKey ?? null) !== (lr.custom_name_key ?? null));
            if (!rt || slotChanged) {
              await db.runAsync(
                `UPDATE transaction_taxes SET deleted_at = ?, updated_at = ? WHERE id = ?`,
                now,
                now,
                lr.id,
              );
            } else if (rt.amountMinor < lr.amount_minor) {
              await db.runAsync(
                `UPDATE transaction_taxes SET amount_minor = ?, updated_at = ? WHERE id = ?`,
                rt.amountMinor,
                rt.updatedAt,
                lr.id,
              );
            }
          }
        }

        // Phase 2: apply remote transaction snapshot if present
        if (remote.transaction) {
          await db.runAsync(
            `UPDATE transactions
             SET type = ?, amount_minor = ?, currency_code = ?, deleted_at = ?, updated_at = ?
             WHERE id = ?`,
            remote.transaction.type,
            remote.transaction.amountMinor,
            remote.transaction.currencyCode,
            remote.transaction.deletedAt,
            remote.transaction.updatedAt,
            remote.transaction.id,
          );
        }

        // Phase 3: upsert all remote tax components (recomputed keys, original IDs & created_at preserved)
        if (hasTaxesTable) {
          for (const rt of normalizedRemoteTaxes) {
            await db.runAsync(
              `INSERT INTO transaction_taxes (
                id, transaction_id, tax_type, custom_name, custom_name_key,
                amount_minor, sort_order, deleted_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                tax_type = excluded.tax_type,
                custom_name = excluded.custom_name,
                custom_name_key = excluded.custom_name_key,
                amount_minor = excluded.amount_minor,
                sort_order = excluded.sort_order,
                deleted_at = excluded.deleted_at,
                updated_at = excluded.updated_at`,
              rt.id,
              rt.transactionId,
              rt.taxType,
              rt.customName,
              rt.customNameKey,
              rt.amountMinor,
              rt.sortOrder,
              rt.deletedAt,
              rt.createdAt,
              rt.updatedAt,
            );
          }
        }
      } else if (params.resolution === 'replaced_remote') {
        if (!hasTaxesTable) {
          throw new Error('Tax storage is unavailable.');
        }
        const parentTx = await db.getFirstAsync<TransactionRow>(
          'SELECT * FROM transactions WHERE id = ? LIMIT 1',
          conflict.transactionId,
        );
        if (!parentTx || parentTx.deleted_at !== null) {
          throw new Error('Cannot apply saved tax breakdown because the transaction was deleted.');
        }
        if (parentTx.type !== 'income' && parentTx.type !== 'expense') {
          throw new Error('Tax breakdown is only supported for income and expense transactions.');
        }

        const localActiveDesired: TransactionTaxSyncRecord[] = [];
        const seenStd = new Set<string>();
        const seenCustom = new Set<string>();
        let desiredSum = 0;

        for (const rawTax of conflict.localPayload.taxComponents) {
          if (rawTax.deletedAt !== null) continue;
          const norm = normalizeIncomingTaxRecord(rawTax);
          if (!norm) {
            throw new Error('Saved local tax breakdown contains an invalid component.');
          }
          if (norm.taxType === 'other' && norm.customNameKey) {
            if (seenCustom.has(norm.customNameKey)) {
              throw new Error(`Duplicate custom tax name "${norm.customName}".`);
            }
            seenCustom.add(norm.customNameKey);
          } else {
            if (seenStd.has(norm.taxType)) {
              throw new Error(`Duplicate ${norm.taxType.toUpperCase()} tax component.`);
            }
            seenStd.add(norm.taxType);
          }
          desiredSum += norm.amountMinor;
          localActiveDesired.push(norm);
        }

        if (desiredSum > parentTx.amount_minor) {
          throw new Error(
            'Saved tax breakdown exceeds the current transaction total. Edit the transaction to adjust.',
          );
        }

        const currentActiveRows = await db.getAllAsync<TransactionTaxRow>(
          'SELECT * FROM transaction_taxes WHERE transaction_id = ? AND deleted_at IS NULL',
          conflict.transactionId,
        );
        const desiredIds = new Set(localActiveDesired.map((t) => t.id));

        // Phase 1: tombstone rows not in desired active set (or swapped type/name slot)
        for (const cur of currentActiveRows) {
          const match = localActiveDesired.find((d) => d.id === cur.id);
          const slotChanged =
            match &&
            (match.taxType !== cur.tax_type ||
              (match.customNameKey ?? null) !== (cur.custom_name_key ?? null));
          if (!desiredIds.has(cur.id) || slotChanged) {
            await db.runAsync(
              'UPDATE transaction_taxes SET deleted_at = ?, updated_at = ? WHERE id = ?',
              now,
              now,
              cur.id,
            );
            await enqueueOutboxChangeIfLinked(db, {
              entityType: 'transaction_tax',
              entityId: cur.id,
              operation: 'delete',
              localUpdatedAt: now,
            });
          }
        }

        // Phase 2: lower any retained rows whose amounts decreased
        for (const d of localActiveDesired) {
          const cur = currentActiveRows.find((r) => r.id === d.id);
          if (cur && d.amountMinor < cur.amount_minor) {
            await db.runAsync(
              'UPDATE transaction_taxes SET amount_minor = ?, updated_at = ? WHERE id = ?',
              d.amountMinor,
              now,
              d.id,
            );
          }
        }

        // Phase 3: upsert all desired active rows with fresh timestamp & enqueue outbox
        for (const d of localActiveDesired) {
          await db.runAsync(
            `INSERT INTO transaction_taxes (
              id, transaction_id, tax_type, custom_name, custom_name_key,
              amount_minor, sort_order, deleted_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              tax_type = excluded.tax_type,
              custom_name = excluded.custom_name,
              custom_name_key = excluded.custom_name_key,
              amount_minor = excluded.amount_minor,
              sort_order = excluded.sort_order,
              deleted_at = NULL,
              updated_at = excluded.updated_at`,
            d.id,
            conflict.transactionId,
            d.taxType,
            d.customName,
            d.customNameKey,
            d.amountMinor,
            d.sortOrder,
            d.createdAt || now,
            now,
          );
          await enqueueOutboxChangeIfLinked(db, {
            entityType: 'transaction_tax',
            entityId: d.id,
            operation: 'upsert',
            localUpdatedAt: now,
          });
        }
      }

      await db.runAsync(
        `UPDATE sync_conflicts
         SET status = 'resolved',
             resolution = ?,
             resolved_at = ?,
             updated_at = ?
         WHERE id = ?`,
        params.resolution,
        now,
        now,
        params.conflictId,
      );

      const updatedRow = await db.getFirstAsync<SyncConflictRow>(
        'SELECT * FROM sync_conflicts WHERE id = ? LIMIT 1',
        params.conflictId,
      );
      if (!updatedRow) {
        throw new Error('Failed to load resolved conflict record.');
      }
      resolvedRecord = mapSyncConflictRow(updatedRow);
    });

    if (!resolvedRecord) {
      throw new Error('Failed to resolve sync conflict.');
    }
    return resolvedRecord;
  }

  async pruneResolvedSyncConflicts(olderThanDays = 30): Promise<number> {
    const db = await this.getDb();
    if (!(await hasTable(db, 'sync_conflicts'))) return 0;
    const cutoff = new Date(Date.now() - Math.max(1, olderThanDays) * 86_400_000).toISOString();
    const result = await db.runAsync(
      `DELETE FROM sync_conflicts
       WHERE status = 'resolved'
         AND resolved_at IS NOT NULL
         AND resolved_at < ?`,
      cutoff,
    );
    return result.changes ?? 0;
  }

  async applyRemoteBundle(bundle: RemoteSyncPullBundle): Promise<void> {
    const db = await this.getDb();

    await runInSerializedTransaction(db, async () => {
      const hasPotsTable = await hasTable(db, 'savings_pots');
      const hasPotOpsTable = await hasTable(db, 'savings_pot_operations');
      const hasPotSpendTxCol =
        hasPotOpsTable && (await hasColumn(db, 'savings_pot_operations', 'transaction_id'));
      const hasTaxesTable = await hasTable(db, 'transaction_taxes');
      const hasConflictsTable = await hasTable(db, 'sync_conflicts');
      if (bundle.profile) {
        const current = await db.getFirstAsync<AppSettingsRow>('SELECT * FROM app_settings WHERE id = 1 LIMIT 1');
        const currentUpdatedAt = current?.updated_at ?? '';
        if (!currentUpdatedAt || bundle.profile.updatedAt >= currentUpdatedAt) {
          await db.runAsync(
            `UPDATE app_settings
             SET profile_name = COALESCE(?, profile_name),
                 profile_bio = COALESCE(?, profile_bio),
                 profile_avatar = COALESCE(?, profile_avatar),
                 gender = COALESCE(?, gender),
                 date_of_birth = COALESCE(?, date_of_birth),
                 google_name = COALESCE(?, google_name),
                 google_email = COALESCE(?, google_email),
                 google_avatar_url = COALESCE(?, google_avatar_url),
                 profile_completed_at = COALESCE(?, profile_completed_at),
                 updated_at = ?
             WHERE id = 1`,
            bundle.profile.profileName,
            bundle.profile.profileBio,
            bundle.profile.profileAvatarPath,
            bundle.profile.gender,
            bundle.profile.dateOfBirth,
            bundle.profile.googleName,
            bundle.profile.googleEmail,
            bundle.profile.googleAvatarUrl,
            bundle.profile.profileCompletedAt,
            bundle.profile.updatedAt,
          );
        }
      }

      if (bundle.settings) {
        const current = await db.getFirstAsync<AppSettingsRow>('SELECT * FROM app_settings WHERE id = 1 LIMIT 1');
        const currentUpdatedAt = current?.updated_at ?? '';
        if (!currentUpdatedAt || bundle.settings.updatedAt >= currentUpdatedAt) {
          await db.runAsync(
            `UPDATE app_settings
             SET currency_code = ?,
                 opening_balance_minor = ?,
                 opening_balance_currency_code = ?,
                 theme = ?,
                 date_format = ?,
                 onboarding_completed = ?,
                 currency_initialized = ?,
                 show_home_budget_shortcut = ?,
                 updated_at = ?
             WHERE id = 1`,
            bundle.settings.currencyCode,
            bundle.settings.openingBalanceMinor,
            bundle.settings.openingBalanceCurrencyCode,
            bundle.settings.theme,
            bundle.settings.dateFormat,
            bundle.settings.onboardingCompleted ? 1 : 0,
            bundle.settings.currencyInitialized ? 1 : 0,
            bundle.settings.showHomeBudgetShortcut ? 1 : 0,
            bundle.settings.updatedAt,
          );
        }
      }

      // Accounts (must precede transactions for FK integrity; apply deletions & non-defaults before defaults)
      const orderedAccounts = [...(bundle.accounts ?? [])].sort((a, b) => {
        const aDel = a.deletedAt ? 0 : 1;
        const bDel = b.deletedAt ? 0 : 1;
        if (aDel !== bDel) return aDel - bDel;
        const aDef = a.isDefault ? 1 : 0;
        const bDef = b.isDefault ? 1 : 0;
        return aDef - bDef;
      });
      for (const acc of orderedAccounts) {
        const existing = await db.getFirstAsync<Pick<AccountRow, 'id' | 'updated_at' | 'deleted_at'>>(
          'SELECT id, updated_at, deleted_at FROM accounts WHERE id = ? LIMIT 1',
          acc.id,
        );
        const existingStamp = existing ? (existing.deleted_at ?? existing.updated_at) : '';
        const incomingStamp = acc.deletedAt ?? acc.updatedAt;
        if (existing && existingStamp > incomingStamp) continue;

        const normalizedCurrency = acc.currencyCode.trim().toUpperCase();
        let nextName = acc.name.trim();
        const isDeleted = Boolean(acc.deletedAt);
        const nextIsDefault =
          isDeleted || acc.isArchived || acc.type === 'credit_card'
            ? false
            : Boolean(acc.isDefault);

        if (!isDeleted) {
          // Resolve potential name+currency collision against local placeholder rows
          const nameConflict = await db.getFirstAsync<AccountRow>(
            `SELECT * FROM accounts
             WHERE LOWER(name) = LOWER(?)
               AND UPPER(currency_code) = UPPER(?)
               AND id != ?
               AND deleted_at IS NULL
             LIMIT 1`,
            nextName,
            normalizedCurrency,
            acc.id,
          );
          if (nameConflict) {
            const [txCount, trCount, potCount, potOpCount] = await Promise.all([
              db.getFirstAsync<{ cnt: number }>(
                'SELECT COUNT(*) AS cnt FROM transactions WHERE account_id = ?',
                nameConflict.id,
              ),
              db.getFirstAsync<{ cnt: number }>(
                'SELECT COUNT(*) AS cnt FROM transfers WHERE from_account_id = ? OR to_account_id = ?',
                nameConflict.id,
                nameConflict.id,
              ),
              hasPotsTable
                ? db.getFirstAsync<{ cnt: number }>(
                    'SELECT COUNT(*) AS cnt FROM savings_pots WHERE linked_account_id = ?',
                    nameConflict.id,
                  )
                : Promise.resolve({ cnt: 0 }),
              hasPotOpsTable
                ? db.getFirstAsync<{ cnt: number }>(
                    'SELECT COUNT(*) AS cnt FROM savings_pot_operations WHERE source_account_id = ?',
                    nameConflict.id,
                  )
                : Promise.resolve({ cnt: 0 }),
            ]);
            if (
              nameConflict.id.startsWith('acc-default-') &&
              (txCount?.cnt ?? 0) === 0 &&
              (trCount?.cnt ?? 0) === 0 &&
              (potCount?.cnt ?? 0) === 0 &&
              (potOpCount?.cnt ?? 0) === 0
            ) {
              await db.runAsync('DELETE FROM accounts WHERE id = ?', nameConflict.id);
            } else {
              nextName = `${nextName.slice(0, 33)} (${acc.id.slice(0, 4)})`;
            }
          }

          if (nextIsDefault) {
            await db.runAsync(
              `UPDATE accounts
               SET is_default = 0
               WHERE UPPER(currency_code) = UPPER(?)
                 AND id != ?
                 AND is_default = 1
                 AND deleted_at IS NULL`,
              normalizedCurrency,
              acc.id,
            );
          }
        }

        const safeSavings = acc.type === 'credit_card' ? 0 : acc.isSavingsAccount ? 1 : 0;
        const safeOpeningBalance = acc.type === 'credit_card' ? 0 : acc.openingBalanceMinor;
        const safeOpeningDebt = acc.type === 'credit_card' ? acc.openingDebtMinor : 0;
        const safeCreditLimit = acc.type === 'credit_card' ? acc.creditLimitMinor : null;

        await db.runAsync(
          `INSERT INTO accounts (
            id, name, type, is_savings_account, currency_code,
            opening_balance_minor, opening_debt_minor, credit_limit_minor,
            icon, color, include_in_net_worth, is_default, is_archived, sort_order,
            deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            type = excluded.type,
            is_savings_account = excluded.is_savings_account,
            currency_code = excluded.currency_code,
            opening_balance_minor = excluded.opening_balance_minor,
            opening_debt_minor = excluded.opening_debt_minor,
            credit_limit_minor = excluded.credit_limit_minor,
            icon = excluded.icon,
            color = excluded.color,
            include_in_net_worth = excluded.include_in_net_worth,
            is_default = excluded.is_default,
            is_archived = excluded.is_archived,
            sort_order = excluded.sort_order,
            deleted_at = excluded.deleted_at,
            updated_at = excluded.updated_at`,
          acc.id,
          nextName,
          acc.type,
          safeSavings,
          normalizedCurrency,
          safeOpeningBalance,
          safeOpeningDebt,
          safeCreditLimit,
          acc.icon,
          acc.color,
          acc.includeInNetWorth ? 1 : 0,
          nextIsDefault ? 1 : 0,
          acc.isArchived ? 1 : 0,
          acc.sortOrder ?? 0,
          acc.deletedAt,
          acc.createdAt,
          acc.updatedAt,
        );
      }

      // Savings pots (depend on accounts, must precede savings_pot_operations)
      if (hasPotsTable) {
        for (const pot of bundle.savingsPots ?? []) {
          const existing = await db.getFirstAsync<
            Pick<SavingsPotRow, 'id' | 'updated_at' | 'deleted_at'>
          >(
            'SELECT id, updated_at, deleted_at FROM savings_pots WHERE id = ? LIMIT 1',
            pot.id,
          );
          const existingStamp = existing ? (existing.deleted_at ?? existing.updated_at) : '';
          const incomingStamp = pot.deletedAt ?? pot.updatedAt;
          if (existing && existingStamp > incomingStamp) continue;

          const normalizedCurrency = pot.currencyCode.trim().toUpperCase();
          const trimmedName = pot.name.trim();
          if (!trimmedName || normalizedCurrency.length !== 3) continue;

          let resolvedLinkedAccountId: string | null = pot.linkedAccountId ?? null;
          if (resolvedLinkedAccountId) {
            const linkedAcc = await db.getFirstAsync<
              Pick<AccountRow, 'id' | 'type' | 'currency_code' | 'deleted_at'>
            >(
              'SELECT id, type, currency_code, deleted_at FROM accounts WHERE id = ? LIMIT 1',
              resolvedLinkedAccountId,
            );
            if (
              !linkedAcc ||
              linkedAcc.type === 'credit_card' ||
              linkedAcc.currency_code.trim().toUpperCase() !== normalizedCurrency ||
              (pot.deletedAt === null && linkedAcc.deleted_at !== null)
            ) {
              resolvedLinkedAccountId = null;
            }
          }

          const safeTargetAmount =
            pot.targetAmountMinor !== null &&
            pot.targetAmountMinor !== undefined &&
            Number.isSafeInteger(pot.targetAmountMinor) &&
            pot.targetAmountMinor > 0
              ? pot.targetAmountMinor
              : null;

          await db.runAsync(
            `INSERT INTO savings_pots (
              id, name, description, icon, color, currency_code,
              target_amount_minor, target_date, linked_account_id,
              sort_order, is_archived, deleted_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name,
              description = excluded.description,
              icon = excluded.icon,
              color = excluded.color,
              currency_code = excluded.currency_code,
              target_amount_minor = excluded.target_amount_minor,
              target_date = excluded.target_date,
              linked_account_id = excluded.linked_account_id,
              sort_order = excluded.sort_order,
              is_archived = excluded.is_archived,
              deleted_at = excluded.deleted_at,
              updated_at = excluded.updated_at`,
            pot.id,
            trimmedName,
            pot.description ?? null,
            pot.icon || 'wallet',
            pot.color || '#10B981',
            normalizedCurrency,
            safeTargetAmount,
            pot.targetDate ?? null,
            resolvedLinkedAccountId,
            pot.sortOrder ?? 0,
            pot.isArchived ? 1 : 0,
            pot.deletedAt,
            pot.createdAt,
            pot.updatedAt,
          );
        }
      }

      // Root categories before subcategories
      const orderedCats = [...bundle.categories].sort((a, b) => {
        if (!a.parentId && b.parentId) return -1;
        if (a.parentId && !b.parentId) return 1;
        return 0;
      });
      for (const cat of orderedCats) {
        const existing = await db.getFirstAsync<Pick<CategoryRow, 'id' | 'updated_at' | 'deleted_at'>>(
          'SELECT id, updated_at, deleted_at FROM categories WHERE id = ? LIMIT 1',
          cat.id,
        );
        const existingStamp = existing ? (existing.deleted_at ?? existing.updated_at) : '';
        const incomingStamp = cat.deletedAt ?? cat.updatedAt;
        if (existing && existingStamp > incomingStamp) continue;

        await db.runAsync(
          `INSERT INTO categories (
            id, name, type, parent_id, icon, color, image_uri, is_default, is_archived, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            type = excluded.type,
            parent_id = excluded.parent_id,
            icon = excluded.icon,
            color = excluded.color,
            image_uri = excluded.image_uri,
            is_default = excluded.is_default,
            is_archived = excluded.is_archived,
            deleted_at = excluded.deleted_at,
            updated_at = excluded.updated_at`,
          cat.id,
          cat.name,
          cat.type,
          cat.parentId,
          cat.icon,
          cat.color,
          cat.imageUri,
          cat.isDefault ? 1 : 0,
          cat.isArchived ? 1 : 0,
          cat.deletedAt,
          cat.createdAt,
          cat.updatedAt,
        );
      }

      for (const pm of bundle.paymentMethods) {
        const existing = await db.getFirstAsync<Pick<PaymentMethodRow, 'id' | 'updated_at' | 'deleted_at'>>(
          'SELECT id, updated_at, deleted_at FROM payment_methods WHERE id = ? LIMIT 1',
          pm.id,
        );
        const existingStamp = existing ? (existing.deleted_at ?? existing.updated_at) : '';
        const incomingStamp = pm.deletedAt ?? pm.updatedAt;
        if (existing && existingStamp > incomingStamp) continue;

        await db.runAsync(
          `INSERT INTO payment_methods (
            id, name, icon, image_uri, is_builtin, is_archived, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            icon = excluded.icon,
            image_uri = excluded.image_uri,
            is_builtin = excluded.is_builtin,
            is_archived = excluded.is_archived,
            deleted_at = excluded.deleted_at,
            updated_at = excluded.updated_at`,
          pm.id,
          pm.name,
          pm.icon,
          pm.imageUri,
          pm.isBuiltin ? 1 : 0,
          pm.isArchived ? 1 : 0,
          pm.deletedAt,
          pm.createdAt,
          pm.updatedAt,
        );
      }

      for (const tag of bundle.tags) {
        const existing = await db.getFirstAsync<Pick<TagRow, 'id' | 'updated_at' | 'deleted_at'>>(
          'SELECT id, updated_at, deleted_at FROM tags WHERE id = ? LIMIT 1',
          tag.id,
        );
        const existingStamp = existing ? (existing.deleted_at ?? existing.updated_at) : '';
        const incomingStamp = tag.deletedAt ?? tag.updatedAt;
        if (existing && existingStamp > incomingStamp) continue;

        await db.runAsync(
          `INSERT INTO tags (
            id, name, color, is_archived, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            color = excluded.color,
            is_archived = excluded.is_archived,
            deleted_at = excluded.deleted_at,
            updated_at = excluded.updated_at`,
          tag.id,
          tag.name,
          tag.color,
          tag.isArchived ? 1 : 0,
          tag.deletedAt,
          tag.createdAt,
          tag.updatedAt,
        );
      }

      for (const b of bundle.budgets) {
        const existing = await db.getFirstAsync<Pick<BudgetRow, 'id' | 'updated_at' | 'deleted_at'>>(
          'SELECT id, updated_at, deleted_at FROM budgets WHERE id = ? LIMIT 1',
          b.id,
        );
        const existingStamp = existing ? (existing.deleted_at ?? existing.updated_at) : '';
        const incomingStamp = b.deletedAt ?? b.updatedAt;
        if (existing && existingStamp > incomingStamp) continue;

        await db.runAsync(
          `INSERT INTO budgets (
            id, amount_minor, currency_code, period, month, year, start_date, category_id, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            amount_minor = excluded.amount_minor,
            currency_code = excluded.currency_code,
            period = excluded.period,
            month = excluded.month,
            year = excluded.year,
            start_date = excluded.start_date,
            category_id = excluded.category_id,
            deleted_at = excluded.deleted_at,
            updated_at = excluded.updated_at`,
          b.id,
          b.amountMinor,
          b.currencyCode,
          b.period,
          b.month,
          b.year,
          b.startDate,
          b.categoryId,
          b.deletedAt,
          b.createdAt,
          b.updatedAt,
        );
      }

      const settingsForFallback = await db.getFirstAsync<Pick<AppSettingsRow, 'currency_code'>>(
        'SELECT currency_code FROM app_settings WHERE id = 1 LIMIT 1',
      );
      const primaryFallbackCurrency = settingsForFallback?.currency_code ?? DEFAULT_CURRENCY_CODE;

      // Pre-pass: tombstone existing local savings_pot_operations deleted remotely BEFORE
      // updating/deleting transactions so SQLite trg_tx_guard_active_pot_spend permits transitions
      // (e.g., pot-funded expense converted to income, credit card, or soft-deleted on another device).
      const preTombstonedOpIds = new Set<string>();
      if (hasPotOpsTable) {
        for (const op of bundle.savingsPotOperations ?? []) {
          if (op.deletedAt === null) continue;
          const existing = await db.getFirstAsync<
            Pick<SavingsPotOperationRow, 'id' | 'updated_at' | 'deleted_at'>
          >(
            'SELECT id, updated_at, deleted_at FROM savings_pot_operations WHERE id = ? LIMIT 1',
            op.id,
          );
          if (!existing) continue;
          const existingStamp = existing.deleted_at ?? existing.updated_at;
          const incomingStamp = op.deletedAt ?? op.updatedAt;
          if (existingStamp > incomingStamp) continue;

          await db.runAsync(
            `UPDATE savings_pot_operations
             SET deleted_at = ?, updated_at = ?
             WHERE id = ?`,
            op.deletedAt,
            op.updatedAt,
            op.id,
          );
          preTombstonedOpIds.add(op.id);
        }
      }

      // Pre-pass: tombstone existing local transaction_taxes deleted remotely BEFORE
      // updating/deleting parent transactions so trg_tx_guard_active_taxes allows transitions.
      const preTombstonedTaxIds = new Set<string>();
      const incomingTaxesByTxId = new Map<string, TransactionTaxSyncRecord[]>();
      if (hasTaxesTable) {
        if ((bundle.transactionTaxes ?? []).length > 0) {
          await this.ensureRemoteActiveTaxBaselineTable(db);
          for (const rawTax of bundle.transactionTaxes ?? []) {
            if (!rawTax.id || !rawTax.transactionId) continue;
            if (rawTax.deletedAt === null) {
              await db.runAsync(
                `INSERT OR REPLACE INTO transaction_tax_remote_active (transaction_id, tax_id)
                 VALUES (?, ?)`,
                rawTax.transactionId,
                rawTax.id,
              );
            } else {
              await db.runAsync(
                `DELETE FROM transaction_tax_remote_active
                 WHERE transaction_id = ? AND tax_id = ?`,
                rawTax.transactionId,
                rawTax.id,
              );
            }
          }
        }
        for (const rawTax of bundle.transactionTaxes ?? []) {
          const normalized = normalizeIncomingTaxRecord(rawTax);
          if (!normalized) continue;
          const bucket = incomingTaxesByTxId.get(normalized.transactionId) ?? [];
          bucket.push(normalized);
          incomingTaxesByTxId.set(normalized.transactionId, bucket);

          if (normalized.deletedAt === null) continue;
          const existing = await db.getFirstAsync<
            Pick<TransactionTaxRow, 'id' | 'updated_at' | 'deleted_at'>
          >(
            'SELECT id, updated_at, deleted_at FROM transaction_taxes WHERE id = ? LIMIT 1',
            normalized.id,
          );
          if (!existing) continue;
          const existingStamp = existing.deleted_at ?? existing.updated_at;
          const incomingStamp = normalized.deletedAt ?? normalized.updatedAt;
          if (existingStamp > incomingStamp) continue;

          await db.runAsync(
            `UPDATE transaction_taxes
             SET deleted_at = ?, updated_at = ?
             WHERE id = ?`,
            normalized.deletedAt,
            normalized.updatedAt,
            normalized.id,
          );
          preTombstonedTaxIds.add(normalized.id);
        }
      }

      const appliedTxIds = new Set<string>();
      const skippedConflictTxIds = new Set<string>();
      for (const tx of bundle.transactions) {
        const existing = await db.getFirstAsync<
          Pick<TransactionRow, 'id' | 'type' | 'amount_minor' | 'currency_code' | 'updated_at' | 'deleted_at'>
        >(
          'SELECT id, type, amount_minor, currency_code, updated_at, deleted_at FROM transactions WHERE id = ? LIMIT 1',
          tx.id,
        );
        const existingStamp = existing ? (existing.deleted_at ?? existing.updated_at) : '';
        const incomingStamp = tx.deletedAt ?? tx.updatedAt;
        if (existing && existingStamp > incomingStamp) continue;

        // Guard active local transaction_taxes before updating/deleting parent transaction
        if (hasTaxesTable && existing) {
          const localActiveTaxes = await db.getAllAsync<TransactionTaxRow>(
            'SELECT * FROM transaction_taxes WHERE transaction_id = ? AND deleted_at IS NULL',
            tx.id,
          );
          if (localActiveTaxes.length > 0) {
            const localTaxSum = localActiveTaxes.reduce((sum, r) => sum + r.amount_minor, 0);
            const isInvalidParentType = tx.type !== 'income' && tx.type !== 'expense';
            const parentDeleted = tx.deletedAt !== null;
            const amountShrunkBelowSum = !parentDeleted && !isInvalidParentType && tx.amountMinor < localTaxSum;

            if (parentDeleted || isInvalidParentType || amountShrunkBelowSum) {
              const localTaxIds = localActiveTaxes.map((r) => r.id);
              const ph = localTaxIds.map(() => '?').join(', ');
              const unpushedRows = await db.getAllAsync<Pick<SyncOutboxRow, 'entity_id'>>(
                `SELECT entity_id FROM sync_outbox
                 WHERE entity_type = 'transaction_tax'
                   AND status IN ('pending', 'failed')
                   AND entity_id IN (${ph})`,
                ...localTaxIds,
              );

              if (unpushedRows.length > 0 && hasConflictsTable) {
                const localSnapshot = await buildLocalTaxConflictSnapshot(db, tx.id, tx.id);
                const remoteTaxes = sortTaxComponentsForSnapshot(
                  incomingTaxesByTxId.get(tx.id) ?? [],
                );
                const remoteSnapshot: TaxConflictSnapshot = {
                  schemaVersion: 1,
                  offendingEntityId: tx.id,
                  transaction: {
                    id: tx.id,
                    type: tx.type,
                    amountMinor: tx.amountMinor,
                    currencyCode: tx.currencyCode,
                    updatedAt: tx.updatedAt,
                    deletedAt: tx.deletedAt,
                  },
                  taxComponents: remoteTaxes,
                };
                await upsertSyncConflictRowInTx(db, {
                  entityType: 'transaction',
                  entityId: tx.id,
                  transactionId: tx.id,
                  direction: 'pull_blocked',
                  reasonCode: amountShrunkBelowSum
                    ? 'tax_sum_exceeds_total'
                    : 'tax_parent_inactive_or_invalid_type',
                  message: amountShrunkBelowSum
                    ? 'A synced change lowered this transaction total below your pending local tax breakdown.'
                    : 'A synced change deleted or changed the type of a transaction with pending local tax edits.',
                  localPayload: localSnapshot,
                  remotePayload: remoteSnapshot,
                });
                skippedConflictTxIds.add(tx.id);
                continue;
              }

              if (parentDeleted || isInvalidParentType) {
                const stamp = tx.deletedAt ?? tx.updatedAt;
                await db.runAsync(
                  `UPDATE transaction_taxes
                   SET deleted_at = ?, updated_at = ?
                   WHERE transaction_id = ? AND deleted_at IS NULL`,
                  stamp,
                  stamp,
                  tx.id,
                );
              } else if (amountShrunkBelowSum) {
                // Check if incoming active taxes in the same bundle bring the sum within tx.amountMinor
                const bundleTaxesForTx = incomingTaxesByTxId.get(tx.id) ?? [];
                const projected = new Map<string, number>();
                for (const lt of localActiveTaxes) projected.set(lt.id, lt.amount_minor);
                const reductions: TransactionTaxSyncRecord[] = [];
                for (const bt of bundleTaxesForTx) {
                  if (bt.deletedAt !== null) {
                    projected.delete(bt.id);
                  } else if (projected.has(bt.id) && bt.amountMinor < (projected.get(bt.id) ?? 0)) {
                    projected.set(bt.id, bt.amountMinor);
                    reductions.push(bt);
                  }
                }
                const projectedSum = Array.from(projected.values()).reduce((s, v) => s + v, 0);
                if (projectedSum <= tx.amountMinor) {
                  for (const red of reductions) {
                    await db.runAsync(
                      `UPDATE transaction_taxes SET amount_minor = ?, updated_at = ? WHERE id = ?`,
                      red.amountMinor,
                      red.updatedAt,
                      red.id,
                    );
                  }
                } else if (hasConflictsTable) {
                  const localSnapshot = await buildLocalTaxConflictSnapshot(db, tx.id, tx.id);
                  const remoteSnapshot: TaxConflictSnapshot = {
                    schemaVersion: 1,
                    offendingEntityId: tx.id,
                    transaction: {
                      id: tx.id,
                      type: tx.type,
                      amountMinor: tx.amountMinor,
                      currencyCode: tx.currencyCode,
                      updatedAt: tx.updatedAt,
                      deletedAt: tx.deletedAt,
                    },
                    taxComponents: sortTaxComponentsForSnapshot(bundleTaxesForTx),
                  };
                  await upsertSyncConflictRowInTx(db, {
                    entityType: 'transaction',
                    entityId: tx.id,
                    transactionId: tx.id,
                    direction: 'pull_blocked',
                    reasonCode: 'tax_sum_exceeds_total',
                    message:
                      'A synced change lowered this transaction total below its existing tax breakdown.',
                    localPayload: localSnapshot,
                    remotePayload: remoteSnapshot,
                  });
                  skippedConflictTxIds.add(tx.id);
                  continue;
                } else {
                  continue;
                }
              }
            }
          }
        }

        let resolvedAccountId: string | null = tx.accountId ?? null;
        let resolvedAccType: AccountRow['type'] | null = null;
        let resolvedAccDeletedAt: string | null = null;
        if (resolvedAccountId) {
          const accRow = await db.getFirstAsync<
            Pick<AccountRow, 'id' | 'type' | 'currency_code' | 'deleted_at'>
          >(
            'SELECT id, type, currency_code, deleted_at FROM accounts WHERE id = ? LIMIT 1',
            resolvedAccountId,
          );
          const sameCurrency =
            accRow?.currency_code.trim().toUpperCase() === tx.currencyCode.trim().toUpperCase();
          const violatesActiveCreditIncome =
            tx.deletedAt === null && tx.type === 'income' && accRow?.type === 'credit_card';
          if (
            !accRow ||
            !sameCurrency ||
            violatesActiveCreditIncome ||
            (tx.deletedAt === null && accRow.deleted_at !== null)
          ) {
            resolvedAccountId = null;
          } else {
            resolvedAccType = accRow.type;
            resolvedAccDeletedAt = accRow.deleted_at ?? null;
          }
        }
        if (!resolvedAccountId) {
          resolvedAccountId = await ensureDefaultCashAccountRow(db, {
            currencyCode: tx.currencyCode,
            primaryCurrencyCode: primaryFallbackCurrency,
          });
          const fallbackAcc = await db.getFirstAsync<
            Pick<AccountRow, 'type' | 'deleted_at'>
          >('SELECT type, deleted_at FROM accounts WHERE id = ? LIMIT 1', resolvedAccountId);
          resolvedAccType = fallbackAcc?.type ?? 'cash';
          resolvedAccDeletedAt = fallbackAcc?.deleted_at ?? null;
        }

        // If an incoming winning transaction transition (delete, income conversion, currency change,
        // credit-card or deleted-account move) collides with an active local expense_spend operation
        // that wasn't tombstoned in the same bundle, detach the stale pot spend first so
        // trg_tx_guard_active_pot_spend allows the transaction update cleanly.
        if (hasPotSpendTxCol && existing) {
          const activeSpendOp = await db.getFirstAsync<SavingsPotOperationRow>(
            `SELECT * FROM savings_pot_operations
             WHERE transaction_id = ?
               AND operation_type = 'expense_spend'
               AND deleted_at IS NULL
             LIMIT 1`,
            tx.id,
          );
          if (activeSpendOp) {
            const currencyChanged =
              (existing.currency_code ?? '').trim().toUpperCase() !==
              tx.currencyCode.trim().toUpperCase();
            const invalidTargetAccount =
              resolvedAccType === 'credit_card' || resolvedAccDeletedAt !== null;
            if (
              tx.deletedAt !== null ||
              tx.type !== 'expense' ||
              currencyChanged ||
              invalidTargetAccount
            ) {
              const opMs = parseIsoTimestampMs(activeSpendOp.updated_at);
              const txMs = parseIsoTimestampMs(incomingStamp);
              const resolveStamp = new Date(
                Math.max(
                  Date.now(),
                  Number.isFinite(opMs) ? opMs + 1000 : 0,
                  Number.isFinite(txMs) ? txMs : 0,
                ),
              ).toISOString();

              await db.runAsync(
                `UPDATE savings_pot_operations
                 SET deleted_at = ?, updated_at = ?
                 WHERE id = ? AND deleted_at IS NULL`,
                resolveStamp,
                resolveStamp,
                activeSpendOp.id,
              );
              await enqueueOutboxChangeIfLinked(db, {
                entityType: 'savings_pot_operation',
                entityId: activeSpendOp.id,
                operation: 'delete',
                localUpdatedAt: resolveStamp,
              });
              await db.runAsync(
                `INSERT INTO notifications (id, type, title, body, is_read, metadata_json, created_at)
                 VALUES (?, 'system', ?, ?, 0, ?, ?)`,
                generateUUID(),
                'Savings pot sync conflict resolved',
                `Detached savings pot link for synced transaction "${tx.title}" after its status or account type changed on another device.`,
                JSON.stringify({
                  event: 'pot_sync_tx_mismatch_resolved',
                  transactionId: tx.id,
                  operationId: activeSpendOp.id,
                }),
                resolveStamp,
              );
            }
          }
        }

        await db.runAsync(
          `INSERT INTO transactions (
            id, type, title, amount_minor, currency_code, account_id, category_id, category_name_snapshot,
            payment_method_id, payment_method, transaction_date, note, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            type = excluded.type,
            title = excluded.title,
            amount_minor = excluded.amount_minor,
            currency_code = excluded.currency_code,
            account_id = excluded.account_id,
            category_id = excluded.category_id,
            category_name_snapshot = excluded.category_name_snapshot,
            payment_method_id = excluded.payment_method_id,
            payment_method = excluded.payment_method,
            transaction_date = excluded.transaction_date,
            note = excluded.note,
            deleted_at = excluded.deleted_at,
            updated_at = excluded.updated_at`,
          tx.id,
          tx.type,
          tx.title,
          tx.amountMinor,
          tx.currencyCode,
          resolvedAccountId,
          tx.categoryId,
          tx.categoryNameSnapshot,
          tx.paymentMethodId,
          tx.paymentMethod,
          tx.transactionDate,
          tx.note,
          tx.deletedAt,
          tx.createdAt,
          tx.updatedAt,
        );
        appliedTxIds.add(tx.id);
      }

      // Apply incoming transaction_taxes AFTER parent transactions.
      // Never auto-resolve open sync_conflicts here — preserve original conflict snapshots.
      if (hasTaxesTable && (bundle.transactionTaxes ?? []).length > 0) {
        for (const rawTax of bundle.transactionTaxes ?? []) {
          if (preTombstonedTaxIds.has(rawTax.id)) continue;
          if (skippedConflictTxIds.has(rawTax.transactionId)) continue;

          const normalized = normalizeIncomingTaxRecord(rawTax);
          if (!normalized) {
            if (hasConflictsTable && rawTax.taxType === 'other' && rawTax.deletedAt === null) {
              const parentCheck = await db.getFirstAsync<Pick<TransactionRow, 'id'>>(
                'SELECT id FROM transactions WHERE id = ? LIMIT 1',
                rawTax.transactionId,
              );
              if (parentCheck) {
                const localSnapshot = await buildLocalTaxConflictSnapshot(
                  db,
                  rawTax.transactionId,
                  rawTax.id,
                );
                await upsertSyncConflictRowInTx(db, {
                  entityType: 'transaction_tax',
                  entityId: rawTax.id,
                  transactionId: rawTax.transactionId,
                  direction: 'pull_blocked',
                  reasonCode: 'tax_custom_name_invalid',
                  message: 'A synced custom tax component had an invalid or reserved name.',
                  localPayload: localSnapshot,
                  remotePayload: {
                    schemaVersion: 1,
                    offendingEntityId: rawTax.id,
                    transaction: localSnapshot.transaction,
                    taxComponents: [rawTax],
                  },
                });
              }
            }
            continue;
          }

          const existing = await db.getFirstAsync<TransactionTaxRow>(
            'SELECT * FROM transaction_taxes WHERE id = ? LIMIT 1',
            normalized.id,
          );
          const existingStamp = existing ? (existing.deleted_at ?? existing.updated_at) : '';
          const incomingStamp = normalized.deletedAt ?? normalized.updatedAt;
          if (existing && existingStamp > incomingStamp) continue;

          const parentTx = await db.getFirstAsync<TransactionRow>(
            'SELECT * FROM transactions WHERE id = ? LIMIT 1',
            normalized.transactionId,
          );
          if (!parentTx) continue;

          if (normalized.deletedAt !== null) {
            await db.runAsync(
              `INSERT INTO transaction_taxes (
                id, transaction_id, tax_type, custom_name, custom_name_key,
                amount_minor, sort_order, deleted_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                deleted_at = excluded.deleted_at,
                updated_at = excluded.updated_at`,
              normalized.id,
              normalized.transactionId,
              normalized.taxType,
              normalized.customName,
              normalized.customNameKey,
              normalized.amountMinor,
              normalized.sortOrder,
              normalized.deletedAt,
              normalized.createdAt,
              normalized.updatedAt,
            );
            continue;
          }

          if (
            parentTx.deleted_at !== null ||
            (parentTx.type !== 'income' && parentTx.type !== 'expense')
          ) {
            if (hasConflictsTable) {
              const localSnapshot = await buildLocalTaxConflictSnapshot(
                db,
                normalized.transactionId,
                normalized.id,
              );
              await upsertSyncConflictRowInTx(db, {
                entityType: 'transaction_tax',
                entityId: normalized.id,
                transactionId: normalized.transactionId,
                direction: 'pull_blocked',
                reasonCode: 'tax_parent_inactive_or_invalid_type',
                message:
                  'A synced tax component could not be applied because the transaction is deleted or unsupported.',
                localPayload: localSnapshot,
                remotePayload: {
                  schemaVersion: 1,
                  offendingEntityId: normalized.id,
                  transaction: localSnapshot.transaction,
                  taxComponents: sortTaxComponentsForSnapshot(
                    incomingTaxesByTxId.get(normalized.transactionId) ?? [normalized],
                  ),
                },
              });
            }
            continue;
          }

          const otherActiveTaxes = await db.getAllAsync<TransactionTaxRow>(
            `SELECT * FROM transaction_taxes
             WHERE transaction_id = ? AND deleted_at IS NULL AND id != ?`,
            normalized.transactionId,
            normalized.id,
          );

          const collision = otherActiveTaxes.find((other) =>
            normalized.taxType === 'other'
              ? other.tax_type === 'other' && other.custom_name_key === normalized.customNameKey
              : other.tax_type === normalized.taxType,
          );
          if (collision) {
            if (hasConflictsTable) {
              const localSnapshot = await buildLocalTaxConflictSnapshot(
                db,
                normalized.transactionId,
                normalized.id,
              );
              await upsertSyncConflictRowInTx(db, {
                entityType: 'transaction_tax',
                entityId: normalized.id,
                transactionId: normalized.transactionId,
                direction: 'pull_blocked',
                reasonCode:
                  normalized.taxType === 'other'
                    ? 'tax_duplicate_custom_name'
                    : 'tax_duplicate_standard',
                message:
                  normalized.taxType === 'other'
                    ? `A synced custom tax "${normalized.customName}" conflicts with an existing tax entry.`
                    : `A synced ${normalized.taxType.toUpperCase()} component conflicts with an existing entry.`,
                localPayload: localSnapshot,
                remotePayload: {
                  schemaVersion: 1,
                  offendingEntityId: normalized.id,
                  transaction: localSnapshot.transaction,
                  taxComponents: sortTaxComponentsForSnapshot(
                    incomingTaxesByTxId.get(normalized.transactionId) ?? [normalized],
                  ),
                },
              });
            }
            continue;
          }

          const otherSum = otherActiveTaxes.reduce((s, r) => s + r.amount_minor, 0);
          if (otherSum + normalized.amountMinor > parentTx.amount_minor) {
            if (hasConflictsTable) {
              const localSnapshot = await buildLocalTaxConflictSnapshot(
                db,
                normalized.transactionId,
                normalized.id,
              );
              await upsertSyncConflictRowInTx(db, {
                entityType: 'transaction_tax',
                entityId: normalized.id,
                transactionId: normalized.transactionId,
                direction: 'pull_blocked',
                reasonCode: 'tax_sum_exceeds_total',
                message:
                  'A synced tax edit would push combined taxes above the transaction total.',
                localPayload: localSnapshot,
                remotePayload: {
                  schemaVersion: 1,
                  offendingEntityId: normalized.id,
                  transaction: localSnapshot.transaction,
                  taxComponents: sortTaxComponentsForSnapshot(
                    incomingTaxesByTxId.get(normalized.transactionId) ?? [normalized],
                  ),
                },
              });
            }
            continue;
          }

          await db.runAsync(
            `INSERT INTO transaction_taxes (
              id, transaction_id, tax_type, custom_name, custom_name_key,
              amount_minor, sort_order, deleted_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              tax_type = excluded.tax_type,
              custom_name = excluded.custom_name,
              custom_name_key = excluded.custom_name_key,
              amount_minor = excluded.amount_minor,
              sort_order = excluded.sort_order,
              deleted_at = NULL,
              updated_at = excluded.updated_at`,
            normalized.id,
            normalized.transactionId,
            normalized.taxType,
            normalized.customName,
            normalized.customNameKey,
            normalized.amountMinor,
            normalized.sortOrder,
            normalized.createdAt,
            normalized.updatedAt,
          );
        }
      }

      for (const tt of bundle.transactionTags) {
        const existing = await db.getFirstAsync<Pick<TransactionTagRow, 'updated_at' | 'deleted_at'>>(
          'SELECT updated_at, deleted_at FROM transaction_tags WHERE transaction_id = ? AND tag_id = ? LIMIT 1',
          tt.transactionId,
          tt.tagId,
        );
        const existingStamp = existing ? (existing.deleted_at ?? existing.updated_at ?? '') : '';
        const incomingStamp = tt.deletedAt ?? tt.updatedAt;
        if (existing && existingStamp > incomingStamp) continue;

        await db.runAsync(
          `INSERT INTO transaction_tags (transaction_id, tag_id, deleted_at, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(transaction_id, tag_id) DO UPDATE SET
             deleted_at = excluded.deleted_at,
             updated_at = excluded.updated_at`,
          tt.transactionId,
          tt.tagId,
          tt.deletedAt,
          tt.updatedAt,
        );
      }

      for (const tr of bundle.transfers ?? []) {
        const existing = await db.getFirstAsync<Pick<TransferRow, 'id' | 'updated_at' | 'deleted_at'>>(
          'SELECT id, updated_at, deleted_at FROM transfers WHERE id = ? LIMIT 1',
          tr.id,
        );
        const existingStamp = existing ? (existing.deleted_at ?? existing.updated_at) : '';
        const incomingStamp = tr.deletedAt ?? tr.updatedAt;
        if (existing && existingStamp > incomingStamp) continue;

        if (!Number.isSafeInteger(tr.amountMinor) || tr.amountMinor <= 0) continue;
        if (tr.fromAccountId === tr.toAccountId) continue;

        const fromAcc = await db.getFirstAsync<
          Pick<AccountRow, 'id' | 'type' | 'currency_code' | 'deleted_at'>
        >(
          'SELECT id, type, currency_code, deleted_at FROM accounts WHERE id = ? LIMIT 1',
          tr.fromAccountId,
        );
        const toAcc = await db.getFirstAsync<
          Pick<AccountRow, 'id' | 'type' | 'currency_code' | 'deleted_at'>
        >(
          'SELECT id, type, currency_code, deleted_at FROM accounts WHERE id = ? LIMIT 1',
          tr.toAccountId,
        );
        if (!fromAcc || !toAcc) continue;

        const normalizedCurrency = tr.currencyCode.trim().toUpperCase();
        const sameCurrency =
          fromAcc.currency_code.trim().toUpperCase() === normalizedCurrency &&
          toAcc.currency_code.trim().toUpperCase() === normalizedCurrency;
        const validAccountKinds =
          fromAcc.type !== 'credit_card' &&
          (tr.kind === 'transfer'
            ? toAcc.type !== 'credit_card'
            : toAcc.type === 'credit_card');
        const accountsActiveIfLive =
          tr.deletedAt !== null || (fromAcc.deleted_at === null && toAcc.deleted_at === null);

        if (!sameCurrency || !validAccountKinds || !accountsActiveIfLive) {
          continue;
        }

        await db.runAsync(
          `INSERT INTO transfers (
            id, kind, from_account_id, to_account_id, amount_minor,
            currency_code, transfer_date, note, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            from_account_id = excluded.from_account_id,
            to_account_id = excluded.to_account_id,
            amount_minor = excluded.amount_minor,
            currency_code = excluded.currency_code,
            transfer_date = excluded.transfer_date,
            note = excluded.note,
            deleted_at = excluded.deleted_at,
            updated_at = excluded.updated_at`,
          tr.id,
          tr.kind,
          tr.fromAccountId,
          tr.toAccountId,
          tr.amountMinor,
          normalizedCurrency,
          tr.transferDate,
          tr.note,
          tr.deletedAt,
          tr.createdAt,
          tr.updatedAt,
        );
      }

      // Savings pot operations (must follow accounts, savings_pots, and transactions)
      if (hasPotOpsTable) {
        for (const op of bundle.savingsPotOperations ?? []) {
          if (preTombstonedOpIds.has(op.id)) continue;
          if (!hasPotSpendTxCol && op.operationType === 'expense_spend') continue;

          const existing = await db.getFirstAsync<
            Pick<SavingsPotOperationRow, 'id' | 'updated_at' | 'deleted_at'>
          >(
            'SELECT id, updated_at, deleted_at FROM savings_pot_operations WHERE id = ? LIMIT 1',
            op.id,
          );
          const existingStamp = existing ? (existing.deleted_at ?? existing.updated_at) : '';
          const incomingStamp = op.deletedAt ?? op.updatedAt;
          if (existing && existingStamp > incomingStamp) continue;

          if (!Number.isSafeInteger(op.amountMinor) || op.amountMinor <= 0) continue;
          const normalizedCurrency = op.currencyCode.trim().toUpperCase();
          const opTxId = op.transactionId ? op.transactionId.trim() : null;

          const validShape =
            (op.operationType === 'allocation' &&
              op.sourcePotId === null &&
              Boolean(op.destinationPotId) &&
              opTxId === null) ||
            (op.operationType === 'release' &&
              Boolean(op.sourcePotId) &&
              op.destinationPotId === null &&
              opTxId === null) ||
            (op.operationType === 'pot_transfer' &&
              Boolean(op.sourcePotId) &&
              Boolean(op.destinationPotId) &&
              op.sourcePotId !== op.destinationPotId &&
              opTxId === null) ||
            (op.operationType === 'expense_spend' &&
              Boolean(op.sourcePotId) &&
              op.destinationPotId === null &&
              opTxId !== null &&
              opTxId.length > 0);
          if (!validShape) continue;

          const acc = await db.getFirstAsync<
            Pick<AccountRow, 'id' | 'type' | 'currency_code' | 'deleted_at'>
          >(
            'SELECT id, type, currency_code, deleted_at FROM accounts WHERE id = ? LIMIT 1',
            op.sourceAccountId,
          );
          if (!acc || acc.type === 'credit_card') continue;
          if (acc.currency_code.trim().toUpperCase() !== normalizedCurrency) continue;
          if (op.deletedAt === null && acc.deleted_at !== null) continue;

          if (op.sourcePotId) {
            const srcPot = await db.getFirstAsync<
              Pick<SavingsPotRow, 'id' | 'currency_code' | 'deleted_at'>
            >(
              'SELECT id, currency_code, deleted_at FROM savings_pots WHERE id = ? LIMIT 1',
              op.sourcePotId,
            );
            if (!srcPot || srcPot.currency_code.trim().toUpperCase() !== normalizedCurrency) {
              continue;
            }
            if (op.deletedAt === null && srcPot.deleted_at !== null) continue;
          }

          if (op.destinationPotId) {
            const dstPot = await db.getFirstAsync<
              Pick<SavingsPotRow, 'id' | 'currency_code' | 'deleted_at'>
            >(
              'SELECT id, currency_code, deleted_at FROM savings_pots WHERE id = ? LIMIT 1',
              op.destinationPotId,
            );
            if (!dstPot || dstPot.currency_code.trim().toUpperCase() !== normalizedCurrency) {
              continue;
            }
            if (op.deletedAt === null && dstPot.deleted_at !== null) continue;
          }

          if (op.operationType === 'expense_spend' && opTxId) {
            const linkedTx = await db.getFirstAsync<
              Pick<
                TransactionRow,
                'id' | 'type' | 'account_id' | 'amount_minor' | 'currency_code' | 'deleted_at'
              >
            >(
              'SELECT id, type, account_id, amount_minor, currency_code, deleted_at FROM transactions WHERE id = ? LIMIT 1',
              opTxId,
            );
            if (!linkedTx) continue;

            if (op.deletedAt === null) {
              if (
                linkedTx.deleted_at !== null ||
                linkedTx.type !== 'expense' ||
                linkedTx.account_id !== op.sourceAccountId ||
                linkedTx.amount_minor !== op.amountMinor ||
                (linkedTx.currency_code ?? '').trim().toUpperCase() !== normalizedCurrency
              ) {
                continue;
              }

              // Resolve unique active transaction_id conflict across devices via LWW
              const conflictingActive = await db.getFirstAsync<
                Pick<SavingsPotOperationRow, 'id' | 'updated_at' | 'deleted_at'>
              >(
                'SELECT id, updated_at, deleted_at FROM savings_pot_operations WHERE transaction_id = ? AND deleted_at IS NULL AND id != ? LIMIT 1',
                opTxId,
                op.id,
              );
              if (conflictingActive) {
                const conflictStamp = conflictingActive.deleted_at ?? conflictingActive.updated_at;
                if (conflictStamp > incomingStamp) {
                  continue;
                }
                await db.runAsync(
                  `UPDATE savings_pot_operations
                   SET deleted_at = ?, updated_at = ?
                   WHERE id = ?`,
                  op.updatedAt,
                  op.updatedAt,
                  conflictingActive.id,
                );
                await enqueueOutboxChangeIfLinked(db, {
                  entityType: 'savings_pot_operation',
                  entityId: conflictingActive.id,
                  operation: 'delete',
                  localUpdatedAt: op.updatedAt,
                });
              }
            }
          }

          if (hasPotSpendTxCol) {
            await db.runAsync(
              `INSERT INTO savings_pot_operations (
                id, operation_type, source_pot_id, destination_pot_id, source_account_id,
                transaction_id, amount_minor, currency_code, operation_date, note, deleted_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                operation_type = excluded.operation_type,
                source_pot_id = excluded.source_pot_id,
                destination_pot_id = excluded.destination_pot_id,
                source_account_id = excluded.source_account_id,
                transaction_id = excluded.transaction_id,
                amount_minor = excluded.amount_minor,
                currency_code = excluded.currency_code,
                operation_date = excluded.operation_date,
                note = excluded.note,
                deleted_at = excluded.deleted_at,
                updated_at = excluded.updated_at`,
              op.id,
              op.operationType,
              op.sourcePotId,
              op.destinationPotId,
              op.sourceAccountId,
              op.operationType === 'expense_spend' ? opTxId : null,
              op.amountMinor,
              normalizedCurrency,
              op.operationDate,
              op.note,
              op.deletedAt,
              op.createdAt,
              op.updatedAt,
            );
          } else {
            await db.runAsync(
              `INSERT INTO savings_pot_operations (
                id, operation_type, source_pot_id, destination_pot_id, source_account_id,
                amount_minor, currency_code, operation_date, note, deleted_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                operation_type = excluded.operation_type,
                source_pot_id = excluded.source_pot_id,
                destination_pot_id = excluded.destination_pot_id,
                source_account_id = excluded.source_account_id,
                amount_minor = excluded.amount_minor,
                currency_code = excluded.currency_code,
                operation_date = excluded.operation_date,
                note = excluded.note,
                deleted_at = excluded.deleted_at,
                updated_at = excluded.updated_at`,
              op.id,
              op.operationType,
              op.sourcePotId,
              op.destinationPotId,
              op.sourceAccountId,
              op.amountMinor,
              normalizedCurrency,
              op.operationDate,
              op.note,
              op.deletedAt,
              op.createdAt,
              op.updatedAt,
            );
          }
        }

        // Reconcile any active expense_spend operation whose synced transaction changed amount or asset account
        // without a matching updated operation in the same bundle.
        if (hasPotSpendTxCol && appliedTxIds.size > 0) {
          const txIdsArray = Array.from(appliedTxIds);
          const ph = txIdsArray.map(() => '?').join(', ');
          const activeSpendRows = await db.getAllAsync<SavingsPotOperationRow>(
            `SELECT * FROM savings_pot_operations
             WHERE operation_type = 'expense_spend'
               AND deleted_at IS NULL
               AND transaction_id IN (${ph})`,
            ...txIdsArray,
          );
          for (const spendOp of activeSpendRows) {
            if (!spendOp.transaction_id) continue;
            const linkedTx = await db.getFirstAsync<
              Pick<
                TransactionRow,
                'id' | 'title' | 'type' | 'account_id' | 'amount_minor' | 'currency_code' | 'deleted_at'
              >
            >(
              'SELECT id, title, type, account_id, amount_minor, currency_code, deleted_at FROM transactions WHERE id = ? LIMIT 1',
              spendOp.transaction_id,
            );
            const matchesTx =
              Boolean(linkedTx) &&
              linkedTx!.deleted_at === null &&
              linkedTx!.type === 'expense' &&
              linkedTx!.account_id === spendOp.source_account_id &&
              linkedTx!.amount_minor === spendOp.amount_minor &&
              (linkedTx!.currency_code ?? '').trim().toUpperCase() ===
                spendOp.currency_code.trim().toUpperCase();
            if (matchesTx) continue;

            const opMs = parseIsoTimestampMs(spendOp.updated_at);
            const resolveStamp = new Date(
              Math.max(Date.now(), Number.isFinite(opMs) ? opMs + 1000 : 0),
            ).toISOString();
            await db.runAsync(
              `UPDATE savings_pot_operations
               SET deleted_at = ?, updated_at = ?
               WHERE id = ? AND deleted_at IS NULL`,
              resolveStamp,
              resolveStamp,
              spendOp.id,
            );
            await enqueueOutboxChangeIfLinked(db, {
              entityType: 'savings_pot_operation',
              entityId: spendOp.id,
              operation: 'delete',
              localUpdatedAt: resolveStamp,
            });
            await db.runAsync(
              `INSERT INTO notifications (id, type, title, body, is_read, metadata_json, created_at)
               VALUES (?, 'system', ?, ?, 0, ?, ?)`,
              generateUUID(),
              'Savings pot sync conflict resolved',
              `Detached savings pot link for synced transaction "${linkedTx?.title ?? spendOp.transaction_id}" because its amount or account changed on another device. The expense remains in your account ledger.`,
              JSON.stringify({
                event: 'pot_sync_tx_mismatch_resolved',
                transactionId: spendOp.transaction_id,
                operationId: spendOp.id,
              }),
              resolveStamp,
            );
          }
        }

        // Guard against multi-device offline conflicts driving any (pot, account) reservation negative
        if ((bundle.savingsPotOperations ?? []).length > 0) {
          const activeOps = await db.getAllAsync<SavingsPotOperationRow>(
            'SELECT * FROM savings_pot_operations WHERE deleted_at IS NULL',
          );
          const working = new Map<string, SavingsPotOperationRow>(
            activeOps.map((row) => [row.id, row]),
          );

          const computeNegativePairs = () => {
            const balances = new Map<string, number>();
            for (const row of working.values()) {
              if (row.operation_type === 'allocation' && row.destination_pot_id) {
                const key = `${row.destination_pot_id}::${row.source_account_id}`;
                balances.set(key, (balances.get(key) ?? 0) + row.amount_minor);
              } else if (
                (row.operation_type === 'release' || row.operation_type === 'expense_spend') &&
                row.source_pot_id
              ) {
                const key = `${row.source_pot_id}::${row.source_account_id}`;
                balances.set(key, (balances.get(key) ?? 0) - row.amount_minor);
              } else if (row.operation_type === 'pot_transfer') {
                if (row.source_pot_id) {
                  const srcKey = `${row.source_pot_id}::${row.source_account_id}`;
                  balances.set(srcKey, (balances.get(srcKey) ?? 0) - row.amount_minor);
                }
                if (row.destination_pot_id) {
                  const dstKey = `${row.destination_pot_id}::${row.source_account_id}`;
                  balances.set(dstKey, (balances.get(dstKey) ?? 0) + row.amount_minor);
                }
              }
            }
            const negatives: { potId: string; accountId: string; net: number }[] = [];
            for (const [key, net] of balances.entries()) {
              if (net < 0) {
                const [potId, accountId] = key.split('::');
                if (potId && accountId) negatives.push({ potId, accountId, net });
              }
            }
            return negatives;
          };

          const resolveNowBase = Date.now();
          const detachedVictims: SavingsPotOperationRow[] = [];
          let negatives = computeNegativePairs();
          while (negatives.length > 0) {
            let detachedThisPass = false;
            for (const { potId, accountId } of negatives) {
              const candidates = Array.from(working.values()).filter(
                (row) =>
                  row.source_pot_id === potId &&
                  row.source_account_id === accountId &&
                  (row.operation_type === 'expense_spend' ||
                    row.operation_type === 'release' ||
                    row.operation_type === 'pot_transfer'),
              );
              if (candidates.length === 0) continue;

              // Select the chronologically newest conflicting debit deterministically so older
              // settled pot spending history is never displaced by a newer offline debit.
              // Break exact timestamp ties by preferring expense_spend (keeping the ledger expense intact)
              // and finally deterministic code-point id descending.
              candidates.sort((a, b) => {
                const updatedCmp = compareChronologicalDesc(a.updated_at, b.updated_at);
                if (updatedCmp !== 0) return updatedCmp;
                const createdCmp = compareChronologicalDesc(a.created_at, b.created_at);
                if (createdCmp !== 0) return createdCmp;
                const aIsSpend = a.operation_type === 'expense_spend' ? 0 : 1;
                const bIsSpend = b.operation_type === 'expense_spend' ? 0 : 1;
                if (aIsSpend !== bIsSpend) return aIsSpend - bIsSpend;
                return compareCodePointDesc(a.id, b.id);
              });

              const victim = candidates[0];
              const victimMs = parseIsoTimestampMs(victim.updated_at);
              const resolveStamp = new Date(
                Math.max(resolveNowBase, Number.isFinite(victimMs) ? victimMs + 1000 : resolveNowBase),
              ).toISOString();

              await db.runAsync(
                'UPDATE savings_pot_operations SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
                resolveStamp,
                resolveStamp,
                victim.id,
              );
              await enqueueOutboxChangeIfLinked(db, {
                entityType: 'savings_pot_operation',
                entityId: victim.id,
                operation: 'delete',
                localUpdatedAt: resolveStamp,
              });
              working.delete(victim.id);
              detachedVictims.push(victim);
              detachedThisPass = true;
              break;
            }
            if (!detachedThisPass) break;
            negatives = computeNegativePairs();
          }

          if (detachedVictims.length > 0) {
            const potIds = Array.from(
              new Set(
                detachedVictims
                  .map((v) => v.source_pot_id)
                  .filter((id): id is string => Boolean(id)),
              ),
            );
            const potNamesById = new Map<string, string>();
            if (potIds.length > 0 && hasPotsTable) {
              const potPh = potIds.map(() => '?').join(', ');
              const potRows = await db.getAllAsync<Pick<SavingsPotRow, 'id' | 'name'>>(
                `SELECT id, name FROM savings_pots WHERE id IN (${potPh})`,
                ...potIds,
              );
              for (const pr of potRows) {
                potNamesById.set(pr.id, pr.name);
              }
            }
            const affectedPotNames = Array.from(
              new Set(
                potIds.map((id) => potNamesById.get(id) ?? id),
              ),
            ).join(', ');
            const hasDetachedSpend = detachedVictims.some(
              (v) => v.operation_type === 'expense_spend',
            );
            const notifBody = hasDetachedSpend
              ? `Detached ${detachedVictims.length} conflicting savings pot operation(s)${
                  affectedPotNames ? ` on ${affectedPotNames}` : ''
                } because concurrent offline updates exceeded available pot funds. Your underlying expense transactions remain intact in the account ledger.`
              : `Detached ${detachedVictims.length} conflicting savings pot movement(s)${
                  affectedPotNames ? ` on ${affectedPotNames}` : ''
                } because concurrent offline updates exceeded available pot funds, preserving earlier pot spending history.`;

            const notifStamp = new Date().toISOString();
            await db.runAsync(
              `INSERT INTO notifications (id, type, title, body, is_read, metadata_json, created_at)
               VALUES (?, 'system', ?, ?, 0, ?, ?)`,
              generateUUID(),
              'Savings pot sync conflict resolved',
              notifBody,
              JSON.stringify({
                event: 'pot_sync_overdraft_resolved',
                detachedOperationIds: detachedVictims.map((v) => v.id),
                detachedOperationTypes: detachedVictims.map((v) => v.operation_type),
              }),
              notifStamp,
            );
          }
        }
      }
    });
  }

  async demoteAccountDefaultFromSync(accountId: string, updatedAt?: string): Promise<void> {
    const db = await this.getDb();
    await runInSerializedTransaction(db, async () => {
      if (updatedAt) {
        await db.runAsync(
          'UPDATE accounts SET is_default = 0, updated_at = ? WHERE id = ? AND is_default = 1',
          updatedAt,
          accountId,
        );
      } else {
        await db.runAsync(
          'UPDATE accounts SET is_default = 0 WHERE id = ? AND is_default = 1',
          accountId,
        );
      }
    });
  }

  async resetWorkspaceForAccountSwitch(targetUser: {
    userId: string;
    email: string | null;
  }): Promise<void> {
    const db = await this.getDb();

    await runInSerializedTransaction(db, async () => {
      await db.runAsync('DELETE FROM sync_outbox');
      if (await hasTable(db, 'sync_conflicts')) {
        await db.runAsync('DELETE FROM sync_conflicts');
      }
      await db.runAsync('DELETE FROM media_sync_map');
      if (await hasTable(db, 'savings_pot_operations')) {
        await db.runAsync('DELETE FROM savings_pot_operations');
      }
      if (await hasTable(db, 'savings_pots')) {
        await db.runAsync('DELETE FROM savings_pots');
      }
      if (await hasTable(db, 'transaction_tax_remote_active')) {
        await db.runAsync('DELETE FROM transaction_tax_remote_active');
      }
      if (await hasTable(db, 'transaction_taxes')) {
        await db.runAsync('DELETE FROM transaction_taxes');
      }
      await db.runAsync('DELETE FROM transaction_tags');
      await db.runAsync('DELETE FROM transfers');
      await db.runAsync('DELETE FROM transactions');
      await db.runAsync('DELETE FROM budgets');
      await db.runAsync('DELETE FROM tags');
      await db.runAsync('DELETE FROM payment_methods');
      await db.runAsync('DELETE FROM categories');
      await db.runAsync('DELETE FROM accounts');
      await db.runAsync('DELETE FROM notifications');
      await db.runAsync('DELETE FROM app_settings');

      await seedDefaultSettings(db);
      await seedDefaultPaymentMethods(db);
      await seedDefaultCurrencies(db);
      await seedV2DefaultCategoriesSafely(db);
      await ensureDefaultCashAccountRow(db, {
        currencyCode: DEFAULT_CURRENCY_CODE,
        primaryCurrencyCode: DEFAULT_CURRENCY_CODE,
      });

      await db.runAsync(
        `UPDATE sync_state
         SET linked_user_id = ?,
             linked_user_email = ?,
             migration_completed_at = NULL,
             last_synced_at = NULL,
             last_error = NULL,
             sync_status = 'idle',
             cursors_json = '{}'
         WHERE id = 1`,
        targetUser.userId,
        targetUser.email,
      );

      await db.runAsync(
        `UPDATE entitlement_cache
         SET user_id = ?, tier = 'free', status = 'active', expires_at = NULL, source = 'default', updated_at = NULL
         WHERE id = 1`,
        targetUser.userId,
      );
    });
  }

  async getMediaMapEntriesByState(
    syncState: 'pending_upload' | 'synced' | 'pending_delete',
  ): Promise<MediaSyncMapRow[]> {
    const db = await this.getDb();
    return db.getAllAsync<MediaSyncMapRow>(
      'SELECT * FROM media_sync_map WHERE sync_state = ?',
      syncState,
    );
  }

  async getMediaMapByLocalPath(localPath: string): Promise<MediaSyncMapRow | null> {
    const db = await this.getDb();
    return db.getFirstAsync<MediaSyncMapRow>(
      'SELECT * FROM media_sync_map WHERE local_path = ? LIMIT 1',
      localPath,
    );
  }

  async getMediaMapByRemotePath(remotePath: string): Promise<MediaSyncMapRow | null> {
    const db = await this.getDb();
    return db.getFirstAsync<MediaSyncMapRow>(
      'SELECT * FROM media_sync_map WHERE remote_path = ? LIMIT 1',
      remotePath,
    );
  }

  async upsertMediaMap(row: MediaSyncMapRow): Promise<void> {
    const db = await this.getDb();
    await db.runAsync(
      `INSERT INTO media_sync_map (
        local_path, entity_type, entity_id, remote_path, user_id, content_hash, sync_state, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(local_path) DO UPDATE SET
        entity_type = excluded.entity_type,
        entity_id = excluded.entity_id,
        remote_path = excluded.remote_path,
        user_id = excluded.user_id,
        content_hash = excluded.content_hash,
        sync_state = excluded.sync_state,
        updated_at = excluded.updated_at`,
      row.local_path,
      row.entity_type,
      row.entity_id,
      row.remote_path,
      row.user_id,
      row.content_hash,
      row.sync_state,
      row.updated_at,
    );
  }

  async deleteMediaMapEntry(localPath: string): Promise<void> {
    const db = await this.getDb();
    await db.runAsync('DELETE FROM media_sync_map WHERE local_path = ?', localPath);
  }

  async getEntitlementCache(): Promise<UserEntitlement> {
    const db = await this.getDb();
    const row = await db.getFirstAsync<EntitlementCacheRow>(
      'SELECT * FROM entitlement_cache WHERE id = 1 LIMIT 1',
    );
    if (!row) {
      return {
        userId: null,
        tier: 'free',
        status: 'active',
        expiresAt: null,
        source: 'default',
        updatedAt: null,
      };
    }
    return {
      userId: row.user_id ?? null,
      tier: row.tier ?? 'free',
      status: row.status ?? 'active',
      expiresAt: row.expires_at ?? null,
      source: row.source ?? 'default',
      updatedAt: row.updated_at ?? null,
    };
  }

  async saveEntitlementCache(entitlement: UserEntitlement): Promise<void> {
    const db = await this.getDb();
    await db.runAsync(
      `INSERT INTO entitlement_cache (
        id, user_id, tier, status, expires_at, source, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        user_id = excluded.user_id,
        tier = excluded.tier,
        status = excluded.status,
        expires_at = excluded.expires_at,
        source = excluded.source,
        updated_at = excluded.updated_at`,
      entitlement.userId,
      entitlement.tier,
      entitlement.status,
      entitlement.expiresAt,
      entitlement.source,
      entitlement.updatedAt ?? new Date().toISOString(),
    );
  }

  async hasUserFinancialData(): Promise<boolean> {
    const db = await this.getDb();
    const txCount = await db.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM transactions WHERE deleted_at IS NULL',
    );
    if ((txCount?.cnt ?? 0) > 0) return true;

    const transferCount = await db.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM transfers WHERE deleted_at IS NULL',
    );
    if ((transferCount?.cnt ?? 0) > 0) return true;

    if (await hasTable(db, 'savings_pots')) {
      const potCount = await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM savings_pots WHERE deleted_at IS NULL',
      );
      if ((potCount?.cnt ?? 0) > 0) return true;
    }

    if (await hasTable(db, 'savings_pot_operations')) {
      const potOpCount = await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM savings_pot_operations WHERE deleted_at IS NULL',
      );
      if ((potOpCount?.cnt ?? 0) > 0) return true;
    }

    const budgetCount = await db.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM budgets WHERE deleted_at IS NULL',
    );
    if ((budgetCount?.cnt ?? 0) > 0) return true;

    const tagCount = await db.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM tags WHERE deleted_at IS NULL',
    );
    if ((tagCount?.cnt ?? 0) > 0) return true;

    const customCatCount = await db.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM categories WHERE is_default = 0 AND deleted_at IS NULL',
    );
    if ((customCatCount?.cnt ?? 0) > 0) return true;

    const customPmCount = await db.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM payment_methods WHERE is_builtin = 0 AND deleted_at IS NULL',
    );
    if ((customPmCount?.cnt ?? 0) > 0) return true;

    const customAccountCount = await db.getFirstAsync<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM accounts
       WHERE deleted_at IS NULL
         AND (
           is_default = 0
           OR type <> 'cash'
           OR is_savings_account = 1
           OR opening_balance_minor > 0
           OR opening_debt_minor > 0
           OR credit_limit_minor IS NOT NULL
           OR is_archived = 1
         )`,
    );
    if ((customAccountCount?.cnt ?? 0) > 0) return true;

    const settings = await db.getFirstAsync<Pick<AppSettingsRow, 'opening_balance_minor'>>(
      'SELECT opening_balance_minor FROM app_settings WHERE id = 1 LIMIT 1',
    );
    return (settings?.opening_balance_minor ?? 0) > 0;
  }
}
