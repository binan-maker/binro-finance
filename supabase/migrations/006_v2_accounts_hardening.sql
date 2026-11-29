-- ==============================================================================
-- BinRo Finance — Supabase Migration 006: V2 Stage 1.2 Accounts Hardening
-- ==============================================================================
-- Idempotent hardening migration for environments that already applied 004 & 005:
--   1. Demotes any credit_card account accidentally marked is_default = TRUE
--      and ensures each affected currency retains a non-card default if possible.
--   2. Enforces chk_accounts_no_credit_card_default on public.accounts.
--   3. Updates delete_own_account() to delete child financial rows in strict
--      FK order (transactions before accounts) prior to DELETE FROM auth.users.
-- ==============================================================================

-- 1. Repair any credit card marked is_default = TRUE
DO $$
DECLARE
  rec RECORD;
  v_replacement_id TEXT;
BEGIN
  FOR rec IN
    SELECT user_id, id, UPPER(currency_code) AS cur
    FROM public.accounts
    WHERE type = 'credit_card'
      AND is_default = TRUE
      AND deleted_at IS NULL
  LOOP
    UPDATE public.accounts
    SET is_default = FALSE,
        updated_at = NOW()
    WHERE user_id = rec.user_id
      AND id = rec.id;

    SELECT id INTO v_replacement_id
    FROM public.accounts
    WHERE user_id = rec.user_id
      AND UPPER(currency_code) = rec.cur
      AND type <> 'credit_card'
      AND is_archived = FALSE
      AND deleted_at IS NULL
    ORDER BY is_savings_account ASC, sort_order ASC, created_at ASC
    LIMIT 1;

    IF v_replacement_id IS NOT NULL THEN
      UPDATE public.accounts
      SET is_default = TRUE,
          updated_at = NOW()
      WHERE user_id = rec.user_id
        AND id = v_replacement_id;
    END IF;
  END LOOP;
END;
$$;

-- 2. Enforce credit card cannot be default at database level
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_accounts_no_credit_card_default'
      AND conrelid = 'public.accounts'::regclass
  ) THEN
    ALTER TABLE public.accounts
      ADD CONSTRAINT chk_accounts_no_credit_card_default
      CHECK (NOT (type = 'credit_card' AND is_default));
  END IF;
END;
$$;

-- 3. Ensure delete_own_account() cleans up transactions before accounts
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
  DELETE FROM public.transactions WHERE user_id = v_uid;
  DELETE FROM public.accounts WHERE user_id = v_uid;

  DELETE FROM auth.users
  WHERE id = v_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_own_account() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_own_account() TO authenticated;
