import { isSupabaseConfigured } from '@/services/supabase/config';

export const AI_MONEY_ASSISTANT_FEATURE_KEY = 'ai_money_assistant' as const;
export const FEATURE_INTEREST_SURVEYS_TABLE = 'feature_interest_surveys' as const;
export const MAX_SURVEY_FEEDBACK_LENGTH = 500;

export const PRICING_SURVEY_OPTIONS = [
  { id: 'free', label: 'Free' },
  { id: 'inr_29_month', label: '₹29 / month' },
  { id: 'inr_49_month', label: '₹49 / month' },
  { id: 'inr_99_month', label: '₹99 / month' },
  { id: 'inr_199_year', label: '₹199 / year' },
] as const;

export type PricingSurveyOptionId = (typeof PRICING_SURVEY_OPTIONS)[number]['id'];

const VALID_PRICE_OPTION_IDS = new Set<string>(PRICING_SURVEY_OPTIONS.map((o) => o.id));

export interface FeatureInterestSurveyRecord {
  priceOption: PricingSurveyOptionId;
  interested: boolean;
  feedback: string;
  updatedAt: string;
}

export interface SurveySubmitInput {
  priceOption: PricingSurveyOptionId;
  feedback?: string;
  interested?: boolean;
  platform?: 'android' | 'ios' | 'web' | null;
  appVersion?: string | null;
}

export type SurveyErrorCode =
  | 'not_configured'
  | 'unauthenticated'
  | 'invalid_input'
  | 'submission_failed';

export type SurveyResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: SurveyErrorCode; message: string };

interface SurveyRow {
  price_option?: unknown;
  interested?: unknown;
  feedback?: unknown;
  updated_at?: unknown;
}

export interface SurveyClient {
  isConfigured: () => boolean;
  getAuthenticatedUserId: () => Promise<string | null>;
  selectOwn: (params: {
    userId: string;
    featureKey: string;
  }) => Promise<{ data: SurveyRow | null; error: { message?: string; code?: string } | null }>;
  upsertOwn: (params: {
    user_id: string;
    feature_key: string;
    price_option: PricingSurveyOptionId;
    interested: boolean;
    feedback: string | null;
    platform: 'android' | 'ios' | 'web' | null;
    app_version: string | null;
  }) => Promise<{ data: SurveyRow | null; error: { message?: string; code?: string } | null }>;
}

function createDefaultSurveyClient(): SurveyClient {
  return {
    isConfigured: isSupabaseConfigured,
    getAuthenticatedUserId: async () => {
      const { getSupabaseClient } = await import('@/services/supabase/client');
      const supabase = getSupabaseClient();
      if (!supabase) return null;
      const { data, error } = await supabase.auth.getSession();
      if (error) return null;
      return data.session?.user?.id ?? null;
    },
    selectOwn: async ({ userId, featureKey }) => {
      const { getSupabaseClient } = await import('@/services/supabase/client');
      const supabase = getSupabaseClient();
      if (!supabase) {
        return { data: null, error: { message: 'Supabase unavailable.' } };
      }
      const { data, error } = await supabase
        .from(FEATURE_INTEREST_SURVEYS_TABLE)
        .select('price_option, interested, feedback, updated_at')
        .eq('user_id', userId)
        .eq('feature_key', featureKey)
        .maybeSingle();
      return {
        data: (data as SurveyRow | null) ?? null,
        error: error ? { message: error.message, code: error.code } : null,
      };
    },
    upsertOwn: async (row) => {
      const { getSupabaseClient } = await import('@/services/supabase/client');
      const supabase = getSupabaseClient();
      if (!supabase) {
        return { data: null, error: { message: 'Supabase unavailable.' } };
      }
      const { data, error } = await supabase
        .from(FEATURE_INTEREST_SURVEYS_TABLE)
        .upsert(row, { onConflict: 'user_id,feature_key' })
        .select('price_option, interested, feedback, updated_at')
        .single();
      return {
        data: (data as SurveyRow | null) ?? null,
        error: error ? { message: error.message, code: error.code } : null,
      };
    },
  };
}

export function isValidPricingSurveyOption(value: unknown): value is PricingSurveyOptionId {
  return typeof value === 'string' && VALID_PRICE_OPTION_IDS.has(value);
}

export function getPricingSurveyOptionLabel(id: PricingSurveyOptionId): string {
  return PRICING_SURVEY_OPTIONS.find((option) => option.id === id)?.label ?? '';
}

export function normalizeSurveyFeedback(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_SURVEY_FEEDBACK_LENGTH);
}

function parseSurveyRow(row: SurveyRow | null): FeatureInterestSurveyRecord | null {
  if (!row || !isValidPricingSurveyOption(row.price_option)) {
    return null;
  }
  return {
    priceOption: row.price_option,
    interested: row.interested !== false,
    feedback: typeof row.feedback === 'string' ? row.feedback : '',
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : new Date().toISOString(),
  };
}

export function validateSurveyInput(input: {
  priceOption: unknown;
  feedback?: string;
}): { ok: true; priceOption: PricingSurveyOptionId; feedback: string | null } | { ok: false; message: string } {
  if (!isValidPricingSurveyOption(input.priceOption)) {
    return { ok: false, message: 'Please choose one of the pricing options.' };
  }
  const trimmed = typeof input.feedback === 'string' ? input.feedback.trim() : '';
  if (trimmed.length > MAX_SURVEY_FEEDBACK_LENGTH) {
    return {
      ok: false,
      message: `Please keep feedback under ${MAX_SURVEY_FEEDBACK_LENGTH} characters.`,
    };
  }
  return {
    ok: true,
    priceOption: input.priceOption,
    feedback: trimmed || null,
  };
}

/**
 * Loads the signed-in user's existing pricing-interest response, if any.
 * Returns null data when unauthenticated or when no response exists yet.
 */
export async function fetchOwnFeatureInterestSurvey(options?: {
  client?: SurveyClient;
}): Promise<SurveyResult<FeatureInterestSurveyRecord | null>> {
  const client = options?.client ?? createDefaultSurveyClient();

  if (!client.isConfigured()) {
    return {
      ok: false,
      code: 'not_configured',
      message: 'Feedback submission is temporarily unavailable.',
    };
  }

  let userId: string | null = null;
  try {
    userId = await client.getAuthenticatedUserId();
  } catch {
    userId = null;
  }
  if (!userId) {
    return {
      ok: false,
      code: 'unauthenticated',
      message: 'Sign in to share your preference.',
    };
  }

  try {
    const { data, error } = await client.selectOwn({
      userId,
      featureKey: AI_MONEY_ASSISTANT_FEATURE_KEY,
    });
    if (error) {
      return {
        ok: false,
        code: 'submission_failed',
        message: 'Could not load your previous response right now.',
      };
    }
    return { ok: true, data: parseSurveyRow(data) };
  } catch {
    return {
      ok: false,
      code: 'submission_failed',
      message: 'Could not load your previous response right now.',
    };
  }
}

/**
 * Submits or updates the signed-in user's pricing-interest response.
 * Stores zero financial information and never pretends a local value was submitted.
 */
export async function submitFeatureInterestSurvey(
  input: SurveySubmitInput,
  options?: { client?: SurveyClient },
): Promise<SurveyResult<FeatureInterestSurveyRecord>> {
  const validated = validateSurveyInput(input);
  if (!validated.ok) {
    return {
      ok: false,
      code: 'invalid_input',
      message: validated.message,
    };
  }

  const client = options?.client ?? createDefaultSurveyClient();
  if (!client.isConfigured()) {
    return {
      ok: false,
      code: 'not_configured',
      message: 'Feedback submission is temporarily unavailable. Please try again later.',
    };
  }

  let userId: string | null = null;
  try {
    userId = await client.getAuthenticatedUserId();
  } catch {
    userId = null;
  }
  if (!userId) {
    return {
      ok: false,
      code: 'unauthenticated',
      message: 'Please sign in to submit your feedback.',
    };
  }

  const cleanVersion =
    typeof input.appVersion === 'string' && input.appVersion.trim()
      ? input.appVersion.trim().slice(0, 32)
      : null;

  try {
    const { data, error } = await client.upsertOwn({
      user_id: userId,
      feature_key: AI_MONEY_ASSISTANT_FEATURE_KEY,
      price_option: validated.priceOption,
      interested: input.interested !== false,
      feedback: validated.feedback,
      platform: input.platform ?? null,
      app_version: cleanVersion,
    });

    if (error) {
      return {
        ok: false,
        code: 'submission_failed',
        message: 'Could not save your response right now. Please try again later.',
      };
    }

    const parsed = parseSurveyRow(data) ?? {
      priceOption: validated.priceOption,
      interested: input.interested !== false,
      feedback: validated.feedback ?? '',
      updatedAt: new Date().toISOString(),
    };

    return { ok: true, data: parsed };
  } catch {
    return {
      ok: false,
      code: 'submission_failed',
      message: 'Could not save your response right now. Please try again later.',
    };
  }
}
