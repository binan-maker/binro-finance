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

export const v6_1AccountGuardsMigration: DatabaseMigration = {
  version: 7,
  name: '007_v6_1_account_guards',
  up: async (db) => {
    const now = new Date().toISOString();

    // 1. Repair any credit card account accidentally marked is_default = 1 under V6
    const cardDefaults = await db.getAllAsync<{
      id: string;
      currency_code: string;
    }>(
      `SELECT id, currency_code FROM accounts
       WHERE type = 'credit_card'
         AND is_default = 1
         AND deleted_at IS NULL`,
    );

    const hasSyncStateTable = await hasTable(db, 'sync_state');
    let linkedUserId: string | null = null;
    if (hasSyncStateTable) {
      const syncRow = await db.getFirstAsync<{ linked_user_id: string | null }>(
        'SELECT linked_user_id FROM sync_state WHERE id = 1 LIMIT 1;',
      );
      linkedUserId = syncRow?.linked_user_id ?? null;
    }

    const settingsRow = await db.getFirstAsync<{ currency_code: string | null }>(
      'SELECT currency_code FROM app_settings WHERE id = 1 LIMIT 1;',
    );
    const primaryCurrency = settingsRow?.currency_code?.trim().toUpperCase() || 'INR';

    const touchedAccountIds = new Set<string>();

    for (const card of cardDefaults) {
      const currency = card.currency_code.trim().toUpperCase();
      await db.runAsync(
        'UPDATE accounts SET is_default = 0, updated_at = ? WHERE id = ?',
        now,
        card.id,
      );
      touchedAccountIds.add(card.id);

      const liquidCandidate = await db.getFirstAsync<{ id: string }>(
        `SELECT id FROM accounts
         WHERE UPPER(currency_code) = UPPER(?)
           AND type != 'credit_card'
           AND is_archived = 0
           AND deleted_at IS NULL
         ORDER BY is_savings_account ASC, sort_order ASC, created_at ASC
         LIMIT 1`,
        currency,
      );

      if (liquidCandidate) {
        await db.runAsync(
          'UPDATE accounts SET is_default = 1, updated_at = ? WHERE id = ?',
          now,
          liquidCandidate.id,
        );
        touchedAccountIds.add(liquidCandidate.id);
      } else {
        const createdId = await ensureDefaultCashAccountRow(db, {
          currencyCode: currency,
          primaryCurrencyCode: primaryCurrency,
          openingBalanceMinor: 0,
          now,
        });
        touchedAccountIds.add(createdId);
      }
    }

    if (linkedUserId && touchedAccountIds.size > 0 && (await hasTable(db, 'sync_outbox'))) {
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
          `mig7-account-${accId}`,
          linkedUserId,
          accId,
          now,
          now,
        );
      }
    }

    // 2. Enforce database-level invariant on ALL V6+ databases (including upgraded V6 installs)
    await db.execAsync(`
      CREATE TRIGGER IF NOT EXISTS trg_accounts_no_credit_card_default_insert
      BEFORE INSERT ON accounts
      WHEN NEW.type = 'credit_card' AND NEW.is_default = 1
      BEGIN
        SELECT RAISE(ABORT, 'Credit card accounts cannot be set as the default account.');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_accounts_no_credit_card_default_update
      BEFORE UPDATE ON accounts
      WHEN NEW.type = 'credit_card' AND NEW.is_default = 1
      BEGIN
        SELECT RAISE(ABORT, 'Credit card accounts cannot be set as the default account.');
      END;
    `);
  },
};
