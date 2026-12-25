import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { FALLBACK_CURRENCIES } from '@/constants/currencies';
import {
  createReviewDraftsFromResponse,
  saveConfirmedReviewDrafts,
  validateReviewDraftForSave,
  type ExistingFinancialActions,
  type ReviewContext,
} from '@/services/assistant/moneyAssistantReview';
import {
  buildParseMoneyRequestPayload,
  invokeParseMoneyMessage,
  PARSE_MONEY_MESSAGE_FUNCTION,
  type InvokeParseClient,
  type ParseMoneyResponsePayload,
} from '@/services/assistant/moneyAssistantService';
import type {
  Account,
  Category,
  PaymentMethodRecord,
  SavingsPot,
  SavingsPotOperation,
  Transaction,
  Transfer,
} from '@/types/models';

const NOW = '2026-12-24T10:00:00.000Z';

const ACCOUNTS: Account[] = [
  {
    id: 'acc-hdfc',
    name: 'HDFC Bank',
    type: 'bank',
    isSavingsAccount: false,
    currencyCode: 'INR',
    openingBalanceMinor: 5_000_000,
    openingDebtMinor: 0,
    creditLimitMinor: null,
    icon: 'business-outline',
    color: '#059669',
    includeInNetWorth: true,
    isDefault: true,
    isArchived: false,
    sortOrder: 0,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'acc-cash',
    name: 'Cash',
    type: 'cash',
    isSavingsAccount: false,
    currencyCode: 'INR',
    openingBalanceMinor: 500_000,
    openingDebtMinor: 0,
    creditLimitMinor: null,
    icon: 'cash-outline',
    color: '#16A34A',
    includeInNetWorth: true,
    isDefault: false,
    isArchived: false,
    sortOrder: 1,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'acc-usd',
    name: 'USD Checking',
    type: 'bank',
    isSavingsAccount: false,
    currencyCode: 'USD',
    openingBalanceMinor: 100_000,
    openingDebtMinor: 0,
    creditLimitMinor: null,
    icon: 'business-outline',
    color: '#2563EB',
    includeInNetWorth: true,
    isDefault: false,
    isArchived: false,
    sortOrder: 2,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'acc-cc',
    name: 'ICICI Credit Card',
    type: 'credit_card',
    isSavingsAccount: false,
    currencyCode: 'INR',
    openingBalanceMinor: 0,
    openingDebtMinor: 200_000, // ₹2,000 debt
    creditLimitMinor: 5_000_000,
    icon: 'card-outline',
    color: '#DC2626',
    includeInNetWorth: true,
    isDefault: false,
    isArchived: false,
    sortOrder: 3,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'acc-archived',
    name: 'Old Closed Bank',
    type: 'bank',
    isSavingsAccount: false,
    currencyCode: 'INR',
    openingBalanceMinor: 999_999,
    openingDebtMinor: 0,
    creditLimitMinor: null,
    icon: 'business-outline',
    color: '#6B7280',
    includeInNetWorth: false,
    isDefault: false,
    isArchived: true,
    sortOrder: 4,
    createdAt: NOW,
    updatedAt: NOW,
  },
];

const CATEGORIES: Category[] = [
  {
    id: 'cat-food',
    name: 'Groceries',
    type: 'expense',
    parentId: null,
    icon: 'cart-outline',
    color: '#10B981',
    imageUri: null,
    isDefault: true,
    isArchived: false,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'cat-salary',
    name: 'Salary',
    type: 'income',
    parentId: null,
    icon: 'wallet-outline',
    color: '#16A34A',
    imageUri: null,
    isDefault: true,
    isArchived: false,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'cat-archived',
    name: 'Archived Category',
    type: 'expense',
    parentId: null,
    icon: 'archive-outline',
    color: '#6B7280',
    imageUri: null,
    isDefault: false,
    isArchived: true,
    createdAt: NOW,
    updatedAt: NOW,
  },
];

const PAYMENT_METHODS: PaymentMethodRecord[] = [
  {
    id: 'pm-upi',
    name: 'UPI',
    icon: 'phone-portrait-outline',
    imageUri: null,
    isBuiltin: true,
    isArchived: false,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'pm-bank',
    name: 'Bank Transfer',
    icon: 'swap-horizontal-outline',
    imageUri: null,
    isBuiltin: true,
    isArchived: false,
    createdAt: NOW,
    updatedAt: NOW,
  },
];

const SAVINGS_POTS: SavingsPot[] = [
  {
    id: 'pot-emergency',
    name: 'Emergency Fund',
    description: null,
    icon: 'shield-checkmark-outline',
    color: '#059669',
    currencyCode: 'INR',
    targetAmountMinor: 10_000_000,
    targetDate: null,
    linkedAccountId: 'acc-hdfc',
    sortOrder: 0,
    isArchived: false,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'pot-usd',
    name: 'US Trip',
    description: null,
    icon: 'airplane-outline',
    color: '#2563EB',
    currencyCode: 'USD',
    targetAmountMinor: 500_000,
    targetDate: null,
    linkedAccountId: 'acc-usd',
    sortOrder: 1,
    isArchived: false,
    createdAt: NOW,
    updatedAt: NOW,
  },
];

const POT_OPERATIONS: SavingsPotOperation[] = [
  {
    id: 'op-alloc-1',
    operationType: 'allocation',
    sourcePotId: null,
    destinationPotId: 'pot-emergency',
    sourceAccountId: 'acc-hdfc',
    transactionId: null,
    amountMinor: 100_000, // ₹1,000 reserved on HDFC
    currencyCode: 'INR',
    operationDate: '2026-12-20',
    note: null,
    createdAt: NOW,
    updatedAt: NOW,
  },
];

function makeContext(overrides?: Partial<ReviewContext>): ReviewContext {
  return {
    accounts: ACCOUNTS,
    categories: CATEGORIES,
    paymentMethods: PAYMENT_METHODS,
    savingsPots: SAVINGS_POTS,
    savingsPotOperations: POT_OPERATIONS,
    transactions: [] as Transaction[],
    transfers: [] as Transfer[],
    currencies: FALLBACK_CURRENCIES,
    defaultCurrencyCode: 'INR',
    ...overrides,
  };
}

function makeMockActions(overrides?: Partial<ExistingFinancialActions>) {
  const calls: { action: string; input: unknown }[] = [];
  const actions: ExistingFinancialActions = {
    createTransaction: async (input) => {
      calls.push({ action: 'createTransaction', input });
      return { id: input.id ?? 'tx-1' };
    },
    createTransfer: async (input) => {
      calls.push({ action: 'createTransfer', input });
      return { id: input.id ?? 'tr-1' };
    },
    allocateToPot: async (input) => {
      calls.push({ action: 'allocateToPot', input });
      return { id: input.id ?? 'op-1' };
    },
    releaseFromPot: async (input) => {
      calls.push({ action: 'releaseFromPot', input });
      return { id: input.id ?? 'op-2' };
    },
    ...overrides,
  };
  return { actions, calls };
}

function makeSequentialIdFactory() {
  let n = 0;
  return () => `id-${++n}`;
}

function makeInvokeClient(overrides?: Partial<InvokeParseClient>): InvokeParseClient {
  return {
    isConfigured: () => true,
    isOnline: async () => true,
    getAccessToken: async () => 'test-jwt-token',
    invoke: async () => ({
      data: {
        status: 'parsed',
        summary: 'Parsed 1 expense.',
        items: [
          {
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
            note: null,
            missingFields: [],
            confidence: 'high',
            ambiguityReason: null,
          },
        ],
        clarificationQuestions: [],
      } satisfies ParseMoneyResponsePayload,
      error: null,
    }),
    ...overrides,
  };
}

describe('Stage 5: AI Money Assistant UI & Review Flow', () => {
  it('1. builds a privacy-minimal Edge Function payload with no balances, archived items, or PII', () => {
    const payload = buildParseMoneyRequestPayload({
      message: '  Spent ₹450 on groceries using HDFC Bank  ',
      localDate: '2026-12-24',
      timezone: 'Asia/Kolkata',
      currencyCode: 'inr',
      accounts: ACCOUNTS,
      categories: CATEGORIES,
      paymentMethods: PAYMENT_METHODS,
      savingsPots: SAVINGS_POTS,
    });

    expect(payload.message).toBe('Spent ₹450 on groceries using HDFC Bank');
    expect(payload.localDate).toBe('2026-12-24');
    expect(payload.timezone).toBe('Asia/Kolkata');
    expect(payload.currencyCode).toBe('INR');

    // Archived records are excluded.
    expect(payload.catalog.accounts.some((a) => a.id === 'acc-archived')).toBe(false);
    expect(payload.catalog.categories.some((c) => c.id === 'cat-archived')).toBe(false);

    // No sensitive balance / credit / email / history fields are included.
    const serialized = JSON.stringify(payload);
    expect(serialized.includes('openingBalanceMinor')).toBe(false);
    expect(serialized.includes('openingDebtMinor')).toBe(false);
    expect(serialized.includes('creditLimitMinor')).toBe(false);
    expect(serialized.includes('targetAmountMinor')).toBe(false);
    expect(serialized.includes('email')).toBe(false);
    expect(serialized.includes('password')).toBe(false);
    expect(Object.keys(payload.catalog.accounts[0]).sort()).toEqual([
      'currencyCode',
      'id',
      'name',
      'type',
    ]);
  });

  it('2. handles unconfigured backend, auth failures, offline, network, timeout, and rate limits cleanly', async () => {
    const basePayload = buildParseMoneyRequestPayload({
      message: 'Spent 100 on snacks',
      localDate: '2026-12-24',
      timezone: 'UTC',
      currencyCode: 'INR',
      accounts: ACCOUNTS,
      categories: CATEGORIES,
      paymentMethods: PAYMENT_METHODS,
      savingsPots: SAVINGS_POTS,
    });

    const unconfigured = await invokeParseMoneyMessage(basePayload, {
      client: makeInvokeClient({ isConfigured: () => false }),
    });
    expect(unconfigured.ok).toBe(false);
    if (!unconfigured.ok) expect(unconfigured.code).toBe('not_configured');

    const unauth = await invokeParseMoneyMessage(basePayload, {
      client: makeInvokeClient({ getAccessToken: async () => null }),
    });
    expect(unauth.ok).toBe(false);
    if (!unauth.ok) expect(unauth.code).toBe('unauthenticated');

    const offline = await invokeParseMoneyMessage(basePayload, {
      client: makeInvokeClient({ isOnline: async () => false }),
    });
    expect(offline.ok).toBe(false);
    if (!offline.ok) expect(offline.code).toBe('offline');

    const network = await invokeParseMoneyMessage(basePayload, {
      client: makeInvokeClient({
        invoke: async () => ({
          data: null,
          error: { name: 'FunctionsFetchError', message: 'Failed to fetch' },
        }),
      }),
    });
    expect(network.ok).toBe(false);
    if (!network.ok) expect(network.code).toBe('network');

    const rateLimited = await invokeParseMoneyMessage(basePayload, {
      client: makeInvokeClient({
        invoke: async () => ({
          data: null,
          error: { message: 'rate limit', context: { status: 429 } },
        }),
      }),
    });
    expect(rateLimited.ok).toBe(false);
    if (!rateLimited.ok) expect(rateLimited.code).toBe('rate_limited');

    const timedOut = await invokeParseMoneyMessage(basePayload, {
      timeoutMs: 15,
      client: makeInvokeClient({
        invoke: async () => new Promise(() => {}),
      }),
    });
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.code).toBe('timeout');

    const badShape = await invokeParseMoneyMessage(basePayload, {
      client: makeInvokeClient({
        invoke: async () => ({ data: { unexpected: true }, error: null }),
      }),
    });
    expect(badShape.ok).toBe(false);
    if (!badShape.ok) expect(badShape.code).toBe('invalid_response');
  });

  it('3. parses a single expense cleanly and passes exact function name and bearer header without retries', async () => {
    let invokeCount = 0;
    let seenFnName = '';
    let seenAuthHeader = '';

    const payload = buildParseMoneyRequestPayload({
      message: 'Spent ₹450 on groceries using HDFC Bank',
      localDate: '2026-12-24',
      timezone: 'Asia/Kolkata',
      currencyCode: 'INR',
      accounts: ACCOUNTS,
      categories: CATEGORIES,
      paymentMethods: PAYMENT_METHODS,
      savingsPots: SAVINGS_POTS,
    });

    const result = await invokeParseMoneyMessage(payload, {
      client: makeInvokeClient({
        invoke: async (fnName, opts) => {
          invokeCount += 1;
          seenFnName = fnName;
          seenAuthHeader = opts.headers.Authorization;
          return {
            data: {
              status: 'parsed',
              summary: 'Parsed 1 expense.',
              items: [
                {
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
                  note: null,
                  missingFields: [],
                  confidence: 'high',
                  ambiguityReason: null,
                },
              ],
              clarificationQuestions: [],
            },
            error: null,
          };
        },
      }),
    });

    expect(invokeCount).toBe(1);
    expect(seenFnName).toBe(PARSE_MONEY_MESSAGE_FUNCTION);
    expect(seenAuthHeader).toBe('Bearer test-jwt-token');
    expect(result.ok).toBe(true);
    if (result.ok) {
      const drafts = createReviewDraftsFromResponse(result.data, makeContext(), makeSequentialIdFactory());
      expect(drafts.length).toBe(1);
      const validation = validateReviewDraftForSave(drafts[0], makeContext());
      expect(validation.status).toBe('parsed');
      expect(validation.canSave).toBe(true);
      expect(validation.amountMinor).toBe(45000);
    }
  });

  it('4. supports multiple proposed operations and routes each to its existing financial action', async () => {
    const response: ParseMoneyResponsePayload = {
      status: 'parsed',
      summary: 'Parsed 4 operations.',
      items: [
        {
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
          note: null,
          missingFields: [],
          confidence: 'high',
          ambiguityReason: null,
        },
        {
          operation: 'income',
          amount: '15000',
          currencyCode: 'INR',
          date: '2026-12-24',
          title: 'Salary',
          categoryId: 'cat-salary',
          unresolvedCategoryName: null,
          sourceAccountId: null,
          destinationAccountId: 'acc-hdfc',
          paymentMethodId: 'pm-bank',
          savingsPotId: null,
          note: null,
          missingFields: [],
          confidence: 'high',
          ambiguityReason: null,
        },
        {
          operation: 'transfer',
          amount: '2000',
          currencyCode: 'INR',
          date: '2026-12-24',
          title: null,
          categoryId: null,
          unresolvedCategoryName: null,
          sourceAccountId: 'acc-cash',
          destinationAccountId: 'acc-hdfc',
          paymentMethodId: null,
          savingsPotId: null,
          note: null,
          missingFields: [],
          confidence: 'high',
          ambiguityReason: null,
        },
        {
          operation: 'pot_allocation',
          amount: '500',
          currencyCode: 'INR',
          date: '2026-12-24',
          title: null,
          categoryId: null,
          unresolvedCategoryName: null,
          sourceAccountId: 'acc-hdfc',
          destinationAccountId: null,
          paymentMethodId: null,
          savingsPotId: 'pot-emergency',
          note: null,
          missingFields: [],
          confidence: 'high',
          ambiguityReason: null,
        },
      ],
      clarificationQuestions: [],
    };

    const ctx = makeContext();
    const drafts = createReviewDraftsFromResponse(response, ctx, makeSequentialIdFactory());
    const { actions, calls } = makeMockActions();
    const outcome = await saveConfirmedReviewDrafts({
      drafts,
      context: ctx,
      actions,
      inFlightIds: new Set(),
    });

    expect(outcome.savedCount).toBe(4);
    expect(outcome.failedCount).toBe(0);
    expect(calls.map((c) => c.action)).toEqual([
      'createTransaction',
      'createTransaction',
      'createTransfer',
      'allocateToPot',
    ]);
  });

  it('5. never invents missing required fields and flags them as needs_clarification', () => {
    const response: ParseMoneyResponsePayload = {
      status: 'needs_clarification',
      summary: 'Missing details.',
      items: [
        {
          operation: 'expense',
          amount: null,
          currencyCode: 'INR',
          date: null,
          title: 'Coffee',
          categoryId: null,
          unresolvedCategoryName: 'Cafe',
          sourceAccountId: null,
          destinationAccountId: null,
          paymentMethodId: null,
          savingsPotId: null,
          note: null,
          missingFields: ['amount', 'date', 'categoryId', 'sourceAccountId'],
          confidence: 'high', // AI confidence must NOT bypass validation!
          ambiguityReason: null,
        },
      ],
      clarificationQuestions: [],
    };

    const drafts = createReviewDraftsFromResponse(response, makeContext(), makeSequentialIdFactory());
    expect(drafts[0].amountText).toBe('');
    expect(drafts[0].date).toBe('');
    expect(drafts[0].sourceAccountId).toBeNull();
    expect(drafts[0].categoryId).toBeNull();
    expect(drafts[0].paymentMethodId).toBeNull();
    expect(drafts[0].savingsPotId).toBeNull();

    const validation = validateReviewDraftForSave(drafts[0], makeContext());
    expect(validation.status).toBe('needs_clarification');
    expect(validation.canSave).toBe(false);
    expect(validation.issues.length > 0).toBe(true);
  });

  it('6. allows user correction of missing fields so the draft becomes valid and saveable', () => {
    const drafts = createReviewDraftsFromResponse(
      {
        status: 'needs_clarification',
        summary: 'Needs clarification.',
        items: [
          {
            operation: 'expense',
            amount: null,
            currencyCode: 'INR',
            date: null,
            title: 'Groceries',
            categoryId: null,
            unresolvedCategoryName: null,
            sourceAccountId: null,
            destinationAccountId: null,
            paymentMethodId: null,
            savingsPotId: null,
            note: null,
            missingFields: ['amount'],
            confidence: 'low',
            ambiguityReason: null,
          },
        ],
        clarificationQuestions: [],
      },
      makeContext(),
      makeSequentialIdFactory(),
    );

    expect(validateReviewDraftForSave(drafts[0], makeContext()).canSave).toBe(false);

    const corrected = {
      ...drafts[0],
      amountText: '450',
      date: '2026-12-24',
      categoryId: 'cat-food',
      sourceAccountId: 'acc-hdfc',
      paymentMethodId: 'pm-upi',
    };
    const result = validateReviewDraftForSave(corrected, makeContext());
    expect(result.status).toBe('parsed');
    expect(result.canSave).toBe(true);
    expect(result.amountMinor).toBe(45000);
  });

  it('7. rejects archived/unknown accounts and currency mismatches', () => {
    const ctx = makeContext();
    const mismatchDraft = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: 'Currency mismatch.',
        items: [
          {
            operation: 'expense',
            amount: '100',
            currencyCode: 'INR',
            date: '2026-12-24',
            title: 'Lunch',
            categoryId: 'cat-food',
            unresolvedCategoryName: null,
            sourceAccountId: 'acc-usd',
            destinationAccountId: null,
            paymentMethodId: 'pm-upi',
            savingsPotId: null,
            note: null,
            missingFields: [],
            confidence: 'high',
            ambiguityReason: null,
          },
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeSequentialIdFactory(),
    )[0];

    const mismatchValidation = validateReviewDraftForSave(mismatchDraft, ctx);
    expect(mismatchValidation.status).toBe('invalid');
    expect(mismatchValidation.canSave).toBe(false);

    const archivedDraft = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: 'Archived account.',
        items: [
          {
            operation: 'expense',
            amount: '100',
            currencyCode: 'INR',
            date: '2026-12-24',
            title: 'Lunch',
            categoryId: 'cat-food',
            unresolvedCategoryName: null,
            sourceAccountId: 'acc-archived',
            destinationAccountId: null,
            paymentMethodId: 'pm-upi',
            savingsPotId: null,
            note: null,
            missingFields: [],
            confidence: 'high',
            ambiguityReason: null,
          },
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeSequentialIdFactory(),
    )[0];
    expect(archivedDraft.sourceAccountId).toBeNull();
    expect(validateReviewDraftForSave(archivedDraft, ctx).canSave).toBe(false);
  });

  it('8. validates and saves credit card repayment via createTransfer', async () => {
    const ctx = makeContext();
    const drafts = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: 'Repayment.',
        items: [
          {
            operation: 'credit_card_repayment',
            amount: '1500',
            currencyCode: 'INR',
            date: '2026-12-24',
            title: null,
            categoryId: null,
            unresolvedCategoryName: null,
            sourceAccountId: 'acc-hdfc',
            destinationAccountId: 'acc-cc',
            paymentMethodId: null,
            savingsPotId: null,
            note: null,
            missingFields: [],
            confidence: 'high',
            ambiguityReason: null,
          },
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeSequentialIdFactory(),
    );

    const overDebt = { ...drafts[0], amountText: '5000' }; // exceeds ₹2,000 debt
    expect(validateReviewDraftForSave(overDebt, ctx).status).toBe('invalid');

    const { actions, calls } = makeMockActions();
    const result = await saveConfirmedReviewDrafts({
      drafts,
      context: ctx,
      actions,
      inFlightIds: new Set(),
    });
    expect(result.savedCount).toBe(1);
    expect(calls[0].action).toBe('createTransfer');
    expect((calls[0].input as { kind: string }).kind).toBe('credit_card_repayment');
  });

  it('9. validates savings pot allocation/release and blocks over-releasing', async () => {
    const ctx = makeContext();
    const releaseDrafts = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: 'Release from pot.',
        items: [
          {
            operation: 'pot_release',
            amount: '500',
            currencyCode: 'INR',
            date: '2026-12-24',
            title: null,
            categoryId: null,
            unresolvedCategoryName: null,
            sourceAccountId: null,
            destinationAccountId: 'acc-hdfc',
            paymentMethodId: null,
            savingsPotId: 'pot-emergency',
            note: null,
            missingFields: [],
            confidence: 'high',
            ambiguityReason: null,
          },
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeSequentialIdFactory(),
    );

    expect(validateReviewDraftForSave(releaseDrafts[0], ctx).canSave).toBe(true);
    expect(validateReviewDraftForSave({ ...releaseDrafts[0], amountText: '5000' }, ctx).status).toBe('invalid');

    const { actions, calls } = makeMockActions();
    const result = await saveConfirmedReviewDrafts({
      drafts: releaseDrafts,
      context: ctx,
      actions,
      inFlightIds: new Set(),
    });
    expect(result.savedCount).toBe(1);
    expect(calls[0].action).toBe('releaseFromPot');
  });

  it('10. prevents duplicate saves using in-flight locks and skips already-saved items', async () => {
    const ctx = makeContext();
    const drafts = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: 'One expense.',
        items: [
          {
            operation: 'expense',
            amount: '250',
            currencyCode: 'INR',
            date: '2026-12-24',
            title: 'Tea',
            categoryId: 'cat-food',
            unresolvedCategoryName: null,
            sourceAccountId: 'acc-hdfc',
            destinationAccountId: null,
            paymentMethodId: 'pm-upi',
            savingsPotId: null,
            note: null,
            missingFields: [],
            confidence: 'high',
            ambiguityReason: null,
          },
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeSequentialIdFactory(),
    );

    const { actions, calls } = makeMockActions();
    // Simulate active in-flight lock
    const locked = new Set<string>([drafts[0].idempotencyId]);
    const blockedResult = await saveConfirmedReviewDrafts({
      drafts,
      context: ctx,
      actions,
      inFlightIds: locked,
    });
    expect(blockedResult.savedCount).toBe(0);
    expect(blockedResult.skippedCount).toBe(1);
    expect(calls.length).toBe(0);

    // Simulate already-saved draft
    const alreadySaved = [{ ...drafts[0], saveStatus: 'saved' as const }];
    const rerunResult = await saveConfirmedReviewDrafts({
      drafts: alreadySaved,
      context: ctx,
      actions,
      inFlightIds: new Set(),
    });
    expect(rerunResult.savedCount).toBe(0);
    expect(rerunResult.skippedCount).toBe(1);
    expect(calls.length).toBe(0);
  });

  it('11. reports partial batch failures accurately without claiming full success', async () => {
    const ctx = makeContext();
    const drafts = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: 'Two items.',
        items: [
          {
            operation: 'expense',
            amount: '100',
            currencyCode: 'INR',
            date: '2026-12-24',
            title: 'Coffee',
            categoryId: 'cat-food',
            unresolvedCategoryName: null,
            sourceAccountId: 'acc-hdfc',
            destinationAccountId: null,
            paymentMethodId: 'pm-upi',
            savingsPotId: null,
            note: null,
            missingFields: [],
            confidence: 'high',
            ambiguityReason: null,
          },
          {
            operation: 'transfer',
            amount: '200',
            currencyCode: 'INR',
            date: '2026-12-24',
            title: null,
            categoryId: null,
            unresolvedCategoryName: null,
            sourceAccountId: 'acc-hdfc',
            destinationAccountId: 'acc-cash',
            paymentMethodId: null,
            savingsPotId: null,
            note: null,
            missingFields: [],
            confidence: 'high',
            ambiguityReason: null,
          },
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeSequentialIdFactory(),
    );

    const { actions } = makeMockActions({
      createTransfer: async () => {
        throw new Error('Transfer rejected by repository.');
      },
    });

    const outcome = await saveConfirmedReviewDrafts({
      drafts,
      context: ctx,
      actions,
      inFlightIds: new Set(),
    });
    expect(outcome.savedCount).toBe(1);
    expect(outcome.failedCount).toBe(1);
    expect(outcome.results[0].status).toBe('saved');
    expect(outcome.results[1].status).toBe('failed');
    expect(outcome.results[1].error).toBe('Transfer rejected by repository.');
  });

  it('12. disables live Gemini calls on the Coming Soon screen and keeps service/review modules safe', () => {
    const screenSrc = readFileSync(join(process.cwd(), 'src/app/assistant/index.tsx'), 'utf8');
    const serviceSrc = readFileSync(
      join(process.cwd(), 'src/services/assistant/moneyAssistantService.ts'),
      'utf8',
    );
    const reviewSrc = readFileSync(
      join(process.cwd(), 'src/services/assistant/moneyAssistantReview.ts'),
      'utf8',
    );

    // Coming Soon screen never invokes live parsing or saves transactions directly.
    expect(screenSrc.includes('Coming Soon')).toBe(true);
    expect(screenSrc.includes('invokeParseMoneyMessage')).toBe(false);
    expect(screenSrc.includes('saveConfirmedReviewDrafts')).toBe(false);
    expect(screenSrc.includes('createTransaction')).toBe(false);

    // Production kill-switch is disabled in the preserved service.
    expect(serviceSrc.includes('AI_MONEY_ASSISTANT_ENABLED = false')).toBe(true);

    // Never writes directly to SQLite or Supabase financial tables or exposes Gemini keys.
    for (const src of [screenSrc, serviceSrc, reviewSrc]) {
      expect(src.includes('GEMINI_API_KEY')).toBe(false);
      expect(src.includes('EXPO_PUBLIC_GEMINI')).toBe(false);
      expect(src.includes('supabase.from(')).toBe(false);
      expect(src.includes('executeSql')).toBe(false);
      expect(src.includes('runAsync')).toBe(false);
    }
  });
});
