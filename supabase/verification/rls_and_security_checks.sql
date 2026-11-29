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
