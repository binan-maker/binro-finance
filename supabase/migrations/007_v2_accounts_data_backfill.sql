-- ==============================================================================
-- BinRo Finance — Supabase Migration 007: V2 Stage 1 Accounts Data Backfill
-- ==============================================================================
-- Safely migrates existing V1 hosted user data into the V2 Accounts schema
-- introduced in migrations 005 & 006:
--   1. Ensures every existing user and currency requiring one has an active
--      default non-credit-card account (without overwriting existing accounts).
--   2. Transfers each user's legacy `user_settings.opening_balance_minor` into
--      their default Cash account for `opening_balance_currency_code` exactly
--      once, proving the transfer before clearing `user_settings`. Raises an
--      exception on any ambiguous conflict rather than discarding balances.
--   3. Backfills `transactions.account_id` (both active and tombstoned rows)
--      matching transaction `currency_code`, with `user_settings.currency_code`
--      as documented fallback, preserving `created_at`, `updated_at`, and
--      `deleted_at` while letting `binro_handle_timestamps()` advance
--      `server_updated_at` for keyset sync convergence.
--   4. Strictly non-destructive (no DROP, TRUNCATE, or DELETE) and idempotent.
-- ==============================================================================

DO $$
DECLARE
  rec_user RECORD;
  rec_cur RECORD;

  v_has_settings BOOLEAN;
  v_primary_currency TEXT;
  v_opening_currency TEXT;
  v_legacy_opening_minor BIGINT;

  v_default_id TEXT;
  v_promote_id TEXT;
  v_candidate_id TEXT;
  v_id_suffix INTEGER;

  v_base_name TEXT;
  v_candidate_name TEXT;
  v_name_suffix INTEGER;

  v_target_cash_id TEXT;
  v_target_type TEXT;
  v_target_opening_minor BIGINT;
  v_verified_opening_minor BIGINT;
  v_conflicting_acc_id TEXT;
  v_conflicting_opening BIGINT;
  v_settings_cleared_count INTEGER;

  v_orphan_tx_count BIGINT;
  v_invalid_active_tx_count BIGINT;
  v_unmigrated_opening_count BIGINT;
BEGIN
  -- --------------------------------------------------------------------------
  -- Pre-flight guard: require V2 schema from migrations 005 & 006
  -- --------------------------------------------------------------------------
  IF to_regclass('public.accounts') IS NULL THEN
    RAISE EXCEPTION
      'Migration 007 requires public.accounts (apply 005_v2_accounts.sql and 006_v2_accounts_hardening.sql first).';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'transactions'
      AND column_name = 'account_id'
  ) THEN
    RAISE EXCEPTION
      'Migration 007 requires public.transactions.account_id (apply 005_v2_accounts.sql first).';
  END IF;

  -- --------------------------------------------------------------------------
  -- Process each user deterministically
  -- --------------------------------------------------------------------------
  FOR rec_user IN
    SELECT DISTINCT u.user_id
    FROM (
      SELECT user_id FROM public.user_settings
      UNION
      SELECT user_id FROM public.transactions
      UNION
      SELECT user_id FROM public.accounts
    ) AS u
    ORDER BY u.user_id
  LOOP
    SELECT
      TRUE,
      COALESCE(NULLIF(UPPER(TRIM(us.currency_code)), ''), 'INR'),
      COALESCE(
        NULLIF(UPPER(TRIM(us.opening_balance_currency_code)), ''),
        NULLIF(UPPER(TRIM(us.currency_code)), ''),
        'INR'
      ),
      COALESCE(us.opening_balance_minor, 0)
    INTO
      v_has_settings,
      v_primary_currency,
      v_opening_currency,
      v_legacy_opening_minor
    FROM public.user_settings AS us
    WHERE us.user_id = rec_user.user_id
    LIMIT 1;

    IF NOT FOUND THEN
      v_has_settings := FALSE;
      v_primary_currency := 'INR';
      v_opening_currency := 'INR';
      v_legacy_opening_minor := 0;
    END IF;

    -- Validate currency codes before attempting account creation
    IF v_primary_currency !~ '^[A-Z]{3}$' THEN
      v_primary_currency := 'INR';
    END IF;
    IF v_opening_currency !~ '^[A-Z]{3}$' THEN
      v_opening_currency := v_primary_currency;
    END IF;

    -- ------------------------------------------------------------------------
    -- Step 1: Ensure an active non-credit default account per required currency
    -- ------------------------------------------------------------------------
    FOR rec_cur IN
      SELECT c.cur
      FROM (
        SELECT v_primary_currency AS cur
        WHERE v_has_settings
        UNION
        SELECT v_opening_currency AS cur
        WHERE v_legacy_opening_minor > 0
        UNION
        SELECT UPPER(TRIM(t.currency_code)) AS cur
        FROM public.transactions AS t
        WHERE t.user_id = rec_user.user_id
        UNION
        SELECT UPPER(TRIM(a.currency_code)) AS cur
        FROM public.accounts AS a
        WHERE a.user_id = rec_user.user_id
          AND a.deleted_at IS NULL
          AND a.is_archived = FALSE
      ) AS c
      WHERE c.cur ~ '^[A-Z]{3}$'
      ORDER BY (c.cur = v_primary_currency) DESC, c.cur ASC
    LOOP
      v_default_id := NULL;
      v_promote_id := NULL;

      -- 1a. Preserve any existing active non-archived non-credit default account
      SELECT a.id
      INTO v_default_id
      FROM public.accounts AS a
      WHERE a.user_id = rec_user.user_id
        AND UPPER(a.currency_code) = rec_cur.cur
        AND a.type <> 'credit_card'
        AND a.is_default = TRUE
        AND a.is_archived = FALSE
        AND a.deleted_at IS NULL
      LIMIT 1;

      IF v_default_id IS NOT NULL THEN
        CONTINUE;
      END IF;

      -- 1b. If an active non-credit account already exists in this currency,
      --     promote it to default without altering its name, ID, or balance.
      SELECT a.id
      INTO v_promote_id
      FROM public.accounts AS a
      WHERE a.user_id = rec_user.user_id
        AND UPPER(a.currency_code) = rec_cur.cur
        AND a.type <> 'credit_card'
        AND a.is_archived = FALSE
        AND a.deleted_at IS NULL
      ORDER BY
        (a.id = 'acc-default-' || LOWER(rec_cur.cur)) DESC,
        (a.type = 'cash') DESC,
        a.is_savings_account ASC,
        a.sort_order ASC,
        a.created_at ASC,
        a.id ASC
      LIMIT 1;

      IF v_promote_id IS NOT NULL THEN
        UPDATE public.accounts
        SET is_default = TRUE,
            updated_at = NOW()
        WHERE user_id = rec_user.user_id
          AND id = v_promote_id
          AND is_default = FALSE;
        CONTINUE;
      END IF;

      -- 1c. Create a deterministic Cash default account without overwriting any
      --     existing (including archived or tombstoned) account row.
      v_candidate_id := 'acc-default-' || LOWER(rec_cur.cur);
      v_id_suffix := 2;
      WHILE EXISTS (
        SELECT 1
        FROM public.accounts AS a
        WHERE a.user_id = rec_user.user_id
          AND a.id = v_candidate_id
      ) LOOP
        v_candidate_id := 'acc-default-' || LOWER(rec_cur.cur) || '-v' || v_id_suffix::TEXT;
        v_id_suffix := v_id_suffix + 1;
      END LOOP;

      v_base_name := CASE
        WHEN rec_cur.cur = v_primary_currency THEN 'Cash'
        ELSE 'Cash (' || rec_cur.cur || ')'
      END;

      v_candidate_name := v_base_name;
      IF EXISTS (
        SELECT 1
        FROM public.accounts AS a
        WHERE a.user_id = rec_user.user_id
          AND LOWER(a.name) = LOWER(v_candidate_name)
          AND UPPER(a.currency_code) = rec_cur.cur
          AND a.deleted_at IS NULL
      ) THEN
        v_candidate_name := LEFT(v_base_name, 32) || ' Default';
        v_name_suffix := 2;
        WHILE EXISTS (
          SELECT 1
          FROM public.accounts AS a
          WHERE a.user_id = rec_user.user_id
            AND LOWER(a.name) = LOWER(v_candidate_name)
            AND UPPER(a.currency_code) = rec_cur.cur
            AND a.deleted_at IS NULL
        ) LOOP
          v_candidate_name := LEFT(v_base_name, 26) || ' Default ' || v_name_suffix::TEXT;
          v_name_suffix := v_name_suffix + 1;
        END LOOP;
      END IF;

      INSERT INTO public.accounts (
        user_id,
        id,
        name,
        type,
        is_savings_account,
        currency_code,
        opening_balance_minor,
        opening_debt_minor,
        credit_limit_minor,
        icon,
        color,
        include_in_net_worth,
        is_default,
        is_archived,
        sort_order,
        deleted_at,
        created_at,
        updated_at
      ) VALUES (
        rec_user.user_id,
        v_candidate_id,
        v_candidate_name,
        'cash',
        FALSE,
        rec_cur.cur,
        0,
        0,
        NULL,
        'cash',
        '#10B981',
        TRUE,
        TRUE,
        FALSE,
        0,
        NULL,
        NOW(),
        NOW()
      );
    END LOOP;

    -- ------------------------------------------------------------------------
    -- Step 2: Safely transfer legacy user_settings.opening_balance_minor once
    -- ------------------------------------------------------------------------
    IF v_legacy_opening_minor > 0 THEN
      v_target_cash_id := NULL;
      v_target_type := NULL;
      v_target_opening_minor := NULL;
      v_verified_opening_minor := NULL;
      v_conflicting_acc_id := NULL;
      v_conflicting_opening := NULL;

      -- Locate the active default account in v_opening_currency
      SELECT a.id, a.type, a.opening_balance_minor
      INTO v_target_cash_id, v_target_type, v_target_opening_minor
      FROM public.accounts AS a
      WHERE a.user_id = rec_user.user_id
        AND UPPER(a.currency_code) = v_opening_currency
        AND a.is_default = TRUE
        AND a.is_archived = FALSE
        AND a.deleted_at IS NULL
      LIMIT 1;

      IF v_target_cash_id IS NULL THEN
        RAISE EXCEPTION
          'Opening balance conflict for user % (currency %): no active default account available to receive legacy opening_balance_minor = %.',
          rec_user.user_id, v_opening_currency, v_legacy_opening_minor;
      END IF;

      IF v_target_type <> 'cash' THEN
        RAISE EXCEPTION
          'Opening balance conflict for user % (currency %): active default account % has type %, refusing to alter non-cash account or discard legacy opening_balance_minor = %.',
          rec_user.user_id, v_opening_currency, v_target_cash_id, v_target_type, v_legacy_opening_minor;
      END IF;

      IF v_target_opening_minor <> 0 THEN
        RAISE EXCEPTION
          'Opening balance conflict for user % (currency %): default Cash account % already has opening_balance_minor = %, while user_settings still has legacy opening_balance_minor = %. Manual reconciliation required.',
          rec_user.user_id, v_opening_currency, v_target_cash_id, v_target_opening_minor, v_legacy_opening_minor;
      END IF;

      -- Guard against another non-deleted Cash account in the same currency
      -- already carrying a non-zero opening balance while legacy settings is non-zero.
      SELECT a.id, a.opening_balance_minor
      INTO v_conflicting_acc_id, v_conflicting_opening
      FROM public.accounts AS a
      WHERE a.user_id = rec_user.user_id
        AND UPPER(a.currency_code) = v_opening_currency
        AND a.type = 'cash'
        AND a.deleted_at IS NULL
        AND a.opening_balance_minor <> 0
        AND a.id <> v_target_cash_id
      ORDER BY a.created_at ASC, a.id ASC
      LIMIT 1;

      IF v_conflicting_acc_id IS NOT NULL THEN
        RAISE EXCEPTION
          'Opening balance conflict for user % (currency %): Cash account % already has opening_balance_minor = %, while user_settings has legacy opening_balance_minor = %. Manual reconciliation required.',
          rec_user.user_id, v_opening_currency, v_conflicting_acc_id, v_conflicting_opening, v_legacy_opening_minor;
      END IF;

      -- Transfer opening balance into the zero-balance default Cash account
      UPDATE public.accounts
      SET opening_balance_minor = v_legacy_opening_minor,
          updated_at = NOW()
      WHERE user_id = rec_user.user_id
        AND id = v_target_cash_id
        AND type = 'cash'
        AND is_default = TRUE
        AND is_archived = FALSE
        AND deleted_at IS NULL
        AND opening_balance_minor = 0
      RETURNING opening_balance_minor INTO v_verified_opening_minor;

      -- Prove transfer succeeded before clearing user_settings.opening_balance_minor
      IF NOT FOUND OR v_verified_opening_minor IS DISTINCT FROM v_legacy_opening_minor THEN
        RAISE EXCEPTION
          'Opening balance transfer verification failed for user % (currency %, account %): expected %, got %.',
          rec_user.user_id, v_opening_currency, v_target_cash_id, v_legacy_opening_minor, v_verified_opening_minor;
      END IF;

      UPDATE public.user_settings
      SET opening_balance_minor = 0,
          updated_at = NOW()
      WHERE user_id = rec_user.user_id
        AND opening_balance_minor = v_legacy_opening_minor;

      GET DIAGNOSTICS v_settings_cleared_count = ROW_COUNT;
      IF v_settings_cleared_count <> 1 THEN
        RAISE EXCEPTION
          'Failed to clear legacy opening_balance_minor for user % (rows updated: %).',
          rec_user.user_id, v_settings_cleared_count;
      END IF;
    END IF;

    -- ------------------------------------------------------------------------
    -- Step 3: Backfill transactions.account_id (active & tombstoned rows)
    --         Preserve created_at, updated_at, and deleted_at; trigger
    --         binro_handle_timestamps() advances server_updated_at for sync.
    -- ------------------------------------------------------------------------
    -- 3a. Match exact transaction currency_code to the same-user active default
    UPDATE public.transactions AS t
    SET account_id = a.id
    FROM public.accounts AS a
    WHERE t.user_id = rec_user.user_id
      AND t.account_id IS NULL
      AND a.user_id = t.user_id
      AND UPPER(a.currency_code) = UPPER(TRIM(t.currency_code))
      AND a.type <> 'credit_card'
      AND a.is_default = TRUE
      AND a.is_archived = FALSE
      AND a.deleted_at IS NULL;

    -- 3b. Documented fallback to primary currency default account (if any NULL remains)
    UPDATE public.transactions AS t
    SET account_id = a.id
    FROM public.accounts AS a
    WHERE t.user_id = rec_user.user_id
      AND t.account_id IS NULL
      AND a.user_id = t.user_id
      AND UPPER(a.currency_code) = v_primary_currency
      AND a.type <> 'credit_card'
      AND a.is_default = TRUE
      AND a.is_archived = FALSE
      AND a.deleted_at IS NULL;

    -- 3c. Final defensive fallback to any active non-credit default of the user
    --     (only reachable if the user has no user_settings row and a non-standard tx currency)
    UPDATE public.transactions AS t
    SET account_id = (
      SELECT a.id
      FROM public.accounts AS a
      WHERE a.user_id = rec_user.user_id
        AND a.type <> 'credit_card'
        AND a.is_default = TRUE
        AND a.is_archived = FALSE
        AND a.deleted_at IS NULL
      ORDER BY a.sort_order ASC, a.created_at ASC, a.id ASC
      LIMIT 1
    )
    WHERE t.user_id = rec_user.user_id
      AND t.account_id IS NULL;
  END LOOP;

  -- --------------------------------------------------------------------------
  -- Post-backfill integrity assertions
  -- --------------------------------------------------------------------------
  SELECT COUNT(*)
  INTO v_orphan_tx_count
  FROM public.transactions
  WHERE account_id IS NULL;

  IF v_orphan_tx_count > 0 THEN
    RAISE EXCEPTION
      'Migration 007 verification failed: % transaction(s) still have account_id IS NULL.',
      v_orphan_tx_count;
  END IF;

  SELECT COUNT(*)
  INTO v_invalid_active_tx_count
  FROM public.transactions AS t
  LEFT JOIN public.accounts AS a
    ON a.user_id = t.user_id
   AND a.id = t.account_id
  WHERE t.deleted_at IS NULL
    AND a.id IS NULL;

  IF v_invalid_active_tx_count > 0 THEN
    RAISE EXCEPTION
      'Migration 007 verification failed: % active transaction(s) do not reference a valid same-user account.',
      v_invalid_active_tx_count;
  END IF;

  SELECT COUNT(*)
  INTO v_unmigrated_opening_count
  FROM public.user_settings
  WHERE opening_balance_minor > 0;

  IF v_unmigrated_opening_count > 0 THEN
    RAISE EXCEPTION
      'Migration 007 verification failed: % user_settings row(s) still retain opening_balance_minor > 0.',
      v_unmigrated_opening_count;
  END IF;
END;
$$;
