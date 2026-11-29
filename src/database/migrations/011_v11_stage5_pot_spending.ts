import type { DatabaseMigration } from './types';

export const v11Stage5PotSpendingMigration: DatabaseMigration = {
  version: 11,
  name: 'v11_stage5_pot_spending',
  async up(db) {
    await db.execAsync(`
      DROP TRIGGER IF EXISTS trg_savings_pots_validate_update;
      DROP TRIGGER IF EXISTS trg_savings_pot_ops_validate_insert;
      DROP TRIGGER IF EXISTS trg_savings_pot_ops_validate_update;

      CREATE TABLE savings_pot_operations_new (
        id TEXT PRIMARY KEY NOT NULL,
        operation_type TEXT NOT NULL CHECK (operation_type IN ('allocation', 'release', 'pot_transfer', 'expense_spend')),
        source_pot_id TEXT REFERENCES savings_pots(id) ON DELETE RESTRICT,
        destination_pot_id TEXT REFERENCES savings_pots(id) ON DELETE RESTRICT,
        source_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
        transaction_id TEXT REFERENCES transactions(id) ON DELETE RESTRICT,
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
        currency_code TEXT NOT NULL CHECK (length(trim(currency_code)) = 3),
        operation_date TEXT NOT NULL,
        note TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (length(trim(source_account_id)) > 0),
        CHECK (
          (operation_type = 'allocation' AND source_pot_id IS NULL AND destination_pot_id IS NOT NULL AND transaction_id IS NULL)
          OR (operation_type = 'release' AND source_pot_id IS NOT NULL AND destination_pot_id IS NULL AND transaction_id IS NULL)
          OR (operation_type = 'pot_transfer' AND source_pot_id IS NOT NULL AND destination_pot_id IS NOT NULL AND source_pot_id <> destination_pot_id AND transaction_id IS NULL)
          OR (operation_type = 'expense_spend' AND source_pot_id IS NOT NULL AND destination_pot_id IS NULL AND transaction_id IS NOT NULL AND length(trim(transaction_id)) > 0)
        )
      );

      INSERT INTO savings_pot_operations_new (
        id, operation_type, source_pot_id, destination_pot_id, source_account_id, transaction_id,
        amount_minor, currency_code, operation_date, note, deleted_at, created_at, updated_at
      )
      SELECT
        id, operation_type, source_pot_id, destination_pot_id, source_account_id, NULL,
        amount_minor, currency_code, operation_date, note, deleted_at, created_at, updated_at
      FROM savings_pot_operations;

      DROP TABLE savings_pot_operations;
      ALTER TABLE savings_pot_operations_new RENAME TO savings_pot_operations;

      CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_date_deleted
        ON savings_pot_operations(deleted_at, operation_date DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_source_pot
        ON savings_pot_operations(source_pot_id, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_dest_pot
        ON savings_pot_operations(destination_pot_id, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_account
        ON savings_pot_operations(source_account_id, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_currency_date
        ON savings_pot_operations(currency_code, operation_date DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_savings_pot_ops_unique_active_tx
        ON savings_pot_operations(transaction_id)
        WHERE transaction_id IS NOT NULL AND deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_tx
        ON savings_pot_operations(transaction_id, deleted_at)
        WHERE transaction_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_source_pot_account
        ON savings_pot_operations(source_pot_id, source_account_id)
        WHERE deleted_at IS NULL AND source_pot_id IS NOT NULL;

      CREATE TRIGGER trg_savings_pot_ops_validate_insert
      BEFORE INSERT ON savings_pot_operations
      FOR EACH ROW
      WHEN NEW.deleted_at IS NULL
      BEGIN
        SELECT CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.source_account_id AND a.deleted_at IS NULL
          )
          THEN RAISE(ABORT, 'Backing account does not exist or is deleted')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.source_account_id AND a.type = 'credit_card'
          )
          THEN RAISE(ABORT, 'Credit card accounts cannot back savings pot operations')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.source_account_id
              AND UPPER(trim(a.currency_code)) <> UPPER(trim(NEW.currency_code))
          )
          THEN RAISE(ABORT, 'Pot operation currency must match backing account currency')
        END;
        SELECT CASE
          WHEN NEW.source_pot_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM savings_pots p
             WHERE p.id = NEW.source_pot_id AND p.deleted_at IS NULL
           )
          THEN RAISE(ABORT, 'Source savings pot does not exist or is deleted')
        END;
        SELECT CASE
          WHEN NEW.source_pot_id IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM savings_pots p
             WHERE p.id = NEW.source_pot_id
               AND UPPER(trim(p.currency_code)) <> UPPER(trim(NEW.currency_code))
           )
          THEN RAISE(ABORT, 'Pot operation currency must match source savings pot currency')
        END;
        SELECT CASE
          WHEN NEW.destination_pot_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM savings_pots p
             WHERE p.id = NEW.destination_pot_id AND p.deleted_at IS NULL
           )
          THEN RAISE(ABORT, 'Destination savings pot does not exist or is deleted')
        END;
        SELECT CASE
          WHEN NEW.destination_pot_id IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM savings_pots p
             WHERE p.id = NEW.destination_pot_id
               AND UPPER(trim(p.currency_code)) <> UPPER(trim(NEW.currency_code))
           )
          THEN RAISE(ABORT, 'Pot operation currency must match destination savings pot currency')
        END;
        SELECT CASE
          WHEN NEW.operation_type = 'expense_spend'
           AND NOT EXISTS (
             SELECT 1 FROM transactions t
             WHERE t.id = NEW.transaction_id
               AND t.deleted_at IS NULL
               AND t.type = 'expense'
               AND t.account_id = NEW.source_account_id
               AND t.amount_minor = NEW.amount_minor
               AND UPPER(trim(t.currency_code)) = UPPER(trim(NEW.currency_code))
           )
          THEN RAISE(ABORT, 'Pot expense spend must reference a matching active expense transaction')
        END;
      END;

      CREATE TRIGGER trg_savings_pot_ops_validate_update
      BEFORE UPDATE OF operation_type, source_pot_id, destination_pot_id, source_account_id, transaction_id, amount_minor, currency_code, deleted_at ON savings_pot_operations
      FOR EACH ROW
      WHEN NEW.deleted_at IS NULL
      BEGIN
        SELECT CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.source_account_id AND a.deleted_at IS NULL
          )
          THEN RAISE(ABORT, 'Backing account does not exist or is deleted')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.source_account_id AND a.type = 'credit_card'
          )
          THEN RAISE(ABORT, 'Credit card accounts cannot back savings pot operations')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.source_account_id
              AND UPPER(trim(a.currency_code)) <> UPPER(trim(NEW.currency_code))
          )
          THEN RAISE(ABORT, 'Pot operation currency must match backing account currency')
        END;
        SELECT CASE
          WHEN NEW.source_pot_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM savings_pots p
             WHERE p.id = NEW.source_pot_id AND p.deleted_at IS NULL
           )
          THEN RAISE(ABORT, 'Source savings pot does not exist or is deleted')
        END;
        SELECT CASE
          WHEN NEW.source_pot_id IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM savings_pots p
             WHERE p.id = NEW.source_pot_id
               AND UPPER(trim(p.currency_code)) <> UPPER(trim(NEW.currency_code))
           )
          THEN RAISE(ABORT, 'Pot operation currency must match source savings pot currency')
        END;
        SELECT CASE
          WHEN NEW.destination_pot_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM savings_pots p
             WHERE p.id = NEW.destination_pot_id AND p.deleted_at IS NULL
           )
          THEN RAISE(ABORT, 'Destination savings pot does not exist or is deleted')
        END;
        SELECT CASE
          WHEN NEW.destination_pot_id IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM savings_pots p
             WHERE p.id = NEW.destination_pot_id
               AND UPPER(trim(p.currency_code)) <> UPPER(trim(NEW.currency_code))
           )
          THEN RAISE(ABORT, 'Pot operation currency must match destination savings pot currency')
        END;
        SELECT CASE
          WHEN NEW.operation_type = 'expense_spend'
           AND NOT EXISTS (
             SELECT 1 FROM transactions t
             WHERE t.id = NEW.transaction_id
               AND t.deleted_at IS NULL
               AND t.type = 'expense'
               AND t.account_id = NEW.source_account_id
               AND t.amount_minor = NEW.amount_minor
               AND UPPER(trim(t.currency_code)) = UPPER(trim(NEW.currency_code))
           )
          THEN RAISE(ABORT, 'Pot expense spend must reference a matching active expense transaction')
        END;
      END;

      DROP TRIGGER IF EXISTS trg_tx_guard_active_pot_spend;
      CREATE TRIGGER trg_tx_guard_active_pot_spend
      BEFORE UPDATE OF type, currency_code, account_id, deleted_at ON transactions
      FOR EACH ROW
      WHEN EXISTS (
        SELECT 1 FROM savings_pot_operations op
        WHERE op.transaction_id = NEW.id
          AND op.operation_type = 'expense_spend'
          AND op.deleted_at IS NULL
      )
      BEGIN
        SELECT CASE
          WHEN NEW.deleted_at IS NOT NULL
          THEN RAISE(ABORT, 'Cannot soft-delete transaction while active pot spend operation exists')
        END;
        SELECT CASE
          WHEN NEW.type <> 'expense'
          THEN RAISE(ABORT, 'Transactions linked to a savings pot must remain expenses')
        END;
        SELECT CASE
          WHEN UPPER(trim(COALESCE(NEW.currency_code, ''))) <> UPPER(trim(COALESCE(OLD.currency_code, '')))
          THEN RAISE(ABORT, 'Cannot change currency of a pot-funded expense directly')
        END;
        SELECT CASE
          WHEN NEW.account_id IS NULL OR EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.account_id
              AND (a.type = 'credit_card' OR a.deleted_at IS NOT NULL)
          )
          THEN RAISE(ABORT, 'Pot-funded expense cannot use a credit card or deleted account')
        END;
      END;

      CREATE TRIGGER trg_savings_pots_validate_update
      BEFORE UPDATE OF currency_code, linked_account_id, deleted_at ON savings_pots
      FOR EACH ROW
      WHEN NEW.deleted_at IS NULL
      BEGIN
        SELECT CASE
          WHEN UPPER(trim(OLD.currency_code)) <> UPPER(trim(NEW.currency_code))
           AND EXISTS (
             SELECT 1 FROM savings_pot_operations op
             WHERE op.source_pot_id = NEW.id OR op.destination_pot_id = NEW.id
           )
          THEN RAISE(ABORT, 'Savings pot currency cannot be changed after operations exist')
        END;
        SELECT CASE
          WHEN NEW.linked_account_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM accounts a
             WHERE a.id = NEW.linked_account_id AND a.deleted_at IS NULL
           )
          THEN RAISE(ABORT, 'Linked account does not exist or is deleted')
        END;
        SELECT CASE
          WHEN NEW.linked_account_id IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM accounts a
             WHERE a.id = NEW.linked_account_id AND a.type = 'credit_card'
           )
          THEN RAISE(ABORT, 'Credit card accounts cannot back savings pots')
        END;
        SELECT CASE
          WHEN NEW.linked_account_id IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM accounts a
             WHERE a.id = NEW.linked_account_id
               AND UPPER(trim(a.currency_code)) <> UPPER(trim(NEW.currency_code))
           )
          THEN RAISE(ABORT, 'Linked account currency must match savings pot currency')
        END;
      END;
    `);
  },
};
