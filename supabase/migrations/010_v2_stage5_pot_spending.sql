-- ==============================================================================
-- BinRo Finance — Supabase Migration 010: V2 Stage 5 Pot-Funded Expenses
-- ==============================================================================
-- Extends `public.savings_pot_operations` for Stage 5 expense-spending:
--   - Adds nullable `transaction_id TEXT` column
--   - Extends `operation_type` CHECK to include `'expense_spend'`
--   - Extends `chk_pot_ops_shape` to enforce `expense_spend` shape invariants
--   - Adds same-user composite foreign key `fk_pot_ops_tx_same_user` referencing
--     `public.transactions(user_id, id) ON DELETE RESTRICT`
--   - Adds partial unique index enforcing at most one active `expense_spend`
--     operation per `(user_id, transaction_id)`
--   - Updates `binro_validate_savings_pot_operation_row()` trigger function to
--     validate `expense_spend` rows against active non-credit-card expense
--     transactions with matching amount, account, and currency
--   - Adds `trg_transactions_pot_spend_guard` preventing live conflicting edits
--     on transactions with an active `expense_spend` operation
--
-- Note on account deletion (`delete_own_account()`):
--   Migration 009 already deletes `public.savings_pot_operations` BEFORE
--   `public.transactions`, so `fk_pot_ops_tx_same_user` (ON DELETE RESTRICT)
--   continues to permit full user deletion cleanly.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Add transaction_id and update constraints on public.savings_pot_operations
-- ------------------------------------------------------------------------------
ALTER TABLE public.savings_pot_operations
  ADD COLUMN IF NOT EXISTS transaction_id TEXT;

ALTER TABLE public.savings_pot_operations
  DROP CONSTRAINT IF EXISTS savings_pot_operations_operation_type_check;

ALTER TABLE public.savings_pot_operations
  ADD CONSTRAINT savings_pot_operations_operation_type_check
    CHECK (operation_type IN ('allocation', 'release', 'pot_transfer', 'expense_spend'));

ALTER TABLE public.savings_pot_operations
  DROP CONSTRAINT IF EXISTS chk_pot_ops_shape;

ALTER TABLE public.savings_pot_operations
  ADD CONSTRAINT chk_pot_ops_shape
    CHECK (
      (operation_type = 'allocation' AND source_pot_id IS NULL AND destination_pot_id IS NOT NULL AND transaction_id IS NULL)
      OR (operation_type = 'release' AND source_pot_id IS NOT NULL AND destination_pot_id IS NULL AND transaction_id IS NULL)
      OR (operation_type = 'pot_transfer' AND source_pot_id IS NOT NULL AND destination_pot_id IS NOT NULL AND source_pot_id <> destination_pot_id AND transaction_id IS NULL)
      OR (operation_type = 'expense_spend' AND source_pot_id IS NOT NULL AND destination_pot_id IS NULL AND transaction_id IS NOT NULL AND length(trim(transaction_id)) > 0)
    );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_pot_ops_tx_same_user'
      AND conrelid = 'public.savings_pot_operations'::regclass
  ) THEN
    ALTER TABLE public.savings_pot_operations
      ADD CONSTRAINT fk_pot_ops_tx_same_user
      FOREIGN KEY (user_id, transaction_id)
      REFERENCES public.transactions(user_id, id)
      ON DELETE RESTRICT;
  END IF;
END
$$;

-- ------------------------------------------------------------------------------
-- 2. Partial unique active transaction constraint + lookup indexes
-- ------------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS idx_savings_pot_ops_user_unique_active_tx
  ON public.savings_pot_operations (user_id, transaction_id)
  WHERE transaction_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_user_tx
  ON public.savings_pot_operations (user_id, transaction_id)
  WHERE transaction_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_savings_pot_ops_user_source_pot_account
  ON public.savings_pot_operations (user_id, source_pot_id, source_account_id)
  WHERE deleted_at IS NULL AND source_pot_id IS NOT NULL;

-- ------------------------------------------------------------------------------
-- 3. Update savings_pot_operations validation trigger for expense_spend
-- ------------------------------------------------------------------------------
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
  v_tx RECORD;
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

  IF NEW.operation_type = 'expense_spend' THEN
    SELECT type, account_id, amount_minor, currency_code, deleted_at
    INTO v_tx
    FROM public.transactions
    WHERE user_id = NEW.user_id AND id = NEW.transaction_id
    LIMIT 1;

    IF NOT FOUND OR v_tx.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Pot expense spend must reference an active transaction';
    END IF;

    IF v_tx.type <> 'expense' THEN
      RAISE EXCEPTION 'Only expense transactions can be funded by a savings pot';
    END IF;

    IF v_tx.account_id IS NULL OR v_tx.account_id <> NEW.source_account_id THEN
      RAISE EXCEPTION 'Pot expense spend backing account must match transaction account';
    END IF;

    IF v_tx.amount_minor <> NEW.amount_minor THEN
      RAISE EXCEPTION 'Pot expense spend amount must match transaction amount';
    END IF;

    IF UPPER(TRIM(v_tx.currency_code)) <> v_currency THEN
      RAISE EXCEPTION 'Pot expense spend currency must match transaction currency';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_savings_pot_ops_validate ON public.savings_pot_operations;
CREATE TRIGGER trg_savings_pot_ops_validate
  BEFORE INSERT OR UPDATE ON public.savings_pot_operations
  FOR EACH ROW EXECUTE FUNCTION public.binro_validate_savings_pot_operation_row();

-- ------------------------------------------------------------------------------
-- 4. Guard public.transactions updates that conflict with active pot spending
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.binro_validate_transaction_pot_spend_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_acc RECORD;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.savings_pot_operations op
    WHERE op.user_id = NEW.user_id
      AND op.transaction_id = NEW.id
      AND op.operation_type = 'expense_spend'
      AND op.deleted_at IS NULL
  ) THEN
    IF NEW.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot soft-delete transaction while active pot spend operation exists';
    END IF;

    IF NEW.type <> 'expense' THEN
      RAISE EXCEPTION 'Transactions linked to an active savings pot spend must remain expenses';
    END IF;

    IF UPPER(TRIM(NEW.currency_code)) <> UPPER(TRIM(OLD.currency_code)) THEN
      RAISE EXCEPTION 'Cannot change currency of a pot-funded expense directly';
    END IF;

    IF NEW.account_id IS NULL THEN
      RAISE EXCEPTION 'Pot-funded expense requires a non-credit-card account';
    END IF;

    SELECT type, deleted_at
    INTO v_acc
    FROM public.accounts
    WHERE user_id = NEW.user_id AND id = NEW.account_id
    LIMIT 1;

    IF NOT FOUND OR v_acc.deleted_at IS NOT NULL OR v_acc.type = 'credit_card' THEN
      RAISE EXCEPTION 'Pot-funded expense cannot use a credit card or deleted account';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_transactions_pot_spend_guard ON public.transactions;
CREATE TRIGGER trg_transactions_pot_spend_guard
  BEFORE UPDATE OF type, currency_code, account_id, deleted_at ON public.transactions
  FOR EACH ROW EXECUTE FUNCTION public.binro_validate_transaction_pot_spend_guard();
