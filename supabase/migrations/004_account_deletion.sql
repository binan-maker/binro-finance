-- ==============================================================================
-- BinRo Finance — Supabase Migration 004: Self-Service Account Deletion RPC
-- ==============================================================================
-- Allows an authenticated user to permanently delete their own Supabase account
-- and all cascaded user-owned cloud records (profiles, user_settings, categories,
-- payment_methods, tags, transactions, transaction_tags, budgets, user_entitlements).
--
-- Storage objects in private bucket `binro-media` should be removed via Storage API
-- by the client immediately before invoking `delete_own_account()`.
-- ==============================================================================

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

  -- Disassociate non-PII analytics rows before deleting auth user
  UPDATE public.analytics_events
  SET user_id = NULL
  WHERE user_id = v_uid;

  -- Delete dependent rows in strict child-before-parent order so non-deferrable FKs
  -- (such as transactions -> accounts ON DELETE RESTRICT) never fail regardless of trigger OID order.
  DELETE FROM public.transaction_tags WHERE user_id = v_uid;
  DELETE FROM public.budgets WHERE user_id = v_uid;
  DELETE FROM public.transactions WHERE user_id = v_uid;
  IF to_regclass('public.accounts') IS NOT NULL THEN
    EXECUTE 'DELETE FROM public.accounts WHERE user_id = $1' USING v_uid;
  END IF;

  -- Deleting the auth.users row cascades remaining user-owned tables and removes credentials
  DELETE FROM auth.users
  WHERE id = v_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_own_account() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_own_account() TO authenticated;
