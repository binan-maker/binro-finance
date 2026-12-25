-- ==============================================================================
-- BinRo Finance — Supabase Migration 011: Feature Interest Surveys
-- ==============================================================================
-- Stores minimal, non-financial customer pricing-interest feedback for planned
-- features (currently AI Money Assistant).
--
-- Privacy & security guarantees:
--   - Authenticated users only (no PUBLIC or anonymous access)
--   - Least-privilege grants: SELECT, INSERT, UPDATE only (no client DELETE)
--   - RLS strictly scoped to (SELECT auth.uid()) = user_id
--   - UNIQUE (user_id, feature_key) prevents duplicates and supports upsert
--   - Immutable id, user_id, feature_key, and created_at enforced by trigger
--   - Server-managed created_at and updated_at timestamps (SECURITY INVOKER)
--   - Stores zero balances, transactions, accounts, emails, or display names
--   - ON DELETE CASCADE removes rows cleanly during delete_own_account()
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.binro_handle_feature_interest_survey_row()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := NOW();
    NEW.updated_at := NOW();
  ELSE
    IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'user_id is immutable';
    END IF;
    IF NEW.feature_key IS DISTINCT FROM OLD.feature_key THEN
      RAISE EXCEPTION 'feature_key is immutable';
    END IF;
    NEW.id := OLD.id;
    NEW.created_at := OLD.created_at;
    NEW.updated_at := NOW();
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.binro_handle_feature_interest_survey_row()
  FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.feature_interest_surveys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  feature_key TEXT NOT NULL DEFAULT 'ai_money_assistant'
    CHECK (feature_key IN ('ai_money_assistant')),
  price_option TEXT NOT NULL
    CHECK (price_option IN ('free', 'inr_29_month', 'inr_49_month', 'inr_99_month', 'inr_199_year')),
  interested BOOLEAN NOT NULL DEFAULT TRUE,
  feedback TEXT CHECK (
    feedback IS NULL OR (char_length(feedback) <= 500 AND char_length(trim(feedback)) > 0)
  ),
  platform TEXT CHECK (platform IS NULL OR platform IN ('android', 'ios', 'web')),
  app_version TEXT CHECK (
    app_version IS NULL OR (char_length(app_version) <= 32 AND char_length(trim(app_version)) > 0)
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_feature_interest_surveys_user_feature UNIQUE (user_id, feature_key)
);

CREATE INDEX IF NOT EXISTS idx_feature_interest_surveys_feature_price
  ON public.feature_interest_surveys (feature_key, price_option);

DROP TRIGGER IF EXISTS trg_feature_interest_surveys_timestamps ON public.feature_interest_surveys;
CREATE TRIGGER trg_feature_interest_surveys_timestamps
  BEFORE INSERT OR UPDATE ON public.feature_interest_surveys
  FOR EACH ROW EXECUTE FUNCTION public.binro_handle_feature_interest_survey_row();

ALTER TABLE public.feature_interest_surveys ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.feature_interest_surveys FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.feature_interest_surveys TO authenticated;

DROP POLICY IF EXISTS feature_interest_surveys_select_own ON public.feature_interest_surveys;
CREATE POLICY feature_interest_surveys_select_own ON public.feature_interest_surveys
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS feature_interest_surveys_insert_own ON public.feature_interest_surveys;
CREATE POLICY feature_interest_surveys_insert_own ON public.feature_interest_surveys
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS feature_interest_surveys_update_own ON public.feature_interest_surveys;
CREATE POLICY feature_interest_surveys_update_own ON public.feature_interest_surveys
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);
