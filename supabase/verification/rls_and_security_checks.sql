-- ==============================================================================
-- BinRo Finance — Security & RLS Verification Queries
-- ==============================================================================
-- Run inside Supabase SQL Editor (after applying migrations 001..010) to verify
-- RLS enablement, storage bucket privacy, entitlement read-only locks, accounts
-- constraints/RLS, transfers integrity/RLS, savings pots & pot-spend integrity/RLS,
-- and analytics isolation.
-- ==============================================================================

-- 1. Confirm RLS is enabled on every public table
SELECT
  schemaname,
  tablename,
  rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;

-- 2. Confirm every user-owned policy references auth.uid()
SELECT
  tablename,
  policyname,
  cmd,
  roles,
  qual,
  with_check
FROM pg_policies
WHERE schemaname IN ('public', 'storage')
ORDER BY schemaname, tablename, policyname;

-- 3. Confirm storage bucket `binro-media` is private (`public = false`)
SELECT id, name, public, file_size_limit, allowed_mime_types
FROM storage.buckets
WHERE id = 'binro-media';

-- 4. Confirm `anon` and `authenticated` have ZERO read/write privileges on `internal_analytics`
SELECT
  nspname AS schema_name,
  has_schema_privilege('anon', nspname, 'USAGE') AS anon_usage,
  has_schema_privilege('authenticated', nspname, 'USAGE') AS auth_usage
FROM pg_namespace
WHERE nspname = 'internal_analytics';

-- 5. Confirm `authenticated` only has SELECT on `user_entitlements` (no INSERT/UPDATE/DELETE)
SELECT
  privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND table_name = 'user_entitlements'
  AND grantee IN ('anon', 'authenticated')
ORDER BY grantee, privilege_type;

-- 6. Confirm `analytics_events` rejects private finance keys
-- Expected: fails check constraint `chk_analytics_no_private_finance_keys` if tested with {"amount": 500}.
SELECT
  conname,
  pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.analytics_events'::regclass;

-- 7. Confirm `public.accounts` constraints, partial unique indexes, and same-user FK on `transactions`
SELECT
  conname,
  pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid IN ('public.accounts'::regclass, 'public.transactions'::regclass)
  AND (
    conname LIKE 'chk_accounts_%'
    OR conname = 'fk_transactions_account_same_user'
  )
ORDER BY conname;

-- 8. Confirm `public.transfers` constraints, same-user composite FKs, triggers, and owner-only RLS policies
SELECT
  conname,
  pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.transfers'::regclass
  AND (
    conname LIKE 'chk_transfers_%'
    OR conname IN ('fk_transfers_from_account_same_user', 'fk_transfers_to_account_same_user')
  )
ORDER BY conname;

SELECT
  tgname,
  tgenabled
FROM pg_trigger
WHERE tgrelid = 'public.transfers'::regclass
  AND NOT tgisinternal
ORDER BY tgname;

-- 9. Confirm `public.savings_pots` and `public.savings_pot_operations` constraints, composite FKs, and triggers
SELECT
  conrelid::regclass AS table_name,
  conname,
  pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid IN ('public.savings_pots'::regclass, 'public.savings_pot_operations'::regclass)
  AND (
    contype IN ('p', 'f', 'c')
    OR conname = 'fk_pot_ops_tx_same_user'
  )
ORDER BY conrelid::regclass::text, conname;

SELECT
  tgrelid::regclass AS table_name,
  tgname,
  tgenabled
FROM pg_trigger
WHERE tgrelid IN (
  'public.savings_pots'::regclass,
  'public.savings_pot_operations'::regclass,
  'public.transactions'::regclass
)
  AND (NOT tgisinternal OR tgname = 'trg_transactions_pot_spend_guard')
ORDER BY tgrelid::regclass::text, tgname;

-- 10. Confirm Stage 5 partial unique active transaction index and transaction pot-spend guard trigger
SELECT
  indexname,
  indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename = 'savings_pot_operations'
  AND indexname IN (
    'idx_savings_pot_ops_user_unique_active_tx',
    'idx_savings_pot_ops_user_tx',
    'idx_savings_pot_ops_user_source_pot_account'
  )
ORDER BY indexname;

-- 11. Confirm SECURITY DEFINER functions set explicit search_path and lock down delete_own_account()
SELECT
  p.proname AS function_name,
  p.prosecdef AS is_security_definer,
  p.proconfig AS function_config,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_execute,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_can_execute
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'delete_own_account',
    'binro_validate_transfer_row',
    'binro_validate_savings_pot_row',
    'binro_validate_savings_pot_operation_row',
    'binro_validate_transaction_pot_spend_guard'
  )
ORDER BY p.proname;

-- 12. Confirm public table grant matrix for anon and authenticated roles
SELECT
  table_name,
  grantee,
  string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privileges
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND grantee IN ('anon', 'authenticated')
GROUP BY table_name, grantee
ORDER BY table_name, grantee;

-- 13. Confirm schema artifacts from migrations 001..010 are present (works even when applied via SQL Editor without CLI history)
SELECT
  to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS has_cli_migration_history_table,
  to_regclass('public.transactions') IS NOT NULL AS m001_initial_schema,
  EXISTS (
    SELECT 1 FROM storage.buckets WHERE id = 'binro-media'
  ) AS m002_rls_and_storage,
  to_regclass('public.analytics_events') IS NOT NULL AS m003_analytics_entitlements,
  EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'delete_own_account'
  ) AS m004_account_deletion,
  to_regclass('public.accounts') IS NOT NULL AS m005_v2_accounts,
  EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_accounts_no_credit_card_default'
      AND conrelid = to_regclass('public.accounts')
  ) AS m006_v2_accounts_hardening,
  NOT EXISTS (
    SELECT 1 FROM public.transactions WHERE account_id IS NULL
  ) AS m007_all_transactions_have_account_id,
  to_regclass('public.transfers') IS NOT NULL AS m008_v2_transfers,
  to_regclass('public.savings_pots') IS NOT NULL AS m009_v2_savings_pots,
  EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'savings_pot_operations' AND column_name = 'transaction_id'
  ) AS m010_v2_pot_spending;

