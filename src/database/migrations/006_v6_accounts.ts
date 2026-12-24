import { DEFAULT_CURRENCY_CODE, isValidIsoCurrencyCode } from '@/constants/currencies';

import type { SqlDatabaseAdapter } from '../driver';
import type { DatabaseMigration } from './types';

interface TableInfoRow {
  name: string;
}

interface LegacySettingsRow {
  currency_code: string | null;
  opening_balance_minor: number | null;
  opening_balance_currency_code: string | null;
}

interface DistinctCurrencyRow {
  raw_currency: string | null;
}

interface ExistingTableRow {
  name: string;
}

async function hasColumn(
  db: SqlDatabaseAdapter,
  table: string,
  column: string,
): Promise<boolean> {
  const columns = await db.getAllAsync<TableInfoRow>(`PRAGMA table_info(${table});`);
  return columns.some((c) => c.name === column);
}

async function hasTable(db: SqlDatabaseAdapter, table: string): Promise<boolean> {
  const row = await db.getFirstAsync<ExistingTableRow>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1;",
    table,
  );
  return Boolean(row);
}

export function normalizeValidCurrencyCode(
  code: string | null | undefined,
): string | null {
  if (!code) return null;
  const normalized = code.trim().toUpperCase();
  return isValidIsoCurrencyCode(normalized) ? normalized : null;
}

export function deterministicDefaultAccountId(currencyCode: string): string {
  return `acc-default-${currencyCode.trim().toLowerCase()}`;
}

export async function ensureDefaultCashAccountRow(
  db: SqlDatabaseAdapter,
  params: {
    currencyCode: string;
    primaryCurrencyCode?: string;
    openingBalanceMinor?: number;
    now?: string;
  },
): Promise<string> {
  const normalizedCurrency =
    normalizeValidCurrencyCode(params.currencyCode) ?? DEFAULT_CURRENCY_CODE;
  const existingDefault = await db.getFirstAsync<{ id: string }>(
    `SELECT id FROM accounts
     WHERE UPPER(currency_code) = UPPER(?)
       AND is_default = 1
       AND is_archived = 0
       AND deleted_at IS NULL
     LIMIT 1`,
    normalizedCurrency,
  );
  if (existingDefault) {
    return existingDefault.id;
  }

  const now = params.now ?? new Date().toISOString();
  const deterministicId = deterministicDefaultAccountId(normalizedCurrency);
  const openingMinor =
    params.openingBalanceMinor !== undefined &&
    Number.isSafeInteger(params.openingBalanceMinor) &&
    params.openingBalanceMinor >= 0
      ? params.openingBalanceMinor
      : 0;

  const preferredName =
    params.primaryCurrencyCode &&
    normalizedCurrency === params.primaryCurrencyCode.trim().toUpperCase()
      ? 'Cash'
      : `Cash (${normalizedCurrency})`;

  const existingName = await db.getFirstAsync<{ id: string }>(
    `SELECT id FROM accounts
     WHERE LOWER(name) = LOWER(?)
       AND UPPER(currency_code) = UPPER(?)
       AND deleted_at IS NULL
     LIMIT 1`,
    preferredName,
    normalizedCurrency,
  );
  const finalName = existingName
    ? `${preferredName} Default`
    : preferredName;

  const existingById = await db.getFirstAsync<{ id: string }>(
    'SELECT id FROM accounts WHERE id = ? LIMIT 1',
    deterministicId,
  );

  if (existingById) {
    await db.runAsync(
      `UPDATE accounts
       SET name = ?,
           type = 'cash',
           is_savings_account = 0,
           currency_code = ?,
           opening_balance_minor = CASE WHEN deleted_at IS NOT NULL THEN ? ELSE opening_balance_minor END,
           opening_debt_minor = 0,
           credit_limit_minor = NULL,
           include_in_net_worth = 1,
           is_default = 1,
           is_archived = 0,
           deleted_at = NULL,
           updated_at = ?
       WHERE id = ?`,
      finalName,
      normalizedCurrency,
      openingMinor,
      now,
      deterministicId,
    );
  } else {
    await db.runAsync(
      `INSERT INTO accounts (
        id, name, type, is_savings_account, currency_code,
        opening_balance_minor, opening_debt_minor, credit_limit_minor,
        icon, color, include_in_net_worth, is_default, is_archived, sort_order,
        deleted_at, created_at, updated_at
      ) VALUES (?, ?, 'cash', 0, ?, ?, 0, NULL, 'cash', '#10B981', 1, 1, 0, 0, NULL, ?, ?)`,
      deterministicId,
      finalName,
      normalizedCurrency,
      openingMinor,
      now,
      now,
    );
  }

  return deterministicId;
}

export const v6AccountsMigration: DatabaseMigration = {
  version: 6,
  name: '006_v6_accounts_foundation',
  up: async (db) => {
    const now = new Date().toISOString();

    // 1. Create accounts table with strict asset vs credit-card invariants
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        type TEXT NOT NULL CHECK (type IN ('cash', 'bank', 'wallet', 'credit_card')),
        is_savings_account INTEGER NOT NULL DEFAULT 0 CHECK (is_savings_account IN (0, 1)),
        currency_code TEXT NOT NULL CHECK (length(trim(currency_code)) = 3),
        opening_balance_minor INTEGER NOT NULL DEFAULT 0 CHECK (opening_balance_minor >= 0),
        opening_debt_minor INTEGER NOT NULL DEFAULT 0 CHECK (opening_debt_minor >= 0),
        credit_limit_minor INTEGER CHECK (credit_limit_minor IS NULL OR credit_limit_minor > 0),
        icon TEXT NOT NULL DEFAULT 'wallet',
        color TEXT NOT NULL DEFAULT '#10B981',
        include_in_net_worth INTEGER NOT NULL DEFAULT 1 CHECK (include_in_net_worth IN (0, 1)),
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
        sort_order INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (NOT (type = 'credit_card' AND is_savings_account = 1)),
        CHECK (NOT (type = 'credit_card' AND opening_balance_minor <> 0)),
        CHECK (NOT (type <> 'credit_card' AND opening_debt_minor <> 0)),
        CHECK (NOT (type <> 'credit_card' AND credit_limit_minor IS NOT NULL)),
        CHECK (NOT (is_default = 1 AND is_archived = 1)),
        CHECK (NOT (type = 'credit_card' AND is_default = 1))
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_unique_name_currency
        ON accounts(LOWER(name), UPPER(currency_code))
        WHERE deleted_at IS NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_unique_default_currency
        ON accounts(UPPER(currency_code))
        WHERE is_default = 1 AND deleted_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_accounts_currency_sort
        ON accounts(UPPER(currency_code), is_archived, sort_order, created_at);
    `);

    // 2. Add nullable transactions.account_id referencing accounts(id)
    if (!(await hasColumn(db, 'transactions', 'account_id'))) {
      await db.execAsync(
        'ALTER TABLE transactions ADD COLUMN account_id TEXT REFERENCES accounts(id) ON DELETE RESTRICT;',
      );
    }

    await db.execAsync(`
      CREATE INDEX IF NOT EXISTS idx_transactions_account
        ON transactions(account_id, transaction_date DESC, created_at DESC);
    `);

    // 3. Inspect legacy settings and all transaction currencies (including tombstoned rows)
    const settingsRow = await db.getFirstAsync<LegacySettingsRow>(
      'SELECT currency_code, opening_balance_minor, opening_balance_currency_code FROM app_settings WHERE id = 1 LIMIT 1;',
    );

    const settingsCurrency =
      normalizeValidCurrencyCode(settingsRow?.currency_code) ?? DEFAULT_CURRENCY_CODE;
    const openingCurrency =
      normalizeValidCurrencyCode(settingsRow?.opening_balance_currency_code) ??
      settingsCurrency;
    const rawOpeningMinor = settingsRow?.opening_balance_minor ?? 0;
    const legacyOpeningMinor =
      Number.isSafeInteger(rawOpeningMinor) && rawOpeningMinor > 0 ? rawOpeningMinor : 0;

    const distinctTxCurrencies = await db.getAllAsync<DistinctCurrencyRow>(
      'SELECT DISTINCT currency_code AS raw_currency FROM transactions;',
    );

    const currencySet = new Set<string>([settingsCurrency, openingCurrency]);
    for (const row of distinctTxCurrencies) {
      const valid = normalizeValidCurrencyCode(row.raw_currency);
      if (valid) {
        currencySet.add(valid);
      }
    }

    const sortedCurrencies = Array.from(currencySet).sort((a, b) => {
      if (a === settingsCurrency) return -1;
      if (b === settingsCurrency) return 1;
      return a.localeCompare(b);
    });

    const createdAccountIds: string[] = [];
    const defaultAccountByCurrency = new Map<string, string>();

    for (const currency of sortedCurrencies) {
      const accountId = await ensureDefaultCashAccountRow(db, {
        currencyCode: currency,
        primaryCurrencyCode: settingsCurrency,
        openingBalanceMinor: currency === openingCurrency ? legacyOpeningMinor : 0,
        now,
      });
      defaultAccountByCurrency.set(currency, accountId);
      createdAccountIds.push(accountId);
    }

    // 4. Backfill every transaction row where account_id IS NULL (active and tombstoned)
    const unmappedTxCurrencies = await db.getAllAsync<DistinctCurrencyRow>(
      'SELECT DISTINCT currency_code AS raw_currency FROM transactions WHERE account_id IS NULL;',
    );

    const backfilledTxIds: string[] = [];
    const fallbackAccountId =
      defaultAccountByCurrency.get(settingsCurrency) ??
      deterministicDefaultAccountId(settingsCurrency);

    const hasSyncStateTable = await hasTable(db, 'sync_state');
    let linkedUserId: string | null = null;
    if (hasSyncStateTable) {
      const syncRow = await db.getFirstAsync<{ linked_user_id: string | null }>(
        'SELECT linked_user_id FROM sync_state WHERE id = 1 LIMIT 1;',
      );
      linkedUserId = syncRow?.linked_user_id ?? null;
    }

    if (linkedUserId && unmappedTxCurrencies.length > 0) {
      const rowsToEnqueue = await db.getAllAsync<{ id: string }>(
        'SELECT id FROM transactions WHERE account_id IS NULL;',
      );
      for (const r of rowsToEnqueue) {
        backfilledTxIds.push(r.id);
      }
    }

    for (const row of unmappedTxCurrencies) {
      const valid = normalizeValidCurrencyCode(row.raw_currency);
      const targetAccountId =
        (valid ? defaultAccountByCurrency.get(valid) : undefined) ?? fallbackAccountId;

      if (row.raw_currency === null) {
        await db.runAsync(
          'UPDATE transactions SET account_id = ? WHERE account_id IS NULL AND currency_code IS NULL;',
          targetAccountId,
        );
      } else {
        await db.runAsync(
          'UPDATE transactions SET account_id = ? WHERE account_id IS NULL AND currency_code = ?;',
          targetAccountId,
          row.raw_currency,
        );
      }
    }

    // Safety sweep in case any edge row remains NULL
    await db.runAsync(
      'UPDATE transactions SET account_id = ? WHERE account_id IS NULL;',
      fallbackAccountId,
    );

    // 5. Retire legacy app_settings.opening_balance_minor so opening balance has a single source of truth
    let clearedLegacyOpening = false;
    if (legacyOpeningMinor > 0) {
      await db.runAsync(
        'UPDATE app_settings SET opening_balance_minor = 0, updated_at = ? WHERE id = 1',
        now,
      );
      clearedLegacyOpening = true;
    }

    // 6. If workspace is already linked to cloud sync, queue newly created accounts,
    // cleared settings opening balance, and backfilled transaction assignments in sync_outbox cleanly.
    if (linkedUserId && (await hasTable(db, 'sync_outbox'))) {
      const enqueue = async (
        entityType: 'account' | 'transaction' | 'settings',
        entityId: string,
      ) => {
        const outboxId = `mig6-${entityType}-${entityId}`;
        await db.runAsync(
          `INSERT INTO sync_outbox (
            id, workspace_user_id, entity_type, entity_id, operation,
            payload_json, local_updated_at, retry_count, next_retry_at, last_error, status, created_at
          ) VALUES (?, ?, ?, ?, 'upsert', NULL, ?, 0, NULL, NULL, 'pending', ?)
          ON CONFLICT(COALESCE(workspace_user_id, ''), entity_type, entity_id)
          DO UPDATE SET
            operation = 'upsert',
            local_updated_at = excluded.local_updated_at,
            status = 'pending',
            next_retry_at = NULL`,
          outboxId,
          linkedUserId,
          entityType,
          entityId,
          now,
          now,
        );
      };

      for (const accId of createdAccountIds) {
        await enqueue('account', accId);
      }
      if (clearedLegacyOpening) {
        await enqueue('settings', 'self');
      }
      for (const txId of backfilledTxIds) {
        await enqueue('transaction', txId);
      }
    }
  },
};
