-- ==============================================================================
-- BinRo Finance — Supabase Migration 009: V2 Stage 4 Virtual Savings Pots
-- ==============================================================================
-- Adds user-owned `public.savings_pots` and `public.savings_pot_operations` with:
--   - Composite `(user_id, id)` primary keys
--   - Same-user composite foreign keys to `public.accounts` and `public.savings_pots`
--     (ON DELETE RESTRICT)
--   - Validation triggers enforcing non-credit-card backing accounts, matching
--     currencies, active non-deleted references, and immutable pot currency
--     once operations exist
--   - Authenticated owner-only RLS policies (`SELECT`, `INSERT`, `UPDATE`, `DELETE`)
--   - Updated `delete_own_account()` RPC deleting pot operations and pots cleanly
--     before accounts
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. public.savings_pots
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.savings_pots (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  description TEXT,
  icon TEXT NOT NULL DEFAULT 'wallet',
  color TEXT NOT NULL DEFAULT '#10B981',
  currency_code TEXT NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  target_amount_minor BIGINT CHECK (target_amount_minor IS NULL OR target_amount_minor > 0),
  target_date TEXT CHECK (target_date IS NULL OR target_date ~ '^\d{4}-\d{2}-\d{2}$'),
  linked_account_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id),
  CONSTRAINT fk_savings_pots_linked_account_same_user
    FOREIGN KEY (user_id, linked_account_id)
    REFERENCES public.accounts(user_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_savings_pots_user_cursor
  ON public.savings_pots (user_id, server_updated_at, id);

CREATE INDEX IF NOT EXISTS idx_savings_pots_user_active_order
  ON public.savings_pots (user_id, is_archived, sort_order, created_at)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_savings_pots_user_linked_account
  ON public.savings_pots (user_id, linked_account_id)
  WHERE deleted_at IS NULL AND linked_account_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_savings_pots_user_updated_deleted
  ON public.savings_pots (user_id, updated_at, deleted_at);

DROP TRIGGER IF EXISTS trg_savings_pots_timestamps ON public.savings_pots;
CREATE TRIGGER trg_savings_pots_timestamps
  BEFORE INSERT OR UPDATE ON public.savings_pots
  FOR EACH ROW EXECUTE FUNCTION public.binro_handle_timestamps();

CREATE OR REPLACE FUNCTION public.binro_validate_savings_pot_row()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_acc RECORD;
  v_currency TEXT := UPPER(TRIM(NEW.currency_code));
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND UPPER(TRIM(OLD.currency_code)) <> v_currency THEN
    IF EXISTS (
      SELECT 1 FROM public.savings_pot_operations op
      WHERE op.user_id = NEW.user_id
        AND (op.source_pot_id = NEW.id OR op.destination_pot_id = NEW.id)
    ) THEN
      RAISE EXCEPTION 'Savings pot currency cannot be changed after operations exist';
    END IF;
  END IF;

  IF NEW.linked_account_id IS NOT NULL THEN
    SELECT type, currency_code, deleted_at
    INTO v_acc
    FROM public.accounts
    WHERE user_id = NEW.user_id AND id = NEW.linked_account_id
    LIMIT 1;

    IF NOT FOUND OR v_acc.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Linked account does not exist or is deleted';
    END IF;

    IF v_acc.type = 'credit_card' THEN
      RAISE EXCEPTION 'Credit card accounts cannot back savings pots';
    END IF;

    IF UPPER(TRIM(v_acc.currency_code)) <> v_currency THEN
      RAISE EXCEPTION 'Linked account currency must match savings pot currency';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_savings_pots_validate ON public.savings_pots;
CREATE TRIGGER trg_savings_pots_validate
  BEFORE INSERT OR UPDATE ON public.savings_pots
  FOR EACH ROW EXECUTE FUNCTION public.binro_validate_savings_pot_row();

ALTER TABLE public.savings_pots ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS savings_pots_select_own ON public.savings_pots;
CREATE POLICY savings_pots_select_own ON public.savings_pots
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS savings_pots_insert_own ON public.savings_pots;
CREATE POLICY savings_pots_insert_own ON public.savings_pots
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS savings_pots_update_own ON public.savings_pots;
CREATE POLICY savings_pots_update_own ON public.savings_pots
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS savings_pots_delete_own ON public.savings_pots;
CREATE POLICY savings_pots_delete_own ON public.savings_pots
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- ------------------------------------------------------------------------------
-- 2. public.savings_pot_operations
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.savings_pot_operations (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('allocation', 'release', 'pot_transfer')),
  source_pot_id TEXT,
  destination_pot_id TEXT,
  source_account_id TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency_code TEXT NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  operation_date TEXT NOT NULL CHECK (operation_date ~ '^\d{4}-\d{2}-\d{2}$'),
  note TEXT,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id),
  CONSTRAINT chk_pot_ops_shape
    CHECK (
      (operation_type = 'allocation' AND source_pot_id IS NULL AND destination_pot_id IS NOT NULL)
      OR (operation_type = 'release' AND source_pot_id IS NOT NULL AND destination_pot_id IS NULL)
      OR (operation_type = 'pot_transfer' AND source_pot_id IS NOT NULL AND destination_pot_id IS NOT NULL AND source_pot_id <> destination_pot_id)
    ),
  CONSTRAINT fk_pot_ops_source_pot_same_user
    FOREIGN KEY (user_id, source_pot_id)
    REFERENCES public.savings_pots(user_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_pot_ops_dest_pot_same_user
    FOREIGN KEY (user_id, destination_pot_id)
    REFERENCES public.savings_pots(user_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_pot_ops_account_same_user
    FOREIGN KEY (user_id, source_account_id)
    REFERENCES public.accounts(user_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_user_cursor
  ON public.savings_pot_operations (user_id, server_updated_at, id);

CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_user_date
  ON public.savings_pot_operations (user_id, operation_date DESC, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_user_source_pot
  ON public.savings_pot_operations (user_id, source_pot_id)
  WHERE deleted_at IS NULL AND source_pot_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_user_dest_pot
  ON public.savings_pot_operations (user_id, destination_pot_id)
  WHERE deleted_at IS NULL AND destination_pot_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_user_account
  ON public.savings_pot_operations (user_id, source_account_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_user_updated_deleted
  ON public.savings_pot_operations (user_id, updated_at, deleted_at);

DROP TRIGGER IF EXISTS trg_savings_pot_ops_timestamps ON public.savings_pot_operations;
CREATE TRIGGER trg_savings_pot_ops_timestamps
  BEFORE INSERT OR UPDATE ON public.savings_pot_operations
  FOR EACH ROW EXECUTE FUNCTION public.binro_handle_timestamps();

CREATE OR REPLACE FUNCTION public.binro_validate_savings_pot_operation_row()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_acc RECORD;
  v_src_pot RECORD;
  v_dst_pot RECORD;
  v_currency TEXT := UPPER(TRIM(NEW.currency_code));
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT type, currency_code, deleted_at
  INTO v_acc
  FROM public.accounts
  WHERE user_id = NEW.user_id AND id = NEW.source_account_id
  LIMIT 1;

  IF NOT FOUND OR v_acc.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Backing account does not exist or is deleted';
  END IF;

  IF v_acc.type = 'credit_card' THEN
    RAISE EXCEPTION 'Credit card accounts cannot back savings pot operations';
  END IF;

  IF UPPER(TRIM(v_acc.currency_code)) <> v_currency THEN
    RAISE EXCEPTION 'Pot operation currency must match backing account currency';
  END IF;

  IF NEW.source_pot_id IS NOT NULL THEN
    SELECT currency_code, deleted_at
    INTO v_src_pot
    FROM public.savings_pots
    WHERE user_id = NEW.user_id AND id = NEW.source_pot_id
    LIMIT 1;

    IF NOT FOUND OR v_src_pot.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Source savings pot does not exist or is deleted';
    END IF;

    IF UPPER(TRIM(v_src_pot.currency_code)) <> v_currency THEN
      RAISE EXCEPTION 'Pot operation currency must match source savings pot currency';
    END IF;
  END IF;

  IF NEW.destination_pot_id IS NOT NULL THEN
    SELECT currency_code, deleted_at
    INTO v_dst_pot
    FROM public.savings_pots
    WHERE user_id = NEW.user_id AND id = NEW.destination_pot_id
    LIMIT 1;

    IF NOT FOUND OR v_dst_pot.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Destination savings pot does not exist or is deleted';
    END IF;

    IF UPPER(TRIM(v_dst_pot.currency_code)) <> v_currency THEN
      RAISE EXCEPTION 'Pot operation currency must match destination savings pot currency';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_savings_pot_ops_validate ON public.savings_pot_operations;
CREATE TRIGGER trg_savings_pot_ops_validate
  BEFORE INSERT OR UPDATE ON public.savings_pot_operations
  FOR EACH ROW EXECUTE FUNCTION public.binro_validate_savings_pot_operation_row();

ALTER TABLE public.savings_pot_operations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS savings_pot_ops_select_own ON public.savings_pot_operations;
CREATE POLICY savings_pot_ops_select_own ON public.savings_pot_operations
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS savings_pot_ops_insert_own ON public.savings_pot_operations;
CREATE POLICY savings_pot_ops_insert_own ON public.savings_pot_operations
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS savings_pot_ops_update_own ON public.savings_pot_operations;
CREATE POLICY savings_pot_ops_update_own ON public.savings_pot_operations
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS savings_pot_ops_delete_own ON public.savings_pot_operations;
CREATE POLICY savings_pot_ops_delete_own ON public.savings_pot_operations
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- ------------------------------------------------------------------------------
-- 3. Update delete_own_account() to remove savings pot operations and pots first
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
