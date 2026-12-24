import type { SqlDatabaseAdapter } from '../driver';
import { ensureDefaultCashAccountRow } from './006_v6_accounts';
import type { DatabaseMigration } from './types';

async function hasTable(db: SqlDatabaseAdapter, table: string): Promise<boolean> {
  const row = await db.getFirstAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1;",
    table,
  );
  return Boolean(row);
}

export const v8Stage2TxAccountGuardsMigration: DatabaseMigration = {
  version: 8,
  name: '008_v8_stage2_tx_account_guards',
  up: async (db) => {
    const now = new Date().toISOString();

    const settingsRow = await db.getFirstAsync<{ currency_code: string | null }>(
      'SELECT currency_code FROM app_settings WHERE id = 1 LIMIT 1;',
    );
    const primaryCurrency = settingsRow?.currency_code?.trim().toUpperCase() || 'INR';

    const hasSyncStateTable = await hasTable(db, 'sync_state');
    let linkedUserId: string | null = null;
    if (hasSyncStateTable) {
      const syncRow = await db.getFirstAsync<{ linked_user_id: string | null }>(
        'SELECT linked_user_id FROM sync_state WHERE id = 1 LIMIT 1;',
      );
      linkedUserId = syncRow?.linked_user_id ?? null;
    }

    const touchedAccountIds = new Set<string>();
    const touchedTxIds = new Set<string>();

    // 1. Repair any legacy/incomplete rows before enabling strict triggers
    const invalidRows = await db.getAllAsync<{
      id: string;
      currency_code: string | null;
    }>(
      `SELECT t.id, t.currency_code
       FROM transactions t
       LEFT JOIN accounts a ON a.id = t.account_id
       WHERE t.account_id IS NULL
          OR length(trim(t.account_id)) = 0
          OR a.id IS NULL
          OR (t.deleted_at IS NULL AND t.type = 'income' AND a.type = 'credit_card')
          OR (
            t.deleted_at IS NULL
            AND UPPER(a.currency_code) != UPPER(COALESCE(t.currency_code, ?))
          )`,
      primaryCurrency,
    );

    for (const row of invalidRows) {
      const txCurrency = row.currency_code?.trim().toUpperCase() || primaryCurrency;
      const defaultAcc = await db.getFirstAsync<{ id: string }>(
        `SELECT id FROM accounts
         WHERE UPPER(currency_code) = UPPER(?)
           AND type != 'credit_card'
           AND is_default = 1
           AND is_archived = 0
           AND deleted_at IS NULL
         LIMIT 1`,
        txCurrency,
      );

      let fallbackAccountId = defaultAcc?.id ?? null;
      if (!fallbackAccountId) {
        fallbackAccountId = await ensureDefaultCashAccountRow(db, {
          currencyCode: txCurrency,
          primaryCurrencyCode: primaryCurrency,
          openingBalanceMinor: 0,
          now,
        });
        touchedAccountIds.add(fallbackAccountId);
      }

      await db.runAsync(
        'UPDATE transactions SET account_id = ?, updated_at = ? WHERE id = ?',
        fallbackAccountId,
        now,
        row.id,
      );
      touchedTxIds.add(row.id);
    }

    if (linkedUserId && (await hasTable(db, 'sync_outbox'))) {
      for (const accId of touchedAccountIds) {
        await db.runAsync(
          `INSERT INTO sync_outbox (
            id, workspace_user_id, entity_type, entity_id, operation,
            payload_json, local_updated_at, retry_count, next_retry_at, last_error, status, created_at
          ) VALUES (?, ?, 'account', ?, 'upsert', NULL, ?, 0, NULL, NULL, 'pending', ?)
          ON CONFLICT(COALESCE(workspace_user_id, ''), entity_type, entity_id)
          DO UPDATE SET
            operation = 'upsert',
            local_updated_at = excluded.local_updated_at,
            status = 'pending',
            next_retry_at = NULL`,
          `mig8-account-${accId}`,
          linkedUserId,
          accId,
          now,
          now,
        );
      }

      for (const txId of touchedTxIds) {
        await db.runAsync(
          `INSERT INTO sync_outbox (
            id, workspace_user_id, entity_type, entity_id, operation,
            payload_json, local_updated_at, retry_count, next_retry_at, last_error, status, created_at
          ) VALUES (?, ?, 'transaction', ?, 'upsert', NULL, ?, 0, NULL, NULL, 'pending', ?)
          ON CONFLICT(COALESCE(workspace_user_id, ''), entity_type, entity_id)
          DO UPDATE SET
            operation = 'upsert',
            local_updated_at = excluded.local_updated_at,
            status = 'pending',
            next_retry_at = NULL`,
          `mig8-tx-${txId}`,
          linkedUserId,
          txId,
          now,
          now,
        );
      }
    }

    // 2. Enforce database-level transaction-account integrity triggers
    await db.execAsync(`
      CREATE TRIGGER IF NOT EXISTS trg_transactions_require_account_insert
      BEFORE INSERT ON transactions
      WHEN NEW.account_id IS NULL OR length(trim(NEW.account_id)) = 0
      BEGIN
        SELECT RAISE(ABORT, 'Transaction must be assigned to an account.');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_transactions_require_account_update
      BEFORE UPDATE OF account_id ON transactions
      WHEN NEW.account_id IS NULL OR length(trim(NEW.account_id)) = 0
      BEGIN
        SELECT RAISE(ABORT, 'Transaction must be assigned to an account.');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_transactions_no_credit_card_income_insert
      BEFORE INSERT ON transactions
      WHEN NEW.type = 'income'
        AND NEW.deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM accounts a
          WHERE a.id = NEW.account_id
            AND a.type = 'credit_card'
        )
      BEGIN
        SELECT RAISE(ABORT, 'Credit card accounts cannot be used for income transactions.');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_transactions_no_credit_card_income_update
      BEFORE UPDATE OF type, account_id ON transactions
      WHEN NEW.type = 'income'
        AND NEW.deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM accounts a
          WHERE a.id = NEW.account_id
            AND a.type = 'credit_card'
        )
      BEGIN
        SELECT RAISE(ABORT, 'Credit card accounts cannot be used for income transactions.');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_transactions_currency_match_insert
      BEFORE INSERT ON transactions
      WHEN NEW.deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM accounts a
          WHERE a.id = NEW.account_id
            AND UPPER(a.currency_code) != UPPER(COALESCE(NEW.currency_code, a.currency_code))
        )
      BEGIN
        SELECT RAISE(ABORT, 'Transaction currency must match the assigned account currency.');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_transactions_currency_match_update
      BEFORE UPDATE OF account_id, currency_code ON transactions
      WHEN NEW.deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM accounts a
          WHERE a.id = NEW.account_id
            AND UPPER(a.currency_code) != UPPER(COALESCE(NEW.currency_code, a.currency_code))
        )
      BEGIN
        SELECT RAISE(ABORT, 'Transaction currency must match the assigned account currency.');
      END;
    `);
  },
};
