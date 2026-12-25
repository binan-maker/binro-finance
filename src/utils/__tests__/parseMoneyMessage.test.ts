import { describe, expect, it } from 'bun:test';

import {
  handleParseMoneyMessage,
  type DiagnosticLogEntry,
  type ParseHandlerDeps,
} from '../../../supabase/functions/parse-money-message/handler';
import {
  GEMINI_INTERACTIONS_ENDPOINT,
  sanitizeDiagnosticText,
} from '../../../supabase/functions/parse-money-message/gemini';
import {
  RESPONSE_JSON_SCHEMA,
  SYSTEM_INSTRUCTION,
} from '../../../supabase/functions/parse-money-message/prompt';
import {
  BATCH_LIMIT_EXCEEDED_MESSAGE,
  MAX_MESSAGE_LENGTH,
  MAX_PARSED_ITEMS,
  MAX_REQUEST_BODY_BYTES,
  type ParseMoneyResponse,
} from '../../../supabase/functions/parse-money-message/validation';

const TEST_SUPABASE_URL = 'https://example-project.supabase.co';
const TEST_ANON_KEY = 'test-anon-key-not-real';
const TEST_GEMINI_KEY = 'fake-gemini-api-key-12345';
const TEST_GEMINI_MODEL = 'gemini-test-model';
const TEST_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.signature';

const BASE_CATALOG = {
  accounts: [
    { id: 'acc-hdfc', name: 'HDFC Bank', type: 'bank', currencyCode: 'INR' },
    { id: 'acc-cash', name: 'Cash Wallet', type: 'cash', currencyCode: 'INR' },
    { id: 'acc-usd', name: 'US Checking', type: 'bank', currencyCode: 'USD' },
    { id: 'acc-cc', name: 'ICICI Credit Card', type: 'credit_card', currencyCode: 'INR' },
  ],
  categories: [
    { id: 'cat-food', name: 'Groceries', type: 'expense' },
    { id: 'cat-rent', name: 'Rent', type: 'expense' },
    { id: 'cat-salary', name: 'Salary', type: 'income' },
  ],
  paymentMethods: [
    { id: 'pm-upi', name: 'UPI' },
    { id: 'pm-card', name: 'Card' },
  ],
  savingsPots: [
    { id: 'pot-emergency', name: 'Emergency Savings', currencyCode: 'INR' },
    { id: 'pot-usd', name: 'US Travel Pot', currencyCode: 'USD' },
  ],
};

function makeEnv(overrides?: Record<string, string | undefined>) {
  const values: Record<string, string | undefined> = {
    SUPABASE_URL: TEST_SUPABASE_URL,
    SUPABASE_ANON_KEY: TEST_ANON_KEY,
    GEMINI_API_KEY: TEST_GEMINI_KEY,
    GEMINI_MODEL: TEST_GEMINI_MODEL,
    ...overrides,
  };
  return (key: string) => values[key];
}

function makeRawItem(overrides: Record<string, unknown> = {}) {
  return {
    operation: 'expense',
    amount: '450',
    currencyCode: 'INR',
    date: '2026-12-24',
    title: 'Groceries',
    categoryId: 'cat-food',
    unresolvedCategoryName: null,
    sourceAccountId: 'acc-hdfc',
    destinationAccountId: null,
    paymentMethodId: 'pm-upi',
    savingsPotId: null,
    explicitSavingsPotRequested: false,
    note: null,
    missingFields: [],
    confidence: 'high',
    ambiguityReason: null,
    ...overrides,
  };
}

function makeModelPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: 'parsed',
    summary: 'Parsed proposed entries.',
    items: [makeRawItem()],
    clarificationQuestions: [],
    ...overrides,
  };
}

function makeRequest(
  body: unknown,
  headers: Record<string, string> = {},
  method = 'POST',
): Request {
  const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  const rawBody =
    typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body);
  return new Request(`${TEST_SUPABASE_URL}/functions/v1/parse-money-message`, {
    method,
    headers: {
      Authorization: `Bearer ${TEST_JWT}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: hasBody ? rawBody : undefined,
  });
}

function makeValidBody(overrides: Record<string, unknown> = {}) {
  return {
    message: 'Spent 450 on groceries from HDFC Bank using UPI today',
    localDate: '2026-12-24',
    timezone: 'Asia/Kolkata',
    currencyCode: 'INR',
    catalog: BASE_CATALOG,
    ...overrides,
  };
}

interface MockFetchOptions {
  authOk?: boolean;
  authUserId?: string;
  geminiStatus?: number;
  geminiBody?: unknown;
  geminiText?: string;
  geminiError?: Error;
  capture?: (url: string, init?: RequestInit) => void;
}

function createMockFetch(opts: MockFetchOptions = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    opts.capture?.(url, init);

    if (url === `${TEST_SUPABASE_URL}/auth/v1/user`) {
      if (opts.authOk === false) {
        return new Response(JSON.stringify({ message: 'Invalid JWT' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: opts.authUserId ?? 'user-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === GEMINI_INTERACTIONS_ENDPOINT) {
      if (opts.geminiError) {
        throw opts.geminiError;
      }
      if (opts.geminiStatus && opts.geminiStatus >= 400) {
        return new Response(JSON.stringify({ error: { message: 'secret internal detail' } }), {
          status: opts.geminiStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const responsePayload =
        opts.geminiBody !== undefined
          ? opts.geminiBody
          : {
              output_text:
                opts.geminiText !== undefined
                  ? opts.geminiText
                  : JSON.stringify(makeModelPayload()),
            };
      return new Response(JSON.stringify(responsePayload), {
        status: opts.geminiStatus ?? 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    throw new Error(`Unexpected fetch URL in test: ${url}`);
  }) as typeof fetch;
}

function makeDeps(
  fetchOpts: MockFetchOptions = {},
  envOverrides?: Record<string, string | undefined>,
  extra?: Partial<ParseHandlerDeps>,
): ParseHandlerDeps {
  return {
    env: makeEnv(envOverrides),
    fetchImpl: createMockFetch(fetchOpts),
    logger: () => {},
    ...extra,
  };
}

describe('parse-money-message Edge Function handler', () => {
  it('1. parses a valid expense and sends store: false with max_output_tokens to Gemini', async () => {
    let geminiInit: RequestInit | undefined;
    const res = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({
        capture: (url, init) => {
          if (url === GEMINI_INTERACTIONS_ENDPOINT) geminiInit = init;
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();

    const data = (await res.json()) as ParseMoneyResponse;
    expect(data.status).toBe('parsed');
    expect(data.items.length).toBe(1);
    expect(data.items[0].operation).toBe('expense');
    expect(data.items[0].amount).toBe('450');
    expect(data.items[0].sourceAccountId).toBe('acc-hdfc');
    expect(data.items[0].categoryId).toBe('cat-food');
    expect(data.items[0].paymentMethodId).toBe('pm-upi');
    expect(data.items[0].savingsPotId).toBeNull();

    const sentBody = JSON.parse(String(geminiInit?.body)) as Record<string, unknown>;
    expect(sentBody.model).toBe(TEST_GEMINI_MODEL);
    expect(sentBody.store).toBe(false);
    expect((sentBody.generation_config as Record<string, unknown>).max_output_tokens).toBe(4096);
    const headers = geminiInit?.headers as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe(TEST_GEMINI_KEY);
  });

  it('1b. allows expense paid from savings pot when explicitSavingsPotRequested is true', async () => {
    const res = await handleParseMoneyMessage(
      makeRequest(
        makeValidBody({ message: 'Spent 450 from my Emergency Savings pot via HDFC' }),
      ),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                savingsPotId: 'pot-emergency',
                explicitSavingsPotRequested: true,
              }),
            ],
          }),
        ),
      }),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as ParseMoneyResponse;
    expect(data.status).toBe('parsed');
    expect(data.items[0].savingsPotId).toBe('pot-emergency');
  });

  it('2. parses valid income and rejects credit card or savings pot on income', async () => {
    const okRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Received 50000 salary in HDFC Bank' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                operation: 'income',
                amount: '50000',
                title: 'Salary',
                categoryId: 'cat-salary',
                sourceAccountId: null,
                destinationAccountId: 'acc-hdfc',
              }),
            ],
          }),
        ),
      }),
    );
    expect(okRes.status).toBe(200);
    const okData = (await okRes.json()) as ParseMoneyResponse;
    expect(okData.status).toBe('parsed');
    expect(okData.items[0].destinationAccountId).toBe('acc-hdfc');

    const badRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Salary to credit card' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                operation: 'income',
                amount: '50000',
                categoryId: 'cat-salary',
                sourceAccountId: null,
                destinationAccountId: 'acc-cc',
                savingsPotId: 'pot-emergency',
              }),
            ],
          }),
        ),
      }),
    );
    const badData = (await badRes.json()) as ParseMoneyResponse;
    expect(badData.status).toBe('needs_clarification');
    expect(badData.items[0].destinationAccountId).toBeNull();
    expect(badData.items[0].savingsPotId).toBeNull();
    expect(badData.items[0].missingFields).toContain('destinationAccountId');
  });

  it('3. parses transfer and rejects credit card or same-account transfer', async () => {
    const okRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Transfer 5000 from HDFC Bank to Cash Wallet' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                operation: 'transfer',
                amount: '5000',
                title: 'Transfer',
                categoryId: null,
                sourceAccountId: 'acc-hdfc',
                destinationAccountId: 'acc-cash',
                paymentMethodId: null,
              }),
            ],
          }),
        ),
      }),
    );
    const okData = (await okRes.json()) as ParseMoneyResponse;
    expect(okData.status).toBe('parsed');
    expect(okData.items[0].sourceAccountId).toBe('acc-hdfc');
    expect(okData.items[0].destinationAccountId).toBe('acc-cash');

    const sameRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Transfer 100 from HDFC to HDFC' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                operation: 'transfer',
                amount: '100',
                categoryId: null,
                sourceAccountId: 'acc-hdfc',
                destinationAccountId: 'acc-hdfc',
                paymentMethodId: null,
              }),
            ],
          }),
        ),
      }),
    );
    const sameData = (await sameRes.json()) as ParseMoneyResponse;
    expect(sameData.status).toBe('needs_clarification');
    expect(sameData.items[0].destinationAccountId).toBeNull();

    const ccRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Transfer 100 from card to HDFC' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                operation: 'transfer',
                amount: '100',
                categoryId: null,
                sourceAccountId: 'acc-cc',
                destinationAccountId: 'acc-hdfc',
                paymentMethodId: null,
              }),
            ],
          }),
        ),
      }),
    );
    const ccData = (await ccRes.json()) as ParseMoneyResponse;
    expect(ccData.status).toBe('needs_clarification');
    expect(ccData.items[0].sourceAccountId).toBeNull();
  });

  it('4. parses credit card repayment and rejects non-card destination', async () => {
    const okRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Paid 10000 to ICICI Credit Card from HDFC' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                operation: 'credit_card_repayment',
                amount: '10000',
                title: 'Card Repayment',
                categoryId: null,
                sourceAccountId: 'acc-hdfc',
                destinationAccountId: 'acc-cc',
                paymentMethodId: null,
              }),
            ],
          }),
        ),
      }),
    );
    const okData = (await okRes.json()) as ParseMoneyResponse;
    expect(okData.status).toBe('parsed');
    expect(okData.items[0].destinationAccountId).toBe('acc-cc');

    const badRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Repay Cash from HDFC' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                operation: 'credit_card_repayment',
                amount: '10000',
                categoryId: null,
                sourceAccountId: 'acc-hdfc',
                destinationAccountId: 'acc-cash',
                paymentMethodId: null,
              }),
            ],
          }),
        ),
      }),
    );
    const badData = (await badRes.json()) as ParseMoneyResponse;
    expect(badData.status).toBe('needs_clarification');
    expect(badData.items[0].destinationAccountId).toBeNull();
  });

  it('5. parses pot allocation', async () => {
    const res = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Move 2000 from HDFC to Emergency Savings pot' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                operation: 'pot_allocation',
                amount: '2000',
                title: 'Emergency Savings',
                categoryId: null,
                sourceAccountId: 'acc-hdfc',
                destinationAccountId: null,
                paymentMethodId: null,
                savingsPotId: 'pot-emergency',
                explicitSavingsPotRequested: true,
              }),
            ],
          }),
        ),
      }),
    );
    const data = (await res.json()) as ParseMoneyResponse;
    expect(data.status).toBe('parsed');
    expect(data.items[0].operation).toBe('pot_allocation');
    expect(data.items[0].savingsPotId).toBe('pot-emergency');
    expect(data.items[0].sourceAccountId).toBe('acc-hdfc');
  });

  it('6. parses pot release', async () => {
    const res = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Release 1000 from Emergency Savings pot to HDFC' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                operation: 'pot_release',
                amount: '1000',
                title: 'Release Savings',
                categoryId: null,
                sourceAccountId: null,
                destinationAccountId: 'acc-hdfc',
                paymentMethodId: null,
                savingsPotId: 'pot-emergency',
                explicitSavingsPotRequested: true,
              }),
            ],
          }),
        ),
      }),
    );
    const data = (await res.json()) as ParseMoneyResponse;
    expect(data.status).toBe('parsed');
    expect(data.items[0].operation).toBe('pot_release');
    expect(data.items[0].savingsPotId).toBe('pot-emergency');
    expect(data.items[0].destinationAccountId).toBe('acc-hdfc');
  });

  it('7. parses <=20 items including exactly 20, and returns explicit batch_limit_exceeded with zero items for >20 or oversized responses', async () => {
    // Prompt never instructs Gemini to truncate to the first 20 items.
    expect(SYSTEM_INSTRUCTION.toLowerCase().includes('include the first')).toBe(false);
    expect(SYSTEM_INSTRUCTION.includes('batch_limit_exceeded')).toBe(true);
    expect(RESPONSE_JSON_SCHEMA.properties.status.enum).toContain('batch_limit_exceeded');

    const multiRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Groceries 450 and Rent 15000' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({ amount: '450', title: 'Groceries', categoryId: 'cat-food' }),
              makeRawItem({ amount: '15000', title: 'Rent', categoryId: 'cat-rent' }),
            ],
          }),
        ),
      }),
    );
    const multiData = (await multiRes.json()) as ParseMoneyResponse;
    expect(multiRes.status).toBe(200);
    expect(multiData.status).toBe('parsed');
    expect(multiData.items.length).toBe(2);

    // Exactly 20 items must preserve existing parsed behavior.
    const exact20Res = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Twenty separate expenses' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: Array.from({ length: MAX_PARSED_ITEMS }, (_, idx) =>
              makeRawItem({ amount: String(idx + 10), title: `Item ${idx + 1}` }),
            ),
          }),
        ),
      }),
    );
    const exact20Data = (await exact20Res.json()) as ParseMoneyResponse;
    expect(exact20Res.status).toBe(200);
    expect(exact20Data.status).toBe('parsed');
    expect(exact20Data.items.length).toBe(MAX_PARSED_ITEMS);

    // Model reports >20 identifiable operations with empty items.
    const explicitExceededRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Twenty-five separate expenses' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            status: 'batch_limit_exceeded',
            summary: 'Too many operations detected.',
            items: [],
            clarificationQuestions: [],
          }),
        ),
      }),
    );
    const explicitExceededData = (await explicitExceededRes.json()) as ParseMoneyResponse;
    expect(explicitExceededRes.status).toBe(200);
    expect(explicitExceededData.status).toBe('batch_limit_exceeded');
    expect(explicitExceededData.items).toEqual([]);
    expect(explicitExceededData.summary).toBe(BATCH_LIMIT_EXCEEDED_MESSAGE);
    expect(explicitExceededData.clarificationQuestions.length > 0).toBe(true);
    expect(
      explicitExceededData.clarificationQuestions.some((q) => q.toLowerCase().includes('split')),
    ).toBe(true);

    // Model erroneously includes partial items alongside batch_limit_exceeded -> zero items returned.
    const partialExceededRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Twenty-two separate expenses' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            status: 'batch_limit_exceeded',
            summary: 'Returning first few only.',
            items: [makeRawItem({ title: 'Should not leak' })],
            clarificationQuestions: ['Split into smaller batches of up to 20.'],
          }),
        ),
      }),
    );
    const partialExceededData = (await partialExceededRes.json()) as ParseMoneyResponse;
    expect(partialExceededRes.status).toBe(200);
    expect(partialExceededData.status).toBe('batch_limit_exceeded');
    expect(partialExceededData.items).toEqual([]);
    expect(partialExceededData.summary).toBe(BATCH_LIMIT_EXCEEDED_MESSAGE);

    // Oversized response (>20 items) with status='parsed' -> batch_limit_exceeded with zero items.
    const tooManyRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Twenty-one expenses' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            status: 'parsed',
            items: Array.from({ length: MAX_PARSED_ITEMS + 1 }, (_, idx) =>
              makeRawItem({ title: `Item ${idx + 1}` }),
            ),
          }),
        ),
      }),
    );
    const tooManyData = (await tooManyRes.json()) as ParseMoneyResponse;
    expect(tooManyRes.status).toBe(200);
    expect(tooManyData.status).toBe('batch_limit_exceeded');
    expect(tooManyData.items).toEqual([]);
    expect(tooManyData.summary).toBe(BATCH_LIMIT_EXCEEDED_MESSAGE);
    expect(
      tooManyData.clarificationQuestions.some((q) => q.toLowerCase().includes('split')),
    ).toBe(true);
  });

  it('8. downgrades missing or invalid amount to needs_clarification', async () => {
    const res = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Bought groceries from HDFC' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [makeRawItem({ amount: null, missingFields: ['amount'] })],
          }),
        ),
      }),
    );
    const data = (await res.json()) as ParseMoneyResponse;
    expect(res.status).toBe(200);
    expect(data.status).toBe('needs_clarification');
    expect(data.items[0].amount).toBeNull();
    expect(data.items[0].missingFields).toContain('amount');
  });

  it('9. downgrades missing account to needs_clarification', async () => {
    const res = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Spent 300 on groceries' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [makeRawItem({ sourceAccountId: null })],
          }),
        ),
      }),
    );
    const data = (await res.json()) as ParseMoneyResponse;
    expect(data.status).toBe('needs_clarification');
    expect(data.items[0].sourceAccountId).toBeNull();
    expect(data.items[0].missingFields).toContain('sourceAccountId');
  });

  it('10. preserves ambiguity and clarification questions', async () => {
    const res = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'Moved 5000 somewhere' })),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            status: 'needs_clarification',
            items: [
              makeRawItem({
                operation: 'transfer',
                amount: '5000',
                sourceAccountId: null,
                destinationAccountId: null,
                categoryId: null,
                paymentMethodId: null,
                confidence: 'low',
                ambiguityReason: 'Unclear source and destination accounts.',
              }),
            ],
            clarificationQuestions: ['Which accounts were involved in this transfer?'],
          }),
        ),
      }),
    );
    const data = (await res.json()) as ParseMoneyResponse;
    expect(data.status).toBe('needs_clarification');
    expect(data.clarificationQuestions).toContain(
      'Which accounts were involved in this transfer?',
    );
  });

  it('11. rejects invalid calendar dates and never silently substitutes localDate', async () => {
    for (const badDate of ['2026-02-30', 'yesterday', '24-12-2026']) {
      const res = await handleParseMoneyMessage(
        makeRequest(makeValidBody()),
        makeDeps({
          geminiText: JSON.stringify(
            makeModelPayload({
              items: [makeRawItem({ date: badDate })],
            }),
          ),
        }),
      );
      const data = (await res.json()) as ParseMoneyResponse;
      expect(data.status).toBe('needs_clarification');
      expect(data.items[0].date).toBeNull();
      expect(data.items[0].missingFields).toContain('date');
    }
  });

  it('12. flags currency mismatches for accounts and savings pots', async () => {
    const accMismatch = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [makeRawItem({ currencyCode: 'INR', sourceAccountId: 'acc-usd' })],
          }),
        ),
      }),
    );
    const accData = (await accMismatch.json()) as ParseMoneyResponse;
    expect(accData.status).toBe('needs_clarification');
    expect(accData.items[0].sourceAccountId).toBeNull();

    const potMismatch = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                currencyCode: 'INR',
                savingsPotId: 'pot-usd',
                explicitSavingsPotRequested: true,
              }),
            ],
          }),
        ),
      }),
    );
    const potData = (await potMismatch.json()) as ParseMoneyResponse;
    expect(potData.status).toBe('needs_clarification');
    expect(potData.items[0].savingsPotId).toBeNull();
  });

  it('13. strips unknown account IDs', async () => {
    const res = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [makeRawItem({ sourceAccountId: 'acc-invented-by-llm' })],
          }),
        ),
      }),
    );
    const data = (await res.json()) as ParseMoneyResponse;
    expect(data.status).toBe('needs_clarification');
    expect(data.items[0].sourceAccountId).toBeNull();
    expect(data.items[0].missingFields).toContain('sourceAccountId');
  });

  it('14. strips unknown categories and wrong-type categories', async () => {
    const unknownCat = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [makeRawItem({ categoryId: 'cat-fake' })],
          }),
        ),
      }),
    );
    const unknownData = (await unknownCat.json()) as ParseMoneyResponse;
    expect(unknownData.status).toBe('needs_clarification');
    expect(unknownData.items[0].categoryId).toBeNull();

    const wrongTypeCat = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [makeRawItem({ operation: 'expense', categoryId: 'cat-salary' })],
          }),
        ),
      }),
    );
    const wrongData = (await wrongTypeCat.json()) as ParseMoneyResponse;
    expect(wrongData.status).toBe('needs_clarification');
    expect(wrongData.items[0].categoryId).toBeNull();
  });

  it('15. strips unknown savings pots and unsolicited savings pots on expenses', async () => {
    const unknownPot = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                savingsPotId: 'pot-nonexistent',
                explicitSavingsPotRequested: true,
              }),
            ],
          }),
        ),
      }),
    );
    const unknownData = (await unknownPot.json()) as ParseMoneyResponse;
    expect(unknownData.status).toBe('needs_clarification');
    expect(unknownData.items[0].savingsPotId).toBeNull();

    const unsolicitedPot = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({
            items: [
              makeRawItem({
                savingsPotId: 'pot-emergency',
                explicitSavingsPotRequested: false,
              }),
            ],
          }),
        ),
      }),
    );
    const unsolicitedData = (await unsolicitedPot.json()) as ParseMoneyResponse;
    expect(unsolicitedData.status).toBe('needs_clarification');
    expect(unsolicitedData.items[0].savingsPotId).toBeNull();
  });

  it('16. returns 502 for malformed JSON, unsupported operations, or missing keys from Gemini', async () => {
    const badJson = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({ geminiText: '{not valid json' }),
    );
    expect(badJson.status).toBe(502);

    const badOp = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({
        geminiText: JSON.stringify(
          makeModelPayload({ items: [makeRawItem({ operation: 'delete_account' })] }),
        ),
      }),
    );
    expect(badOp.status).toBe(502);

    const missingKeys = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({ geminiText: JSON.stringify({ status: 'parsed' }) }),
    );
    expect(missingKeys.status).toBe(502);
  });

  it('17. rejects missing, malformed, and invalid authentication tokens with 401', async () => {
    const noHeader = await handleParseMoneyMessage(
      new Request(`${TEST_SUPABASE_URL}/functions/v1/parse-money-message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(makeValidBody()),
      }),
      makeDeps(),
    );
    expect(noHeader.status).toBe(401);

    const badScheme = await handleParseMoneyMessage(
      makeRequest(makeValidBody(), { Authorization: 'Basic abc' }),
      makeDeps(),
    );
    expect(badScheme.status).toBe(401);

    const rejectedJwt = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({ authOk: false }),
    );
    expect(rejectedJwt.status).toBe(401);
  });

  it('18. rejects oversized payloads (413), oversized messages (400), and forbidden extra fields (400)', async () => {
    const headerTooBig = await handleParseMoneyMessage(
      makeRequest(makeValidBody(), {
        'Content-Length': String(MAX_REQUEST_BODY_BYTES + 1),
      }),
      makeDeps(),
    );
    expect(headerTooBig.status).toBe(413);

    const bodyTooBig = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'a'.repeat(MAX_REQUEST_BODY_BYTES + 10) })),
      makeDeps(),
    );
    expect(bodyTooBig.status).toBe(413);

    const msgTooLong = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: 'x'.repeat(MAX_MESSAGE_LENGTH + 1) })),
      makeDeps(),
    );
    expect(msgTooLong.status).toBe(400);

    const extraTopField = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ execute: true, email: 'user@example.com' })),
      makeDeps(),
    );
    expect(extraTopField.status).toBe(400);

    const extraAccountField = await handleParseMoneyMessage(
      makeRequest(
        makeValidBody({
          catalog: {
            ...BASE_CATALOG,
            accounts: [
              {
                ...BASE_CATALOG.accounts[0],
                balanceMinor: 999999,
              },
            ],
          },
        }),
      ),
      makeDeps(),
    );
    expect(extraAccountField.status).toBe(400);
  });

  it('19. rejects empty and whitespace-only messages with 400', async () => {
    const res = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: '   \n\t  ' })),
      makeDeps(),
    );
    expect(res.status).toBe(400);
  });

  it('20. maps timeout (504), rate limit (429), provider error (502), and missing secrets (503) safely', async () => {
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';

    const timeoutRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({ geminiError: abortErr }),
    );
    expect(timeoutRes.status).toBe(504);

    const rateRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({ geminiStatus: 429 }),
    );
    expect(rateRes.status).toBe(429);

    const providerRes = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({ geminiStatus: 500 }),
    );
    expect(providerRes.status).toBe(502);
    const providerText = await providerRes.text();
    expect(providerText.includes(TEST_GEMINI_KEY)).toBe(false);
    expect(providerText.includes('secret internal detail')).toBe(false);

    const missingKey = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({}, { GEMINI_API_KEY: '' }),
    );
    expect(missingKey.status).toBe(503);

    const missingModel = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps({}, { GEMINI_MODEL: '' }),
    );
    expect(missingModel.status).toBe(503);
  });

  it('21. logs all 7 structured diagnostic stages with requestId and never leaks secrets, message text, or financial data', async () => {
    const logs: DiagnosticLogEntry[] = [];
    const secretMessage = 'Paid 45000 secretly to Landlord Acme Corp from HDFC Bank';
    const res = await handleParseMoneyMessage(
      makeRequest(makeValidBody({ message: secretMessage }), {
        'x-sb-request-id': 'da01b054-be9e-4146-b65f-a5e3e15bc676',
      }),
      makeDeps({}, undefined, {
        logger: (entry) => logs.push(entry),
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBe('da01b054-be9e-4146-b65f-a5e3e15bc676');
    expect(logs.map((entry) => entry.stage)).toEqual([
      'request_received',
      'auth_completed',
      'body_parsed',
      'validation_completed',
      'gemini_request_started',
      'gemini_response_received',
      'response_parsed',
    ]);
    expect(logs.every((entry) => entry.requestId === 'da01b054-be9e-4146-b65f-a5e3e15bc676')).toBe(
      true,
    );

    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs.includes(TEST_GEMINI_KEY)).toBe(false);
    expect(serializedLogs.includes(TEST_ANON_KEY)).toBe(false);
    expect(serializedLogs.includes(TEST_JWT)).toBe(false);
    expect(serializedLogs.includes(secretMessage)).toBe(false);
    expect(serializedLogs.includes('Landlord Acme Corp')).toBe(false);
    expect(serializedLogs.includes('HDFC Bank')).toBe(false);
    expect(serializedLogs.includes('acc-hdfc')).toBe(false);
    expect(serializedLogs.includes('cat-food')).toBe(false);
    expect(serializedLogs.includes('45000')).toBe(false);
  });

  it('22. logs sanitized upstream provider error details and returns structured safe 502 error response', async () => {
    const logs: DiagnosticLogEntry[] = [];
    const fakeKey = 'AIzaSyFakeSecretKey1234567890';
    const fetchWith400: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${TEST_SUPABASE_URL}/auth/v1/user`) {
        return new Response(JSON.stringify({ id: 'user-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          error: {
            code: 400,
            status: 'INVALID_ARGUMENT',
            message: `Schema rejected with key ${TEST_GEMINI_KEY} and ${fakeKey} and Bearer ${TEST_JWT}`,
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const res = await handleParseMoneyMessage(makeRequest(makeValidBody()), {
      env: makeEnv(),
      fetchImpl: fetchWith400,
      logger: (entry) => logs.push(entry),
    });

    expect(res.status).toBe(502);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('gemini_provider_error');
    expect(body.upstreamStatus).toBe(400);
    expect(typeof body.requestId).toBe('string');
    expect(typeof body.error).toBe('string');

    const bodyText = JSON.stringify(body);
    expect(bodyText.includes(TEST_GEMINI_KEY)).toBe(false);
    expect(bodyText.includes(fakeKey)).toBe(false);
    expect(bodyText.includes('Schema rejected')).toBe(false);

    const geminiLog = logs.find((entry) => entry.stage === 'gemini_response_received');
    expect(geminiLog?.ok).toBe(false);
    expect(geminiLog?.upstreamStatus).toBe(400);
    expect(geminiLog?.providerErrorStatus).toBe('INVALID_ARGUMENT');
    expect(geminiLog?.providerErrorCode).toBe('400');
    const serializedLog = JSON.stringify(geminiLog);
    expect(serializedLog.includes(TEST_GEMINI_KEY)).toBe(false);
    expect(serializedLog.includes(fakeKey)).toBe(false);
    expect(serializedLog.includes(TEST_JWT)).toBe(false);
    expect(serializedLog.includes('[REDACTED]')).toBe(true);
    expect(serializedLog.includes('[REDACTED_KEY]')).toBe(true);
  });

  it('23. logs response shape metadata (keys/stepTypes only) on unextractable Gemini 200 payload', async () => {
    const logs: DiagnosticLogEntry[] = [];
    const res = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps(
        {
          geminiBody: {
            id: 'int-1',
            steps: [
              { type: 'thought', text: 'sensitive private thought text' },
              { type: 'metadata', text: 'should not log this text' },
            ],
          },
        },
        undefined,
        { logger: (entry) => logs.push(entry) },
      ),
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('gemini_invalid_response');
    expect(body.upstreamStatus).toBe(200);

    const geminiLog = logs.find((entry) => entry.stage === 'gemini_response_received');
    expect(geminiLog?.responseKeys).toEqual(['id', 'steps']);
    expect(geminiLog?.stepTypes).toEqual(['thought', 'metadata']);
    expect(JSON.stringify(geminiLog).includes('sensitive private thought')).toBe(false);
  });

  it('24. logs validationError and returns model_output_invalid when model JSON fails schema rules', async () => {
    const logs: DiagnosticLogEntry[] = [];
    const res = await handleParseMoneyMessage(
      makeRequest(makeValidBody()),
      makeDeps(
        { geminiText: JSON.stringify({ status: 'parsed', summary: 'ok', items: 'not-an-array', clarificationQuestions: [] }) },
        undefined,
        { logger: (entry) => logs.push(entry) },
      ),
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('model_output_invalid');

    const parseLog = logs.find((entry) => entry.stage === 'response_parsed');
    expect(parseLog?.ok).toBe(false);
    expect(typeof parseLog?.validationError).toBe('string');
  });

  it('25. catches unexpected internal exceptions and returns safe 500 JSON with sanitized logs', async () => {
    const logs: DiagnosticLogEntry[] = [];
    const res = await handleParseMoneyMessage(makeRequest(makeValidBody()), {
      env: (key) => {
        if (key === 'GEMINI_API_KEY') {
          throw new Error(`boom ${TEST_GEMINI_KEY}`);
        }
        return makeEnv()(key);
      },
      fetchImpl: createMockFetch(),
      logger: (entry) => logs.push(entry),
    });

    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('internal_error');
    expect(typeof body.requestId).toBe('string');
    expect(JSON.stringify(body).includes(TEST_GEMINI_KEY)).toBe(false);

    const errLog = logs.find((entry) => entry.stage === 'unhandled_exception');
    expect(errLog?.level).toBe('error');
    expect(errLog?.failedStage).toBe('auth_completed');
    expect(errLog?.errorName).toBe('Error');
    expect(JSON.stringify(errLog).includes(TEST_GEMINI_KEY)).toBe(false);
    expect(sanitizeDiagnosticText('https://x?key=secret123&a=1')).toBe(
      'https://x?key=[REDACTED]&a=1',
    );
  });
});
