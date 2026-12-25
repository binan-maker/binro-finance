import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  AI_MONEY_ASSISTANT_FEATURE_KEY,
  fetchOwnFeatureInterestSurvey,
  MAX_SURVEY_FEEDBACK_LENGTH,
  PRICING_SURVEY_OPTIONS,
  submitFeatureInterestSurvey,
  validateSurveyInput,
  type SurveyClient,
} from '@/services/assistant/featureInterestSurveyService';
import {
  AI_MONEY_ASSISTANT_ENABLED,
  invokeParseMoneyMessage,
} from '@/services/assistant/moneyAssistantService';

function makeMockSurveyClient(overrides?: Partial<SurveyClient>): SurveyClient {
  return {
    isConfigured: () => true,
    getAuthenticatedUserId: async () => 'user-123',
    selectOwn: async () => ({ data: null, error: null }),
    upsertOwn: async (row) => ({
      data: {
        price_option: row.price_option,
        interested: row.interested,
        feedback: row.feedback,
        updated_at: '2026-12-24T18:40:00.000Z',
      },
      error: null,
    }),
    ...overrides,
  };
}

describe('AI Money Assistant — Coming Soon & Pricing Interest Survey', () => {
  it('1. disables live Gemini calls in production when no test client is injected', async () => {
    expect(AI_MONEY_ASSISTANT_ENABLED).toBe(false);

    const res = await invokeParseMoneyMessage({
      message: 'Spent 100 on coffee',
      localDate: '2026-12-24',
      timezone: 'Asia/Kolkata',
      currencyCode: 'INR',
      catalog: {
        accounts: [],
        categories: [],
        paymentMethods: [],
        savingsPots: [],
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('not_configured');
      expect(res.message.toLowerCase().includes('coming soon')).toBe(true);
    }
  });

  it('2. exposes the exact 5 pricing survey options and validates input strictly', () => {
    expect(PRICING_SURVEY_OPTIONS.map((o) => o.label)).toEqual([
      'Free',
      '₹29 / month',
      '₹49 / month',
      '₹99 / month',
      '₹199 / year',
    ]);

    expect(validateSurveyInput({ priceOption: null }).ok).toBe(false);
    expect(validateSurveyInput({ priceOption: 'inr_999_month' }).ok).toBe(false);
    expect(
      validateSurveyInput({
        priceOption: 'inr_49_month',
        feedback: 'x'.repeat(MAX_SURVEY_FEEDBACK_LENGTH + 1),
      }).ok,
    ).toBe(false);

    const valid = validateSurveyInput({
      priceOption: 'inr_49_month',
      feedback: '  Receipt voice notes  ',
    });
    expect(valid).toEqual({
      ok: true,
      priceOption: 'inr_49_month',
      feedback: 'Receipt voice notes',
    });
  });

  it('3. submits only non-financial survey fields via authenticated upsert and allows updates', async () => {
    let savedRow: Record<string, unknown> | null = null;
    const client = makeMockSurveyClient({
      upsertOwn: async (row) => {
        savedRow = row as unknown as Record<string, unknown>;
        return {
          data: {
            price_option: row.price_option,
            interested: row.interested,
            feedback: row.feedback,
            updated_at: '2026-12-24T18:45:00.000Z',
          },
          error: null,
        };
      },
      selectOwn: async () => ({
        data: savedRow
          ? {
              price_option: savedRow.price_option,
              interested: savedRow.interested,
              feedback: savedRow.feedback,
              updated_at: '2026-12-24T18:45:00.000Z',
            }
          : null,
        error: null,
      }),
    });

    const first = await submitFeatureInterestSurvey(
      {
        priceOption: 'inr_29_month',
        feedback: 'Parse daily UPI expenses',
        interested: true,
        platform: 'android',
        appVersion: '1.0.0',
      },
      { client },
    );
    expect(first.ok).toBe(true);
    expect(savedRow).toEqual({
      user_id: 'user-123',
      feature_key: AI_MONEY_ASSISTANT_FEATURE_KEY,
      price_option: 'inr_29_month',
      interested: true,
      feedback: 'Parse daily UPI expenses',
      platform: 'android',
      app_version: '1.0.0',
    });

    // Existing row loads back and can be updated cleanly.
    const existing = await fetchOwnFeatureInterestSurvey({ client });
    expect(existing.ok).toBe(true);
    if (existing.ok) {
      expect(existing.data?.priceOption).toBe('inr_29_month');
      expect(existing.data?.feedback).toBe('Parse daily UPI expenses');
    }

    const updated = await submitFeatureInterestSurvey(
      {
        priceOption: 'inr_199_year',
        feedback: '',
        interested: true,
        platform: 'android',
        appVersion: '1.0.0',
      },
      { client },
    );
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.data.priceOption).toBe('inr_199_year');
      expect(updated.data.feedback).toBe('');
    }
  });

  it('4. fails honestly when unauthenticated, unconfigured, or backend rejects', async () => {
    const unauth = await submitFeatureInterestSurvey(
      { priceOption: 'free' },
      { client: makeMockSurveyClient({ getAuthenticatedUserId: async () => null }) },
    );
    expect(unauth.ok).toBe(false);
    if (!unauth.ok) expect(unauth.code).toBe('unauthenticated');

    const unconfigured = await submitFeatureInterestSurvey(
      { priceOption: 'free' },
      { client: makeMockSurveyClient({ isConfigured: () => false }) },
    );
    expect(unconfigured.ok).toBe(false);
    if (!unconfigured.ok) expect(unconfigured.code).toBe('not_configured');

    const dbError = await submitFeatureInterestSurvey(
      { priceOption: 'free' },
      {
        client: makeMockSurveyClient({
          upsertOwn: async () => ({ data: null, error: { message: 'relation missing' } }),
        }),
      },
    );
    expect(dbError.ok).toBe(false);
    if (!dbError.ok) {
      expect(dbError.code).toBe('submission_failed');
      // Never leak raw backend error text to users.
      expect(dbError.message.includes('relation missing')).toBe(false);
    }
  });

  it('5. renders exact Coming Soon & survey copy without AI calls or technical errors', () => {
    const src = readFileSync(join(process.cwd(), 'src/app/assistant/index.tsx'), 'utf8');
    expect(src.includes('AI Money Assistant')).toBe(true);
    expect(src.includes('Coming Soon')).toBe(true);
    expect(src.includes('Your money. Your words.')).toBe(true);
    expect(src.includes('sparkles-outline')).toBe(false);
    expect(
      src.includes(
        'Describe your spending naturally. BinRo will help turn your everyday money descriptions into organised transactions.',
      ),
    ).toBe(false);
    expect(src.includes('How much would you pay for this feature?')).toBe(true);
    expect(src.includes('Choose the price that feels right to you.')).toBe(true);
    expect(src.includes('What would you like this feature to do?')).toBe(true);
    expect(src.includes("I'd love to use this!")).toBe(true);
    expect(src.includes('thumbs-up-outline')).toBe(true);
    expect(src.includes('Use Manual Entry')).toBe(true);

    // Zero Gemini/Edge Function calls or raw provider error strings.
    expect(src.includes('invokeParseMoneyMessage')).toBe(false);
    expect(src.includes('parse-money-message')).toBe(false);
    expect(src.includes('402')).toBe(false);
    expect(src.includes('payment_required')).toBe(false);
    expect(src.includes('Gemini')).toBe(false);
  });
});
