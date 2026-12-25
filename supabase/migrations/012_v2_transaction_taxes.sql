-- ==============================================================================
-- BinRo Finance — Supabase Migration 012: V2 Optional Transaction Taxes
-- ==============================================================================
-- Adds cloud support for the local SQLite v12 multi-component transaction tax
-- breakdown model (`CGST`, `SGST`, `IGST`, `Other`) implemented in Gate A.
--
-- Pre-implementation compatibility notes (audited against migrations 001–011):
--   - `public.transactions` uses composite PRIMARY KEY `(user_id, id)` with
--     `type IN ('income', 'expense')`, `amount_minor BIGINT CHECK (> 0)`, and
--     soft-delete `deleted_at TIMESTAMPTZ`.
--   - `public.binro_handle_timestamps()` (migration 001) preserves `created_at`
--     on UPDATE, defaults `updated_at`, and sets `server_updated_at := NOW()`.
--   - Gate A `syncEngine.ts` serializes/pulls `sort_order` alongside the core
--     tax fields (`user_id`, `id`, `transaction_id`, `tax_type`, `custom_name`,
--     `custom_name_key`, `amount_minor`, `deleted_at`, `created_at`,
--     `updated_at`, `server_updated_at`) and upserts with `onConflict: 'user_id,id'`.
--   - Migration 009 holds the latest `public.delete_own_account()` definition
--     (unchanged in 010 and 011). This migration preserves every existing step
--     and adds `DELETE FROM public.transaction_taxes WHERE user_id = v_uid;`
--     before `DELETE FROM public.transactions WHERE user_id = v_uid;`.
--
-- Normalization contract (strict Gate A parity):
--   - No PostgreSQL `LOWER()` expression is used as a substitute for JavaScript
--     Unicode normalization.
--   - Clients MUST compute `custom_name_key` via:
--       `raw.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()`
--     and persist the resulting key verbatim.
--   - Partial unique indexes enforce uniqueness directly on
--     `(user_id, transaction_id, tax_type)` and
--     `(user_id, transaction_id, custom_name_key)` for active rows.
--
-- Concurrency & multi-row swap design:
--   - Active tax writes and parent updates serialize on the parent
--     `public.transactions` row via `SELECT ... FOR UPDATE` (not
--     `FOR NO KEY UPDATE`, because two child writers must mutually exclude each
--     other under READ COMMITTED to prevent sum-overflow races).
--   - Deferred constraint triggers (`AFTER ... DEFERRABLE INITIALLY DEFERRED`)
--     validate parent active state, supported type (`income`/`expense`), and
--     `SUM(amount_minor) <= parent.amount_minor` at COMMIT so parent amount
--     reductions and child tax replacements succeed in any statement order.
--   - Because PostgreSQL partial unique indexes are NOT deferrable,
--     `public.replace_transaction_taxes(...)` performs an atomic, locked,
--     optimistic-concurrency-checked replacement: after locking the parent
--     `FOR UPDATE`, it verifies `p_expected_active_ids` matches the exact set
--     of active remote tax IDs for the transaction (raising
--     `TAX_SNAPSHOT_MISMATCH` / `40001` with zero writes on mismatch), then runs
--     staged Phase 1 (release removed/slot-changed rows + lower shrinking rows)
--     -> Phase 2 (optional parent amount/type update) -> Phase 3 (upsert exact
--     desired rows preserving IDs), handling arbitrary 2-way, custom-name, and
--     N-way cycle slot swaps regardless of input array order.
--
-- Never modifies migrations 001–011 or `transactions.amount_minor` semantics.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. public.transaction_taxes
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.transaction_taxes (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  id TEXT NOT NULL CHECK (char_length(trim(id)) > 0),
  transaction_id TEXT NOT NULL CHECK (char_length(trim(transaction_id)) > 0),
  tax_type TEXT NOT NULL CHECK (tax_type IN ('cgst', 'sgst', 'igst', 'other')),
  custom_name TEXT,
  custom_name_key TEXT,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id),
  CONSTRAINT fk_transaction_taxes_tx_same_user
    FOREIGN KEY (user_id, transaction_id)
    REFERENCES public.transactions(user_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_transaction_taxes_name_shape
    CHECK (
      (
        tax_type IN ('cgst', 'sgst', 'igst')
        AND custom_name IS NULL
        AND custom_name_key IS NULL
      )
      OR (
        tax_type = 'other'
        AND custom_name IS NOT NULL
        AND char_length(trim(custom_name)) > 0
        AND char_length(custom_name) <= 40
        AND custom_name_key IS NOT NULL
        AND char_length(trim(custom_name_key)) > 0
        AND char_length(custom_name_key) <= 80
        AND custom_name_key NOT IN ('cgst', 'sgst', 'igst')
      )
    )
);

-- Active uniqueness directly on stored values (no LOWER() expression)
CREATE UNIQUE INDEX IF NOT EXISTS idx_transaction_taxes_unique_standard
  ON public.transaction_taxes (user_id, transaction_id, tax_type)
  WHERE deleted_at IS NULL AND tax_type <> 'other';

CREATE UNIQUE INDEX IF NOT EXISTS idx_transaction_taxes_unique_custom_key
  ON public.transaction_taxes (user_id, transaction_id, custom_name_key)
  WHERE deleted_at IS NULL AND tax_type = 'other';

-- Lookup & keyset sync cursor indexes (matching syncEngine.ts & 001–010)
CREATE INDEX IF NOT EXISTS idx_transaction_taxes_user_tx_deleted
  ON public.transaction_taxes (user_id, transaction_id, deleted_at, sort_order ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_transaction_taxes_user_cursor
  ON public.transaction_taxes (user_id, server_updated_at, id);

CREATE INDEX IF NOT EXISTS idx_transaction_taxes_user_updated_deleted
  ON public.transaction_taxes (user_id, updated_at, deleted_at);

-- ------------------------------------------------------------------------------
-- 2. Immutability & timestamp triggers (SECURITY INVOKER)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.binro_handle_transaction_tax_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'transaction_taxes.user_id is immutable'
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'transaction_taxes.id is immutable'
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW.transaction_id IS DISTINCT FROM OLD.transaction_id THEN
    RAISE EXCEPTION 'transaction_taxes.transaction_id is immutable'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.binro_handle_transaction_tax_immutability()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_transaction_taxes_01_immutable ON public.transaction_taxes;
CREATE TRIGGER trg_transaction_taxes_01_immutable
  BEFORE UPDATE ON public.transaction_taxes
  FOR EACH ROW EXECUTE FUNCTION public.binro_handle_transaction_tax_immutability();

DROP TRIGGER IF EXISTS trg_transaction_taxes_02_timestamps ON public.transaction_taxes;
CREATE TRIGGER trg_transaction_taxes_02_timestamps
  BEFORE INSERT OR UPDATE ON public.transaction_taxes
  FOR EACH ROW EXECUTE FUNCTION public.binro_handle_timestamps();

-- ------------------------------------------------------------------------------
-- 3. Parent-row locking trigger (prevents READ COMMITTED sum-overflow races)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.binro_lock_transaction_for_tax_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_locked_id TEXT;
BEGIN
  -- Serialize writes that introduce, modify, or clear an active tax component
  -- against concurrent child tax writes and concurrent parent transaction edits.
  -- FOR UPDATE (not FOR NO KEY UPDATE) is required so two concurrent child tax
  -- inserts/updates mutually exclude each other on the parent row.
  IF NEW.deleted_at IS NULL OR (TG_OP = 'UPDATE' AND OLD.deleted_at IS NULL) THEN
    SELECT t.id
    INTO v_locked_id
    FROM public.transactions t
    WHERE t.user_id = NEW.user_id
      AND t.id = NEW.transaction_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Parent transaction does not exist or is not accessible'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.binro_lock_transaction_for_tax_change()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_transaction_taxes_03_lock_parent ON public.transaction_taxes;
CREATE TRIGGER trg_transaction_taxes_03_lock_parent
  BEFORE INSERT OR UPDATE ON public.transaction_taxes
  FOR EACH ROW EXECUTE FUNCTION public.binro_lock_transaction_for_tax_change();

-- ------------------------------------------------------------------------------
-- 4. Deferred constraint triggers on child & parent (order-independent checks)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.binro_validate_transaction_tax_state()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user_id UUID;
  v_tx_id TEXT;
  v_tx RECORD;
  v_active_count BIGINT;
  v_active_sum NUMERIC;
BEGIN
  IF TG_TABLE_NAME = 'transaction_taxes' THEN
    v_user_id := NEW.user_id;
    v_tx_id := NEW.transaction_id;
  ELSE
    v_user_id := NEW.user_id;
    v_tx_id := NEW.id;
  END IF;

  SELECT
    COUNT(*),
    COALESCE(SUM(tt.amount_minor), 0)
  INTO v_active_count, v_active_sum
  FROM public.transaction_taxes tt
  WHERE tt.user_id = v_user_id
    AND tt.transaction_id = v_tx_id
    AND tt.deleted_at IS NULL;

  -- Skip validation when no active tax rows remain (allows soft-deleting a
  -- transaction after its taxes are tombstoned, or inserting a tombstone on an
  -- already-deleted transaction during out-of-order sync).
  IF v_active_count = 0 THEN
    RETURN NULL;
  END IF;

  SELECT t.type, t.amount_minor, t.deleted_at
  INTO v_tx
  FROM public.transactions t
  WHERE t.user_id = v_user_id
    AND t.id = v_tx_id;

  IF NOT FOUND OR v_tx.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Tax components require an active income or expense transaction'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_tx.type NOT IN ('income', 'expense') THEN
    RAISE EXCEPTION 'Tax components are only supported for income and expense transactions'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_active_sum > v_tx.amount_minor THEN
    RAISE EXCEPTION 'Combined tax amount exceeds transaction total'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.binro_validate_transaction_tax_state()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_transaction_taxes_validate_state ON public.transaction_taxes;
CREATE CONSTRAINT TRIGGER trg_transaction_taxes_validate_state
  AFTER INSERT OR UPDATE OF tax_type, custom_name, custom_name_key, amount_minor, deleted_at
  ON public.transaction_taxes
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.binro_validate_transaction_tax_state();

DROP TRIGGER IF EXISTS trg_transactions_guard_active_taxes ON public.transactions;
CREATE CONSTRAINT TRIGGER trg_transactions_guard_active_taxes
  AFTER UPDATE OF type, amount_minor, deleted_at
  ON public.transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.binro_validate_transaction_tax_state();

-- ------------------------------------------------------------------------------
-- 5. Atomic staged replacement RPC for safe multi-row swaps & parent shrink
-- ------------------------------------------------------------------------------
-- Drop legacy 4-arg overload so callers cannot bypass p_expected_active_ids
DROP FUNCTION IF EXISTS public.replace_transaction_taxes(TEXT, JSONB, BIGINT, TEXT);

CREATE OR REPLACE FUNCTION public.replace_transaction_taxes(
  p_transaction_id TEXT,
  p_components JSONB,
  p_new_amount_minor BIGINT DEFAULT NULL,
  p_new_type TEXT DEFAULT NULL,
  p_expected_active_ids TEXT[] DEFAULT NULL
)
RETURNS SETOF public.transaction_taxes
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_now TIMESTAMPTZ := NOW();
  v_tx RECORD;
  v_elem JSONB;
  v_id TEXT;
  v_tax_type TEXT;
  v_custom_name TEXT;
  v_custom_name_key TEXT;
  v_amount_raw TEXT;
  v_amount_minor BIGINT;
  v_sort_raw TEXT;
  v_sort_order INTEGER;
  v_deleted_at TIMESTAMPTZ;
  v_created_at TIMESTAMPTZ;
  v_updated_at TIMESTAMPTZ;
  v_seen_ids TEXT[] := ARRAY[]::TEXT[];
  v_seen_std TEXT[] := ARRAY[]::TEXT[];
  v_seen_custom TEXT[] := ARRAY[]::TEXT[];
  v_active_slots JSONB := '{}'::JSONB;
  v_active_count INTEGER := 0;
  v_active_sum NUMERIC := 0;
  v_target_type TEXT;
  v_target_amount BIGINT;
  v_existing RECORD;
  v_slot JSONB;
  v_slot_changed BOOLEAN;
  v_expected_ids TEXT[];
  v_actual_ids TEXT[];
  v_invalid_expected_count BIGINT;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated'
      USING ERRCODE = '28000';
  END IF;

  IF p_transaction_id IS NULL OR char_length(trim(p_transaction_id)) = 0 THEN
    RAISE EXCEPTION 'transaction_id is required'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_components IS NULL OR jsonb_typeof(p_components) <> 'array' THEN
    RAISE EXCEPTION 'p_components must be a JSON array'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_new_type IS NOT NULL AND p_new_type NOT IN ('income', 'expense') THEN
    RAISE EXCEPTION 'Transaction type must be income or expense'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_new_amount_minor IS NOT NULL AND p_new_amount_minor <= 0 THEN
    RAISE EXCEPTION 'Transaction amount_minor must be positive'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_expected_active_ids IS NULL THEN
    RAISE EXCEPTION 'p_expected_active_ids is required for safe tax replacement'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT
    COALESCE(array_agg(DISTINCT id_val ORDER BY id_val), ARRAY[]::TEXT[]),
    COUNT(*) FILTER (WHERE id_val IS NULL OR char_length(trim(id_val)) = 0)
  INTO v_expected_ids, v_invalid_expected_count
  FROM unnest(p_expected_active_ids) AS id_val;

  IF v_invalid_expected_count > 0 THEN
    RAISE EXCEPTION 'p_expected_active_ids cannot contain null or blank ids'
      USING ERRCODE = 'P0001';
  END IF;

  -- Lock parent FIRST to guarantee deadlock-free serialization across
  -- concurrent replace_transaction_taxes(), single-row tax writes, and parent edits.
  SELECT t.id, t.type, t.amount_minor, t.deleted_at
  INTO v_tx
  FROM public.transactions t
  WHERE t.user_id = v_uid
    AND t.id = p_transaction_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent transaction does not exist or is not accessible'
      USING ERRCODE = 'P0001';
  END IF;

  -- Optimistic concurrency snapshot check under the parent FOR UPDATE lock.
  -- If another device added, deleted, or reactivated any active tax row that
  -- this client has not yet pulled/merged, reject before touching any row.
  SELECT COALESCE(array_agg(tt.id ORDER BY tt.id), ARRAY[]::TEXT[])
  INTO v_actual_ids
  FROM public.transaction_taxes tt
  WHERE tt.user_id = v_uid
    AND tt.transaction_id = p_transaction_id
    AND tt.deleted_at IS NULL;

  IF v_expected_ids IS DISTINCT FROM v_actual_ids THEN
    RAISE EXCEPTION 'TAX_SNAPSHOT_MISMATCH: Active remote tax components changed concurrently'
      USING ERRCODE = '40001',
            DETAIL = format(
              'expected=%s actual=%s',
              array_to_json(v_expected_ids)::TEXT,
              array_to_json(v_actual_ids)::TEXT
            );
  END IF;

  -- Pass 1: Validate every component upfront (strictly preserving caller's
  -- JS-normalized custom_name_key without calling LOWER()).
  FOR v_elem IN
    SELECT value FROM jsonb_array_elements(p_components)
  LOOP
    IF jsonb_typeof(v_elem) <> 'object' THEN
      RAISE EXCEPTION 'Each tax component must be a JSON object'
        USING ERRCODE = 'P0001';
    END IF;

    IF jsonb_typeof(v_elem -> 'id') <> 'string' THEN
      RAISE EXCEPTION 'Each tax component requires a string id'
        USING ERRCODE = 'P0001';
    END IF;
    v_id := v_elem ->> 'id';
    IF char_length(trim(v_id)) = 0 THEN
      RAISE EXCEPTION 'Tax component id cannot be blank'
        USING ERRCODE = 'P0001';
    END IF;
    IF v_id = ANY(v_seen_ids) THEN
      RAISE EXCEPTION 'Duplicate tax component id in payload: %', v_id
        USING ERRCODE = 'P0001';
    END IF;
    v_seen_ids := array_append(v_seen_ids, v_id);

    IF jsonb_typeof(v_elem -> 'tax_type') <> 'string' THEN
      RAISE EXCEPTION 'Tax component tax_type must be a string'
        USING ERRCODE = 'P0001';
    END IF;
    v_tax_type := v_elem ->> 'tax_type';
    IF v_tax_type NOT IN ('cgst', 'sgst', 'igst', 'other') THEN
      RAISE EXCEPTION 'Invalid tax_type: %', v_tax_type
        USING ERRCODE = 'P0001';
    END IF;

    IF jsonb_typeof(v_elem -> 'amount_minor') <> 'number' THEN
      RAISE EXCEPTION 'Tax component amount_minor must be a non-negative integer'
        USING ERRCODE = 'P0001';
    END IF;
    v_amount_raw := v_elem ->> 'amount_minor';
    IF v_amount_raw !~ '^\d+$' THEN
      RAISE EXCEPTION 'Tax component amount_minor must be a non-negative integer'
        USING ERRCODE = 'P0001';
    END IF;
    v_amount_minor := v_amount_raw::BIGINT;

    IF v_elem ? 'sort_order' AND jsonb_typeof(v_elem -> 'sort_order') <> 'null' THEN
      IF jsonb_typeof(v_elem -> 'sort_order') <> 'number' THEN
        RAISE EXCEPTION 'Tax component sort_order must be a non-negative integer'
          USING ERRCODE = 'P0001';
      END IF;
      v_sort_raw := v_elem ->> 'sort_order';
      IF v_sort_raw !~ '^\d+$' OR v_sort_raw::NUMERIC > 2147483647 THEN
        RAISE EXCEPTION 'Tax component sort_order must be a non-negative 32-bit integer'
          USING ERRCODE = 'P0001';
      END IF;
      v_sort_order := v_sort_raw::INTEGER;
    ELSE
      v_sort_order := 0;
    END IF;

    IF v_elem ? 'custom_name' AND jsonb_typeof(v_elem -> 'custom_name') NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'Tax component custom_name must be a string or null'
        USING ERRCODE = 'P0001';
    END IF;
    IF v_elem ? 'custom_name_key' AND jsonb_typeof(v_elem -> 'custom_name_key') NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'Tax component custom_name_key must be a string or null'
        USING ERRCODE = 'P0001';
    END IF;
    IF v_elem ? 'deleted_at' AND jsonb_typeof(v_elem -> 'deleted_at') NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'Tax component deleted_at must be an ISO timestamp string or null'
        USING ERRCODE = 'P0001';
    END IF;
    IF v_elem ? 'created_at' AND jsonb_typeof(v_elem -> 'created_at') NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'Tax component created_at must be an ISO timestamp string or null'
        USING ERRCODE = 'P0001';
    END IF;
    IF v_elem ? 'updated_at' AND jsonb_typeof(v_elem -> 'updated_at') NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'Tax component updated_at must be an ISO timestamp string or null'
        USING ERRCODE = 'P0001';
    END IF;

    v_custom_name := CASE WHEN jsonb_typeof(v_elem -> 'custom_name') = 'string' THEN v_elem ->> 'custom_name' ELSE NULL END;
    v_custom_name_key := CASE WHEN jsonb_typeof(v_elem -> 'custom_name_key') = 'string' THEN v_elem ->> 'custom_name_key' ELSE NULL END;

    IF v_tax_type IN ('cgst', 'sgst', 'igst') THEN
      IF v_custom_name IS NOT NULL OR v_custom_name_key IS NOT NULL THEN
        RAISE EXCEPTION 'Standard tax components must not include custom_name or custom_name_key'
          USING ERRCODE = 'P0001';
      END IF;
    ELSE
      IF v_custom_name IS NULL OR char_length(trim(v_custom_name)) = 0 OR char_length(v_custom_name) > 40 THEN
        RAISE EXCEPTION 'Custom tax name must be between 1 and 40 characters'
          USING ERRCODE = 'P0001';
      END IF;
      IF v_custom_name_key IS NULL
        OR char_length(trim(v_custom_name_key)) = 0
        OR char_length(v_custom_name_key) > 80
        OR v_custom_name_key IN ('cgst', 'sgst', 'igst')
      THEN
        RAISE EXCEPTION 'Custom tax name key is invalid or reserved'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_deleted_at := CASE
      WHEN v_elem ? 'deleted_at' AND jsonb_typeof(v_elem -> 'deleted_at') = 'string'
        THEN (v_elem ->> 'deleted_at')::TIMESTAMPTZ
      ELSE NULL
    END;

    IF v_deleted_at IS NULL THEN
      IF v_tax_type = 'other' THEN
        IF v_custom_name_key = ANY(v_seen_custom) THEN
          RAISE EXCEPTION 'Duplicate custom tax name "%"', v_custom_name
            USING ERRCODE = '23505';
        END IF;
        v_seen_custom := array_append(v_seen_custom, v_custom_name_key);
      ELSE
        IF v_tax_type = ANY(v_seen_std) THEN
          RAISE EXCEPTION 'Duplicate % tax component', upper(v_tax_type)
            USING ERRCODE = '23505';
        END IF;
        v_seen_std := array_append(v_seen_std, v_tax_type);
      END IF;

      v_active_count := v_active_count + 1;
      v_active_sum := v_active_sum + v_amount_minor;
      v_active_slots := jsonb_set(
        v_active_slots,
        ARRAY[v_id],
        jsonb_build_object(
          'tax_type', v_tax_type,
          'custom_name_key', v_custom_name_key,
          'amount_minor', v_amount_minor
        ),
        TRUE
      );
    END IF;
  END LOOP;

  v_target_type := COALESCE(p_new_type, v_tx.type);
  v_target_amount := COALESCE(p_new_amount_minor, v_tx.amount_minor);

  IF v_active_count > 0 THEN
    IF v_tx.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Tax components require an active income or expense transaction'
        USING ERRCODE = 'P0001';
    END IF;
    IF v_target_type NOT IN ('income', 'expense') THEN
      RAISE EXCEPTION 'Tax components are only supported for income and expense transactions'
        USING ERRCODE = 'P0001';
    END IF;
    IF v_active_sum > v_target_amount THEN
      RAISE EXCEPTION 'Combined tax amount exceeds transaction total'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- Phase 1: Staged slot release & sum reduction.
  -- Soft-delete every existing active tax row not retained active OR whose unique
  -- slot (tax_type / custom_name_key) changes, preventing partial unique index
  -- collisions on 2-way, custom-name, and N-way cycle swaps. Lower retained
  -- same-slot rows whose amount shrinks before Phase 2 parent updates.
  FOR v_existing IN
    SELECT tt.id, tt.tax_type, tt.custom_name_key, tt.amount_minor
    FROM public.transaction_taxes tt
    WHERE tt.user_id = v_uid
      AND tt.transaction_id = p_transaction_id
      AND tt.deleted_at IS NULL
  LOOP
    IF NOT (v_active_slots ? v_existing.id) THEN
      UPDATE public.transaction_taxes
      SET deleted_at = v_now,
          updated_at = v_now
      WHERE user_id = v_uid
        AND id = v_existing.id;
    ELSE
      v_slot := v_active_slots -> v_existing.id;
      v_slot_changed := (v_slot ->> 'tax_type') <> v_existing.tax_type
        OR (v_slot ->> 'custom_name_key') IS DISTINCT FROM v_existing.custom_name_key;

      IF v_slot_changed THEN
        UPDATE public.transaction_taxes
        SET deleted_at = v_now,
            updated_at = v_now
        WHERE user_id = v_uid
          AND id = v_existing.id;
      ELSIF (v_slot ->> 'amount_minor')::BIGINT < v_existing.amount_minor THEN
        UPDATE public.transaction_taxes
        SET amount_minor = (v_slot ->> 'amount_minor')::BIGINT,
            updated_at = v_now
        WHERE user_id = v_uid
          AND id = v_existing.id;
      END IF;
    END IF;
  END LOOP;

  -- Phase 2: Apply optional parent transaction amount/type update
  IF p_new_amount_minor IS NOT NULL OR p_new_type IS NOT NULL THEN
    UPDATE public.transactions
    SET amount_minor = v_target_amount,
        type = v_target_type,
        updated_at = v_now
    WHERE user_id = v_uid
      AND id = p_transaction_id;
  END IF;

  -- Phase 3: Upsert exact desired rows (preserving IDs and existing created_at)
  FOR v_elem IN
    SELECT value FROM jsonb_array_elements(p_components)
  LOOP
    v_id := v_elem ->> 'id';
    v_tax_type := v_elem ->> 'tax_type';
    v_custom_name := CASE WHEN jsonb_typeof(v_elem -> 'custom_name') = 'string' THEN v_elem ->> 'custom_name' ELSE NULL END;
    v_custom_name_key := CASE WHEN jsonb_typeof(v_elem -> 'custom_name_key') = 'string' THEN v_elem ->> 'custom_name_key' ELSE NULL END;
    v_amount_minor := (v_elem ->> 'amount_minor')::BIGINT;
    v_sort_order := CASE
      WHEN v_elem ? 'sort_order' AND jsonb_typeof(v_elem -> 'sort_order') = 'number'
        THEN (v_elem ->> 'sort_order')::INTEGER
      ELSE 0
    END;
    v_deleted_at := CASE
      WHEN v_elem ? 'deleted_at' AND jsonb_typeof(v_elem -> 'deleted_at') = 'string'
        THEN (v_elem ->> 'deleted_at')::TIMESTAMPTZ
      ELSE NULL
    END;
    v_created_at := CASE
      WHEN v_elem ? 'created_at' AND jsonb_typeof(v_elem -> 'created_at') = 'string'
        THEN (v_elem ->> 'created_at')::TIMESTAMPTZ
      ELSE v_now
    END;
    v_updated_at := CASE
      WHEN v_elem ? 'updated_at' AND jsonb_typeof(v_elem -> 'updated_at') = 'string'
        THEN (v_elem ->> 'updated_at')::TIMESTAMPTZ
      ELSE v_now
    END;

    INSERT INTO public.transaction_taxes (
      user_id, id, transaction_id, tax_type, custom_name, custom_name_key,
      amount_minor, sort_order, deleted_at, created_at, updated_at
    ) VALUES (
      v_uid, v_id, p_transaction_id, v_tax_type, v_custom_name, v_custom_name_key,
      v_amount_minor, v_sort_order, v_deleted_at, v_created_at, v_updated_at
    )
    ON CONFLICT (user_id, id) DO UPDATE SET
      tax_type = EXCLUDED.tax_type,
      custom_name = EXCLUDED.custom_name,
      custom_name_key = EXCLUDED.custom_name_key,
      amount_minor = EXCLUDED.amount_minor,
      sort_order = EXCLUDED.sort_order,
      deleted_at = EXCLUDED.deleted_at,
      updated_at = EXCLUDED.updated_at;
  END LOOP;

  RETURN QUERY
  SELECT tt.*
  FROM public.transaction_taxes tt
  WHERE tt.user_id = v_uid
    AND tt.transaction_id = p_transaction_id
  ORDER BY (tt.deleted_at IS NOT NULL) ASC, tt.sort_order ASC, tt.created_at ASC, tt.id ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.replace_transaction_taxes(TEXT, JSONB, BIGINT, TEXT, TEXT[])
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.replace_transaction_taxes(TEXT, JSONB, BIGINT, TEXT, TEXT[])
  TO authenticated;

-- ------------------------------------------------------------------------------
-- 6. Row Level Security & explicit privileges (authenticated owner-only access)
-- ------------------------------------------------------------------------------
ALTER TABLE public.transaction_taxes ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.transaction_taxes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.transaction_taxes TO authenticated;

DROP POLICY IF EXISTS transaction_taxes_select_own ON public.transaction_taxes;
CREATE POLICY transaction_taxes_select_own ON public.transaction_taxes
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS transaction_taxes_insert_own ON public.transaction_taxes;
CREATE POLICY transaction_taxes_insert_own ON public.transaction_taxes
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS transaction_taxes_update_own ON public.transaction_taxes;
CREATE POLICY transaction_taxes_update_own ON public.transaction_taxes
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS transaction_taxes_delete_own ON public.transaction_taxes;
CREATE POLICY transaction_taxes_delete_own ON public.transaction_taxes
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- ------------------------------------------------------------------------------
-- 7. Update delete_own_account() to delete transaction_taxes before transactions
--    (preserves all existing migration 009 deletion behavior & permissions)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_own_account()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  UPDATE public.analytics_events
  SET user_id = NULL
  WHERE user_id = v_uid;

  DELETE FROM public.transaction_taxes WHERE user_id = v_uid;
  DELETE FROM public.savings_pot_operations WHERE user_id = v_uid;
  DELETE FROM public.savings_pots WHERE user_id = v_uid;
  DELETE FROM public.transaction_tags WHERE user_id = v_uid;
  DELETE FROM public.budgets WHERE user_id = v_uid;
  DELETE FROM public.transfers WHERE user_id = v_uid;
  DELETE FROM public.transactions WHERE user_id = v_uid;
  DELETE FROM public.accounts WHERE user_id = v_uid;

  DELETE FROM auth.users
  WHERE id = v_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_own_account() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_own_account() TO authenticated;
