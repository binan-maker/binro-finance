-- ==============================================================================
-- BinRo Finance — Supabase Migration 008: V2 Stage 3 Transfers & Card Repayments
-- ==============================================================================
-- Adds user-owned `public.transfers` table with:
--   - Same-user composite foreign keys to `public.accounts` (ON DELETE RESTRICT)
--   - Row-level validation trigger enforcing same-currency, active non-deleted
--     accounts, non-credit-card source, and kind-specific destination rules
--   - Authenticated owner-only RLS policies
--   - Updated `delete_own_account()` RPC deleting `transfers` before `accounts`
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. public.transfers
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.transfers (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('transfer', 'credit_card_repayment')),
  from_account_id TEXT NOT NULL,
  to_account_id TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency_code TEXT NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  transfer_date TEXT NOT NULL CHECK (transfer_date ~ '^\d{4}-\d{2}-\d{2}$'),
  note TEXT,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id),
  CONSTRAINT chk_transfers_distinct_accounts
    CHECK (from_account_id <> to_account_id),
  CONSTRAINT fk_transfers_from_account_same_user
    FOREIGN KEY (user_id, from_account_id)
    REFERENCES public.accounts(user_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_transfers_to_account_same_user
    FOREIGN KEY (user_id, to_account_id)
    REFERENCES public.accounts(user_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_transfers_user_cursor
  ON public.transfers (user_id, server_updated_at, id);

CREATE INDEX IF NOT EXISTS idx_transfers_user_date
  ON public.transfers (user_id, transfer_date DESC, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_transfers_user_from_account
  ON public.transfers (user_id, from_account_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_transfers_user_to_account
  ON public.transfers (user_id, to_account_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_transfers_user_updated_deleted
  ON public.transfers (user_id, updated_at, deleted_at);

DROP TRIGGER IF EXISTS trg_transfers_timestamps ON public.transfers;
CREATE TRIGGER trg_transfers_timestamps
  BEFORE INSERT OR UPDATE ON public.transfers
  FOR EACH ROW EXECUTE FUNCTION public.binro_handle_timestamps();

-- ------------------------------------------------------------------------------
-- 2. Account-type & currency integrity trigger for active transfers
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.binro_validate_transfer_row()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_from RECORD;
  v_to RECORD;
  v_currency TEXT := UPPER(TRIM(NEW.currency_code));
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT type, currency_code, deleted_at
  INTO v_from
  FROM public.accounts
  WHERE user_id = NEW.user_id AND id = NEW.from_account_id
  LIMIT 1;

  IF NOT FOUND OR v_from.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Transfer source account does not exist or is deleted';
  END IF;

  IF v_from.type = 'credit_card' THEN
    RAISE EXCEPTION 'Transfer source account cannot be a credit card';
  END IF;

  IF UPPER(TRIM(v_from.currency_code)) <> v_currency THEN
    RAISE EXCEPTION 'Transfer currency must match source account currency';
  END IF;

  SELECT type, currency_code, deleted_at
  INTO v_to
  FROM public.accounts
  WHERE user_id = NEW.user_id AND id = NEW.to_account_id
  LIMIT 1;

  IF NOT FOUND OR v_to.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Transfer destination account does not exist or is deleted';
  END IF;

  IF UPPER(TRIM(v_to.currency_code)) <> v_currency THEN
    RAISE EXCEPTION 'Transfer accounts must share the same currency';
  END IF;

  IF NEW.kind = 'transfer' AND v_to.type = 'credit_card' THEN
    RAISE EXCEPTION 'Regular transfers cannot target a credit card account';
  END IF;

  IF NEW.kind = 'credit_card_repayment' AND v_to.type <> 'credit_card' THEN
    RAISE EXCEPTION 'Credit card repayments must target a credit card account';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_transfers_validate ON public.transfers;
CREATE TRIGGER trg_transfers_validate
  BEFORE INSERT OR UPDATE ON public.transfers
  FOR EACH ROW EXECUTE FUNCTION public.binro_validate_transfer_row();

-- ------------------------------------------------------------------------------
-- 3. RLS on public.transfers (authenticated owner-only access)
-- ------------------------------------------------------------------------------
ALTER TABLE public.transfers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS transfers_select_own ON public.transfers;
CREATE POLICY transfers_select_own ON public.transfers
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS transfers_insert_own ON public.transfers;
CREATE POLICY transfers_insert_own ON public.transfers
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS transfers_update_own ON public.transfers;
CREATE POLICY transfers_update_own ON public.transfers
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS transfers_delete_own ON public.transfers;
CREATE POLICY transfers_delete_own ON public.transfers
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- ------------------------------------------------------------------------------
-- 4. Update delete_own_account() to delete transfers before accounts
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
