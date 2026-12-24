import type { DatabaseMigration } from './types';

export const v10Stage4SavingsPotsMigration: DatabaseMigration = {
  version: 10,
  name: 'v10_stage4_savings_pots',
  async up(db) {
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS savings_pots (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        description TEXT,
        icon TEXT NOT NULL DEFAULT 'wallet',
        color TEXT NOT NULL DEFAULT '#10B981',
        currency_code TEXT NOT NULL CHECK (length(trim(currency_code)) = 3),
        target_amount_minor INTEGER CHECK (target_amount_minor IS NULL OR target_amount_minor > 0),
        target_date TEXT,
        linked_account_id TEXT REFERENCES accounts(id) ON DELETE RESTRICT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_savings_pots_active_order
        ON savings_pots(deleted_at, is_archived, sort_order, created_at);
      CREATE INDEX IF NOT EXISTS idx_savings_pots_currency
        ON savings_pots(currency_code, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_savings_pots_linked_account
        ON savings_pots(linked_account_id, deleted_at);

      DROP TRIGGER IF EXISTS trg_savings_pots_validate_insert;
      CREATE TRIGGER trg_savings_pots_validate_insert
      BEFORE INSERT ON savings_pots
      FOR EACH ROW
      WHEN NEW.deleted_at IS NULL AND NEW.linked_account_id IS NOT NULL
      BEGIN
        SELECT CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.linked_account_id AND a.deleted_at IS NULL
          )
          THEN RAISE(ABORT, 'Linked account does not exist or is deleted')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.linked_account_id AND a.type = 'credit_card'
          )
          THEN RAISE(ABORT, 'Credit card accounts cannot back savings pots')
        END;
        SELECT CASE
          WHEN EXISTS (
            SELECT 1 FROM accounts a
            WHERE a.id = NEW.linked_account_id
              AND UPPER(trim(a.currency_code)) <> UPPER(trim(NEW.currency_code))
          )
          THEN RAISE(ABORT, 'Linked account currency must match savings pot currency')
        END;
      END;

      DROP TRIGGER IF EXISTS trg_savings_pots_validate_update;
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

      CREATE TABLE IF NOT EXISTS savings_pot_operations (
        id TEXT PRIMARY KEY NOT NULL,
        operation_type TEXT NOT NULL CHECK (operation_type IN ('allocation', 'release', 'pot_transfer')),
        source_pot_id TEXT REFERENCES savings_pots(id) ON DELETE RESTRICT,
        destination_pot_id TEXT REFERENCES savings_pots(id) ON DELETE RESTRICT,
        source_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
        currency_code TEXT NOT NULL CHECK (length(trim(currency_code)) = 3),
        operation_date TEXT NOT NULL,
        note TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (length(trim(source_account_id)) > 0),
        CHECK (
          (operation_type = 'allocation' AND source_pot_id IS NULL AND destination_pot_id IS NOT NULL)
          OR (operation_type = 'release' AND source_pot_id IS NOT NULL AND destination_pot_id IS NULL)
          OR (operation_type = 'pot_transfer' AND source_pot_id IS NOT NULL AND destination_pot_id IS NOT NULL AND source_pot_id <> destination_pot_id)
        )
      );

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

      DROP TRIGGER IF EXISTS trg_savings_pot_ops_validate_insert;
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
      END;

      DROP TRIGGER IF EXISTS trg_savings_pot_ops_validate_update;
      CREATE TRIGGER trg_savings_pot_ops_validate_update
      BEFORE UPDATE OF operation_type, source_pot_id, destination_pot_id, source_account_id, amount_minor, currency_code, deleted_at ON savings_pot_operations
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
      END;
    `);
  },
};
