import type { DatabaseMigration } from './types';

export const v9Stage3TransfersMigration: DatabaseMigration = {
  version: 9,
  name: 'v9_stage3_transfers',
  async up(db) {
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS transfers (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('transfer', 'credit_card_repayment')),
        from_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
        to_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
        currency_code TEXT NOT NULL CHECK (length(trim(currency_code)) = 3),
        transfer_date TEXT NOT NULL,
        note TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (from_account_id <> to_account_id),
        CHECK (length(trim(from_account_id)) > 0),
        CHECK (length(trim(to_account_id)) > 0)
      );

      CREATE INDEX IF NOT EXISTS idx_transfers_date_deleted
        ON transfers(deleted_at, transfer_date DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_transfers_from_account
        ON transfers(from_account_id, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_transfers_to_account
        ON transfers(to_account_id, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_transfers_currency_date
        ON transfers(currency_code, transfer_date DESC);

      DROP TRIGGER IF EXISTS trg_transfers_validate_insert;
      CREATE TRIGGER trg_transfers_validate_insert
      BEFORE INSERT ON transfers
      FOR EACH ROW
      WHEN NEW.deleted_at IS NULL
      BEGIN
        SELECT CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.from_account_id AND a.deleted_at IS NULL
          )
          THEN RAISE(ABORT, 'Transfer source account does not exist or is deleted')
        END;
        SELECT CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.to_account_id AND a.deleted_at IS NULL
          )
          THEN RAISE(ABORT, 'Transfer destination account does not exist or is deleted')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.from_account_id AND a.type = 'credit_card'
          )
          THEN RAISE(ABORT, 'Credit card accounts cannot originate transfers or repayments')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.from_account_id
              AND UPPER(trim(a.currency_code)) <> UPPER(trim(NEW.currency_code))
          )
          THEN RAISE(ABORT, 'Transfer currency must match source account currency')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.to_account_id
              AND UPPER(trim(a.currency_code)) <> UPPER(trim(NEW.currency_code))
          )
          THEN RAISE(ABORT, 'Transfer currency must match destination account currency')
        END;
        SELECT CASE
          WHEN NEW.kind = 'transfer'
           AND EXISTS (
             SELECT 1 FROM accounts a
             WHERE a.id = NEW.to_account_id AND a.type = 'credit_card'
           )
          THEN RAISE(ABORT, 'Regular transfers cannot target credit cards; use credit-card repayment')
        END;
        SELECT CASE
          WHEN NEW.kind = 'credit_card_repayment'
           AND EXISTS (
             SELECT 1 FROM accounts a
             WHERE a.id = NEW.to_account_id AND a.type <> 'credit_card'
           )
          THEN RAISE(ABORT, 'Credit-card repayments must target a credit card account')
        END;
      END;

      DROP TRIGGER IF EXISTS trg_transfers_validate_update;
      CREATE TRIGGER trg_transfers_validate_update
      BEFORE UPDATE OF kind, from_account_id, to_account_id, amount_minor, currency_code, deleted_at ON transfers
      FOR EACH ROW
      WHEN NEW.deleted_at IS NULL
      BEGIN
        SELECT CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.from_account_id AND a.deleted_at IS NULL
          )
          THEN RAISE(ABORT, 'Transfer source account does not exist or is deleted')
        END;
        SELECT CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.to_account_id AND a.deleted_at IS NULL
          )
          THEN RAISE(ABORT, 'Transfer destination account does not exist or is deleted')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.from_account_id AND a.type = 'credit_card'
          )
          THEN RAISE(ABORT, 'Credit card accounts cannot originate transfers or repayments')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.from_account_id
              AND UPPER(trim(a.currency_code)) <> UPPER(trim(NEW.currency_code))
          )
          THEN RAISE(ABORT, 'Transfer currency must match source account currency')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.to_account_id
              AND UPPER(trim(a.currency_code)) <> UPPER(trim(NEW.currency_code))
          )
          THEN RAISE(ABORT, 'Transfer currency must match destination account currency')
        END;
        SELECT CASE
          WHEN NEW.kind = 'transfer'
           AND EXISTS (
             SELECT 1 FROM accounts a
             WHERE a.id = NEW.to_account_id AND a.type = 'credit_card'
           )
          THEN RAISE(ABORT, 'Regular transfers cannot target credit cards; use credit-card repayment')
        END;
        SELECT CASE
          WHEN NEW.kind = 'credit_card_repayment'
           AND EXISTS (
             SELECT 1 FROM accounts a
             WHERE a.id = NEW.to_account_id AND a.type <> 'credit_card'
           )
          THEN RAISE(ABORT, 'Credit-card repayments must target a credit card account')
        END;
      END;
    `);
  },
};
