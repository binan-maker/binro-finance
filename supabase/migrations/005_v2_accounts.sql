-- ==============================================================================
-- BinRo Finance — Supabase Migration 005: V2 Stage 1 Accounts Foundation
-- ==============================================================================
-- Adds user-owned `public.accounts` table with strict asset vs credit-card
-- constraints, authenticated-only RLS policies, and `transactions.account_id`
-- with same-user foreign-key isolation.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. public.accounts
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.accounts (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (
    char_length(trim(name)) > 0 AND char_length(trim(name)) <= 40
  ),
  type TEXT NOT NULL CHECK (type IN ('cash', 'bank', 'wallet', 'credit_card')),
  is_savings_account BOOLEAN NOT NULL DEFAULT FALSE,
  currency_code TEXT NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  opening_balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (opening_balance_minor >= 0),
  opening_debt_minor BIGINT NOT NULL DEFAULT 0 CHECK (opening_debt_minor >= 0),
  credit_limit_minor BIGINT CHECK (credit_limit_minor IS NULL OR credit_limit_minor > 0),
  icon TEXT NOT NULL DEFAULT 'wallet',
  color TEXT NOT NULL DEFAULT '#10B981',
  include_in_net_worth BOOLEAN NOT NULL DEFAULT TRUE,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id),
  CONSTRAINT chk_accounts_no_savings_credit_card
    CHECK (NOT (type = 'credit_card' AND is_savings_account)),
  CONSTRAINT chk_accounts_credit_card_no_asset_opening
    CHECK (NOT (type = 'credit_card' AND opening_balance_minor <> 0)),
  CONSTRAINT chk_accounts_asset_no_debt
    CHECK (NOT (type <> 'credit_card' AND opening_debt_minor <> 0)),
  CONSTRAINT chk_accounts_asset_no_credit_limit
    CHECK (NOT (type <> 'credit_card' AND credit_limit_minor IS NOT NULL)),
  CONSTRAINT chk_accounts_default_not_archived
    CHECK (NOT (is_default AND is_archived)),
  CONSTRAINT chk_accounts_no_credit_card_default
    CHECK (NOT (type = 'credit_card' AND is_default))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_user_unique_name_currency
  ON public.accounts (user_id, LOWER(name), UPPER(currency_code))
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_user_unique_default_currency
  ON public.accounts (user_id, UPPER(currency_code))
  WHERE is_default AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_accounts_user_cursor
  ON public.accounts (user_id, server_updated_at, id);

CREATE INDEX IF NOT EXISTS idx_accounts_user_updated_deleted
  ON public.accounts (user_id, updated_at, deleted_at);

DROP TRIGGER IF EXISTS trg_accounts_timestamps ON public.accounts;
CREATE TRIGGER trg_accounts_timestamps
  BEFORE INSERT OR UPDATE ON public.accounts
  FOR EACH ROW EXECUTE FUNCTION public.binro_handle_timestamps();

-- ------------------------------------------------------------------------------
-- 2. RLS on public.accounts (authenticated owner-only access)
-- ------------------------------------------------------------------------------
ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS accounts_select_own ON public.accounts;
CREATE POLICY accounts_select_own ON public.accounts
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS accounts_insert_own ON public.accounts;
CREATE POLICY accounts_insert_own ON public.accounts
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS accounts_update_own ON public.accounts;
CREATE POLICY accounts_update_own ON public.accounts
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS accounts_delete_own ON public.accounts;
CREATE POLICY accounts_delete_own ON public.accounts
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- ------------------------------------------------------------------------------
-- 3. transactions.account_id with same-user FK isolation
-- ------------------------------------------------------------------------------
ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS account_id TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_transactions_account_same_user'
      AND conrelid = 'public.transactions'::regclass
  ) THEN
    ALTER TABLE public.transactions
      ADD CONSTRAINT fk_transactions_account_same_user
      FOREIGN KEY (user_id, account_id)
      REFERENCES public.accounts(user_id, id)
      ON DELETE RESTRICT;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_transactions_user_account
  ON public.transactions (user_id, account_id)
  WHERE deleted_at IS NULL;
