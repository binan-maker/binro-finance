import type { DatabaseMigration } from './types';

/**
 * Migration v12 — Optional multi-component tax breakdown (`transaction_taxes`)
 * and durable local conflict queue (`sync_conflicts`).
 *
 * SQLite Unicode normalization limitation:
 *   SQLite's built-in LOWER() only folds ASCII letters (A-Z -> a-z) and SQLite
 *   has no built-in Unicode NFC normalizer. To guarantee parity with JavaScript
 *   and Postgres, `custom_name_key` is ALWAYS computed in JS via
 *   `raw.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()` before
 *   persistence, and the partial unique index indexes `custom_name_key`
 *   directly with NO LOWER() expression. Direct SQL writes outside the
 *   application/sync layer bypass JS normalization.
 *
 * Never modifies existing migrations (001-011) or `transactions.amount_minor`.
 */
export const v12TransactionTaxesMigration: DatabaseMigration = {
  version: 12,
  name: 'v12_transaction_taxes',
  async up(db) {
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS transaction_taxes (
        id TEXT PRIMARY KEY NOT NULL,
        transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE RESTRICT,
        tax_type TEXT NOT NULL CHECK (tax_type IN ('cgst', 'sgst', 'igst', 'other')),
        custom_name TEXT,
        custom_name_key TEXT,
        amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
        sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (length(trim(transaction_id)) > 0),
        CHECK (
          (
            tax_type IN ('cgst', 'sgst', 'igst')
            AND custom_name IS NULL
            AND custom_name_key IS NULL
          )
          OR (
            tax_type = 'other'
            AND custom_name IS NOT NULL
            AND length(trim(custom_name)) > 0
            AND length(custom_name) <= 40
            AND custom_name_key IS NOT NULL
            AND length(trim(custom_name_key)) > 0
            AND length(custom_name_key) <= 80
            AND custom_name_key NOT IN ('cgst', 'sgst', 'igst')
          )
        )
      );

      CREATE INDEX IF NOT EXISTS idx_transaction_taxes_tx_deleted
        ON transaction_taxes(transaction_id, deleted_at, sort_order ASC, created_at ASC);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_transaction_taxes_unique_standard
        ON transaction_taxes(transaction_id, tax_type)
        WHERE deleted_at IS NULL AND tax_type <> 'other';

      CREATE UNIQUE INDEX IF NOT EXISTS idx_transaction_taxes_unique_custom_key
        ON transaction_taxes(transaction_id, custom_name_key)
        WHERE deleted_at IS NULL AND tax_type = 'other';

      DROP TRIGGER IF EXISTS trg_transaction_taxes_immutable_parent;
      CREATE TRIGGER trg_transaction_taxes_immutable_parent
      BEFORE UPDATE OF transaction_id ON transaction_taxes
      FOR EACH ROW
      WHEN NEW.transaction_id <> OLD.transaction_id
      BEGIN
        SELECT RAISE(ABORT, 'Tax component transaction_id cannot be changed');
      END;

      DROP TRIGGER IF EXISTS trg_transaction_taxes_validate_insert;
      CREATE TRIGGER trg_transaction_taxes_validate_insert
      BEFORE INSERT ON transaction_taxes
      FOR EACH ROW
      WHEN NEW.deleted_at IS NULL
      BEGIN
        SELECT CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM transactions t
            WHERE t.id = NEW.transaction_id
              AND t.deleted_at IS NULL
              AND t.type IN ('income', 'expense')
          )
          THEN RAISE(ABORT, 'Tax components require an active income or expense transaction')
        END;

        SELECT CASE
          WHEN COALESCE((
            SELECT SUM(amount_minor)
            FROM transaction_taxes
            WHERE transaction_id = NEW.transaction_id
              AND deleted_at IS NULL
          ), 0) + NEW.amount_minor > (
            SELECT t.amount_minor
            FROM transactions t
            WHERE t.id = NEW.transaction_id
          )
          THEN RAISE(ABORT, 'Combined tax amount cannot exceed the transaction total')
        END;
      END;

      DROP TRIGGER IF EXISTS trg_transaction_taxes_validate_update;
      CREATE TRIGGER trg_transaction_taxes_validate_update
      BEFORE UPDATE OF tax_type, custom_name, custom_name_key, amount_minor, deleted_at ON transaction_taxes
      FOR EACH ROW
      WHEN NEW.deleted_at IS NULL
      BEGIN
        SELECT CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM transactions t
            WHERE t.id = NEW.transaction_id
              AND t.deleted_at IS NULL
              AND t.type IN ('income', 'expense')
          )
          THEN RAISE(ABORT, 'Tax components require an active income or expense transaction')
        END;

        SELECT CASE
          WHEN COALESCE((
            SELECT SUM(amount_minor)
            FROM transaction_taxes
            WHERE transaction_id = NEW.transaction_id
              AND deleted_at IS NULL
              AND id <> NEW.id
          ), 0) + NEW.amount_minor > (
            SELECT t.amount_minor
            FROM transactions t
            WHERE t.id = NEW.transaction_id
          )
          THEN RAISE(ABORT, 'Combined tax amount cannot exceed the transaction total')
        END;
      END;

      DROP TRIGGER IF EXISTS trg_tx_guard_active_taxes;
      CREATE TRIGGER trg_tx_guard_active_taxes
      BEFORE UPDATE OF type, amount_minor, deleted_at ON transactions
      FOR EACH ROW
      WHEN EXISTS (
        SELECT 1 FROM transaction_taxes tx
        WHERE tx.transaction_id = NEW.id
          AND tx.deleted_at IS NULL
      )
      BEGIN
        SELECT CASE
          WHEN NEW.deleted_at IS NOT NULL
          THEN RAISE(ABORT, 'Cannot soft-delete transaction while active tax components exist')
        END;

        SELECT CASE
          WHEN NEW.type NOT IN ('income', 'expense')
          THEN RAISE(ABORT, 'Transactions with tax components must remain income or expense')
        END;

        SELECT CASE
          WHEN COALESCE((
            SELECT SUM(tx.amount_minor)
            FROM transaction_taxes tx
            WHERE tx.transaction_id = NEW.id
              AND tx.deleted_at IS NULL
          ), 0) > NEW.amount_minor
          THEN RAISE(ABORT, 'Cannot reduce transaction total below combined tax amount')
        END;
      END;

      CREATE TABLE IF NOT EXISTS sync_conflicts (
        id TEXT PRIMARY KEY NOT NULL,
        entity_type TEXT NOT NULL CHECK (entity_type IN ('transaction_tax', 'transaction')),
        entity_id TEXT NOT NULL CHECK (length(trim(entity_id)) > 0),
        transaction_id TEXT NOT NULL CHECK (length(trim(transaction_id)) > 0),
        direction TEXT NOT NULL CHECK (direction IN ('push_rejected', 'pull_blocked')),
        reason_code TEXT NOT NULL CHECK (
          reason_code IN (
            'tax_sum_exceeds_total',
            'tax_duplicate_standard',
            'tax_duplicate_custom_name',
            'tax_parent_inactive_or_invalid_type',
            'tax_custom_name_invalid'
          )
        ),
        message TEXT NOT NULL,
        local_payload_json TEXT NOT NULL,
        remote_payload_json TEXT,
        payload_hash TEXT NOT NULL CHECK (length(trim(payload_hash)) > 0),
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
        resolution TEXT CHECK (
          resolution IS NULL
          OR resolution IN ('kept_remote', 'adjusted_and_saved', 'replaced_remote', 'superseded')
        ),
        attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resolved_at TEXT,
        CHECK (
          (status = 'open' AND resolution IS NULL AND resolved_at IS NULL)
          OR (status = 'resolved' AND resolution IS NOT NULL AND resolved_at IS NOT NULL)
        )
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_conflicts_open_unique
        ON sync_conflicts(entity_type, entity_id, direction)
        WHERE status = 'open';

      CREATE INDEX IF NOT EXISTS idx_sync_conflicts_tx_status
        ON sync_conflicts(transaction_id, status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_sync_conflicts_status_resolved
        ON sync_conflicts(status, resolved_at);
    `);
  },
};
