import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import { runMigrations } from '@/database/migrations';
import { createRepositories } from '@/database/repositories/factory';
import { isLocalRelativeImagePath } from '@/services/images/mediaPathUtils';
import type { AppSettings, Category, Transaction, UserEntitlement } from '@/types/models';
import {
  buildCategoryPickerItems,
  computeModalCardMaxHeight,
} from '@/utils/modalPickerLayout';
import {
  evaluateProfileCompletion,
  reconcileLocalAndRemoteProfile,
  shouldPromptProfileCompletion,
} from '@/utils/profile';
import { injectTransactionsSignInReminder } from '@/utils/transactionReminder';
import { validateBackupPayload } from '@/utils/validation';

// Define __DEV__ before Expo packages load dynamically inside Bun
(globalThis as { __DEV__?: boolean }).__DEV__ = false;

const mockSecureStoreMap = new Map<string, string>();
const mockAsyncStorageMap = new Map<string, string>();
const mockFiles = new Map<string, Uint8Array>();

let mockNetOnline = true;
let mockGoogleConfigCalls: Record<string, unknown>[] = [];
let mockGoogleSignInBehavior: () => Promise<unknown> = async () => ({
  type: 'cancelled',
  data: null,
});
let mockGoogleHasPlayServices: (opts?: Record<string, unknown>) => Promise<boolean> = async () =>
  true;
let mockGoogleSignOutCount = 0;

function createBunSqliteAdapter(): SqlDatabaseAdapter {
  const raw = new Database(':memory:');
  return {
    async execAsync(source: string) {
      raw.exec(source);
    },
    async runAsync(source: string, ...params: SqlBindValue[]) {
      const stmt = raw.prepare(source);
      const res = stmt.run(...params);
      return {
        changes: res.changes,
        lastInsertRowId: Number(res.lastInsertRowid),
      };
    },
    async getFirstAsync<T>(source: string, ...params: SqlBindValue[]) {
      const stmt = raw.prepare(source);
      return (stmt.get(...params) as T | undefined) ?? null;
    },
    async getAllAsync<T>(source: string, ...params: SqlBindValue[]) {
      const stmt = raw.prepare(source);
      return stmt.all(...params) as T[];
    },
    async withTransactionAsync(task: () => Promise<void>) {
      raw.exec('BEGIN');
      try {
        await task();
        raw.exec('COMMIT');
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

let activeTestDb: SqlDatabaseAdapter | null = null;

// In-memory Supabase remote state for end-to-end sync, media, auth, & analytics tests
interface MockRemoteState {
  tables: Record<string, Record<string, unknown>[]>;
  storage: Map<string, { bytes: Uint8Array; contentType: string }>;
  removedPaths: string[];
  uploadCount: number;
  analyticsInserts: Record<string, unknown>[];
  nextUpsertErrorTable: string | null;
  simulateMissingDeleteRpc: boolean;
  deleteRpcCalls: number;
  simulateMissingReplaceTaxRpc: boolean;
  replaceTaxRpcCalls: { fn: string; args: Record<string, unknown> }[];
  taxUpsertCalls: Record<string, unknown>[][];
  replaceTaxRpcErrorHandler:
    | ((args: Record<string, unknown>) => { code?: string; status?: number; message?: string } | null)
    | null;
  taxUpsertErrorHandler:
    | ((rows: Record<string, unknown>[]) => { code?: string; status?: number; message?: string } | null)
    | null;
  sessionUser: {
    id: string;
    email?: string | null;
    created_at?: string | null;
    last_sign_in_at?: string | null;
    user_metadata?: Record<string, unknown>;
  } | null;
  simulateSessionPersistFailure: boolean;
  signInWithIdTokenHandler: (params: {
    provider: string;
    token: string;
    nonce?: string;
  }) => Promise<{
    data: {
      user: {
        id: string;
        email?: string | null;
        created_at?: string | null;
        last_sign_in_at?: string | null;
        user_metadata?: Record<string, unknown>;
      } | null;
      session?: {
        access_token: string;
        user: {
          id: string;
          email?: string | null;
          created_at?: string | null;
          last_sign_in_at?: string | null;
          user_metadata?: Record<string, unknown>;
        };
      } | null;
    };
    error: { message: string } | null;
  }>;
}

const remoteState: MockRemoteState = {
  tables: {
    profiles: [],
    user_settings: [],
    accounts: [],
    categories: [],
    payment_methods: [],
    tags: [],
    budgets: [],
    transactions: [],
    transfers: [],
    savings_pots: [],
    savings_pot_operations: [],
    transaction_tags: [],
    transaction_taxes: [],
    analytics_events: [],
    user_entitlements: [],
  },
  storage: new Map(),
  removedPaths: [],
  uploadCount: 0,
  analyticsInserts: [],
  nextUpsertErrorTable: null,
  simulateMissingDeleteRpc: false,
  deleteRpcCalls: 0,
  simulateMissingReplaceTaxRpc: false,
  replaceTaxRpcCalls: [],
  taxUpsertCalls: [],
  replaceTaxRpcErrorHandler: null,
  taxUpsertErrorHandler: null,
  sessionUser: null,
  simulateSessionPersistFailure: false,
  signInWithIdTokenHandler: async () => ({
    data: { user: null, session: null },
    error: { message: 'Not configured' },
  }),
};

function resetRemoteState() {
  for (const key of Object.keys(remoteState.tables)) {
    remoteState.tables[key] = [];
  }
  remoteState.storage.clear();
  remoteState.removedPaths = [];
  remoteState.uploadCount = 0;
  remoteState.analyticsInserts = [];
  remoteState.nextUpsertErrorTable = null;
  remoteState.simulateMissingDeleteRpc = false;
  remoteState.deleteRpcCalls = 0;
  remoteState.simulateMissingReplaceTaxRpc = false;
  remoteState.replaceTaxRpcCalls = [];
  remoteState.taxUpsertCalls = [];
  remoteState.replaceTaxRpcErrorHandler = null;
  remoteState.taxUpsertErrorHandler = null;
  remoteState.sessionUser = null;
  remoteState.simulateSessionPersistFailure = false;
}

function getConflictKeys(table: string): string[] {
  switch (table) {
    case 'profiles':
    case 'user_settings':
    case 'user_entitlements':
      return ['user_id'];
    case 'transaction_tags':
      return ['user_id', 'transaction_id', 'tag_id'];
    default:
      return ['user_id', 'id'];
  }
}

function createMockSupabaseClient() {
  return {
    auth: {
      startAutoRefresh: async () => {},
      stopAutoRefresh: async () => {},
      getSession: async () => ({
        data: {
          session: remoteState.sessionUser
            ? { access_token: 'mock-session-access', user: remoteState.sessionUser }
            : null,
        },
        error: null,
      }),
      signInWithIdToken: async (params: { provider: string; token: string; nonce?: string }) => {
        const res = await remoteState.signInWithIdTokenHandler(params);
        if (!res.error && res.data.user && res.data.session && !remoteState.simulateSessionPersistFailure) {
          remoteState.sessionUser = res.data.user;
        }
        return res;
      },
      signOut: async () => {
        remoteState.sessionUser = null;
        return { error: null };
      },
    },
    storage: {
      from: (_bucket: string) => ({
        upload: async (
          remotePath: string,
          bytes: Uint8Array,
          opts?: { contentType?: string },
        ) => {
          remoteState.uploadCount += 1;
          remoteState.storage.set(remotePath, {
            bytes: new Uint8Array(bytes),
            contentType: opts?.contentType ?? 'image/jpeg',
          });
          return { data: { path: remotePath }, error: null };
        },
        download: async (remotePath: string) => {
          const entry = remoteState.storage.get(remotePath);
          if (!entry) {
            return { data: null, error: { message: 'Object not found' } };
          }
          return {
            data: {
              type: entry.contentType,
              arrayBuffer: async () => {
                const buf = new ArrayBuffer(entry.bytes.byteLength);
                new Uint8Array(buf).set(entry.bytes);
                return buf;
              },
            },
            error: null,
          };
        },
        list: async (prefix = '') => {
          const items: { name: string }[] = [];
          const normalizedPrefix = prefix ? `${prefix}/` : '';
          for (const key of remoteState.storage.keys()) {
            if (key.startsWith(normalizedPrefix)) {
              const name = key.slice(normalizedPrefix.length);
              if (name && !name.includes('/')) {
                items.push({ name });
              }
            }
          }
          return { data: items, error: null };
        },
        remove: async (paths: string[]) => {
          for (const p of paths) {
            remoteState.removedPaths.push(p);
            remoteState.storage.delete(p);
          }
          return { data: paths, error: null };
        },
      }),
    },
    rpc: async (fnName: string, args: Record<string, unknown> = {}) => {
      if (fnName === 'delete_own_account') {
        remoteState.deleteRpcCalls += 1;
        if (remoteState.simulateMissingDeleteRpc) {
          return {
            data: null,
            error: {
              code: 'PGRST202',
              message: 'Could not find the function public.delete_own_account() in the schema cache',
            },
          };
        }
        const uid = remoteState.sessionUser?.id;
        if (!uid) {
          return { data: null, error: { message: 'Not authenticated' } };
        }
        for (const table of Object.keys(remoteState.tables)) {
          if (table === 'analytics_events') {
            remoteState.tables[table] = remoteState.tables[table].map((r) =>
              r.user_id === uid ? { ...r, user_id: null } : r,
            );
          } else {
            remoteState.tables[table] = remoteState.tables[table].filter((r) => r.user_id !== uid);
          }
        }
        remoteState.sessionUser = null;
        return { data: null, error: null };
      }

      if (fnName === 'replace_transaction_taxes') {
        remoteState.replaceTaxRpcCalls.push({
          fn: fnName,
          args: JSON.parse(JSON.stringify(args)) as Record<string, unknown>,
        });

        if (remoteState.simulateMissingReplaceTaxRpc) {
          return {
            data: null,
            error: {
              code: 'PGRST202',
              message:
                'Could not find the function public.replace_transaction_taxes(p_components, p_new_amount_minor, p_new_type, p_transaction_id) in the schema cache',
            },
          };
        }

        if (remoteState.replaceTaxRpcErrorHandler) {
          const injected = remoteState.replaceTaxRpcErrorHandler(args);
          if (injected) {
            return { data: null, error: injected };
          }
        }

        const uid = remoteState.sessionUser?.id;
        if (!uid) {
          return { data: null, error: { code: '42501', message: 'Not authenticated' } };
        }

        const txId = args.p_transaction_id;
        const components = args.p_components;
        const newAmountRaw = args.p_new_amount_minor ?? null;
        const newTypeRaw = args.p_new_type ?? null;
        const expectedActiveIdsRaw = args.p_expected_active_ids;
        if (typeof txId !== 'string' || !txId) {
          return { data: null, error: { code: 'P0001', message: 'Invalid transaction_id' } };
        }
        if (!Array.isArray(components)) {
          return {
            data: null,
            error: { code: 'P0001', message: 'p_components must be a JSON array' },
          };
        }
        if (expectedActiveIdsRaw === null || expectedActiveIdsRaw === undefined) {
          return {
            data: null,
            error: { code: 'P0001', message: 'p_expected_active_ids is required' },
          };
        }
        if (!Array.isArray(expectedActiveIdsRaw)) {
          return {
            data: null,
            error: { code: 'P0001', message: 'p_expected_active_ids must be an array' },
          };
        }
        const expectedSet = new Set<string>();
        for (const rawId of expectedActiveIdsRaw) {
          if (typeof rawId !== 'string' || rawId.trim().length === 0) {
            return {
              data: null,
              error: {
                code: 'P0001',
                message: 'p_expected_active_ids must not contain null or blank elements',
              },
            };
          }
          expectedSet.add(rawId);
        }
        const expectedSorted = Array.from(expectedSet).sort();

        const txRows = (remoteState.tables.transactions = remoteState.tables.transactions ?? []);
        const txIdx = txRows.findIndex((r) => r.user_id === uid && r.id === txId);
        if (txIdx < 0) {
          return { data: null, error: { code: 'P0001', message: 'Transaction not found' } };
        }

        // Optimistic concurrency snapshot check (matches migration 012 FOR UPDATE check)
        const currentRemoteTaxes = (remoteState.tables.transaction_taxes ?? []).filter(
          (r) => r.user_id === uid && r.transaction_id === txId && !r.deleted_at,
        );
        const actualSorted = currentRemoteTaxes.map((r) => String(r.id)).sort();
        if (
          expectedSorted.length !== actualSorted.length ||
          expectedSorted.some((id, idx) => id !== actualSorted[idx])
        ) {
          return {
            data: null,
            error: {
              code: '40001',
              message: `TAX_SNAPSHOT_MISMATCH: Active remote tax components changed concurrently (expected=${expectedSorted.join(',')} actual=${actualSorted.join(',')})`,
            },
          };
        }

        const txRow = txRows[txIdx]!;
        const targetAmount =
          newAmountRaw !== null ? Number(newAmountRaw) : Number(txRow.amount_minor);
        const targetType = newTypeRaw !== null ? String(newTypeRaw) : String(txRow.type);

        // Upfront validation matching migration 012
        const seenIds = new Set<string>();
        const seenStd = new Set<string>();
        const seenCustom = new Set<string>();
        let activeCount = 0;
        let activeSum = 0;
        const activeSlots = new Map<
          string,
          { tax_type: string; custom_name_key: string | null; amount_minor: number }
        >();

        for (const rawElem of components) {
          const elem = rawElem as Record<string, unknown>;
          const id = String(elem.id ?? '');
          const taxType = String(elem.tax_type ?? '');
          const customName = typeof elem.custom_name === 'string' ? elem.custom_name : null;
          const customNameKey =
            typeof elem.custom_name_key === 'string' ? elem.custom_name_key : null;
          const amountMinor = Number(elem.amount_minor);
          const deletedAt = typeof elem.deleted_at === 'string' ? elem.deleted_at : null;

          if (!id || seenIds.has(id)) {
            return { data: null, error: { code: 'P0001', message: 'Duplicate or empty tax id' } };
          }
          seenIds.add(id);
          if (!['cgst', 'sgst', 'igst', 'other'].includes(taxType)) {
            return { data: null, error: { code: 'P0001', message: 'Invalid tax_type' } };
          }
          if (!Number.isInteger(amountMinor) || amountMinor < 0) {
            return {
              data: null,
              error: { code: 'P0001', message: 'Tax amount_minor must be a non-negative integer' },
            };
          }
          if (taxType === 'other') {
            if (!customName || !customNameKey || ['cgst', 'sgst', 'igst'].includes(customNameKey)) {
              return {
                data: null,
                error: { code: 'P0001', message: 'Custom tax name key is invalid or reserved' },
              };
            }
          } else if (customName !== null || customNameKey !== null) {
            return {
              data: null,
              error: {
                code: 'P0001',
                message: 'Standard tax components must not include custom_name or custom_name_key',
              },
            };
          }

          if (deletedAt === null) {
            if (taxType === 'other') {
              if (seenCustom.has(customNameKey!)) {
                return {
                  data: null,
                  error: {
                    code: '23505',
                    message: `Duplicate custom tax name "${customName}" (idx_transaction_taxes_active_custom_name_key)`,
                  },
                };
              }
              seenCustom.add(customNameKey!);
            } else {
              if (seenStd.has(taxType)) {
                return {
                  data: null,
                  error: {
                    code: '23505',
                    message: `Duplicate ${taxType.toUpperCase()} tax component (idx_transaction_taxes_active_std_type)`,
                  },
                };
              }
              seenStd.add(taxType);
            }
            activeCount += 1;
            activeSum += amountMinor;
            activeSlots.set(id, { tax_type: taxType, custom_name_key: customNameKey, amount_minor: amountMinor });
          }
        }

        if (activeCount > 0) {
          if (txRow.deleted_at) {
            return {
              data: null,
              error: {
                code: 'P0001',
                message: 'Tax components require an active income or expense transaction',
              },
            };
          }
          if (!['income', 'expense'].includes(targetType)) {
            return {
              data: null,
              error: {
                code: 'P0001',
                message: 'Tax components are only supported for income and expense transactions',
              },
            };
          }
          if (activeSum > targetAmount) {
            return {
              data: null,
              error: {
                code: 'P0001',
                message: 'Combined tax amount exceeds transaction total',
              },
            };
          }
        }

        const nowIso = new Date().toISOString();
        const taxRows = (remoteState.tables.transaction_taxes =
          remoteState.tables.transaction_taxes ?? []);
        const stagedTaxRows = taxRows.map((r) => ({ ...r }));

        // Phase 1: staged soft-delete of removed / slot-changed rows + lower shrinking rows
        for (const existing of stagedTaxRows) {
          if (existing.user_id !== uid || existing.transaction_id !== txId || existing.deleted_at) {
            continue;
          }
          const slot = activeSlots.get(String(existing.id));
          if (!slot) {
            existing.deleted_at = nowIso;
            existing.updated_at = nowIso;
          } else if (
            slot.tax_type !== existing.tax_type ||
            (slot.custom_name_key ?? null) !== (existing.custom_name_key ?? null)
          ) {
            existing.deleted_at = nowIso;
            existing.updated_at = nowIso;
          } else if (slot.amount_minor < Number(existing.amount_minor)) {
            existing.amount_minor = slot.amount_minor;
            existing.updated_at = nowIso;
          }
        }

        // Phase 2: optional parent update
        if (newAmountRaw !== null || newTypeRaw !== null) {
          txRows[txIdx] = {
            ...txRow,
            amount_minor: targetAmount,
            type: targetType,
            updated_at: nowIso,
            server_updated_at: nowIso,
          };
        }

        // Phase 3: upsert exact desired rows preserving IDs and existing created_at
        for (const rawElem of components) {
          const elem = rawElem as Record<string, unknown>;
          const id = String(elem.id);
          const idx = stagedTaxRows.findIndex((r) => r.user_id === uid && r.id === id);
          if (idx >= 0) {
            const existing = stagedTaxRows[idx]!;
            stagedTaxRows[idx] = {
              ...existing,
              tax_type: elem.tax_type,
              custom_name: elem.custom_name ?? null,
              custom_name_key: elem.custom_name_key ?? null,
              amount_minor: Number(elem.amount_minor),
              sort_order: Number(elem.sort_order ?? 0),
              deleted_at: elem.deleted_at ?? null,
              updated_at: elem.updated_at ?? nowIso,
              server_updated_at: nowIso,
            };
          } else {
            stagedTaxRows.push({
              user_id: uid,
              id,
              transaction_id: txId,
              tax_type: elem.tax_type,
              custom_name: elem.custom_name ?? null,
              custom_name_key: elem.custom_name_key ?? null,
              amount_minor: Number(elem.amount_minor),
              sort_order: Number(elem.sort_order ?? 0),
              deleted_at: elem.deleted_at ?? null,
              created_at: elem.created_at ?? nowIso,
              updated_at: elem.updated_at ?? nowIso,
              server_updated_at: nowIso,
            });
          }
        }

        remoteState.tables.transaction_taxes = stagedTaxRows;
        return {
          data: stagedTaxRows.filter((r) => r.user_id === uid && r.transaction_id === txId),
          error: null,
        };
      }

      return { data: null, error: { message: `Unknown rpc ${fnName}` } };
    },
    from: (table: string) => {
      const filters: ((row: Record<string, unknown>) => boolean)[] = [];
      const orderBys: { col: string; ascending: boolean }[] = [];
      let limitVal: number | null = null;
      let mode: 'select' | 'delete' = 'select';

      const builder = {
        select: (_cols?: string) => {
          mode = 'select';
          return builder;
        },
        delete: () => {
          mode = 'delete';
          return builder;
        },
        eq: (col: string, val: unknown) => {
          filters.push((row) => row[col] === val);
          return builder;
        },
        is: (col: string, val: unknown) => {
          filters.push((row) => (val === null ? row[col] === null || row[col] === undefined : row[col] === val));
          return builder;
        },
        gt: (col: string, val: unknown) => {
          filters.push((row) => String(row[col] ?? '') > String(val ?? ''));
          return builder;
        },
        gte: (col: string, val: unknown) => {
          filters.push((row) => String(row[col] ?? '') >= String(val ?? ''));
          return builder;
        },
        or: (expr: string) => {
          filters.push((row) => {
            // Supports keyset expressions like:
            // "server_updated_at.gt.X,and(server_updated_at.eq.X,id.gt.Y)"
            // or 3-tuple "server_updated_at.gt.X,and(server_updated_at.eq.X,transaction_id.gt.T),and(server_updated_at.eq.X,transaction_id.eq.T,tag_id.gt.G)"
            const parts: string[] = [];
            let depth = 0;
            let start = 0;
            for (let i = 0; i < expr.length; i += 1) {
              if (expr[i] === '(') depth += 1;
              else if (expr[i] === ')') depth -= 1;
              else if (expr[i] === ',' && depth === 0) {
                parts.push(expr.slice(start, i));
                start = i + 1;
              }
            }
            parts.push(expr.slice(start));

            const evalAtom = (atom: string): boolean => {
              const firstDot = atom.indexOf('.');
              const secondDot = atom.indexOf('.', firstDot + 1);
              const col = atom.slice(0, firstDot);
              const op = atom.slice(firstDot + 1, secondDot);
              const val = atom.slice(secondDot + 1);
              const rowVal = String(row[col] ?? '');
              if (op === 'gt') return rowVal > val;
              if (op === 'eq') return rowVal === val;
              return false;
            };

            return parts.some((part) => {
              if (part.startsWith('and(') && part.endsWith(')')) {
                const inner = part.slice(4, -1).split(',');
                return inner.every(evalAtom);
              }
              return evalAtom(part);
            });
          });
          return builder;
        },
        order: (col: string, opts?: { ascending?: boolean }) => {
          orderBys.push({ col, ascending: opts?.ascending !== false });
          return builder;
        },
        limit: (n: number) => {
          limitVal = n;
          return builder;
        },
        insert: async (payload: Record<string, unknown> | Record<string, unknown>[]) => {
          const items = Array.isArray(payload) ? payload : [payload];
          if (table === 'analytics_events') {
            remoteState.analyticsInserts.push(...items);
          }
          remoteState.tables[table] = remoteState.tables[table] ?? [];
          remoteState.tables[table].push(...items);
          return { data: items, error: null };
        },
        upsert: async (payload: Record<string, unknown> | Record<string, unknown>[]) => {
          if (remoteState.nextUpsertErrorTable === table) {
            return { data: null, error: { message: `Simulated upsert error on ${table}` } };
          }
          const items = Array.isArray(payload) ? payload : [payload];
          if (table === 'transaction_taxes') {
            remoteState.taxUpsertCalls.push(
              JSON.parse(JSON.stringify(items)) as Record<string, unknown>[],
            );
            if (remoteState.taxUpsertErrorHandler) {
              const injected = remoteState.taxUpsertErrorHandler(items);
              if (injected) {
                return { data: null, error: injected };
              }
            }
          }
          const tableRows = (remoteState.tables[table] = remoteState.tables[table] ?? []);
          const conflictKeys = getConflictKeys(table);
          const serverStamp = new Date().toISOString();

          const nextRows = tableRows.map((row) => ({ ...row }));
          for (const item of items) {
            if (table === 'accounts') {
              if (item.type === 'credit_card' && item.is_default === true) {
                return {
                  data: null,
                  error: {
                    code: '23514',
                    message:
                      'new row for relation "accounts" violates check constraint "chk_accounts_no_credit_card_default"',
                  },
                };
              }
            }

            const idx = nextRows.findIndex((existing) =>
              conflictKeys.every((k) => existing[k] === item[k]),
            );
            const stored: Record<string, unknown> = { ...item, server_updated_at: serverStamp };
            if (idx >= 0) {
              nextRows[idx] = stored;
            } else {
              nextRows.push(stored);
            }

            if (table === 'transactions' && idx >= 0) {
              const oldRow = tableRows[idx];
              const activePotSpend = (remoteState.tables.savings_pot_operations ?? []).find(
                (op) =>
                  op.user_id === stored.user_id &&
                  op.transaction_id === stored.id &&
                  op.operation_type === 'expense_spend' &&
                  !op.deleted_at,
              );
              if (activePotSpend) {
                if (stored.deleted_at) {
                  return {
                    data: null,
                    error: {
                      code: 'P0001',
                      message:
                        'Cannot soft-delete transaction while active pot spend operation exists (trg_transactions_pot_spend_guard)',
                    },
                  };
                }
                const targetAcc = (remoteState.tables.accounts ?? []).find(
                  (a) => a.user_id === stored.user_id && a.id === stored.account_id,
                );
                if (
                  stored.type !== 'expense' ||
                  String(stored.currency_code ?? '').trim().toUpperCase() !==
                    String(oldRow?.currency_code ?? '').trim().toUpperCase() ||
                  !stored.account_id ||
                  !targetAcc ||
                  Boolean(targetAcc.deleted_at) ||
                  targetAcc.type === 'credit_card'
                ) {
                  return {
                    data: null,
                    error: {
                      code: 'P0001',
                      message:
                        'Transactions linked to an active savings pot spend must remain valid asset-backed expenses (trg_transactions_pot_spend_guard)',
                    },
                  };
                }
              }

              // Guard active transaction_taxes sum/type/soft-delete (mirrors migration 012)
              const activeTaxes = (remoteState.tables.transaction_taxes ?? []).filter(
                (t) =>
                  t.user_id === stored.user_id &&
                  t.transaction_id === stored.id &&
                  !t.deleted_at,
              );
              if (activeTaxes.length > 0) {
                const activeSum = activeTaxes.reduce((sum, t) => sum + Number(t.amount_minor ?? 0), 0);
                if (stored.deleted_at) {
                  return {
                    data: null,
                    error: {
                      code: 'P0001',
                      message:
                        'Cannot soft-delete transaction while active tax components exist (trg_transactions_guard_active_taxes)',
                    },
                  };
                }
                if (!['income', 'expense'].includes(String(stored.type ?? ''))) {
                  return {
                    data: null,
                    error: {
                      code: 'P0001',
                      message:
                        'Tax components are only supported for income and expense transactions (trg_transactions_guard_active_taxes)',
                    },
                  };
                }
                if (activeSum > Number(stored.amount_minor ?? 0)) {
                  return {
                    data: null,
                    error: {
                      code: 'P0001',
                      message:
                        'Combined tax amount exceeds transaction total (trg_transactions_guard_active_taxes)',
                    },
                  };
                }
              }
            }

            if (table === 'transaction_taxes' && !stored.deleted_at) {
              const parent = (remoteState.tables.transactions ?? []).find(
                (tx) => tx.user_id === stored.user_id && tx.id === stored.transaction_id,
              );
              if (!parent || parent.deleted_at) {
                return {
                  data: null,
                  error: {
                    code: 'P0001',
                    message: 'Tax components require an active income or expense transaction',
                  },
                };
              }
              // Non-deferrable partial unique indexes checked per row
              if (stored.tax_type === 'other') {
                const dupCustom = nextRows.find(
                  (other) =>
                    other.user_id === stored.user_id &&
                    other.transaction_id === stored.transaction_id &&
                    other.id !== stored.id &&
                    !other.deleted_at &&
                    other.tax_type === 'other' &&
                    other.custom_name_key === stored.custom_name_key,
                );
                if (dupCustom) {
                  return {
                    data: null,
                    error: {
                      code: '23505',
                      message:
                        'duplicate key value violates unique constraint "idx_transaction_taxes_active_custom_name_key"',
                    },
                  };
                }
              } else {
                const dupStd = nextRows.find(
                  (other) =>
                    other.user_id === stored.user_id &&
                    other.transaction_id === stored.transaction_id &&
                    other.id !== stored.id &&
                    !other.deleted_at &&
                    other.tax_type === stored.tax_type,
                );
                if (dupStd) {
                  return {
                    data: null,
                    error: {
                      code: '23505',
                      message:
                        'duplicate key value violates unique constraint "idx_transaction_taxes_active_std_type"',
                    },
                  };
                }
              }
              const txSum = nextRows
                .filter(
                  (t) =>
                    t.user_id === stored.user_id &&
                    t.transaction_id === stored.transaction_id &&
                    !t.deleted_at,
                )
                .reduce((acc, t) => acc + Number(t.amount_minor ?? 0), 0);
              if (txSum > Number(parent.amount_minor ?? 0)) {
                return {
                  data: null,
                  error: {
                    code: 'P0001',
                    message: 'Combined tax amount exceeds transaction total',
                  },
                };
              }
            }

            if (
              table === 'savings_pot_operations' &&
              stored.operation_type === 'expense_spend' &&
              stored.transaction_id &&
              !stored.deleted_at
            ) {
              const dupTxSpend = nextRows.find(
                (other) =>
                  other.user_id === stored.user_id &&
                  other.id !== stored.id &&
                  other.transaction_id === stored.transaction_id &&
                  !other.deleted_at,
              );
              if (dupTxSpend) {
                return {
                  data: null,
                  error: {
                    code: '23505',
                    message:
                      'duplicate key value violates unique constraint "idx_savings_pot_ops_user_unique_active_tx"',
                  },
                };
              }
            }

            if (table === 'accounts' && stored.is_default === true && !stored.deleted_at) {
              const cur = String(stored.currency_code ?? '').trim().toUpperCase();
              const dup = nextRows.find(
                (other) =>
                  other.user_id === stored.user_id &&
                  other.id !== stored.id &&
                  other.is_default === true &&
                  !other.deleted_at &&
                  String(other.currency_code ?? '').trim().toUpperCase() === cur,
              );
              if (dup) {
                return {
                  data: null,
                  error: {
                    code: '23505',
                    message:
                      'duplicate key value violates unique constraint "idx_accounts_user_unique_default_currency"',
                  },
                };
              }
            }
          }

          remoteState.tables[table] = nextRows;
          return { data: items, error: null };
        },
        then: (
          resolve: (value: { data: unknown[]; error: null }) => unknown,
        ) => {
          if (mode === 'delete') {
            const existing = remoteState.tables[table] ?? [];
            remoteState.tables[table] = existing.filter(
              (row) => !filters.every((f) => f(row)),
            );
            return Promise.resolve(resolve({ data: [], error: null }));
          }

          let rows = [...(remoteState.tables[table] ?? [])];
          for (const f of filters) {
            rows = rows.filter(f);
          }
          if (orderBys.length > 0) {
            rows.sort((a, b) => {
              for (const o of orderBys) {
                const av = String(a[o.col] ?? '');
                const bv = String(b[o.col] ?? '');
                if (av !== bv) {
                  return o.ascending ? av.localeCompare(bv) : bv.localeCompare(av);
                }
              }
              return 0;
            });
          }
          if (limitVal !== null) {
            rows = rows.slice(0, limitVal);
          }
          return Promise.resolve(resolve({ data: rows, error: null }));
        },
      };

      return builder;
    },
  };
}

mock.module('react-native-get-random-values', () => ({}));

mock.module('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => {} }),
  },
}));

mock.module('expo-constants', () => ({
  default: { expoConfig: { version: '5.0.0' } },
}));

mock.module('expo-secure-store', () => ({
  getItemAsync: async (key: string) => mockSecureStoreMap.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    mockSecureStoreMap.set(key, value);
  },
}));

mock.module('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => mockAsyncStorageMap.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      mockAsyncStorageMap.set(key, value);
    },
    removeItem: async (key: string) => {
      mockAsyncStorageMap.delete(key);
    },
  },
}));

mock.module('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA256' },
  getRandomBytes: (length: number) => {
    const out = new Uint8Array(length);
    crypto.getRandomValues(out);
    return out;
  },
  randomUUID: () => crypto.randomUUID(),
  digestStringAsync: async (_alg: string, value: string) => {
    const data = new TextEncoder().encode(value);
    const hash = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  },
  digest: async (_alg: string, buf: ArrayBuffer) => crypto.subtle.digest('SHA-256', buf),
}));

mock.module('expo-network', () => ({
  getNetworkStateAsync: async () => ({
    isConnected: mockNetOnline,
    isInternetReachable: mockNetOnline,
  }),
}));

mock.module('expo-file-system', () => {
  class MockDirectory {
    pathParts: string[];
    constructor(...parts: unknown[]) {
      this.pathParts = parts.map((p) => String(p));
    }
    get exists() {
      const prefix = `${this.pathParts.join('/')}/`;
      return Array.from(mockFiles.keys()).some((k) => k.startsWith(prefix));
    }
    create() {}
    delete() {
      const prefix = `${this.pathParts.join('/')}/`;
      for (const k of Array.from(mockFiles.keys())) {
        if (k.startsWith(prefix)) mockFiles.delete(k);
      }
    }
  }

  class MockFile {
    key: string;
    constructor(...parts: unknown[]) {
      this.key = parts
        .map((p) => (p instanceof MockDirectory ? p.pathParts.join('/') : String(p)))
        .join('/');
    }
    get uri() {
      return `file://${this.key}`;
    }
    get exists() {
      return mockFiles.has(this.key);
    }
    get size() {
      return mockFiles.get(this.key)?.byteLength ?? 0;
    }
    create() {}
    write(bytes: Uint8Array) {
      mockFiles.set(this.key, new Uint8Array(bytes));
    }
    delete() {
      mockFiles.delete(this.key);
    }
    copy(dest: MockFile) {
      const src = mockFiles.get(this.key);
      if (src) mockFiles.set(dest.key, new Uint8Array(src));
    }
    async base64() {
      const bytes = mockFiles.get(this.key) ?? new Uint8Array(0);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 1) {
        bin += String.fromCharCode(bytes[i]);
      }
      return btoa(bin);
    }
  }

  return {
    Directory: MockDirectory,
    File: MockFile,
    Paths: { document: '/mockdoc' },
  };
});

mock.module('expo-image-picker', () => ({
  getMediaLibraryPermissionsAsync: async () => ({ granted: true }),
  requestMediaLibraryPermissionsAsync: async () => ({ granted: true }),
  launchImageLibraryAsync: async () => ({ canceled: true }),
}));

mock.module('expo-localization', () => ({
  getLocales: () => [{ regionCode: 'IN', currencyCode: 'INR' }],
}));

mock.module('expo-document-picker', () => ({
  getDocumentAsync: async () => ({ canceled: true }),
}));

mock.module('expo-sharing', () => ({
  isAvailableAsync: async () => false,
  shareAsync: async () => {},
}));

mock.module('@/database', () => ({
  initializeDatabase: async () => {
    if (!activeTestDb) {
      activeTestDb = createBunSqliteAdapter();
      await runMigrations(activeTestDb);
    }
    return activeTestDb;
  },
  getDatabase: async () => {
    if (!activeTestDb) {
      activeTestDb = createBunSqliteAdapter();
      await runMigrations(activeTestDb);
    }
    return activeTestDb;
  },
}));

mock.module('@supabase/supabase-js', () => ({
  createClient: () => createMockSupabaseClient(),
}));

mock.module('@react-native-google-signin/google-signin', () => ({
  GoogleSignin: {
    configure: (params: Record<string, unknown>) => {
      mockGoogleConfigCalls.push(params);
    },
    hasPlayServices: (opts?: Record<string, unknown>) => mockGoogleHasPlayServices(opts),
    signIn: () => mockGoogleSignInBehavior(),
    signOut: async () => {
      mockGoogleSignOutCount += 1;
    },
  },
  isCancelledResponse: (res: { type?: string }) => res?.type === 'cancelled',
  isErrorWithCode: (err: unknown) =>
    Boolean(err && typeof err === 'object' && 'code' in err),
  isSuccessResponse: (res: { type?: string; data?: unknown }) =>
    res?.type === 'success' && Boolean(res?.data),
  statusCodes: {
    SIGN_IN_CANCELLED: 'SIGN_IN_CANCELLED',
    PLAY_SERVICES_NOT_AVAILABLE: 'PLAY_SERVICES_NOT_AVAILABLE',
    IN_PROGRESS: 'IN_PROGRESS',
    SIGN_IN_REQUIRED: 'SIGN_IN_REQUIRED',
    NULL_PRESENTER: 'NULL_PRESENTER',
  },
}));

const { getPublicEnvConfig, isGoogleSignInConfigured, isSupabaseConfigured } =
  await import('@/services/supabase/config');
const { sanitizeAnalyticsMetadata, trackAnalyticsEvent } =
  await import('@/services/analytics/analyticsService');
const { isProEntitlementActive } =
  await import('@/services/entitlements/entitlementService');
const {
  buildGoogleFallbackProfilePatch,
  resetGoogleSignInConfigCacheForTests,
  signInWithGoogleAccount,
  signOutGoogleAndSupabase,
} = await import('@/services/auth/googleAuthService');
const { LargeSecureStore } = await import('@/services/supabase/client');
const { sanitizeRemoteMediaPath, syncPendingMediaForUser } =
  await import('@/services/sync/mediaSyncService');
const {
  inspectAccountLinkState,
  linkLocalWorkspaceToUser,
  runSyncCycle,
  switchWorkspaceAccountAndSync,
  waitForInFlightSync,
} = await import('@/services/sync/syncEngine');
const { repositories } = await import('@/database/repositories');
const { useAppStore } = await import('@/store/app-store');

function createUnsignedTestJwt(payload: Record<string, unknown>): string {
  const encodePart = (obj: Record<string, unknown>) =>
    btoa(JSON.stringify(obj))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
  return `${encodePart({ alg: 'RS256', typ: 'JWT' })}.${encodePart(payload)}.mock-signature`;
}

describe('Phase 8: V5 Sync, Auth, Media, Security, Privacy Analytics, Entitlements & Validation', () => {
  beforeEach(async () => {
    mockSecureStoreMap.clear();
    mockAsyncStorageMap.clear();
    mockFiles.clear();
    resetRemoteState();
    resetGoogleSignInConfigCacheForTests();
    mockNetOnline = true;
    mockGoogleConfigCalls = [];
    mockGoogleSignOutCount = 0;
    mockGoogleHasPlayServices = async () => true;
    mockGoogleSignInBehavior = async () => ({ type: 'cancelled', data: null });

    activeTestDb = createBunSqliteAdapter();
    await runMigrations(activeTestDb);
  });

  test('LargeSecureStore encrypts session payloads with AES-256-CTR and random per-write IVs', async () => {
    const store = new LargeSecureStore();
    const secretPayload = JSON.stringify({
      access_token: 'secret-jwt-access-token',
      refresh_token: 'secret-refresh-token',
      user: { id: 'user-123' },
    });

    await store.setItem('sb-session', secretPayload);
    const cipherOne = mockAsyncStorageMap.get('sb-session') ?? '';
    expect(cipherOne.startsWith('v1:')).toBe(true);
    expect(cipherOne.includes('secret-jwt-access-token')).toBe(false);
    expect(mockSecureStoreMap.get('binro_supabase_aes_key_v1')?.length).toBe(64);

    await store.setItem('sb-session', secretPayload);
    const cipherTwo = mockAsyncStorageMap.get('sb-session') ?? '';
    expect(cipherTwo).not.toBe(cipherOne);

    const decrypted = await store.getItem('sb-session');
    expect(decrypted).toBe(secretPayload);

    await store.removeItem('sb-session');
    expect(await store.getItem('sb-session')).toBeNull();
  });

  test('Supabase & Google config helpers reject placeholders and validate format', () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;

    try {
      process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://your-project-ref.supabase.co';
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_your_key';
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID =
        'your-google-web-client-id.apps.googleusercontent.com';

      expect(isSupabaseConfigured()).toBe(false);
      expect(isGoogleSignInConfigured()).toBe(false);

      process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID =
        '123456-abc.apps.googleusercontent.com';

      expect(isSupabaseConfigured()).toBe(true);
      expect(isGoogleSignInConfigured()).toBe(true);
      expect(getPublicEnvConfig().supabaseUrl).toBe('https://abcxyz.supabase.co');
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('googleAuthService exchanges valid Google ID token with Supabase, verifies persisted session, and handles cancel/offline/Play Services/developer errors', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;

    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    try {
      // 1. Offline guard
      mockNetOnline = false;
      const offlineRes = await signInWithGoogleAccount();
      expect(offlineRes.status).toBe('error');
      mockNetOnline = true;

      // 2. Cancelled response & SIGN_IN_CANCELLED error code
      mockGoogleSignInBehavior = async () => ({ type: 'cancelled', data: null });
      const cancelledRes = await signInWithGoogleAccount();
      expect(cancelledRes.status).toBe('cancelled');

      mockGoogleSignInBehavior = async () => {
        throw { code: 'SIGN_IN_CANCELLED', message: 'User cancelled' };
      };
      const cancelledErrRes = await signInWithGoogleAccount();
      expect(cancelledErrRes.status).toBe('cancelled');

      // 3. Play Services unavailable & DEVELOPER_ERROR (code 10)
      mockGoogleHasPlayServices = async () => {
        throw { code: 'PLAY_SERVICES_NOT_AVAILABLE', message: 'Missing Play Services' };
      };
      const playErr = await signInWithGoogleAccount();
      expect(playErr.status).toBe('error');
      mockGoogleHasPlayServices = async () => true;

      mockGoogleSignInBehavior = async () => {
        throw { code: '10', message: 'DEVELOPER_ERROR' };
      };
      const devErr = await signInWithGoogleAccount();
      expect(devErr.status).toBe('error');
      if (devErr.status === 'error') {
        expect(devErr.message).toContain('DEVELOPER_ERROR');
      }

      // 4. Missing ID token, malformed JWT, and unexpected nonce claim
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: { idToken: null, user: { email: 'user@example.com' } },
      });
      const noTokenRes = await signInWithGoogleAccount();
      expect(noTokenRes.status).toBe('error');

      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: { idToken: 'not-a-jwt', user: { email: 'user@example.com' } },
      });
      const malformedRes = await signInWithGoogleAccount();
      expect(malformedRes.status).toBe('error');

      const nonceToken = createUnsignedTestJwt({
        sub: 'google-sub-1',
        nonce: 'unexpected-nonce',
      });
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: { idToken: nonceToken, user: { email: 'user@example.com' } },
      });
      const unexpectedNonceRes = await signInWithGoogleAccount();
      expect(unexpectedNonceRes.status).toBe('error');

      // 5. Session persistence failure returns explicit error
      const validIdToken = createUnsignedTestJwt({
        sub: 'google-sub-1',
        email: 'alice@example.com',
        aud: '123456-abc.apps.googleusercontent.com',
      });
      remoteState.signInWithIdTokenHandler = async ({ provider, token }) => {
        expect(provider).toBe('google');
        expect(token).toBe(validIdToken);
        const user = {
          id: 'user-auth-1',
          email: 'alice@example.com',
          user_metadata: {
            full_name: 'Alice BinRo',
            avatar_url: 'https://example.com/alice.png',
          },
        };
        return {
          data: {
            user,
            session: { access_token: 'mock-session-access', user },
          },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: validIdToken,
          user: {
            email: 'alice@example.com',
            name: 'Alice BinRo',
            photo: 'https://example.com/alice.png',
          },
        },
      });

      remoteState.simulateSessionPersistFailure = true;
      const persistFailRes = await signInWithGoogleAccount();
      expect(persistFailRes.status).toBe('error');
      remoteState.simulateSessionPersistFailure = false;

      // 6. Full success: GoogleSignin configured with webClientId, session verified & persisted
      const successRes = await signInWithGoogleAccount();
      expect(successRes.status).toBe('success');
      if (successRes.status === 'success') {
        expect(successRes.profile.userId).toBe('user-auth-1');
        expect(successRes.profile.email).toBe('alice@example.com');
      }

      const lastConfig = mockGoogleConfigCalls[mockGoogleConfigCalls.length - 1];
      expect(lastConfig?.webClientId).toBe('123456-abc.apps.googleusercontent.com');
      expect(lastConfig?.offlineAccess).toBe(false);
      expect(remoteState.sessionUser?.id).toBe('user-auth-1');

      // 7. Sign-out calls both GoogleSignin.signOut and Supabase local signOut
      await signOutGoogleAndSupabase();
      expect(mockGoogleSignOutCount).toBe(1);
      expect(remoteState.sessionUser).toBeNull();
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('buildGoogleFallbackProfilePatch sets fallback fields without overwriting custom local profileName', () => {
    const baseSettings: AppSettings = {
      id: 1,
      currencyCode: 'INR',
      openingBalanceMinor: 0,
      openingBalanceCurrencyCode: 'INR',
      theme: 'system',
      dateFormat: 'DD MMM YYYY',
      onboardingCompleted: true,
      profileName: 'Custom BinRo Name',
      profileBio: null,
      profileAvatar: 'binro_images/profile/custom.jpg',
      currencyInitialized: true,
      showHomeBudgetShortcut: false,
      gender: null,
      dateOfBirth: null,
      googleName: null,
      googleEmail: null,
      googleAvatarUrl: null,
      profileCompletedAt: null,
      updatedAt: '2026-11-25T00:00:00.000Z',
    };

    const patchWithExistingName = buildGoogleFallbackProfilePatch(baseSettings, {
      userId: 'u1',
      email: 'user@example.com',
      googleName: 'Google Display',
      googleAvatarUrl: 'https://example.com/photo.jpg',
    });
    expect(patchWithExistingName.profileName).toBeUndefined();
    expect(patchWithExistingName.googleEmail).toBe('user@example.com');
    expect(patchWithExistingName.googleAvatarUrl).toBe('https://example.com/photo.jpg');

    const patchWhenEmpty = buildGoogleFallbackProfilePatch(
      { ...baseSettings, profileName: null },
      {
        userId: 'u1',
        email: 'user@example.com',
        googleName: 'Google Display',
        googleAvatarUrl: null,
      },
    );
    expect(patchWhenEmpty.profileName).toBe('Google Display');
  });

  test('media path validation & mediaSyncService deduplicate uploads and handle deletes', async () => {
    expect(isLocalRelativeImagePath('binro_images/payment_methods/card1.png')).toBe(true);
    expect(isLocalRelativeImagePath('binro_images/categories/cat1.webp')).toBe(true);
    expect(isLocalRelativeImagePath('binro_images/profile/avatar.jpg')).toBe(true);
    expect(isLocalRelativeImagePath('../secret.jpg')).toBe(false);
    expect(isLocalRelativeImagePath('binro_images/unknown/file.jpg')).toBe(false);
    expect(isLocalRelativeImagePath('/abs/binro_images/profile/a.jpg')).toBe(false);

    expect(sanitizeRemoteMediaPath('user-1', 'user-1/payment_methods/pm_abc.png')).toBe(
      'user-1/payment_methods/pm_abc.png',
    );
    expect(sanitizeRemoteMediaPath('user-1', 'user-2/payment_methods/pm_abc.png')).toBeNull();
    expect(sanitizeRemoteMediaPath('user-1', 'user-1/../etc/passwd.png')).toBeNull();
    expect(sanitizeRemoteMediaPath('user-1', 'https://evil.test/a.jpg')).toBeNull();

    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';

    try {
      const sampleBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
      mockFiles.set('/mockdoc/binro_images/payment_methods/img1.png', sampleBytes);
      mockFiles.set('/mockdoc/binro_images/categories/img2.png', sampleBytes);

      const pm = await repositories.paymentMethods.create({
        name: 'Gold Card',
        icon: 'card',
        imageUri: 'binro_images/payment_methods/img1.png',
      });
      const cat = await repositories.categories.create({
        name: 'CustomCat',
        type: 'expense',
        icon: 'pricetag',
        color: '#059669',
        imageUri: 'binro_images/categories/img2.png',
      });

      await syncPendingMediaForUser('user-media-1', repositories.sync);

      // Identical SHA-256 content only uploads ONCE and deduplicates remote_path
      expect(remoteState.uploadCount).toBe(1);
      const pmMap = await repositories.sync.getMediaMapByLocalPath(pm.imageUri!);
      const catMap = await repositories.sync.getMediaMapByLocalPath(cat.imageUri!);
      expect(pmMap?.sync_state).toBe('synced');
      expect(pmMap?.remote_path).toBeTruthy();
      expect(catMap?.remote_path).toBe(pmMap?.remote_path);

      // Removing PM image keeps remote object while Category still references it
      await repositories.paymentMethods.update(pm.id, { imageUri: null });
      await syncPendingMediaForUser('user-media-1', repositories.sync);
      expect(remoteState.removedPaths.length).toBe(0);

      // Removing Category image finally removes the storage object
      await repositories.categories.update(cat.id, { imageUri: null });
      await syncPendingMediaForUser('user-media-1', repositories.sync);
      expect(remoteState.removedPaths.length).toBe(1);
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
    }
  });

  test('syncEngine links workspace, pushes/pulls, retries outbox with backoff, and isolates A -> B -> A accounts', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';

    try {
      // 1. Offline local workspace created before signing in as User A
      const pmA = await repositories.paymentMethods.create({
        name: 'Alice Card',
        icon: 'card',
      });
      const tagA = await repositories.tags.create({ name: 'Travel', color: '#10B981' });
      const txA = await repositories.transactions.create({
        type: 'expense',
        title: 'Flight',
        amountMinor: 45000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: pmA.id,
        paymentMethod: pmA.name,
        tagIds: [tagA.id],
        transactionDate: '2026-11-25',
      });

      const linkRes = await linkLocalWorkspaceToUser({
        userId: 'user-A',
        email: 'a@example.com',
      });
      expect(linkRes.status).toBe('synced');
      expect(linkRes.pushedCount).toBeGreaterThan(0);

      const syncStateA = await repositories.sync.getSyncState();
      expect(syncStateA.linkedUserId).toBe('user-A');
      expect(syncStateA.migrationCompletedAt).toBeTruthy();
      expect(await repositories.sync.getPendingOutboxCount('user-A')).toBe(0);
      expect(
        remoteState.tables.transactions.some((r) => r.user_id === 'user-A' && r.id === txA.id),
      ).toBe(true);

      // 2. Simulate User B remote cloud data + account mismatch check + account switch
      const bStamp = '2026-11-25T15:00:00.000Z';
      remoteState.tables.transactions.push({
        user_id: 'user-B',
        id: 'tx-cloud-B',
        type: 'income',
        title: 'Bob Salary',
        amount_minor: 80000,
        currency_code: 'USD',
        category_id: 'cat-inc-salary',
        category_name_snapshot: 'Salary',
        payment_method_id: 'pm-upi',
        payment_method: 'UPI',
        transaction_date: '2026-11-25',
        note: null,
        deleted_at: null,
        created_at: bStamp,
        updated_at: bStamp,
        server_updated_at: bStamp,
      });

      const mismatchCheck = await inspectAccountLinkState('user-B');
      expect(mismatchCheck.status).toBe('account_mismatch');

      const switchToB = await switchWorkspaceAccountAndSync({
        userId: 'user-B',
        email: 'b@example.com',
      });
      expect(switchToB.status).toBe('synced');
      const localAfterSwitchToB = await repositories.transactions.getAll();
      expect(localAfterSwitchToB.map((t) => t.id)).toEqual(['tx-cloud-B']);
      expect(await repositories.sync.getPendingOutboxCount('user-A')).toBe(0);

      // 3. Switch back to User A -> User B data cleared, User A cloud data restored cleanly
      const switchBackToA = await switchWorkspaceAccountAndSync({
        userId: 'user-A',
        email: 'a@example.com',
      });
      expect(switchBackToA.status).toBe('synced');
      const localAfterBackToA = await repositories.transactions.getAll();
      expect(localAfterBackToA.some((t) => t.id === txA.id)).toBe(true);
      expect(localAfterBackToA.some((t) => t.id === 'tx-cloud-B')).toBe(false);

      // 4. Outbox failure applies exponential backoff without blocking local transactions
      await repositories.transactions.create({
        type: 'expense',
        title: 'Offline Coffee',
        amountMinor: 350,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-11-26',
      });
      remoteState.nextUpsertErrorTable = 'transactions';
      const failedSync = await runSyncCycle('user-A');
      expect(failedSync.status).toBe('error');
      remoteState.nextUpsertErrorTable = null;

      const failedRow = await activeTestDb?.getFirstAsync<{
        status: string;
        retry_count: number;
        next_retry_at: string | null;
      }>("SELECT status, retry_count, next_retry_at FROM sync_outbox WHERE entity_type = 'transaction' LIMIT 1");
      expect(failedRow?.status).toBe('failed');
      expect(failedRow?.retry_count).toBe(1);
      expect(failedRow?.next_retry_at).toBeTruthy();
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
    }
  });

  test('sanitizeAnalyticsMetadata and trackAnalyticsEvent never emit private finance fields or PII', async () => {
    const sanitized = sanitizeAnalyticsMetadata({
      amount: 5000,
      amountMinor: 5000,
      opening_balance_minor: 10000,
      balance: 99999,
      title: 'Secret Restaurant',
      note: 'Lunch with client',
      email: 'person@example.com',
      name: 'John',
      date_of_birth: '1995-01-01',
      pushed_count: 12,
      pulled_count: 4,
      mode: 'merge',
    });

    expect(sanitized).toEqual({
      pushed_count: 12,
      pulled_count: 4,
      mode: 'merge',
    });

    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';

    try {
      await trackAnalyticsEvent('transaction_created', {
        tx_type: 'expense',
        currency_code: 'INR',
        amountMinor: 9999,
        title: 'Private Coffee',
      });
      expect(remoteState.analyticsInserts.length).toBe(1);
      const inserted = remoteState.analyticsInserts[0];
      expect(inserted.event_name).toBe('transaction_created');
      expect(typeof inserted.anonymous_install_id).toBe('string');
      expect(inserted.metadata).toEqual({ tx_type: 'expense', currency_code: 'INR' });
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
    }
  });

  test('entitlement helpers unlock pro only when active/grace and unexpired', () => {
    const base: UserEntitlement = {
      userId: 'u1',
      tier: 'free',
      status: 'active',
      expiresAt: null,
      source: 'default',
      updatedAt: null,
    };
    expect(isProEntitlementActive(base)).toBe(false);
    expect(
      isProEntitlementActive({
        ...base,
        tier: 'pro',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).toBe(true);
    expect(
      isProEntitlementActive({
        ...base,
        tier: 'pro',
        status: 'grace_period',
      }),
    ).toBe(true);
    expect(
      isProEntitlementActive({
        ...base,
        tier: 'pro',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ).toBe(false);
    expect(
      isProEntitlementActive({
        ...base,
        tier: 'pro',
        status: 'inactive',
      }),
    ).toBe(false);
  });

  test('V5 backup validation accepts PM images, profile fields, and valid mediaAssets while rejecting traversal/invalid values', () => {
    const validV5 = validateBackupPayload({
      schemaVersion: 5,
      exportedAt: '2026-11-25T10:00:00.000Z',
      appVersion: '5.0.0',
      settings: {
        id: 1,
        currencyCode: 'INR',
        openingBalanceMinor: 0,
        openingBalanceCurrencyCode: 'INR',
        theme: 'dark',
        dateFormat: 'DD MMM YYYY',
        onboardingCompleted: true,
        profileName: 'Tester',
        profileBio: null,
        profileAvatar: 'binro_images/profile/p1.jpg',
        gender: 'female',
        dateOfBirth: '1998-06-20',
      },
      categories: [],
      tags: [],
      paymentMethods: [
        {
          id: 'pm-1',
          name: 'Custom Card',
          icon: 'card',
          imageUri: 'binro_images/payment_methods/c1.jpg',
          isBuiltin: false,
          isArchived: false,
          createdAt: '2026-11-25T10:00:00.000Z',
          updatedAt: '2026-11-25T10:00:00.000Z',
        },
      ],
      budgets: [],
      transactions: [],
      mediaAssets: {
        'binro_images/payment_methods/c1.jpg': {
          mimeType: 'image/jpeg',
          base64: 'AQIDBA==',
        },
      },
    });
    expect(validV5.valid).toBe(true);

    const badAssetPath = validateBackupPayload({
      schemaVersion: 5,
      exportedAt: '2026-11-25T10:00:00.000Z',
      appVersion: '5.0.0',
      settings: {
        id: 1,
        currencyCode: 'INR',
        openingBalanceMinor: 0,
        openingBalanceCurrencyCode: 'INR',
        theme: 'dark',
        dateFormat: 'DD MMM YYYY',
        onboardingCompleted: true,
      },
      categories: [],
      tags: [],
      paymentMethods: [],
      budgets: [],
      transactions: [],
      mediaAssets: {
        '../evil/path.jpg': {
          mimeType: 'image/jpeg',
          base64: 'AQIDBA==',
        },
      },
    });
    expect(badAssetPath.valid).toBe(false);

    const invalidGender = validateBackupPayload({
      schemaVersion: 5,
      exportedAt: '2026-11-25T10:00:00.000Z',
      appVersion: '5.0.0',
      settings: {
        id: 1,
        currencyCode: 'INR',
        openingBalanceMinor: 0,
        openingBalanceCurrencyCode: 'INR',
        theme: 'dark',
        dateFormat: 'DD MMM YYYY',
        onboardingCompleted: true,
        gender: 'invalid_gender',
      },
      categories: [],
      tags: [],
      paymentMethods: [],
      budgets: [],
      transactions: [],
    });
    expect(invalidGender.valid).toBe(false);
  });

  test('SQLite sync repository isolates User A vs User B accounts cleanly and converges remote bundles', async () => {
    const db = createBunSqliteAdapter();
    await runMigrations(db);
    const repos = createRepositories(async () => db);

    const tag = await repos.tags.create({ name: 'Home', color: '#10B981' });
    const pm = await repos.paymentMethods.create({
      name: 'Metal Card',
      icon: 'card',
      imageUri: 'binro_images/payment_methods/metal.png',
    });
    const tx = await repos.transactions.create({
      type: 'expense',
      title: 'Groceries',
      amountMinor: 2500,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethodId: pm.id,
      paymentMethod: pm.name,
      tagIds: [tag.id],
      transactionDate: '2026-11-25',
    });

    await repos.sync.updateSyncState({
      linkedUserId: 'user-A',
      linkedUserEmail: 'a@example.com',
      syncStatus: 'idle',
    });
    await repos.sync.enqueueFullWorkspaceForMigration('user-A');
    const outboxA = await repos.sync.getPendingOutbox('user-A', 200);
    expect(
      outboxA.some((item) => item.entity_type === 'transaction' && item.entity_id === tx.id),
    ).toBe(true);
    expect(
      outboxA.some((item) => item.entity_type === 'payment_method' && item.entity_id === pm.id),
    ).toBe(true);

    await repos.sync.resetWorkspaceForAccountSwitch({
      userId: 'user-B',
      email: 'b@example.com',
    });

    const syncStateB = await repos.sync.getSyncState();
    expect(syncStateB.linkedUserId).toBe('user-B');
    expect(syncStateB.linkedUserEmail).toBe('b@example.com');
    expect(await repos.transactions.getAll()).toEqual([]);
    expect(await repos.tags.getAll()).toEqual([]);
    expect(await repos.sync.getPendingOutboxCount('user-A')).toBe(0);

    await repos.sync.applyRemoteBundle({
      categories: [],
      paymentMethods: [
        {
          id: 'pm-remote-b',
          name: 'User B Wallet',
          icon: 'wallet',
          imageUri: 'binro_images/payment_methods/b_wallet.jpg',
          isBuiltin: false,
          isArchived: false,
          deletedAt: null,
          createdAt: '2026-11-25T11:00:00.000Z',
          updatedAt: '2026-11-25T11:00:00.000Z',
        },
      ],
      tags: [],
      budgets: [],
      transactions: [
        {
          id: 'tx-remote-b',
          type: 'income',
          title: 'User B Bonus',
          amountMinor: 90000,
          currencyCode: 'USD',
          categoryId: 'cat-inc-salary',
          categoryNameSnapshot: 'Salary',
          paymentMethodId: 'pm-remote-b',
          paymentMethod: 'User B Wallet',
          transactionDate: '2026-11-25',
          note: null,
          deletedAt: null,
          createdAt: '2026-11-25T11:05:00.000Z',
          updatedAt: '2026-11-25T11:05:00.000Z',
        },
      ],
      transactionTags: [],
    });

    const txsB = await repos.transactions.getAll();
    expect(txsB.map((t) => t.id)).toEqual(['tx-remote-b']);
    const pmB = await repos.paymentMethods.getById('pm-remote-b');
    expect(pmB?.imageUri).toBe('binro_images/payment_methods/b_wallet.jpg');

    await repos.sync.applyRemoteBundle({
      categories: [],
      paymentMethods: [
        {
          ...pmB!,
          imageUri: null,
          deletedAt: null,
          updatedAt: '2026-11-25T12:00:00.000Z',
        },
      ],
      tags: [],
      budgets: [],
      transactions: [],
      transactionTags: [],
    });
    expect((await repos.paymentMethods.getById('pm-remote-b'))?.imageUri).toBeNull();
  });

  test('Static security audit & Supabase SQL RLS/Storage/Schema verification', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') walk(full);
        } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
          files.push(full);
        }
      }
    };
    walk(srcRoot);

    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text.includes('service_role')).toBe(false);
      expect(text.includes('SUPABASE_DB_PASSWORD')).toBe(false);
      expect(text.includes("from('auth.users')")).toBe(false);
      expect(text.includes('getPublicUrl')).toBe(false);
    }

    const schemaSql = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/001_initial_schema.sql'),
      'utf8',
    );
    const rlsSql = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/002_rls_and_storage.sql'),
      'utf8',
    );
    const analyticsSql = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/003_analytics_and_entitlements.sql'),
      'utf8',
    );

    const syncedTables = [
      'profiles',
      'user_settings',
      'categories',
      'payment_methods',
      'tags',
      'transactions',
      'transaction_tags',
      'budgets',
    ];
    for (const table of syncedTables) {
      expect(schemaSql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(rlsSql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
      expect(rlsSql).toContain(`ON public.${table}`);
      expect(rlsSql).toContain('FOR SELECT TO authenticated');
      expect(rlsSql).toContain('FOR INSERT TO authenticated');
      expect(rlsSql).toContain('FOR UPDATE TO authenticated');
      expect(rlsSql).toContain('FOR DELETE TO authenticated');
    }
    expect(schemaSql).not.toContain('CREATE TABLE IF NOT EXISTS public.accounts');
    expect(rlsSql).toContain("'binro-media'");
    expect(rlsSql).toContain('FALSE');
    expect(rlsSql).toContain('(storage.foldername(name))[1] = (SELECT auth.uid())::text');

    expect(analyticsSql).toContain('CREATE TABLE IF NOT EXISTS public.analytics_events');
    expect(analyticsSql).toContain('REVOKE ALL ON public.analytics_events FROM anon, authenticated');
    expect(analyticsSql).toContain('GRANT INSERT ON public.analytics_events TO anon, authenticated');
    expect(analyticsSql).toContain('REVOKE ALL ON SCHEMA internal_analytics FROM PUBLIC, anon, authenticated');
    expect(analyticsSql).toContain('CREATE TABLE IF NOT EXISTS public.user_entitlements');
    expect(analyticsSql).toContain('GRANT SELECT ON public.user_entitlements TO authenticated');
  });

  test('Android R8 config, Welcome screen copy, and AppButton non-darkening loading checks', () => {
    const appJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'app.json'), 'utf8'),
    ) as {
      expo: {
        android?: { package?: string };
        plugins?: (string | [string, Record<string, unknown>])[];
      };
    };

    expect(appJson.expo.android?.package).toBe('com.binro.finance');
    const pluginNames = (appJson.expo.plugins ?? []).map((p) =>
      Array.isArray(p) ? p[0] : p,
    );
    expect(pluginNames).toContain('@react-native-google-signin/google-signin');
    expect(pluginNames).not.toContain('react-native-nitro-google-signin');

    const buildPropsEntry = (appJson.expo.plugins ?? []).find(
      (p): p is [string, { android?: Record<string, unknown> }] =>
        Array.isArray(p) && p[0] === 'expo-build-properties',
    );
    expect(buildPropsEntry).toBeDefined();
    expect(buildPropsEntry?.[1]?.android?.enableMinifyInReleaseBuilds).toBe(true);
    expect(buildPropsEntry?.[1]?.android?.enableShrinkResourcesInReleaseBuilds).toBe(true);
    const proguard = String(buildPropsEntry?.[1]?.android?.extraProguardRules ?? '');
    expect(proguard).toContain('com.reactnativegooglesignin.**');
    expect(proguard).not.toContain('-keep class ** { *; }');

    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> };
    expect(pkgJson.dependencies['@react-native-google-signin/google-signin']).toBeDefined();
    expect(pkgJson.dependencies['react-native-nitro-google-signin']).toBeUndefined();
    expect(pkgJson.dependencies['react-native-nitro-modules']).toBeUndefined();

    const onboardingSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/onboarding/index.tsx'),
      'utf8',
    );
    expect(onboardingSource).not.toContain(
      'You can add an opening balance or pick any currency per transaction anytime in Settings.',
    );
    expect(onboardingSource).toContain('Get Started');
    expect(onboardingSource).toContain('Continue with Google');
    expect(onboardingSource).toContain('/currency?mode=onboarding');
    expect(onboardingSource).toContain('preserveAppearanceWhenDisabled');

    const appButtonSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/common/AppButton.tsx'),
      'utf8',
    );
    expect(appButtonSource).toContain('shouldDimForDisabled = disabled && !loading && !preserveAppearanceWhenDisabled');
    expect(appButtonSource).toContain('{loading ? <ActivityIndicator size="small" color={palette.text} /> : icon}');
  });

  test('useAppStore.signInWithGoogle updates authUser, links workspace, completes safely, and recovers from errors without leaving authBusy stuck', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;

    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    useAppStore.setState({
      isInitialized: false,
      isLoading: false,
      authUser: null,
      authBusy: false,
      accountSwitchConflict: null,
    });

    try {
      await useAppStore.getState().initializeApp();
      expect(useAppStore.getState().isInitialized).toBe(true);

      // 1. Store error handling resets authBusy cleanly and returns structured error
      mockGoogleSignInBehavior = async () => {
        throw { code: '7', message: 'NETWORK_ERROR' };
      };
      const failRes = await useAppStore.getState().signInWithGoogle();
      expect(failRes.status).toBe('error');
      expect(useAppStore.getState().authBusy).toBe(false);
      expect(useAppStore.getState().authUser).toBeNull();

      // 2. Concurrent invocation while authBusy=true is ignored safely
      useAppStore.setState({ authBusy: true });
      const busyRes = await useAppStore.getState().signInWithGoogle();
      expect(busyRes.status).toBe('error');
      useAppStore.setState({ authBusy: false });

      // 3. Successful store sign-in updates authUser, syncState, and allows onboarding completion
      const validJwt = createUnsignedTestJwt({
        sub: 'google-store-1',
        email: 'storeuser@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-store-1',
          email: 'storeuser@example.com',
          user_metadata: { full_name: 'Store User' },
        };
        return {
          data: { user, session: { access_token: 'store-access', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: validJwt,
          user: { email: 'storeuser@example.com', name: 'Store User', photo: null },
        },
      });

      const okRes = await useAppStore.getState().signInWithGoogle();
      expect(okRes.status).toBe('success');
      expect(useAppStore.getState().authBusy).toBe(false);
      expect(useAppStore.getState().authUser?.userId).toBe('user-store-1');
      expect(useAppStore.getState().syncState.linkedUserId).toBe('user-store-1');
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('Sign-in notifications: new account welcomes once, session restore stays silent, and returning sign-in emits signed-in notice', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;

    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    useAppStore.setState({
      isInitialized: false,
      isLoading: false,
      authUser: null,
      authBusy: false,
      accountSwitchConflict: null,
    });

    try {
      await useAppStore.getState().initializeApp();

      const validJwt = createUnsignedTestJwt({
        sub: 'google-notif-1',
        email: 'fresh@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-notif-1',
          email: 'fresh@example.com',
          created_at: '2026-11-26T10:00:00.000Z',
          last_sign_in_at: '2026-11-26T10:00:01.000Z',
          user_metadata: { full_name: 'Fresh User' },
        };
        return {
          data: { user, session: { access_token: 'tok-1', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: validJwt,
          user: { email: 'fresh@example.com', name: 'Fresh User', photo: null },
        },
      });

      // 1. First sign-in of brand-new account -> exactly 1 Welcome notification
      const firstSignIn = await useAppStore.getState().signInWithGoogle();
      expect(firstSignIn.status).toBe('success');
      let notifs = useAppStore.getState().notifications;
      expect(notifs.filter((n) => n.title === 'Welcome to BinRo Finance').length).toBe(1);
      expect(notifs[0].body).toBe('Your account is ready. Start managing your money with clarity.');
      expect(notifs[0].metadataJson).toBe('account_welcome:user-notif-1');

      // 2. Automatic session restore / token refresh must NOT emit any notification
      await useAppStore.getState().applySignedInSession(
        {
          userId: 'user-notif-1',
          email: 'fresh@example.com',
          googleName: 'Fresh User',
          googleAvatarUrl: null,
        },
        { source: 'session_restore' },
      );
      expect(useAppStore.getState().notifications.length).toBe(1);

      // 3. Sign out + explicit sign back in -> emits "Signed in successfully", never duplicates Welcome
      await useAppStore.getState().signOutCloud();
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-notif-1',
          email: 'fresh@example.com',
          created_at: '2026-11-26T10:00:00.000Z',
          last_sign_in_at: '2026-11-26T12:00:00.000Z',
          user_metadata: { full_name: 'Fresh User' },
        };
        return {
          data: { user, session: { access_token: 'tok-2', user } },
          error: null,
        };
      };
      const secondSignIn = await useAppStore.getState().signInWithGoogle();
      expect(secondSignIn.status).toBe('success');
      notifs = useAppStore.getState().notifications;
      expect(notifs.filter((n) => n.title === 'Welcome to BinRo Finance').length).toBe(1);
      expect(notifs.filter((n) => n.title === 'Signed in successfully').length).toBe(1);
      expect(notifs[0].title).toBe('Signed in successfully');
      expect(notifs[0].body).toBe("You're back in BinRo Finance.");

      // 4. Switching to another existing account: canceled switch emits nothing; confirmed switch emits Signed in successfully
      remoteState.tables.profiles.push({
        user_id: 'user-existing-2',
        display_name: 'Existing Two',
        updated_at: '2026-11-20T00:00:00.000Z',
        server_updated_at: '2026-11-20T00:00:00.000Z',
      });
      const existingJwt = createUnsignedTestJwt({
        sub: 'google-existing-2',
        email: 'existing2@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-existing-2',
          email: 'existing2@example.com',
          created_at: '2026-11-01T00:00:00.000Z',
          last_sign_in_at: '2026-11-26T12:05:00.000Z',
          user_metadata: { full_name: 'Existing Two' },
        };
        return {
          data: { user, session: { access_token: 'tok-3', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: existingJwt,
          user: { email: 'existing2@example.com', name: 'Existing Two', photo: null },
        },
      });

      await useAppStore.getState().signInWithGoogle();
      expect(useAppStore.getState().accountSwitchConflict?.newProfile.userId).toBe('user-existing-2');
      // Still no notification emitted for user-existing-2 before confirmation
      expect(useAppStore.getState().notifications.length).toBe(2);

      await useAppStore.getState().cancelAccountSwitch();
      expect(useAppStore.getState().notifications.length).toBe(2);

      await useAppStore.getState().signInWithGoogle();
      expect(useAppStore.getState().accountSwitchConflict?.newProfile.userId).toBe('user-existing-2');
      await useAppStore.getState().confirmAccountSwitchReplace();
      const postSwitchNotifs = useAppStore.getState().notifications;
      expect(postSwitchNotifs.length).toBe(1);
      expect(postSwitchNotifs[0].title).toBe('Signed in successfully');
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('deleteAccountAndData deletes remote storage/account via RPC and RLS fallback, plus wipes local workspace', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;

    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    useAppStore.setState({
      isInitialized: false,
      isLoading: false,
      authUser: null,
      authBusy: false,
      accountSwitchConflict: null,
    });

    try {
      await useAppStore.getState().initializeApp();
      const validJwt = createUnsignedTestJwt({
        sub: 'google-del-1',
        email: 'delete@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-del-1',
          email: 'delete@example.com',
          user_metadata: { full_name: 'Delete User' },
        };
        return {
          data: { user, session: { access_token: 'tok-del', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: validJwt,
          user: { email: 'delete@example.com', name: 'Delete User', photo: null },
        },
      });

      await useAppStore.getState().signInWithGoogle();
      remoteState.storage.set('user-del-1/profile/avatar.jpg', {
        bytes: new Uint8Array([1, 2, 3]),
        contentType: 'image/jpeg',
      });
      await useAppStore.getState().updateSettings({
        profileName: 'To Delete',
        gender: 'non_binary',
      });
      // Omitting gender preserves existing stored gender cleanly
      await useAppStore.getState().updateSettings({
        profileName: 'Still Preserved',
      });
      expect(useAppStore.getState().settings.gender).toBe('non_binary');

      // Delete via RPC
      await useAppStore.getState().deleteAccountAndData();
      expect(remoteState.deleteRpcCalls).toBe(1);
      expect(remoteState.storage.has('user-del-1/profile/avatar.jpg')).toBe(false);
      expect(remoteState.tables.profiles.some((r) => r.user_id === 'user-del-1')).toBe(false);
      expect(useAppStore.getState().authUser).toBeNull();
      expect(useAppStore.getState().syncState.linkedUserId).toBeNull();
      expect(useAppStore.getState().settings.profileName).toBeNull();
      expect(useAppStore.getState().notifications.length).toBe(0);

      // Re-sign in and verify RLS fallback when delete_own_account RPC is not deployed yet
      remoteState.simulateMissingDeleteRpc = true;
      await useAppStore.getState().signInWithGoogle();
      expect(remoteState.tables.profiles.some((r) => r.user_id === 'user-del-1')).toBe(true);
      await useAppStore.getState().deleteAccountAndData();
      expect(remoteState.tables.profiles.some((r) => r.user_id === 'user-del-1')).toBe(false);
      expect(remoteState.tables.user_settings.some((r) => r.user_id === 'user-del-1')).toBe(false);
      expect(useAppStore.getState().authUser).toBeNull();
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('Profile, DOB picker, Privacy Policy, About, and Account Deletion screens satisfy structural refinements', () => {
    const completeSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/profile/complete.tsx'),
      'utf8',
    );
    expect(completeSource).not.toContain('(Optional)');
    expect(completeSource).not.toContain('Non-binary');
    expect(completeSource).not.toContain("'other'");
    expect(completeSource).toContain('SELECTABLE_GENDER_OPTIONS');
    expect(completeSource).toContain('DobPickerField');

    const profileSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/profile/index.tsx'),
      'utf8',
    );
    expect(profileSource).not.toContain('Using your Google photo by default');
    expect(profileSource).not.toContain('GENDER_OPTIONS');
    expect(profileSource).toContain('Add a note');
    expect(profileSource).toContain('isEditingBio');
    expect(profileSource).toContain('DobPickerField');

    const settingsSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/(tabs)/settings.tsx'),
      'utf8',
    );
    expect(settingsSource).not.toContain('privacyModalVisible');
    expect(settingsSource).not.toContain('BinRo Finance Version');
    expect(settingsSource).toContain("router.push('/privacy-policy')");
    expect(settingsSource).toContain("router.push('/about')");

    const layoutSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/_layout.tsx'),
      'utf8',
    );
    expect(layoutSource).toContain('privacy-policy/index');
    expect(layoutSource).toContain('about/index');
    expect(layoutSource).toContain("source: 'session_restore'");

    const deletionSql = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/004_account_deletion.sql'),
      'utf8',
    );
    expect(deletionSql).toContain('CREATE OR REPLACE FUNCTION public.delete_own_account()');
    expect(deletionSql).toContain('GRANT EXECUTE ON FUNCTION public.delete_own_account() TO authenticated');
  });

  test('Category picker helper includes all active categories without truncation and modal maxHeight adapts to screen and keyboard', () => {
    const now = '2026-11-26T00:00:00.000Z';
    const categories: Category[] = [];
    for (let i = 1; i <= 25; i++) {
      const parentId = `cat-p-${String(i).padStart(2, '0')}`;
      categories.push({
        id: parentId,
        name: `Parent ${String(i).padStart(2, '0')}`,
        type: 'expense',
        color: '#10B981',
        icon: 'pricetag',
        imageUri: null,
        parentId: null,
        isDefault: false,
        isArchived: false,
        createdAt: now,
        updatedAt: now,
      });
      categories.push({
        id: `cat-c-${String(i).padStart(2, '0')}`,
        name: `Child ${String(i).padStart(2, '0')}`,
        type: 'expense',
        color: '#10B981',
        icon: 'pricetag',
        imageUri: null,
        parentId,
        isDefault: false,
        isArchived: false,
        createdAt: now,
        updatedAt: now,
      });
    }
    categories.push({
      id: 'cat-archived-selected',
      name: 'Archived Selected',
      type: 'expense',
      color: '#64748B',
      icon: 'archive',
      imageUri: null,
      parentId: null,
      isDefault: false,
      isArchived: true,
      createdAt: now,
      updatedAt: now,
    });
    categories.push({
      id: 'cat-archived-hidden',
      name: 'Archived Hidden',
      type: 'expense',
      color: '#64748B',
      icon: 'archive',
      imageUri: null,
      parentId: null,
      isDefault: false,
      isArchived: true,
      createdAt: now,
      updatedAt: now,
    });
    categories.push({
      id: 'cat-income-1',
      name: 'Salary',
      type: 'income',
      color: '#16A34A',
      icon: 'cash',
      imageUri: null,
      parentId: null,
      isDefault: true,
      isArchived: false,
      createdAt: now,
      updatedAt: now,
    });

    const allExpenseItems = buildCategoryPickerItems({
      categories,
      type: 'expense',
      selectedId: 'cat-archived-selected',
      search: '',
    });
    expect(allExpenseItems.length).toBe(51);
    expect(allExpenseItems[0]?.category.name).toBe('Archived Selected');
    expect(allExpenseItems[1]?.category.name).toBe('Parent 01');
    expect(allExpenseItems[2]?.category.name).toBe('Child 01');
    expect(allExpenseItems[2]?.parentName).toBe('Parent 01');
    expect(allExpenseItems[allExpenseItems.length - 1]?.category.name).toBe('Child 25');
    expect(allExpenseItems.some((item) => item.category.id === 'cat-archived-hidden')).toBe(
      false,
    );

    const searchByParent = buildCategoryPickerItems({
      categories,
      type: 'expense',
      selectedId: null,
      search: 'Parent 25',
    });
    expect(searchByParent.map((i) => i.category.id)).toEqual(['cat-p-25', 'cat-c-25']);

    const smallScreen = computeModalCardMaxHeight({
      windowHeight: 560,
      topInset: 24,
      keyboardHeight: 0,
      variant: 'sheet',
    });
    const smallWithKeyboard = computeModalCardMaxHeight({
      windowHeight: 560,
      topInset: 24,
      keyboardHeight: 280,
      variant: 'sheet',
    });
    const normalScreen = computeModalCardMaxHeight({
      windowHeight: 820,
      topInset: 36,
      keyboardHeight: 0,
      variant: 'sheet',
    });
    expect(smallScreen < 560).toBe(true);
    expect(smallWithKeyboard < smallScreen).toBe(true);
    expect(smallWithKeyboard >= 200).toBe(true);
    expect(normalScreen < 820).toBe(true);
  });

  test('Final UX pass: Google G SVG branding, scrollable modals, Welcome/Home/Settings/Account/Danger Zone integrity', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const sourceFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') walk(full);
        } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
          sourceFiles.push(full);
        }
      }
    };
    walk(srcRoot);

    for (const file of sourceFiles) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text.includes('logo-google')).toBe(false);
    }

    const googleBtnSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/common/GoogleSignInButton.tsx'),
      'utf8',
    );
    expect(googleBtnSrc).toContain('#4285F4');
    expect(googleBtnSrc).toContain('#34A853');
    expect(googleBtnSrc).toContain('#FBBC05');
    expect(googleBtnSrc).toContain('#EA4335');

    const bottomSheetSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/common/BottomSheetModal.tsx'),
      'utf8',
    );
    expect(bottomSheetSrc).toContain("overflow: 'hidden'");
    expect(bottomSheetSrc).toContain('flexShrink: 1');
    expect(bottomSheetSrc).not.toContain('innerPressable');

    const categoryModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/forms/CategoryPickerModal.tsx'),
      'utf8',
    );
    expect(categoryModalSrc).toContain('nestedScrollEnabled');
    expect(categoryModalSrc).toContain('flexShrink: 1');

    const onboardingSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/onboarding/index.tsx'),
      'utf8',
    );
    expect(onboardingSrc).toContain('Skip');
    expect(onboardingSrc).toContain("@/assets/images/icon.png");
    expect(onboardingSrc).toContain('BinRo Finance');
    expect(onboardingSrc).toContain('Default Currency');
    expect(onboardingSrc).toContain('Opening Balance');
    expect(onboardingSrc).toContain('Get Started');
    expect(onboardingSrc).toContain('GoogleSignInButton');
    expect(onboardingSrc).toContain('keyboardAvoiding');
    expect(onboardingSrc).not.toContain('Optional');
    expect(onboardingSrc).not.toContain('Welcome 👋');
    expect(onboardingSrc).not.toContain('ABSTRACT_BAR_GROUPS');
    expect(onboardingSrc).not.toContain('FEATURE_HIGHLIGHTS');
    expect(onboardingSrc).not.toContain('Private offline-first ledger');
    expect(onboardingSrc).not.toContain('Works offline immediately without an account.');

    const homeSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/(tabs)/index.tsx'),
      'utf8',
    );
    expect(homeSrc).toContain('SignInReminderCard');
    expect(homeSrc).toContain('!authUser && !homeSignInReminderDismissed');

    const transactionsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/(tabs)/transactions.tsx'),
      'utf8',
    );
    expect(transactionsSrc).toContain('SignInReminderCard');
    expect(transactionsSrc).toContain('injectTransactionsSignInReminder');
    expect(transactionsSrc).toContain('!authUser && !transactionsSignInReminderDismissed');

    const reminderCardSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/common/SignInReminderCard.tsx'),
      'utf8',
    );
    expect(reminderCardSrc).toContain('Sync your data');
    expect(reminderCardSrc).toContain('Sign in with Google to connect your account.');
    expect(reminderCardSrc).toContain('GoogleSignInButton');

    const settingsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/(tabs)/settings.tsx'),
      'utf8',
    );
    expect(settingsSrc).toContain('Sign in with Google');
    expect(settingsSrc).toContain('GoogleSignInButton');
    expect(settingsSrc).toContain('Google account connected');

    const accountSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/account/index.tsx'),
      'utf8',
    );
    expect(accountSrc).toContain('On-device data');
    expect(accountSrc).toContain('useState(false)');
    expect(accountSrc).toContain("router.push('/account/danger-zone')");
    expect(accountSrc).toContain('GoogleSignInButton');
    expect(accountSrc).not.toContain('Stored locally on this device in SQLite');
    expect(accountSrc).not.toContain('Clear All Local Data');
    expect(accountSrc).not.toContain('Delete Account');

    const completeProfileSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/profile/complete.tsx'),
      'utf8',
    );
    expect(completeProfileSrc).toContain('evaluateProfileCompletion');
    expect(completeProfileSrc).toContain('completion.missingGender');
    expect(completeProfileSrc).toContain('completion.missingDateOfBirth');
    expect(completeProfileSrc).not.toContain('Optional');

    const dangerZoneSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/account/danger-zone.tsx'),
      'utf8',
    );
    expect(dangerZoneSrc).toContain('Clear All Local Data');
    expect(dangerZoneSrc).toContain('Delete Account');
    expect(dangerZoneSrc).toContain("DELETE_CONFIRM_KEYWORD = 'DELETE'");
    expect(dangerZoneSrc).toContain('clearAllLocalData');
    expect(dangerZoneSrc).toContain('deleteAccountAndData');

    const layoutSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/_layout.tsx'),
      'utf8',
    );
    expect(layoutSrc).toContain('account/danger-zone');
    expect(layoutSrc).toContain('shouldPromptProfileCompletion');
  });

  test('evaluateProfileCompletion & reconcileLocalAndRemoteProfile handle all returning-user cases without overwriting saved data', () => {
    const baseSettings: AppSettings = {
      id: 1,
      currencyCode: 'INR',
      openingBalanceMinor: 0,
      openingBalanceCurrencyCode: 'INR',
      theme: 'system',
      dateFormat: 'DD MMM YYYY',
      onboardingCompleted: true,
      profileName: null,
      profileBio: null,
      profileAvatar: null,
      currencyInitialized: true,
      showHomeBudgetShortcut: false,
      gender: null,
      dateOfBirth: null,
      googleName: null,
      googleEmail: null,
      googleAvatarUrl: null,
      profileCompletedAt: null,
      updatedAt: '2026-11-26T00:00:00.000Z',
    };

    // Case A: Both gender and DOB already saved -> never prompt again even if profileCompletedAt is null
    const caseA = evaluateProfileCompletion({
      gender: 'female',
      dateOfBirth: '1997-04-12',
      profileCompletedAt: null,
    });
    expect(caseA.missingGender).toBe(false);
    expect(caseA.missingDateOfBirth).toBe(false);
    expect(caseA.needsPrompt).toBe(false);
    expect(
      shouldPromptProfileCompletion({
        gender: 'female',
        dateOfBirth: '1997-04-12',
        profileCompletedAt: null,
      }),
    ).toBe(false);

    // Case B: Gender saved, DOB missing -> ask ONLY for DOB
    const caseB = evaluateProfileCompletion({
      gender: 'male',
      dateOfBirth: null,
      profileCompletedAt: null,
    });
    expect(caseB.missingGender).toBe(false);
    expect(caseB.missingDateOfBirth).toBe(true);
    expect(caseB.needsPrompt).toBe(true);

    // Case C: DOB saved, Gender missing (or obsolete 'other' mapped safely to unset) -> ask ONLY for Gender
    const caseC = evaluateProfileCompletion({
      gender: 'other',
      dateOfBirth: '1995-08-19',
      profileCompletedAt: null,
    });
    expect(caseC.missingGender).toBe(true);
    expect(caseC.missingDateOfBirth).toBe(false);
    expect(caseC.needsPrompt).toBe(true);

    // Case D: Neither saved & never skipped -> show both
    const caseD = evaluateProfileCompletion({
      gender: null,
      dateOfBirth: null,
      profileCompletedAt: null,
    });
    expect(caseD.missingGender).toBe(true);
    expect(caseD.missingDateOfBirth).toBe(true);
    expect(caseD.needsPrompt).toBe(true);

    // Case E: Previously skipped -> do not prompt again
    const caseE = evaluateProfileCompletion({
      gender: null,
      dateOfBirth: null,
      profileCompletedAt: '2026-11-20T09:00:00.000Z',
    });
    expect(caseE.needsPrompt).toBe(false);

    // Reconciliation restores remote saved fields into empty local settings,
    // and never lets blank Google metadata erase existing saved profile fields
    const hydratedPatch = reconcileLocalAndRemoteProfile({
      localSettings: baseSettings,
      remoteProfile: {
        profileName: 'Saved Cloud Name',
        profileBio: 'Budgeting daily',
        gender: 'prefer_not_to_say',
        dateOfBirth: '1993-11-05T00:00:00.000Z',
        googleName: 'Cloud Google Name',
        googleEmail: 'returning@example.com',
        googleAvatarUrl: 'https://example.com/a.jpg',
        profileCompletedAt: '2026-11-21T00:00:00.000Z',
      },
      authProfile: {
        email: 'returning@example.com',
        googleName: null,
        googleAvatarUrl: null,
      },
    });
    expect(hydratedPatch.profileName).toBe('Saved Cloud Name');
    expect(hydratedPatch.profileBio).toBe('Budgeting daily');
    expect(hydratedPatch.gender).toBe('prefer_not_to_say');
    expect(hydratedPatch.dateOfBirth).toBe('1993-11-05');
    expect(hydratedPatch.googleName).toBe('Cloud Google Name');
    expect(hydratedPatch.googleAvatarUrl).toBe('https://example.com/a.jpg');
    expect(hydratedPatch.profileCompletedAt).toBe('2026-11-21T00:00:00.000Z');

    const nonClobberPatch = reconcileLocalAndRemoteProfile({
      localSettings: {
        ...baseSettings,
        profileName: 'Local Custom',
        gender: 'male',
        dateOfBirth: '1990-01-15',
        googleName: 'Existing Google Name',
        googleAvatarUrl: 'https://example.com/existing.jpg',
      },
      remoteProfile: {
        profileName: null,
        profileBio: null,
        gender: null,
        dateOfBirth: null,
        googleName: null,
        googleEmail: null,
        googleAvatarUrl: null,
        profileCompletedAt: null,
      },
      authProfile: {
        email: '',
        googleName: null,
        googleAvatarUrl: null,
      },
    });
    expect(Object.keys(nonClobberPatch).length).toBe(0);
  });

  test('Returning user sign-in after fresh local reset restores cloud gender & DOB before pushing and does not re-prompt', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;

    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    useAppStore.setState({
      isInitialized: false,
      isLoading: false,
      authUser: null,
      authBusy: false,
      accountSwitchConflict: null,
    });

    try {
      await useAppStore.getState().initializeApp();

      // Seed existing remote Supabase profile for returning user-ret-1
      remoteState.tables.profiles.push({
        user_id: 'user-ret-1',
        display_name: 'Returning User',
        bio: 'Saving steadily',
        avatar_remote_path: null,
        google_name: 'Returning Google',
        google_email: 'returning@example.com',
        google_avatar_url: 'https://example.com/ret.jpg',
        gender: 'female',
        date_of_birth: '1994-07-22',
        profile_completed_at: null,
        updated_at: '2026-11-20T10:00:00.000Z',
        server_updated_at: '2026-11-20T10:00:00.000Z',
      });

      const retJwt = createUnsignedTestJwt({
        sub: 'google-ret-1',
        email: 'returning@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-ret-1',
          email: 'returning@example.com',
          created_at: '2026-11-01T00:00:00.000Z',
          last_sign_in_at: '2026-11-26T09:00:00.000Z',
          user_metadata: { full_name: 'Returning Google' },
        };
        return {
          data: { user, session: { access_token: 'ret-tok', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: retJwt,
          user: { email: 'returning@example.com', name: null, photo: null },
        },
      });

      const res = await useAppStore.getState().signInWithGoogle();
      expect(res.status).toBe('success');

      const settings = useAppStore.getState().settings;
      expect(settings.gender).toBe('female');
      expect(settings.dateOfBirth).toBe('1994-07-22');
      expect(settings.googleAvatarUrl).toBe('https://example.com/ret.jpg');
      expect(shouldPromptProfileCompletion(settings)).toBe(false);

      // Verify remote Supabase row was NOT overwritten with nulls during initial link push
      const remoteRow = remoteState.tables.profiles.find((r) => r.user_id === 'user-ret-1');
      expect(remoteRow?.gender).toBe('female');
      expect(remoteRow?.date_of_birth).toBe('1994-07-22');
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('completeOnboarding saves explicit minor-unit opening balance and Skip/omitted preserves existing opening balance', async () => {
    useAppStore.setState({
      isInitialized: false,
      isLoading: false,
      authUser: null,
      authBusy: false,
      accountSwitchConflict: null,
    });
    await useAppStore.getState().initializeApp();

    // 1. Fresh install enters explicit opening balance -> stored on default Cash account, not duplicated in settings
    await useAppStore.getState().completeOnboarding({
      currencyCode: 'INR',
      openingBalanceMinor: 25050,
    });
    let st = useAppStore.getState().settings;
    let accts = useAppStore.getState().accounts;
    expect(st.onboardingCompleted).toBe(true);
    expect(st.currencyCode).toBe('INR');
    expect(st.openingBalanceMinor).toBe(0);
    const inrCash = accts.find((a) => a.currencyCode === 'INR' && a.isDefault);
    expect(inrCash?.type).toBe('cash');
    expect(inrCash?.openingBalanceMinor).toBe(25050);

    // 2. Skipping or omitting openingBalanceMinor activates EUR default Cash account while preserving existing INR balance
    await useAppStore.getState().completeOnboarding({
      currencyCode: 'EUR',
    });
    st = useAppStore.getState().settings;
    accts = useAppStore.getState().accounts;
    expect(st.currencyCode).toBe('EUR');
    expect(st.openingBalanceMinor).toBe(0);
    expect(accts.find((a) => a.currencyCode === 'INR')?.openingBalanceMinor).toBe(25050);
    const eurCash = accts.find((a) => a.currencyCode === 'EUR' && a.isDefault);
    expect(eurCash?.openingBalanceMinor).toBe(0);
  });

  test('Transactions inline sign-in reminder respects threshold (>= 6), placement after 5th tx, sign-in hiding, and dismissal persistence', async () => {
    const makeTx = (index: number, date = '2026-11-26'): Transaction => ({
      id: `tx-${index}`,
      type: 'expense',
      title: `Tx ${index}`,
      amountMinor: 1000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethodId: 'pm-upi',
      paymentMethod: 'UPI',
      tagIds: [],
      transactionDate: date,
      note: null,
      createdAt: `2026-11-26T10:${String(index).padStart(2, '0')}:00.000Z`,
      updatedAt: `2026-11-26T10:${String(index).padStart(2, '0')}:00.000Z`,
    });

    // 1. Short list (5 transactions) -> NO reminder
    const shortSections = injectTransactionsSignInReminder(
      [
        {
          title: 'Today',
          date: '2026-11-26',
          dailyNets: [{ currencyCode: 'INR', netMinor: -5000 }],
          data: [makeTx(1), makeTx(2), makeTx(3), makeTx(4), makeTx(5)],
        },
      ],
      true,
    );
    expect(shortSections[0]?.data.some((item) => item.kind === 'signin_reminder')).toBe(false);

    // 2. Long list (7 transactions across 2 sections) -> 1 reminder after 5th tx
    const longSections = injectTransactionsSignInReminder(
      [
        {
          title: 'Today',
          date: '2026-11-26',
          dailyNets: [{ currencyCode: 'INR', netMinor: -3000 }],
          data: [makeTx(1), makeTx(2), makeTx(3)],
        },
        {
          title: 'Yesterday',
          date: '2026-11-25',
          dailyNets: [{ currencyCode: 'INR', netMinor: -4000 }],
          data: [
            makeTx(4, '2026-11-25'),
            makeTx(5, '2026-11-25'),
            makeTx(6, '2026-11-25'),
            makeTx(7, '2026-11-25'),
          ],
        },
      ],
      true,
    );
    expect(longSections[0]?.dailyNets[0]?.netMinor).toBe(-3000);
    expect(longSections[1]?.dailyNets[0]?.netMinor).toBe(-4000);
    expect(longSections[0]?.data.every((item) => item.kind === 'tx')).toBe(true);
    expect(longSections[1]?.data.map((item) => item.kind)).toEqual([
      'tx',
      'tx',
      'signin_reminder',
      'tx',
      'tx',
    ]);

    // 3. Signed in / dismissed -> NO reminder even for long list
    const hiddenSections = injectTransactionsSignInReminder(
      [
        {
          title: 'Today',
          date: '2026-11-26',
          dailyNets: [{ currencyCode: 'INR', netMinor: -6000 }],
          data: [makeTx(1), makeTx(2), makeTx(3), makeTx(4), makeTx(5), makeTx(6)],
        },
      ],
      false,
    );
    expect(hiddenSections.flatMap((s) => s.data).some((i) => i.kind === 'signin_reminder')).toBe(false);

    // 4. Dismissal flags persist across store re-initialization and reset on clearAllLocalData
    useAppStore.setState({
      isInitialized: false,
      isLoading: false,
      homeSignInReminderDismissed: false,
      transactionsSignInReminderDismissed: false,
    });
    await useAppStore.getState().initializeApp();
    expect(useAppStore.getState().homeSignInReminderDismissed).toBe(false);
    expect(useAppStore.getState().transactionsSignInReminderDismissed).toBe(false);

    await useAppStore.getState().dismissHomeSignInReminder();
    await useAppStore.getState().dismissTransactionsSignInReminder();
    expect(useAppStore.getState().homeSignInReminderDismissed).toBe(true);
    expect(useAppStore.getState().transactionsSignInReminderDismissed).toBe(true);

    // Simulate app restart
    useAppStore.setState({
      isInitialized: false,
      isLoading: false,
      homeSignInReminderDismissed: false,
      transactionsSignInReminderDismissed: false,
    });
    await useAppStore.getState().initializeApp();
    expect(useAppStore.getState().homeSignInReminderDismissed).toBe(true);
    expect(useAppStore.getState().transactionsSignInReminderDismissed).toBe(true);

    // Clear all local data resets dismissal flags cleanly
    await useAppStore.getState().clearAllLocalData();
    expect(useAppStore.getState().homeSignInReminderDismissed).toBe(false);
    expect(useAppStore.getState().transactionsSignInReminderDismissed).toBe(false);
  });

  test('Stage 1 Accounts: syncEngine pushes accounts before transactions, pulls accounts, isolates users, and deleteAccountAndData wipes accounts', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    try {
      useAppStore.setState({
        isInitialized: false,
        isLoading: false,
        authUser: null,
        authBusy: false,
        accountSwitchConflict: null,
      });
      await useAppStore.getState().initializeApp();

      // Create bank & credit card accounts locally and verify currency immutability in store
      const bank = await useAppStore.getState().createAccount({
        name: 'ICICI Savings',
        type: 'bank',
        isSavingsAccount: true,
        currencyCode: 'INR',
        openingBalanceMinor: 50000,
      });
      const card = await useAppStore.getState().createAccount({
        name: 'Sapphiro',
        type: 'credit_card',
        currencyCode: 'INR',
        openingDebtMinor: 12000,
        creditLimitMinor: 400000,
      });
      let currencyUpdateThrew = false;
      try {
        await useAppStore.getState().updateAccount(bank.id, { currencyCode: 'USD' });
      } catch {
        currencyUpdateThrew = true;
      }
      expect(currencyUpdateThrew).toBe(true);

      // Create transaction via V1 form path (no explicit accountId -> auto assigns default Cash INR account)
      const tx = await useAppStore.getState().createTransaction({
        type: 'expense',
        title: 'Dinner',
        amountMinor: 2500,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-cash',
        paymentMethod: 'Cash',
        transactionDate: '2026-11-28',
      });
      expect(tx.accountId).toBe('acc-default-inr');

      // Sign in as User A -> pushes accounts & transactions to remote
      const validJwt = createUnsignedTestJwt({
        sub: 'g-s1-a',
        email: 'stage1a@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-stage1-a',
          email: 'stage1a@example.com',
          created_at: '2026-01-01T00:00:00.000Z',
          last_sign_in_at: '2026-11-28T00:00:00.000Z',
          user_metadata: { full_name: 'Stage1 A' },
        };
        return {
          data: { user, session: { access_token: 'tok-s1-a', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: validJwt,
          user: { id: 'g-s1-a', email: 'stage1a@example.com', name: 'Stage1 A', photo: null },
        },
      });

      const signInResult = await useAppStore.getState().signInWithGoogle();
      expect(signInResult.status).toBe('success');
      expect(remoteState.tables.accounts.some((r) => r.id === bank.id)).toBe(true);
      expect(remoteState.tables.accounts.some((r) => r.id === card.id)).toBe(true);
      const remoteTx = remoteState.tables.transactions.find((r) => r.id === tx.id);
      expect(remoteTx?.account_id).toBe('acc-default-inr');

      // Delete account via RLS fallback path -> verify remote accounts cleared & local accounts wiped
      remoteState.simulateMissingDeleteRpc = true;
      await useAppStore.getState().deleteAccountAndData();
      expect(
        remoteState.tables.accounts.filter((r) => r.user_id === 'user-stage1-a').length,
      ).toBe(0);
      expect(useAppStore.getState().accounts.length).toBe(1);
      expect(useAppStore.getState().accounts[0].isDefault).toBe(true);
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('Stage 1.2: syncEngine resolves concurrent multi-device default account 23505 conflicts in both remoteWins and localWins directions', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    try {
      useAppStore.setState({
        isInitialized: false,
        isLoading: false,
        authUser: null,
        authBusy: false,
        accountSwitchConflict: null,
      });
      await useAppStore.getState().initializeApp();

      // Case 1 (remoteWins): Device B already uploaded a NEWER default INR bank account
      remoteState.tables.accounts.push({
        user_id: 'user-conflict-1',
        id: 'acc-remote-newer-default',
        name: 'Device B Bank',
        type: 'bank',
        is_savings_account: false,
        currency_code: 'INR',
        opening_balance_minor: 25000,
        opening_debt_minor: 0,
        credit_limit_minor: null,
        icon: null,
        color: null,
        include_in_net_worth: true,
        is_default: true,
        is_archived: false,
        sort_order: 2,
        deleted_at: null,
        created_at: '2026-11-29T00:00:00.000Z',
        updated_at: '2099-01-01T00:00:00.000Z',
        server_updated_at: '2026-11-29T01:00:00.000Z',
      });

      const localCustomDefault = await useAppStore.getState().createAccount({
        name: 'Device A Wallet',
        type: 'wallet',
        currencyCode: 'INR',
        isDefault: true,
      });

      const validJwt = createUnsignedTestJwt({
        sub: 'g-conflict-1',
        email: 'conflict@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-conflict-1',
          email: 'conflict@example.com',
          created_at: '2026-01-01T00:00:00.000Z',
          last_sign_in_at: '2026-11-29T00:00:00.000Z',
          user_metadata: { full_name: 'Conflict User' },
        };
        return {
          data: { user, session: { access_token: 'tok-conflict-1', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: validJwt,
          user: {
            id: 'g-conflict-1',
            email: 'conflict@example.com',
            name: 'Conflict User',
            photo: null,
          },
        },
      });

      const signInRes = await useAppStore.getState().signInWithGoogle();
      expect(signInRes.status).toBe('success');

      // Remote newer default wins and local device reflects exactly one INR default
      const remoteDefaultsAfterCase1 = remoteState.tables.accounts.filter(
        (r) => r.user_id === 'user-conflict-1' && r.is_default === true && !r.deleted_at,
      );
      expect(remoteDefaultsAfterCase1.length).toBe(1);
      expect(remoteDefaultsAfterCase1[0].id).toBe('acc-remote-newer-default');

      const localDefaultsAfterCase1 = useAppStore
        .getState()
        .accounts.filter((a) => a.currencyCode === 'INR' && a.isDefault);
      expect(localDefaultsAfterCase1.length).toBe(1);
      expect(localDefaultsAfterCase1[0].id).toBe('acc-remote-newer-default');
      expect(
        useAppStore.getState().accounts.find((a) => a.id === localCustomDefault.id)?.isDefault,
      ).toBe(false);

      // Case 2 (localWins): A remote USD default exists with an OLDER timestamp while Device A creates a newer USD default
      remoteState.tables.accounts.push({
        user_id: 'user-conflict-1',
        id: 'acc-remote-older-usd',
        name: 'Old USD Bank',
        type: 'bank',
        is_savings_account: false,
        currency_code: 'USD',
        opening_balance_minor: 10000,
        opening_debt_minor: 0,
        credit_limit_minor: null,
        icon: null,
        color: null,
        include_in_net_worth: true,
        is_default: true,
        is_archived: false,
        sort_order: 3,
        deleted_at: null,
        created_at: '2025-01-01T00:00:00.000Z',
        updated_at: '2025-01-01T00:00:00.000Z',
        server_updated_at: '2025-01-01T00:00:00.000Z',
      });

      const newerLocalUsdDefault = await useAppStore.getState().createAccount({
        name: 'New Local USD Wallet',
        type: 'wallet',
        currencyCode: 'USD',
        isDefault: true,
      });
      await useAppStore.getState().syncNow();

      const remoteUsdDefaults = remoteState.tables.accounts.filter(
        (r) =>
          r.user_id === 'user-conflict-1' &&
          r.currency_code === 'USD' &&
          r.is_default === true &&
          !r.deleted_at,
      );
      expect(remoteUsdDefaults.length).toBe(1);
      expect(remoteUsdDefaults[0].id).toBe(newerLocalUsdDefault.id);
      const demotedRemoteOldUsd = remoteState.tables.accounts.find(
        (r) => r.id === 'acc-remote-older-usd',
      );
      expect(demotedRemoteOldUsd?.is_default).toBe(false);
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('Stage 2 Store & Sync: persists last-used account per (type, currency), refreshes on deleteTransaction, and syncs account_id offline->online', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    try {
      const { summarizeCurrencyAccounts } = await import(
        '@/services/calculations/financialCalculations'
      );

      useAppStore.setState({
        isInitialized: false,
        isLoading: false,
        authUser: null,
        authBusy: false,
        accountSwitchConflict: null,
        lastUsedAccountByTypeCurrency: {},
      });
      await useAppStore.getState().initializeApp();
      const bank = await useAppStore.getState().createAccount({
        name: 'SBI Bank',
        type: 'bank',
        currencyCode: 'INR',
        openingBalanceMinor: 100000,
      });
      const card = await useAppStore.getState().createAccount({
        name: 'Axis Card',
        type: 'credit_card',
        currencyCode: 'INR',
        openingDebtMinor: 2000,
        creditLimitMinor: 150000,
      });

      // Offline creation updates lastUsedAccountByTypeCurrency separately for income:INR and expense:INR
      const incTx = await useAppStore.getState().createTransaction({
        type: 'income',
        title: 'Freelance Payout',
        amountMinor: 50000,
        currencyCode: 'INR',
        accountId: bank.id,
        requireExplicitAccount: true,
        categoryId: 'cat-inc-freelance',
        categoryNameSnapshot: 'Freelance',
        paymentMethodId: 'pm-bank',
        paymentMethod: 'Bank Transfer',
        transactionDate: '2026-11-29',
      });
      const expTx = await useAppStore.getState().createTransaction({
        type: 'expense',
        title: 'Online Order',
        amountMinor: 8000,
        currencyCode: 'INR',
        accountId: card.id,
        requireExplicitAccount: true,
        categoryId: 'cat-exp-shopping',
        categoryNameSnapshot: 'Shopping',
        paymentMethodId: 'pm-card',
        paymentMethod: 'Card',
        transactionDate: '2026-11-29',
      });

      expect(useAppStore.getState().lastUsedAccountByTypeCurrency).toEqual({
        'income:INR': bank.id,
        'expense:INR': card.id,
      });

      // Re-hydrating store restores persisted lastUsedAccountByTypeCurrency from AsyncStorage
      useAppStore.setState({ lastUsedAccountByTypeCurrency: {}, isInitialized: false });
      await useAppStore.getState().initializeApp();
      expect(useAppStore.getState().lastUsedAccountByTypeCurrency).toEqual({
        'income:INR': bank.id,
        'expense:INR': card.id,
      });

      // Sign in and sync offline transactions with account_id to remote
      const validJwt = createUnsignedTestJwt({
        sub: 'g-s2-1',
        email: 'stage2@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-stage2-1',
          email: 'stage2@example.com',
          created_at: '2026-01-01T00:00:00.000Z',
          last_sign_in_at: '2026-11-29T00:00:00.000Z',
          user_metadata: { full_name: 'Stage2 User' },
        };
        return {
          data: { user, session: { access_token: 'tok-s2', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: validJwt,
          user: { id: 'g-s2-1', email: 'stage2@example.com', name: 'Stage2 User', photo: null },
        },
      });

      const signInRes = await useAppStore.getState().signInWithGoogle();
      expect(signInRes.status).toBe('success');

      const remoteInc = remoteState.tables.transactions.find((r) => r.id === incTx.id);
      const remoteExp = remoteState.tables.transactions.find((r) => r.id === expTx.id);
      expect(remoteInc?.account_id).toBe(bank.id);
      expect(remoteExp?.account_id).toBe(card.id);

      // Delete expense transaction offline -> refreshes transactions, accounts, pendingOutboxCount & dashboard summary
      mockNetOnline = false;
      const beforeSummary = summarizeCurrencyAccounts(
        useAppStore.getState().accounts,
        useAppStore.getState().transactions,
        'INR',
      );
      expect(beforeSummary.totalDebtMinor).toBe(10000); // 2000 + 8000

      await useAppStore.getState().deleteTransaction(expTx.id);
      const afterState = useAppStore.getState();
      expect(afterState.transactions.some((t) => t.id === expTx.id)).toBe(false);
      expect(afterState.pendingOutboxCount).toBeGreaterThan(0);
      expect(afterState.accounts.some((a) => a.id === card.id)).toBe(true);
      const afterSummary = summarizeCurrencyAccounts(
        afterState.accounts,
        afterState.transactions,
        'INR',
      );
      expect(afterSummary.totalDebtMinor).toBe(2000);
      expect(afterSummary.netPositionMinor).toBe(148000); // 150000 bank - 2000 debt
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('Stage 3 Store, Sync & Deletion: creates/updates/deletes transfers & card repayments via store, syncs offline->online + tombstones, and verifies 008 SQL & deleteAccountAndData', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    try {
      const migration008 = fs.readFileSync(
        path.resolve(process.cwd(), 'supabase/migrations/008_v2_transfers.sql'),
        'utf8',
      );
      expect(migration008).toContain('CREATE TABLE IF NOT EXISTS public.transfers');
      expect(migration008).toContain("kind IN ('transfer', 'credit_card_repayment')");
      expect(migration008).toContain('binro_validate_transfer_row');
      expect(migration008).toContain('DELETE FROM public.transfers');

      const { summarizeCurrencyAccounts } = await import(
        '@/services/calculations/financialCalculations'
      );

      useAppStore.setState({
        isInitialized: false,
        isLoading: false,
        authUser: null,
        authBusy: false,
        accountSwitchConflict: null,
        lastUsedAccountByTypeCurrency: {},
      });
      await useAppStore.getState().initializeApp();

      const bank = await useAppStore.getState().createAccount({
        name: 'HDFC Savings',
        type: 'bank',
        currencyCode: 'INR',
        openingBalanceMinor: 200000,
      });
      const wallet = await useAppStore.getState().createAccount({
        name: 'PhonePe Wallet',
        type: 'wallet',
        currencyCode: 'INR',
        openingBalanceMinor: 10000,
      });
      const card = await useAppStore.getState().createAccount({
        name: 'HDFC Regalia',
        type: 'credit_card',
        currencyCode: 'INR',
        openingDebtMinor: 15000,
        creditLimitMinor: 300000,
      });

      // Offline transfer & repayment via Zustand store
      const transfer = await useAppStore.getState().createTransfer({
        kind: 'transfer',
        fromAccountId: bank.id,
        toAccountId: wallet.id,
        amountMinor: 50000,
        currencyCode: 'INR',
        transferDate: '2026-11-28',
        note: 'Top up wallet',
      });
      const repayment = await useAppStore.getState().createTransfer({
        kind: 'credit_card_repayment',
        fromAccountId: bank.id,
        toAccountId: card.id,
        amountMinor: 10000,
        currencyCode: 'INR',
        transferDate: '2026-11-29',
        note: 'Bill payment',
      });

      let summary = summarizeCurrencyAccounts(
        useAppStore.getState().accounts,
        useAppStore.getState().transactions,
        'INR',
        useAppStore.getState().transfers,
      );
      expect(summary.totalAssetsMinor).toBe(200000); // 140000 bank + 60000 wallet (+0 default cash)
      expect(summary.totalDebtMinor).toBe(5000); // 15000 - 10000
      expect(summary.netPositionMinor).toBe(195000); // unchanged net worth (210000 - 15000)

      // Sign in & sync offline transfers to remote Supabase
      const validJwt = createUnsignedTestJwt({
        sub: 'g-s3-1',
        email: 'stage3@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-stage3-1',
          email: 'stage3@example.com',
          created_at: '2026-01-01T00:00:00.000Z',
          last_sign_in_at: '2026-11-29T00:00:00.000Z',
          user_metadata: { full_name: 'Stage3 User' },
        };
        return {
          data: { user, session: { access_token: 'tok-s3', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: validJwt,
          user: { id: 'g-s3-1', email: 'stage3@example.com', name: 'Stage3 User', photo: null },
        },
      });

      const signInRes = await useAppStore.getState().signInWithGoogle();
      expect(signInRes.status).toBe('success');

      expect(
        remoteState.tables.transfers.find((r) => r.id === transfer.id && r.kind === 'transfer')
          ?.amount_minor,
      ).toBe(50000);
      expect(
        remoteState.tables.transfers.find(
          (r) => r.id === repayment.id && r.kind === 'credit_card_repayment',
        )?.amount_minor,
      ).toBe(10000);

      // Failed transfer push marks outbox item failed; retrying succeeds idempotently with zero duplication
      const retryTransfer = await useAppStore.getState().createTransfer({
        kind: 'transfer',
        fromAccountId: wallet.id,
        toAccountId: bank.id,
        amountMinor: 5000,
        currencyCode: 'INR',
        transferDate: '2026-11-29',
        note: 'Retry check',
      });
      await waitForInFlightSync();
      remoteState.nextUpsertErrorTable = 'transfers';
      await activeTestDb?.runAsync(
        `UPDATE transfers SET note = 'Retry queued' WHERE id = ?`,
        retryTransfer.id,
      );
      await repositories.sync.enqueueFullWorkspaceForMigration('user-stage3-1');
      const failedTransferSync = await useAppStore.getState().syncNow();
      expect(failedTransferSync.status).toBe('error');
      remoteState.nextUpsertErrorTable = null;
      await activeTestDb?.runAsync(
        `UPDATE sync_outbox SET next_retry_at = NULL WHERE entity_type = 'transfer' AND entity_id = ?`,
        retryTransfer.id,
      );
      const retryTransferSync = await useAppStore.getState().syncNow();
      expect(retryTransferSync.status).toBe('synced');
      expect(
        remoteState.tables.transfers.filter((r) => r.id === retryTransfer.id).length,
      ).toBe(1);

      // Update repayment offline & sync, then delete transfer & verify remote tombstone
      await useAppStore.getState().updateTransfer(repayment.id, { amountMinor: 12000 });
      await useAppStore.getState().deleteTransfer(transfer.id);
      await useAppStore.getState().syncNow();

      const remoteRepayment = remoteState.tables.transfers.find((r) => r.id === repayment.id);
      const remoteDeletedTransfer = remoteState.tables.transfers.find((r) => r.id === transfer.id);
      expect(remoteRepayment?.amount_minor).toBe(12000);
      expect(remoteDeletedTransfer?.deleted_at).toBeTruthy();

      // Multi-device conflict resolution & remote tombstone pull on sync
      const futureStamp = '2099-01-01T00:00:00.000Z';
      remoteState.tables.transfers = remoteState.tables.transfers.map((r) =>
        r.id === repayment.id
          ? {
              ...r,
              amount_minor: 14000,
              note: 'Edited on Device B',
              updated_at: futureStamp,
              server_updated_at: futureStamp,
            }
          : r.id === retryTransfer.id
            ? {
                ...r,
                deleted_at: futureStamp,
                updated_at: futureStamp,
                server_updated_at: futureStamp,
              }
            : r,
      );
      await useAppStore.getState().syncNow();
      expect(
        useAppStore.getState().transfers.find((t) => t.id === repayment.id)?.amountMinor,
      ).toBe(14000);
      expect(
        useAppStore.getState().transfers.some((t) => t.id === retryTransfer.id),
      ).toBe(false);

      summary = summarizeCurrencyAccounts(
        useAppStore.getState().accounts,
        useAppStore.getState().transactions,
        'INR',
        useAppStore.getState().transfers,
      );
      expect(summary.totalAssetsMinor).toBe(196000); // 200000 + 10000 - 14000
      expect(summary.totalDebtMinor).toBe(1000); // 15000 - 14000
      expect(summary.netPositionMinor).toBe(195000); // still unchanged net worth!

      // Fallback account deletion cleans up remote transfers before accounts
      remoteState.simulateMissingDeleteRpc = true;
      await useAppStore.getState().deleteAccountAndData();
      expect(remoteState.tables.transfers.some((r) => r.user_id === 'user-stage3-1')).toBe(false);
      expect(remoteState.tables.accounts.some((r) => r.user_id === 'user-stage3-1')).toBe(false);
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('Stage 4 Store, Sync & Deletion: manages Savings Pots & operations via store, syncs offline->online + tombstones, enforces outbox order, and cleans up 009 tables', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    try {
      const migration009 = fs.readFileSync(
        path.resolve(process.cwd(), 'supabase/migrations/009_v2_savings_pots.sql'),
        'utf8',
      );
      const rlsChecks = fs.readFileSync(
        path.resolve(process.cwd(), 'supabase/verification/rls_and_security_checks.sql'),
        'utf8',
      );
      expect(migration009).toContain('CREATE TABLE IF NOT EXISTS public.savings_pots');
      expect(migration009).toContain('CREATE TABLE IF NOT EXISTS public.savings_pot_operations');
      expect(migration009).toContain('binro_validate_savings_pot_row');
      expect(migration009).toContain('binro_validate_savings_pot_operation_row');
      expect(migration009).toContain('DELETE FROM public.savings_pot_operations');
      expect(migration009).toContain('DELETE FROM public.savings_pots');
      expect(rlsChecks).toContain('savings_pots');
      expect(rlsChecks).toContain('savings_pot_operations');

      const {
        calculateAccountUnreservedBalanceMinor,
        calculatePotBalanceSummary,
        summarizeCurrencyAccounts,
      } = await import('@/services/calculations/financialCalculations');

      useAppStore.setState({
        isInitialized: false,
        isLoading: false,
        authUser: null,
        authBusy: false,
        accountSwitchConflict: null,
        lastUsedAccountByTypeCurrency: {},
      });
      await useAppStore.getState().initializeApp();

      const bank = await useAppStore.getState().createAccount({
        name: 'ICICI Wealth',
        type: 'bank',
        currencyCode: 'INR',
        openingBalanceMinor: 300000,
      });

      const emergencyPot = await useAppStore.getState().createSavingsPot({
        name: 'Emergency Reserve',
        currencyCode: 'INR',
        targetAmountMinor: 150000,
        linkedAccountId: bank.id,
        icon: 'shield',
        color: '#10B981',
      });
      const vacationPot = await useAppStore.getState().createSavingsPot({
        name: 'Goa Trip',
        currencyCode: 'INR',
        targetAmountMinor: 80000,
        linkedAccountId: bank.id,
        icon: 'airplane',
        color: '#2563EB',
      });
      const unusedPot = await useAppStore.getState().createSavingsPot({
        name: 'Empty Pot',
        currencyCode: 'INR',
      });

      await useAppStore.getState().allocateToPot({
        potId: emergencyPot.id,
        sourceAccountId: bank.id,
        amountMinor: 120000,
        currencyCode: 'INR',
        operationDate: '2026-11-25',
        note: 'Initial reserve',
      });
      await useAppStore.getState().transferBetweenPots({
        sourcePotId: emergencyPot.id,
        destinationPotId: vacationPot.id,
        sourceAccountId: bank.id,
        amountMinor: 25000,
        currencyCode: 'INR',
        operationDate: '2026-11-26',
        note: 'Split for trip',
      });
      await useAppStore.getState().releaseFromPot({
        potId: emergencyPot.id,
        destinationAccountId: bank.id,
        amountMinor: 15000,
        currencyCode: 'INR',
        operationDate: '2026-11-27',
        note: 'Release part',
      });

      const stateAfterOps = useAppStore.getState();
      // Bank actual balance stays 300,000; reserved = 120,000 - 15,000 = 105,000; unreserved = 195,000
      expect(
        calculateAccountUnreservedBalanceMinor(
          bank,
          stateAfterOps.transactions,
          stateAfterOps.transfers,
          stateAfterOps.savingsPotOperations,
        ),
      ).toBe(195000);
      expect(
        summarizeCurrencyAccounts(
          stateAfterOps.accounts,
          stateAfterOps.transactions,
          'INR',
          stateAfterOps.transfers,
        ).totalAssetsMinor,
      ).toBe(300000);

      expect(
        calculatePotBalanceSummary(
          emergencyPot,
          stateAfterOps.savingsPotOperations,
          stateAfterOps.accounts,
        ).currentBalanceMinor,
      ).toBe(80000);
      expect(
        calculatePotBalanceSummary(
          vacationPot,
          stateAfterOps.savingsPotOperations,
          stateAfterOps.accounts,
        ).currentBalanceMinor,
      ).toBe(25000);

      // Sign in & sync offline pots + operations to remote Supabase
      const validJwt = createUnsignedTestJwt({
        sub: 'g-s4-1',
        email: 'stage4@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-stage4-1',
          email: 'stage4@example.com',
          created_at: '2026-01-01T00:00:00.000Z',
          last_sign_in_at: '2026-11-29T00:00:00.000Z',
          user_metadata: { full_name: 'Stage4 User' },
        };
        return {
          data: { user, session: { access_token: 'tok-s4', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: validJwt,
          user: { id: 'g-s4-1', email: 'stage4@example.com', name: 'Stage4 User', photo: null },
        },
      });

      const signInRes = await useAppStore.getState().signInWithGoogle();
      expect(signInRes.status).toBe('success');

      expect(
        remoteState.tables.savings_pots.filter((r) => r.user_id === 'user-stage4-1').length,
      ).toBe(3);
      expect(
        remoteState.tables.savings_pot_operations.filter((r) => r.user_id === 'user-stage4-1').length,
      ).toBe(3);

      // Delete unused pot, archive emergency pot -> sync propagates tombstones and archive flag
      await useAppStore.getState().deleteSavingsPot(unusedPot.id);
      await useAppStore.getState().archiveSavingsPot(emergencyPot.id);
      await useAppStore.getState().syncNow();

      expect(
        remoteState.tables.savings_pots.find((r) => r.id === unusedPot.id)?.deleted_at,
      ).toBeTruthy();
      expect(
        remoteState.tables.savings_pots.find((r) => r.id === emergencyPot.id)?.is_archived,
      ).toBe(true);

      // Simulate Device B updating target + adding a new remote allocation -> pull via syncNow()
      const futureStamp = '2099-01-01T00:00:00.000Z';
      remoteState.tables.savings_pots = remoteState.tables.savings_pots.map((r) =>
        r.id === vacationPot.id
          ? {
              ...r,
              target_amount_minor: 95000,
              updated_at: futureStamp,
              server_updated_at: futureStamp,
            }
          : r,
      );
      remoteState.tables.savings_pot_operations.push({
        user_id: 'user-stage4-1',
        id: 'remote-op-1',
        operation_type: 'allocation',
        source_pot_id: null,
        destination_pot_id: vacationPot.id,
        source_account_id: bank.id,
        amount_minor: 15000,
        currency_code: 'INR',
        operation_date: '2026-11-28',
        note: 'From Device B',
        deleted_at: null,
        created_at: futureStamp,
        updated_at: futureStamp,
        server_updated_at: futureStamp,
      });

      await useAppStore.getState().syncNow();
      expect(
        useAppStore.getState().savingsPots.find((p) => p.id === vacationPot.id)?.targetAmountMinor,
      ).toBe(95000);
      expect(
        calculatePotBalanceSummary(
          useAppStore.getState().savingsPots.find((p) => p.id === vacationPot.id)!,
          useAppStore.getState().savingsPotOperations,
          useAppStore.getState().accounts,
        ).currentBalanceMinor,
      ).toBe(40000);

      // Fallback account deletion cleans up savings_pot_operations & savings_pots before accounts
      remoteState.simulateMissingDeleteRpc = true;
      await useAppStore.getState().deleteAccountAndData();
      expect(
        remoteState.tables.savings_pot_operations.some((r) => r.user_id === 'user-stage4-1'),
      ).toBe(false);
      expect(
        remoteState.tables.savings_pots.some((r) => r.user_id === 'user-stage4-1'),
      ).toBe(false);
      expect(
        remoteState.tables.accounts.some((r) => r.user_id === 'user-stage4-1'),
      ).toBe(false);
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('Stage 5 Store, Sync & Guard Recovery: syncs pot-funded expenses, retries tombstone-first when remote guard blocks tx update, and converges multi-device LWW edits/tombstones', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    try {
      const {
        calculateAccountBalanceSummary,
        calculateAccountUnreservedBalanceMinor,
        calculatePotBalanceSummary,
        getExpenseSpendOperationForTransaction,
      } = await import('@/services/calculations/financialCalculations');
      const { ENTITY_PUSH_ORDER } = await import('@/services/sync/syncEngine');

      expect(ENTITY_PUSH_ORDER.indexOf('transaction')).toBeGreaterThan(
        ENTITY_PUSH_ORDER.indexOf('savings_pot'),
      );
      expect(ENTITY_PUSH_ORDER.indexOf('savings_pot_operation')).toBeGreaterThan(
        ENTITY_PUSH_ORDER.indexOf('transaction'),
      );

      useAppStore.setState({
        isInitialized: false,
        isLoading: false,
        authUser: null,
        authBusy: false,
        accountSwitchConflict: null,
        lastUsedAccountByTypeCurrency: {},
      });
      await useAppStore.getState().initializeApp();

      const bank = await useAppStore.getState().createAccount({
        name: 'Primary Bank',
        type: 'bank',
        currencyCode: 'INR',
        openingBalanceMinor: 50000,
      });
      const laptopPot = await useAppStore.getState().createSavingsPot({
        name: 'Laptop',
        currencyCode: 'INR',
        targetAmountMinor: 30000,
        linkedAccountId: bank.id,
      });
      await useAppStore.getState().allocateToPot({
        potId: laptopPot.id,
        sourceAccountId: bank.id,
        amountMinor: 20000,
        currencyCode: 'INR',
        operationDate: '2026-11-25',
      });

      // Create pot-funded expense offline via store
      const potExpense = await useAppStore.getState().createTransaction({
        type: 'expense',
        title: 'Laptop RAM',
        amountMinor: 5000,
        currencyCode: 'INR',
        accountId: bank.id,
        savingsPotId: laptopPot.id,
        requireExplicitAccount: true,
        categoryId: 'cat-exp-shopping',
        categoryNameSnapshot: 'Shopping',
        paymentMethodId: 'pm-bank',
        paymentMethod: 'Bank Transfer',
        transactionDate: '2026-11-26',
      });
      expect(potExpense.savingsPotId).toBe(laptopPot.id);

      let storeState = useAppStore.getState();
      expect(
        calculateAccountBalanceSummary(bank, storeState.transactions, storeState.transfers)
          .assetBalanceMinor,
      ).toBe(45000);
      expect(
        calculatePotBalanceSummary(
          laptopPot,
          storeState.savingsPotOperations,
          storeState.accounts,
        ).currentBalanceMinor,
      ).toBe(15000);
      expect(
        calculateAccountUnreservedBalanceMinor(
          bank,
          storeState.transactions,
          storeState.transfers,
          storeState.savingsPotOperations,
        ),
      ).toBe(30000);

      // Sign in & push Stage 5 records to remote
      const validJwt = createUnsignedTestJwt({
        sub: 'g-s5-1',
        email: 'stage5@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-stage5-1',
          email: 'stage5@example.com',
          created_at: '2026-01-01T00:00:00.000Z',
          last_sign_in_at: '2026-11-29T00:00:00.000Z',
          user_metadata: { full_name: 'Stage5 User' },
        };
        return {
          data: { user, session: { access_token: 'tok-s5', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: validJwt,
          user: { id: 'g-s5-1', email: 'stage5@example.com', name: 'Stage5 User', photo: null },
        },
      });

      const signInRes = await useAppStore.getState().signInWithGoogle();
      expect(signInRes.status).toBe('success');

      const remoteSpendOp = remoteState.tables.savings_pot_operations.find(
        (r) => r.operation_type === 'expense_spend' && r.transaction_id === potExpense.id,
      );
      expect(remoteSpendOp).toBeTruthy();
      expect(remoteSpendOp?.source_pot_id).toBe(laptopPot.id);
      expect(remoteSpendOp?.amount_minor).toBe(5000);

      // Convert pot-funded expense to income offline (which soft-deletes the expense_spend op).
      // On push, remote transactions.upsert hits trg_transactions_pot_spend_guard while old op is active remotely,
      // and pushOutboxForUser retries by pushing the tombstoned savings_pot_operation first!
      const convertedToIncome = await useAppStore.getState().updateTransaction(potExpense.id, {
        type: 'income',
        title: 'Converted Refund',
        categoryId: 'cat-inc-other',
        categoryNameSnapshot: 'Other Income',
        savingsPotId: null,
      });
      expect(convertedToIncome.type).toBe('income');
      expect(convertedToIncome.savingsPotId).toBeNull();

      const pushRetryRes = await useAppStore.getState().syncNow();
      expect(pushRetryRes.status).toBe('synced');
      expect(
        remoteState.tables.transactions.find((r) => r.id === potExpense.id)?.type,
      ).toBe('income');
      expect(
        remoteState.tables.savings_pot_operations.find((r) => r.id === remoteSpendOp?.id)
          ?.deleted_at,
      ).toBeTruthy();

      // Create a second pot-funded expense, sync it, then simulate Device B converting it to income + tombstoning its spend op remotely
      const secondPotExpense = await useAppStore.getState().createTransaction({
        type: 'expense',
        title: 'USB Dock',
        amountMinor: 3000,
        currencyCode: 'INR',
        accountId: bank.id,
        savingsPotId: laptopPot.id,
        requireExplicitAccount: true,
        categoryId: 'cat-exp-shopping',
        categoryNameSnapshot: 'Shopping',
        paymentMethodId: 'pm-bank',
        paymentMethod: 'Bank Transfer',
        transactionDate: '2026-11-27',
      });
      await waitForInFlightSync();
      await useAppStore.getState().syncNow();

      const secondOp = getExpenseSpendOperationForTransaction(
        secondPotExpense.id,
        useAppStore.getState().savingsPotOperations,
      )!;
      expect(secondOp).toBeTruthy();

      // Simulate Device B simultaneously tombstoning secondOp and updating secondPotExpense to income
      const futureStamp = '2099-01-01T00:00:00.000Z';
      remoteState.tables.savings_pot_operations = remoteState.tables.savings_pot_operations.map((r) =>
        r.id === secondOp.id
          ? { ...r, deleted_at: futureStamp, updated_at: futureStamp, server_updated_at: futureStamp }
          : r,
      );
      remoteState.tables.transactions = remoteState.tables.transactions.map((r) =>
        r.id === secondPotExpense.id
          ? {
              ...r,
              type: 'income',
              title: 'Device B Converted',
              category_id: 'cat-inc-other',
              category_name_snapshot: 'Other Income',
              updated_at: futureStamp,
              server_updated_at: futureStamp,
            }
          : r,
      );

      // Pull must pre-tombstone secondOp BEFORE applying secondPotExpense update so SQLite trg_tx_guard_active_pot_spend succeeds!
      const pullRes = await useAppStore.getState().syncNow();
      expect(pullRes.status).toBe('synced');
      storeState = useAppStore.getState();
      const convergedTx = storeState.transactions.find((t) => t.id === secondPotExpense.id);
      expect(convergedTx?.type).toBe('income');
      expect(convergedTx?.savingsPotId).toBeNull();
      expect(
        calculatePotBalanceSummary(
          laptopPot,
          storeState.savingsPotOperations,
          storeState.accounts,
        ).currentBalanceMinor,
      ).toBe(20000);

      // LWW conflict on active unique transaction_id index across two devices:
      // Local creates a pot-funded expense, then pulls a newer remote expense_spend op on the SAME tx from a different pot!
      const travelPot = await useAppStore.getState().createSavingsPot({
        name: 'Travel',
        currencyCode: 'INR',
        linkedAccountId: bank.id,
      });
      await useAppStore.getState().allocateToPot({
        potId: travelPot.id,
        sourceAccountId: bank.id,
        amountMinor: 10000,
        currencyCode: 'INR',
        operationDate: '2026-11-27',
      });
      const conflictTx = await useAppStore.getState().createTransaction({
        type: 'expense',
        title: 'Backpack',
        amountMinor: 2500,
        currencyCode: 'INR',
        accountId: bank.id,
        savingsPotId: laptopPot.id,
        requireExplicitAccount: true,
        categoryId: 'cat-exp-shopping',
        categoryNameSnapshot: 'Shopping',
        paymentMethodId: 'pm-bank',
        paymentMethod: 'Bank Transfer',
        transactionDate: '2026-11-28',
      });
      await waitForInFlightSync();
      await useAppStore.getState().syncNow();

      const localConflictOp = getExpenseSpendOperationForTransaction(
        conflictTx.id,
        useAppStore.getState().savingsPotOperations,
      )!;
      const evenNewerStamp = '2099-02-01T00:00:00.000Z';
      remoteState.tables.savings_pot_operations = remoteState.tables.savings_pot_operations.map((r) =>
        r.id === localConflictOp.id
          ? { ...r, deleted_at: evenNewerStamp, updated_at: evenNewerStamp, server_updated_at: evenNewerStamp }
          : r,
      );
      remoteState.tables.savings_pot_operations.push({
        user_id: 'user-stage5-1',
        id: 'remote-lww-op',
        operation_type: 'expense_spend',
        source_pot_id: travelPot.id,
        destination_pot_id: null,
        source_account_id: bank.id,
        transaction_id: conflictTx.id,
        amount_minor: 2500,
        currency_code: 'INR',
        operation_date: '2026-11-28',
        note: 'Switched pot on Device B',
        deleted_at: null,
        created_at: evenNewerStamp,
        updated_at: evenNewerStamp,
        server_updated_at: evenNewerStamp,
      });

      const conflictPullRes = await useAppStore.getState().syncNow();
      expect(conflictPullRes.status).toBe('synced');
      storeState = useAppStore.getState();
      expect(
        storeState.transactions.find((t) => t.id === conflictTx.id)?.savingsPotId,
      ).toBe(travelPot.id);
      expect(
        calculatePotBalanceSummary(
          laptopPot,
          storeState.savingsPotOperations,
          storeState.accounts,
        ).currentBalanceMinor,
      ).toBe(20000);
      expect(
        calculatePotBalanceSummary(
          travelPot,
          storeState.savingsPotOperations,
          storeState.accounts,
        ).currentBalanceMinor,
      ).toBe(7500);

      // Fallback account deletion cleans up remote savings_pot_operations, transactions, savings_pots & accounts cleanly
      remoteState.simulateMissingDeleteRpc = true;
      await useAppStore.getState().deleteAccountAndData();
      expect(
        remoteState.tables.savings_pot_operations.some((r) => r.user_id === 'user-stage5-1'),
      ).toBe(false);
      expect(
        remoteState.tables.transactions.some((r) => r.user_id === 'user-stage5-1'),
      ).toBe(false);
      expect(
        remoteState.tables.savings_pots.some((r) => r.user_id === 'user-stage5-1'),
      ).toBe(false);
      expect(
        remoteState.tables.accounts.some((r) => r.user_id === 'user-stage5-1'),
      ).toBe(false);
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('Stage 5 Guard Recovery: soft-deleting pot-funded expense retries tombstone-first across >100-item outbox batch boundaries', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const prevGoogle = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';
    process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = '123456-abc.apps.googleusercontent.com';

    try {
      const { getExpenseSpendOperationForTransaction } = await import(
        '@/services/calculations/financialCalculations'
      );

      useAppStore.setState({
        isInitialized: false,
        isLoading: false,
        authUser: null,
        authBusy: false,
        accountSwitchConflict: null,
        lastUsedAccountByTypeCurrency: {},
      });
      await useAppStore.getState().initializeApp();

      const bank = await useAppStore.getState().createAccount({
        name: 'Batch Bank',
        type: 'bank',
        currencyCode: 'INR',
        openingBalanceMinor: 50000,
      });
      const pot = await useAppStore.getState().createSavingsPot({
        name: 'Batch Pot',
        currencyCode: 'INR',
        linkedAccountId: bank.id,
      });
      await useAppStore.getState().allocateToPot({
        potId: pot.id,
        sourceAccountId: bank.id,
        amountMinor: 20000,
        currencyCode: 'INR',
        operationDate: '2026-11-25',
      });
      const potTx = await useAppStore.getState().createTransaction({
        type: 'expense',
        title: 'Batch Expense',
        amountMinor: 4000,
        currencyCode: 'INR',
        accountId: bank.id,
        savingsPotId: pot.id,
        requireExplicitAccount: true,
        categoryId: 'cat-exp-shopping',
        categoryNameSnapshot: 'Shopping',
        paymentMethodId: 'pm-bank',
        paymentMethod: 'Bank Transfer',
        transactionDate: '2026-11-26',
      });
      const spendOp = getExpenseSpendOperationForTransaction(
        potTx.id,
        useAppStore.getState().savingsPotOperations,
      )!;

      const validJwt = createUnsignedTestJwt({
        sub: 'g-s5-batch',
        email: 'stage5batch@example.com',
      });
      remoteState.signInWithIdTokenHandler = async () => {
        const user = {
          id: 'user-stage5-batch',
          email: 'stage5batch@example.com',
          created_at: '2026-01-01T00:00:00.000Z',
          last_sign_in_at: '2026-11-29T00:00:00.000Z',
          user_metadata: { full_name: 'Batch User' },
        };
        return {
          data: { user, session: { access_token: 'tok-s5-batch', user } },
          error: null,
        };
      };
      mockGoogleSignInBehavior = async () => ({
        type: 'success',
        data: {
          idToken: validJwt,
          user: { id: 'g-s5-batch', email: 'stage5batch@example.com', name: 'Batch User', photo: null },
        },
      });

      const signInRes = await useAppStore.getState().signInWithGoogle();
      expect(signInRes.status).toBe('success');

      // Delete the synced pot-funded expense locally -> both transaction & savings_pot_operation are soft-deleted.
      await useAppStore.getState().deleteTransaction(potTx.id);

      // Force outbox ordering across a >100-item boundary: transaction delete in batch 1,
      // 105 unrelated tags between them, and savings_pot_operation delete in batch 2.
      await activeTestDb?.runAsync(
        `UPDATE sync_outbox SET created_at = '2020-01-01T00:00:00.000Z'
         WHERE entity_type = 'transaction' AND entity_id = ?`,
        potTx.id,
      );
      for (let i = 0; i < 105; i += 1) {
        const tag = await repositories.tags.create({
          name: `FillerTag-${i}`,
          color: '#10B981',
        });
        await activeTestDb?.runAsync(
          `UPDATE sync_outbox SET created_at = ?
           WHERE entity_type = 'tag' AND entity_id = ?`,
          `2021-01-01T00:01:${String(i).padStart(2, '0')}.000Z`,
          tag.id,
        );
      }
      await activeTestDb?.runAsync(
        `UPDATE sync_outbox SET created_at = '2025-01-01T00:00:00.000Z'
         WHERE entity_type = 'savings_pot_operation' AND entity_id = ?`,
        spendOp.id,
      );

      const syncRes = await useAppStore.getState().syncNow();
      expect(syncRes.status).toBe('synced');
      expect(
        remoteState.tables.transactions.find((r) => r.id === potTx.id)?.deleted_at,
      ).toBeTruthy();
      expect(
        remoteState.tables.savings_pot_operations.find((r) => r.id === spendOp.id)?.deleted_at,
      ).toBeTruthy();
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
      process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = prevGoogle;
    }
  });

  test('Gate B tax sync: serializeTaxComponentForRpc, buildCompleteTaxReplacementComponents, swaps, 3-way cycle, cross-batch, parent shrink, retries, single-row upsert, missing RPC deferral & partial failure isolation', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';

    try {
      const { serializeTaxComponentForRpc, buildCompleteTaxReplacementComponents } = await import(
        '@/services/sync/syncEngine'
      );

      // 1. Unit checks for RPC serialization & component builder
      const serialized = serializeTaxComponentForRpc({
        id: 'tax-ser-1',
        transactionId: 'tx-ser-1',
        taxType: 'other',
        customName: 'Cafe\u0301  Cess',
        customNameKey: 'spoofed-key',
        amountMinor: 350,
        sortOrder: 2,
        deletedAt: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      });
      expect('user_id' in serialized).toBe(false);
      expect(serialized).toEqual({
        id: 'tax-ser-1',
        tax_type: 'other',
        custom_name: 'Caf\u00e9 Cess',
        custom_name_key: 'caf\u00e9 cess',
        amount_minor: 350,
        sort_order: 2,
        deleted_at: null,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-02T00:00:00.000Z',
      });

      const built = buildCompleteTaxReplacementComponents(
        [
          {
            id: 't-active-2',
            transactionId: 'tx-1',
            taxType: 'other',
            customName: 'Cafe\u0301  Levy',
            customNameKey: 'bad',
            amountMinor: 100,
            sortOrder: 1,
            deletedAt: null,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
          {
            id: 't-old-deleted',
            transactionId: 'tx-1',
            taxType: 'igst',
            customName: null,
            customNameKey: null,
            amountMinor: 200,
            sortOrder: 0,
            deletedAt: '2026-12-01T01:00:00.000Z',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T01:00:00.000Z',
          },
        ],
        [
          {
            id: 't-pending-tomb',
            transactionId: 'tx-1',
            taxType: 'cgst',
            customName: null,
            customNameKey: null,
            amountMinor: 50,
            sortOrder: 0,
            deletedAt: '2026-12-02T00:00:00.000Z',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-02T00:00:00.000Z',
          },
        ],
      );
      expect(built.map((t) => t.id)).toEqual(['t-pending-tomb', 't-active-2']);
      expect(built.find((t) => t.id === 't-active-2')?.customNameKey).toBe('caf\u00e9 levy');

      // 2. Link authenticated user
      remoteState.sessionUser = { id: 'user-tax-rpc', email: 'taxrpc@example.com' };
      const linkRes = await linkLocalWorkspaceToUser({
        userId: 'user-tax-rpc',
        email: 'taxrpc@example.com',
      });
      expect(linkRes.status).toBe('synced');

      // 3. CGST <-> SGST 2-way swap preserving IDs, created_at, updated_at, sort_order
      const txSwap = await repositories.transactions.create({
        type: 'expense',
        title: 'Swap Tx',
        amountMinor: 10000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-10',
        taxComponents: [
          { taxType: 'cgst', amountMinor: 500 },
          { taxType: 'sgst', amountMinor: 600 },
        ],
      });
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      const swapA = txSwap.taxComponents!.find((c) => c.taxType === 'cgst')!;
      const swapB = txSwap.taxComponents!.find((c) => c.taxType === 'sgst')!;

      // Swap tax types in SQLite (staged like a real conflict resolution) while preserving IDs & created_at
      const swapStamp = '2026-12-20T00:00:00.000Z';
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET deleted_at = ?, updated_at = ? WHERE id IN (?, ?)`,
        swapStamp,
        swapStamp,
        swapA.id,
        swapB.id,
      );
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET tax_type = 'sgst', sort_order = 1, deleted_at = NULL, updated_at = ? WHERE id = ?`,
        swapStamp,
        swapA.id,
      );
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET tax_type = 'cgst', sort_order = 0, deleted_at = NULL, updated_at = ? WHERE id = ?`,
        swapStamp,
        swapB.id,
      );
      await activeTestDb!.runAsync(
        `INSERT INTO sync_outbox (id, workspace_user_id, entity_type, entity_id, operation, local_updated_at, status, retry_count, next_retry_at, last_error, created_at)
         VALUES (?, 'user-tax-rpc', 'transaction_tax', ?, 'upsert', ?, 'pending', 0, NULL, NULL, ?),
                (?, 'user-tax-rpc', 'transaction_tax', ?, 'upsert', ?, 'pending', 0, NULL, NULL, ?)`,
        'ob-swap-1',
        swapA.id,
        swapStamp,
        swapStamp,
        'ob-swap-2',
        swapB.id,
        swapStamp,
        swapStamp,
      );

      remoteState.replaceTaxRpcCalls = [];
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      expect(remoteState.replaceTaxRpcCalls.length).toBe(1);
      const swapArgs = remoteState.replaceTaxRpcCalls[0]!.args;
      expect(swapArgs.p_transaction_id).toBe(txSwap.id);
      expect(swapArgs.p_expected_active_ids).toEqual([swapA.id, swapB.id].sort());
      const swapComps = swapArgs.p_components as Record<string, unknown>[];
      expect(swapComps.every((c) => !('user_id' in c))).toBe(true);
      const remoteSwapA = remoteState.tables.transaction_taxes.find((r) => r.id === swapA.id)!;
      const remoteSwapB = remoteState.tables.transaction_taxes.find((r) => r.id === swapB.id)!;
      expect(remoteSwapA.tax_type).toBe('sgst');
      expect(remoteSwapA.sort_order).toBe(1);
      expect(remoteSwapA.created_at).toBe(swapA.createdAt);
      expect(remoteSwapA.updated_at).toBe(swapStamp);
      expect(remoteSwapB.tax_type).toBe('cgst');
      expect(remoteSwapB.sort_order).toBe(0);
      expect(remoteSwapB.created_at).toBe(swapB.createdAt);

      // 4. Custom-name 2-way swap with NFD -> NFC key recomputation
      const txCustom = await repositories.transactions.create({
        type: 'expense',
        title: 'Custom Swap',
        amountMinor: 5000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-11',
        taxComponents: [
          { taxType: 'other', customName: 'Caf\u00e9 Cess', amountMinor: 300 },
          { taxType: 'other', customName: 'Surcharge', amountMinor: 200 },
        ],
      });
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      const cA = txCustom.taxComponents!.find((c) => c.customNameKey === 'caf\u00e9 cess')!;
      const cB = txCustom.taxComponents!.find((c) => c.customNameKey === 'surcharge')!;
      const cStamp = '2026-12-21T00:00:00.000Z';
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET deleted_at = ?, updated_at = ? WHERE id IN (?, ?)`,
        cStamp,
        cStamp,
        cA.id,
        cB.id,
      );
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET custom_name = 'Surcharge', custom_name_key = 'bad-a', deleted_at = NULL, updated_at = ? WHERE id = ?`,
        cStamp,
        cA.id,
      );
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET custom_name = ?, custom_name_key = 'bad-b', deleted_at = NULL, updated_at = ? WHERE id = ?`,
        'Cafe\u0301  Cess',
        cStamp,
        cB.id,
      );
      await activeTestDb!.runAsync(
        `INSERT INTO sync_outbox (id, workspace_user_id, entity_type, entity_id, operation, local_updated_at, status, retry_count, next_retry_at, last_error, created_at)
         VALUES ('ob-cswap-1', 'user-tax-rpc', 'transaction_tax', ?, 'upsert', ?, 'pending', 0, NULL, NULL, ?),
                ('ob-cswap-2', 'user-tax-rpc', 'transaction_tax', ?, 'upsert', ?, 'pending', 0, NULL, NULL, ?)`,
        cA.id,
        cStamp,
        cStamp,
        cB.id,
        cStamp,
        cStamp,
      );
      remoteState.replaceTaxRpcCalls = [];
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      expect(remoteState.replaceTaxRpcCalls.length).toBe(1);
      expect(
        remoteState.tables.transaction_taxes.find((r) => r.id === cA.id)?.custom_name_key,
      ).toBe('surcharge');
      expect(
        remoteState.tables.transaction_taxes.find((r) => r.id === cB.id)?.custom_name,
      ).toBe('Caf\u00e9 Cess');
      expect(
        remoteState.tables.transaction_taxes.find((r) => r.id === cB.id)?.custom_name_key,
      ).toBe('caf\u00e9 cess');

      // 5. 3-way cycle swap (cgst -> sgst -> igst -> cgst)
      const txCycle = await repositories.transactions.create({
        type: 'expense',
        title: 'Cycle Tx',
        amountMinor: 9000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-12',
        taxComponents: [
          { taxType: 'cgst', amountMinor: 300 },
          { taxType: 'sgst', amountMinor: 300 },
          { taxType: 'igst', amountMinor: 300 },
        ],
      });
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      const cy1 = txCycle.taxComponents!.find((c) => c.taxType === 'cgst')!;
      const cy2 = txCycle.taxComponents!.find((c) => c.taxType === 'sgst')!;
      const cy3 = txCycle.taxComponents!.find((c) => c.taxType === 'igst')!;
      const cyStamp = '2026-12-22T00:00:00.000Z';
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET deleted_at = ?, updated_at = ? WHERE id IN (?, ?, ?)`,
        cyStamp,
        cyStamp,
        cy1.id,
        cy2.id,
        cy3.id,
      );
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET tax_type = 'sgst', deleted_at = NULL, updated_at = ? WHERE id = ?`,
        cyStamp,
        cy1.id,
      );
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET tax_type = 'igst', deleted_at = NULL, updated_at = ? WHERE id = ?`,
        cyStamp,
        cy2.id,
      );
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET tax_type = 'cgst', deleted_at = NULL, updated_at = ? WHERE id = ?`,
        cyStamp,
        cy3.id,
      );
      await activeTestDb!.runAsync(
        `INSERT INTO sync_outbox (id, workspace_user_id, entity_type, entity_id, operation, local_updated_at, status, retry_count, next_retry_at, last_error, created_at)
         VALUES ('ob-cy-1', 'user-tax-rpc', 'transaction_tax', ?, 'upsert', ?, 'pending', 0, NULL, NULL, '2020-01-01T00:00:00.000Z'),
                ('ob-cy-2', 'user-tax-rpc', 'transaction_tax', ?, 'upsert', ?, 'pending', 0, NULL, NULL, '2025-01-01T00:00:00.000Z'),
                ('ob-cy-3', 'user-tax-rpc', 'transaction_tax', ?, 'upsert', ?, 'pending', 0, NULL, NULL, '2025-01-02T00:00:00.000Z')`,
        cy1.id,
        cyStamp,
        cy2.id,
        cyStamp,
        cy3.id,
        cyStamp,
      );
      // Force cross-batch split with 105 filler tags between ob-cy-1 and ob-cy-2/3
      for (let i = 0; i < 105; i += 1) {
        const tag = await repositories.tags.create({ name: `TaxFiller-${i}`, color: '#10B981' });
        await activeTestDb!.runAsync(
          `UPDATE sync_outbox SET created_at = ? WHERE entity_type = 'tag' AND entity_id = ?`,
          `2021-01-01T00:01:${String(i).padStart(2, '0')}.000Z`,
          tag.id,
        );
      }
      remoteState.replaceTaxRpcCalls = [];
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      expect(remoteState.replaceTaxRpcCalls.length).toBe(1);
      expect(remoteState.tables.transaction_taxes.find((r) => r.id === cy1.id)?.tax_type).toBe('sgst');
      expect(remoteState.tables.transaction_taxes.find((r) => r.id === cy2.id)?.tax_type).toBe('igst');
      expect(remoteState.tables.transaction_taxes.find((r) => r.id === cy3.id)?.tax_type).toBe('cgst');

      // 6. Parent amount reduction + tax replacement atomically in one RPC call (with metadata retry)
      const txShrink = await repositories.transactions.create({
        type: 'expense',
        title: 'Before Shrink',
        amountMinor: 10000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-13',
        taxComponents: [{ taxType: 'cgst', amountMinor: 4000 }],
      });
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      const shrinkTaxId = txShrink.taxComponents![0]!.id;
      await repositories.transactions.update(txShrink.id, {
        title: 'After Shrink',
        amountMinor: 2000,
        taxComponents: [{ id: shrinkTaxId, taxType: 'cgst', amountMinor: 500 }],
      });
      remoteState.replaceTaxRpcCalls = [];
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      expect(remoteState.replaceTaxRpcCalls.length).toBe(1);
      expect(remoteState.replaceTaxRpcCalls[0]!.args.p_new_amount_minor).toBe(2000);
      expect(remoteState.replaceTaxRpcCalls[0]!.args.p_new_type).toBe('expense');
      const remoteShrinkTx = remoteState.tables.transactions.find((r) => r.id === txShrink.id)!;
      expect(remoteShrinkTx.amount_minor).toBe(2000);
      expect(remoteShrinkTx.title).toBe('After Shrink');
      expect(
        remoteState.tables.transaction_taxes.find((r) => r.id === shrinkTaxId)?.amount_minor,
      ).toBe(500);

      // 7. Ordinary single-row add uses .upsert(...) and preserves concurrent remote sibling
      remoteState.tables.transaction_taxes.push({
        user_id: 'user-tax-rpc',
        id: 'tax-remote-concurrent',
        transaction_id: txShrink.id,
        tax_type: 'sgst',
        custom_name: null,
        custom_name_key: null,
        amount_minor: 200,
        sort_order: 1,
        deleted_at: null,
        created_at: '2026-12-13T05:00:00.000Z',
        updated_at: '2026-12-13T05:00:00.000Z',
        server_updated_at: '2026-12-13T05:00:00.000Z',
      });
      await activeTestDb!.runAsync(
        `INSERT INTO transaction_taxes (id, transaction_id, tax_type, custom_name, custom_name_key, amount_minor, sort_order, deleted_at, created_at, updated_at)
         VALUES ('tax-local-single', ?, 'igst', NULL, NULL, 100, 2, NULL, '2026-12-13T06:00:00.000Z', '2026-12-13T06:00:00.000Z')`,
        txShrink.id,
      );
      await activeTestDb!.runAsync(
        `INSERT INTO sync_outbox (id, workspace_user_id, entity_type, entity_id, operation, local_updated_at, status, retry_count, next_retry_at, last_error, created_at)
         VALUES ('ob-single-1', 'user-tax-rpc', 'transaction_tax', 'tax-local-single', 'upsert', '2026-12-13T06:00:00.000Z', 'pending', 0, NULL, NULL, '2026-12-13T06:00:00.000Z')`,
      );
      remoteState.replaceTaxRpcCalls = [];
      remoteState.taxUpsertCalls = [];
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      expect(remoteState.replaceTaxRpcCalls.length).toBe(0);
      expect(remoteState.taxUpsertCalls.length).toBe(1);
      expect(
        remoteState.tables.transaction_taxes.find(
          (r) => r.id === 'tax-remote-concurrent' && !r.deleted_at,
        ),
      ).toBeTruthy();
      expect(
        remoteState.tables.transaction_taxes.find(
          (r) => r.id === 'tax-local-single' && !r.deleted_at,
        ),
      ).toBeTruthy();

      // 8. Idempotent retry after transient 503 failure preserves exact IDs and created_at
      const txRetry = await repositories.transactions.create({
        type: 'expense',
        title: 'Retry Tx',
        amountMinor: 4000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-14',
        taxComponents: [
          { taxType: 'cgst', amountMinor: 200 },
          { taxType: 'sgst', amountMinor: 200 },
        ],
      });
      const rA = txRetry.taxComponents![0]!;
      let failedOnce = false;
      remoteState.replaceTaxRpcErrorHandler = () => {
        if (!failedOnce) {
          failedOnce = true;
          return { status: 503, message: 'Service Unavailable' };
        }
        return null;
      };
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('error');
      await activeTestDb!.runAsync(`UPDATE sync_outbox SET next_retry_at = NULL`);
      remoteState.replaceTaxRpcErrorHandler = null;
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      const retryRemoteA = remoteState.tables.transaction_taxes.find((r) => r.id === rA.id)!;
      expect(retryRemoteA.created_at).toBe(rA.createdAt);
      expect(retryRemoteA.amount_minor).toBe(200);

      // 9. Missing RPC (PGRST202) defers outbox items cleanly without retry_count increment or conflict
      const txDefer = await repositories.transactions.create({
        type: 'expense',
        title: 'Defer Tx',
        amountMinor: 3000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-15',
        taxComponents: [
          { taxType: 'cgst', amountMinor: 100 },
          { taxType: 'sgst', amountMinor: 100 },
        ],
      });
      remoteState.simulateMissingReplaceTaxRpc = true;
      const deferRes = await runSyncCycle('user-tax-rpc');
      expect(deferRes.status).toBe('synced');
      remoteState.simulateMissingReplaceTaxRpc = false;
      const deferredRows = await activeTestDb!.getAllAsync<{
        status: string;
        retry_count: number;
        next_retry_at: string | null;
      }>(
        `SELECT status, retry_count, next_retry_at FROM sync_outbox WHERE entity_type = 'transaction_tax' AND entity_id IN (?, ?)`,
        txDefer.taxComponents![0]!.id,
        txDefer.taxComponents![1]!.id,
      );
      expect(deferredRows.length).toBe(2);
      expect(deferredRows.every((r) => r.status === 'pending' && r.retry_count === 0 && Boolean(r.next_retry_at))).toBe(true);
      expect(((await repositories.sync.getOpenSyncConflicts?.()) ?? []).length).toBe(0);

      // Clear deferred items by completing sync once RPC returns
      await activeTestDb!.runAsync(`UPDATE sync_outbox SET next_retry_at = NULL`);
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');

      // 10. Partial failure isolation: txOk succeeds & clears outbox while txFail hits transient 503
      const txOk = await repositories.transactions.create({
        type: 'expense',
        title: 'Partial OK',
        amountMinor: 2000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-16',
        taxComponents: [
          { taxType: 'cgst', amountMinor: 100 },
          { taxType: 'sgst', amountMinor: 100 },
        ],
      });
      const txFail = await repositories.transactions.create({
        type: 'expense',
        title: 'Partial Fail',
        amountMinor: 2000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-17',
        taxComponents: [
          { taxType: 'cgst', amountMinor: 150 },
          { taxType: 'sgst', amountMinor: 150 },
        ],
      });
      remoteState.replaceTaxRpcErrorHandler = (args) =>
        args.p_transaction_id === txFail.id
          ? { status: 503, message: 'Temporary failure on txFail' }
          : null;
      const partialRes = await runSyncCycle('user-tax-rpc');
      expect(partialRes.status).toBe('error');
      remoteState.replaceTaxRpcErrorHandler = null;
      // txOk outbox cleared & persisted remotely; txFail marked failed with retry backoff
      const okRemaining = await activeTestDb!.getAllAsync<{ id: string }>(
        `SELECT id FROM sync_outbox WHERE entity_type = 'transaction_tax' AND entity_id IN (?, ?)`,
        txOk.taxComponents![0]!.id,
        txOk.taxComponents![1]!.id,
      );
      const failStatuses = await activeTestDb!.getAllAsync<{ status: string; retry_count: number }>(
        `SELECT status, retry_count FROM sync_outbox WHERE entity_type = 'transaction_tax' AND entity_id IN (?, ?)`,
        txFail.taxComponents![0]!.id,
        txFail.taxComponents![1]!.id,
      );
      expect(okRemaining.length).toBe(0);
      expect(failStatuses.length).toBe(2);
      expect(failStatuses.every((r) => r.status === 'failed' && r.retry_count === 1)).toBe(true);

      // 11. Permanent conflict on replace_transaction_taxes records durable conflict without dropping data
      remoteState.replaceTaxRpcErrorHandler = (args) =>
        args.p_transaction_id === txFail.id
          ? { code: 'P0001', message: 'Combined tax amount exceeds transaction total' }
          : null;
      await activeTestDb!.runAsync(`UPDATE sync_outbox SET next_retry_at = NULL`);
      const conflictRes = await runSyncCycle('user-tax-rpc');
      expect(conflictRes.status).toBe('synced');
      remoteState.replaceTaxRpcErrorHandler = null;
      const conflicts = (await repositories.sync.getOpenSyncConflictsForTransaction?.(txFail.id)) ?? [];
      expect(conflicts.length).toBe(1);
      expect(conflicts[0]!.direction).toBe('push_rejected');
      expect(conflicts[0]!.reasonCode).toBe('tax_sum_exceeds_total');
      expect(conflicts[0]!.localPayload.taxComponents.length).toBe(2);

      // 12. Two active parents hitting tax-guard in same batch only claim their own tax outbox items
      const txMultiA = await repositories.transactions.create({
        type: 'expense',
        title: 'Multi A',
        amountMinor: 5000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-18',
        taxComponents: [{ taxType: 'cgst', amountMinor: 2000 }],
      });
      const txMultiB = await repositories.transactions.create({
        type: 'expense',
        title: 'Multi B',
        amountMinor: 5000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-19',
        taxComponents: [{ taxType: 'sgst', amountMinor: 2500 }],
      });
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      await repositories.transactions.update(txMultiA.id, {
        amountMinor: 1000,
        taxComponents: [{ id: txMultiA.taxComponents![0]!.id, taxType: 'cgst', amountMinor: 400 }],
      });
      await repositories.transactions.update(txMultiB.id, {
        amountMinor: 1500,
        taxComponents: [{ id: txMultiB.taxComponents![0]!.id, taxType: 'sgst', amountMinor: 600 }],
      });
      remoteState.replaceTaxRpcCalls = [];
      expect((await runSyncCycle('user-tax-rpc')).status).toBe('synced');
      expect(remoteState.replaceTaxRpcCalls.length).toBe(2);
      const multiACall = remoteState.replaceTaxRpcCalls.find(
        (c) => c.args.p_transaction_id === txMultiA.id,
      )!;
      const multiBCall = remoteState.replaceTaxRpcCalls.find(
        (c) => c.args.p_transaction_id === txMultiB.id,
      )!;
      expect(multiACall.args.p_new_amount_minor).toBe(1000);
      expect(multiBCall.args.p_new_amount_minor).toBe(1500);
      expect((multiACall.args.p_components as Record<string, unknown>[]).map((c) => c.id)).toEqual([
        txMultiA.taxComponents![0]!.id,
      ]);
      expect((multiBCall.args.p_components as Record<string, unknown>[]).map((c) => c.id)).toEqual([
        txMultiB.taxComponents![0]!.id,
      ]);
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
    }
  });

  test('Gate B Revision: optimistic concurrency protects against silent deletion on concurrent remote tax changes', async () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://abcxyz.supabase.co';
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_real_12345';

    try {
      const { buildExpectedActiveTaxIds } = await import('@/services/sync/syncEngine');

      // 1. Unit tests for buildExpectedActiveTaxIds
      expect(
        buildExpectedActiveTaxIds(
          ['synced-edited', 'synced-tombstoned'],
          [
            {
              id: 'synced-edited',
              transactionId: 'tx-u',
              taxType: 'cgst',
              customName: null,
              customNameKey: null,
              amountMinor: 100,
              sortOrder: 0,
              deletedAt: null,
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-02T00:00:00.000Z',
            },
            {
              id: 'synced-tombstoned',
              transactionId: 'tx-u',
              taxType: 'sgst',
              customName: null,
              customNameKey: null,
              amountMinor: 100,
              sortOrder: 1,
              deletedAt: '2026-12-02T00:00:00.000Z',
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-02T00:00:00.000Z',
            },
            {
              id: 'new-unsynced-local',
              transactionId: 'tx-u',
              taxType: 'igst',
              customName: null,
              customNameKey: null,
              amountMinor: 50,
              sortOrder: 2,
              deletedAt: null,
              createdAt: '2026-12-02T00:00:00.000Z',
              updatedAt: '2026-12-02T00:00:00.000Z',
            },
            {
              id: 'pre-baseline-active',
              transactionId: 'tx-u',
              taxType: 'other',
              customName: 'Cess',
              customNameKey: 'cess',
              amountMinor: 25,
              sortOrder: 3,
              deletedAt: null,
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
            {
              id: 'old-synced-tombstone',
              transactionId: 'tx-u',
              taxType: 'other',
              customName: 'Old',
              customNameKey: 'old',
              amountMinor: 10,
              sortOrder: 4,
              deletedAt: '2026-12-01T00:00:00.000Z',
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
          new Set(['synced-edited', 'synced-tombstoned', 'new-unsynced-local']),
        ),
      ).toEqual(['pre-baseline-active', 'synced-edited', 'synced-tombstoned']);

      // 2. Link authenticated user
      remoteState.sessionUser = { id: 'user-tax-occ', email: 'occ@example.com' };
      expect(
        (await linkLocalWorkspaceToUser({ userId: 'user-tax-occ', email: 'occ@example.com' }))
          .status,
      ).toBe('synced');

      // 3. Direct RPC guard rejects NULL / blank p_expected_active_ids without touching rows
      const mockClient = createMockSupabaseClient();
      const txBase = await repositories.transactions.create({
        type: 'expense',
        title: 'OCC Base Tx',
        amountMinor: 10000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-20',
        taxComponents: [
          { taxType: 'cgst', amountMinor: 500 },
          { taxType: 'sgst', amountMinor: 600 },
        ],
      });
      expect((await runSyncCycle('user-tax-occ')).status).toBe('synced');
      const baseA = txBase.taxComponents!.find((c) => c.taxType === 'cgst')!;
      const baseB = txBase.taxComponents!.find((c) => c.taxType === 'sgst')!;

      const nullExpectedErr = await mockClient.rpc('replace_transaction_taxes', {
        p_transaction_id: txBase.id,
        p_components: [],
        p_expected_active_ids: null,
      });
      expect(nullExpectedErr.error?.code).toBe('P0001');
      const blankExpectedErr = await mockClient.rpc('replace_transaction_taxes', {
        p_transaction_id: txBase.id,
        p_components: [],
        p_expected_active_ids: ['   '],
      });
      expect(blankExpectedErr.error?.code).toBe('P0001');
      expect(
        remoteState.tables.transaction_taxes.filter(
          (r) => r.transaction_id === txBase.id && !r.deleted_at,
        ).length,
      ).toBe(2);

      // 4. Device B adds IGST remotely; Device A (stale baseline) swaps CGST <-> SGST.
      // First RPC MUST reject with TAX_SNAPSHOT_MISMATCH with zero remote writes;
      // syncEngine pulls & merges IGST, then retries ONCE preserving IGST, IDs, and created_at.
      const remoteIgstId = 'tax-device-b-igst';
      const remoteIgstStamp = '2027-01-02T01:00:00.000Z';
      remoteState.tables.transaction_taxes.push({
        user_id: 'user-tax-occ',
        id: remoteIgstId,
        transaction_id: txBase.id,
        tax_type: 'igst',
        custom_name: null,
        custom_name_key: null,
        amount_minor: 400,
        sort_order: 2,
        deleted_at: null,
        created_at: remoteIgstStamp,
        updated_at: remoteIgstStamp,
        server_updated_at: remoteIgstStamp,
      });

      const swapStamp = '2027-01-02T02:00:00.000Z';
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET deleted_at = ?, updated_at = ? WHERE id IN (?, ?)`,
        swapStamp,
        swapStamp,
        baseA.id,
        baseB.id,
      );
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET tax_type = 'sgst', sort_order = 1, deleted_at = NULL, updated_at = ? WHERE id = ?`,
        swapStamp,
        baseA.id,
      );
      await activeTestDb!.runAsync(
        `UPDATE transaction_taxes SET tax_type = 'cgst', sort_order = 0, deleted_at = NULL, updated_at = ? WHERE id = ?`,
        swapStamp,
        baseB.id,
      );
      await activeTestDb!.runAsync(
        `INSERT INTO sync_outbox (id, workspace_user_id, entity_type, entity_id, operation, local_updated_at, status, retry_count, next_retry_at, last_error, created_at)
         VALUES ('ob-occ-swap-1', 'user-tax-occ', 'transaction_tax', ?, 'upsert', ?, 'pending', 0, NULL, NULL, ?),
                ('ob-occ-swap-2', 'user-tax-occ', 'transaction_tax', ?, 'upsert', ?, 'pending', 0, NULL, NULL, ?)`,
        baseA.id,
        swapStamp,
        swapStamp,
        baseB.id,
        swapStamp,
        swapStamp,
      );

      remoteState.replaceTaxRpcCalls = [];
      const occSwapRes = await runSyncCycle('user-tax-occ');
      expect(occSwapRes.error).toBeUndefined();
      expect(occSwapRes.status).toBe('synced');
      expect(remoteState.replaceTaxRpcCalls.length).toBe(2);
      expect(remoteState.replaceTaxRpcCalls[0]!.args.p_expected_active_ids).toEqual(
        [baseA.id, baseB.id].sort(),
      );
      expect(remoteState.replaceTaxRpcCalls[1]!.args.p_expected_active_ids).toEqual(
        [baseA.id, baseB.id, remoteIgstId].sort(),
      );

      const remoteAfterSwap = remoteState.tables.transaction_taxes.filter(
        (r) => r.transaction_id === txBase.id && !r.deleted_at,
      );
      expect(remoteAfterSwap.length).toBe(3);
      expect(remoteAfterSwap.find((r) => r.id === baseA.id)?.tax_type).toBe('sgst');
      expect(remoteAfterSwap.find((r) => r.id === baseA.id)?.created_at).toBe(baseA.createdAt);
      expect(remoteAfterSwap.find((r) => r.id === baseB.id)?.tax_type).toBe('cgst');
      expect(remoteAfterSwap.find((r) => r.id === remoteIgstId)?.amount_minor).toBe(400);
      expect(remoteAfterSwap.find((r) => r.id === remoteIgstId)?.created_at).toBe(remoteIgstStamp);

      // 5. Concurrent insertion conflict (combined sum > parent total):
      // Device B adds custom Cess 8000 while Device A swaps/shrinks parent to 2000 with CGST 500 + SGST 600.
      // Client must NOT delete Device B's row or auto-retry; must persist conflict + preserve outbox.
      const txSumConflict = await repositories.transactions.create({
        type: 'expense',
        title: 'OCC Sum Conflict',
        amountMinor: 10000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-22',
        taxComponents: [
          { taxType: 'cgst', amountMinor: 500 },
          { taxType: 'sgst', amountMinor: 600 },
        ],
      });
      expect((await runSyncCycle('user-tax-occ')).status).toBe('synced');
      const scA = txSumConflict.taxComponents!.find((c) => c.taxType === 'cgst')!;
      const scB = txSumConflict.taxComponents!.find((c) => c.taxType === 'sgst')!;

      const remoteCessId = 'tax-device-b-cess-huge';
      remoteState.tables.transaction_taxes.push({
        user_id: 'user-tax-occ',
        id: remoteCessId,
        transaction_id: txSumConflict.id,
        tax_type: 'other',
        custom_name: 'Luxury Cess',
        custom_name_key: 'luxury cess',
        amount_minor: 8000,
        sort_order: 2,
        deleted_at: null,
        created_at: '2027-01-03T01:00:00.000Z',
        updated_at: '2027-01-03T01:00:00.000Z',
        server_updated_at: '2027-01-03T01:00:00.000Z',
      });

      await repositories.transactions.update(txSumConflict.id, {
        amountMinor: 2000,
        taxComponents: [
          { id: scA.id, taxType: 'cgst', amountMinor: 400 },
          { id: scB.id, taxType: 'sgst', amountMinor: 400 },
        ],
      });

      remoteState.replaceTaxRpcCalls = [];
      const sumConflictRes = await runSyncCycle('user-tax-occ');
      expect(sumConflictRes.status).toBe('error');
      // Only the rejected first RPC ran — client refused unsafe retry!
      expect(remoteState.replaceTaxRpcCalls.length).toBe(1);
      // Remote Luxury Cess and parent amount remain completely untouched
      expect(
        remoteState.tables.transactions.find((r) => r.id === txSumConflict.id)?.amount_minor,
      ).toBe(10000);
      expect(
        remoteState.tables.transaction_taxes.find((r) => r.id === remoteCessId && !r.deleted_at),
      ).toBeTruthy();
      // Durable conflict recorded AND original tax outbox items preserved as failed
      const scConflicts =
        (await repositories.sync.getOpenSyncConflictsForTransaction?.(txSumConflict.id)) ?? [];
      expect(scConflicts.length).toBe(1);
      expect(scConflicts[0]!.reasonCode).toBe('tax_sum_exceeds_total');
      const scOutbox = await activeTestDb!.getAllAsync<{ status: string; retry_count: number }>(
        `SELECT status, retry_count FROM sync_outbox WHERE entity_type = 'transaction_tax' AND entity_id IN (?, ?)`,
        scA.id,
        scB.id,
      );
      expect(scOutbox.length).toBe(2);
      expect(scOutbox.every((o) => o.status === 'failed' && o.retry_count === 1)).toBe(true);

      // 6. Second consecutive TAX_SNAPSHOT_MISMATCH on retry (3-way concurrent write):
      // preserves outbox items with backoff and stops after exactly one retry (no loop).
      const txThreeWay = await repositories.transactions.create({
        type: 'expense',
        title: 'OCC 3-Way',
        amountMinor: 10000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-23',
        taxComponents: [
          { taxType: 'cgst', amountMinor: 300 },
          { taxType: 'sgst', amountMinor: 300 },
        ],
      });
      expect((await runSyncCycle('user-tax-occ')).status).toBe('synced');
      const twA = txThreeWay.taxComponents!.find((c) => c.taxType === 'cgst')!;
      const twB = txThreeWay.taxComponents!.find((c) => c.taxType === 'sgst')!;
      await repositories.transactions.update(txThreeWay.id, {
        taxComponents: [
          { id: twA.id, taxType: 'cgst', amountMinor: 350 },
          { id: twB.id, taxType: 'sgst', amountMinor: 350 },
        ],
      });
      remoteState.replaceTaxRpcCalls = [];
      remoteState.replaceTaxRpcErrorHandler = (args) =>
        args.p_transaction_id === txThreeWay.id
          ? {
              code: '40001',
              message: 'TAX_SNAPSHOT_MISMATCH: Active remote tax components changed concurrently',
            }
          : null;
      const threeWayRes = await runSyncCycle('user-tax-occ');
      expect(threeWayRes.status).toBe('error');
      remoteState.replaceTaxRpcErrorHandler = null;
      const twCalls = remoteState.replaceTaxRpcCalls.filter(
        (c) => c.args.p_transaction_id === txThreeWay.id,
      );
      expect(twCalls.length).toBe(2);
      const twOutbox = await activeTestDb!.getAllAsync<{ status: string; retry_count: number }>(
        `SELECT status, retry_count FROM sync_outbox WHERE entity_type = 'transaction_tax' AND entity_id IN (?, ?)`,
        twA.id,
        twB.id,
      );
      expect(twOutbox.length).toBe(2);
      expect(twOutbox.every((o) => o.status === 'failed' && o.retry_count === 1)).toBe(true);

      // 7. Remote tombstone winning LWW during snapshot_mismatch retry is NOT resurrected
      const txTomb = await repositories.transactions.create({
        type: 'expense',
        title: 'OCC Remote Tombstone',
        amountMinor: 10000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethodId: 'pm-upi',
        paymentMethod: 'UPI',
        transactionDate: '2026-12-24',
        taxComponents: [
          { taxType: 'cgst', amountMinor: 200 },
          { taxType: 'sgst', amountMinor: 200 },
        ],
      });
      expect((await runSyncCycle('user-tax-occ')).status).toBe('synced');
      const tbA = txTomb.taxComponents!.find((c) => c.taxType === 'cgst')!;
      const tbB = txTomb.taxComponents!.find((c) => c.taxType === 'sgst')!;
      const tombFuture = '2099-01-01T00:00:00.000Z';
      remoteState.tables.transaction_taxes = remoteState.tables.transaction_taxes.map((r) =>
        r.id === tbB.id
          ? {
              ...r,
              deleted_at: tombFuture,
              updated_at: tombFuture,
              server_updated_at: tombFuture,
            }
          : r,
      );
      await repositories.transactions.update(txTomb.id, {
        taxComponents: [
          { id: tbA.id, taxType: 'cgst', amountMinor: 250 },
          { id: tbB.id, taxType: 'sgst', amountMinor: 250 },
        ],
      });
      remoteState.replaceTaxRpcCalls = [];
      const tombRes = await runSyncCycle('user-tax-occ');
      expect(tombRes.status).toBe('synced');
      const tombCalls = remoteState.replaceTaxRpcCalls.filter(
        (c) => c.args.p_transaction_id === txTomb.id,
      );
      expect(tombCalls.length).toBe(2);
      // tbB must stay tombstoned remotely (not resurrected by stale initialComponents)
      expect(
        remoteState.tables.transaction_taxes.find((r) => r.id === tbB.id)?.deleted_at,
      ).toBe(tombFuture);
      expect(
        remoteState.tables.transaction_taxes.find((r) => r.id === tbA.id)?.amount_minor,
      ).toBe(250);
    } finally {
      process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevKey;
    }
  });
});

