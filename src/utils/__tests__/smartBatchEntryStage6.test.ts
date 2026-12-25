import { describe, expect, it } from 'bun:test';

import { FALLBACK_CURRENCIES } from '@/constants/currencies';
import {
  computeBatchSummary,
  createReviewDraftsFromResponse,
  groupDraftsByDateAndOperation,
  saveConfirmedReviewDrafts,
  validateReviewDraftForSave,
  type ExistingFinancialActions,
  type ReviewContext,
  type ReviewItemDraft,
} from '@/services/assistant/moneyAssistantReview';
import {
  buildParseMoneyRequestPayload,
  invokeParseMoneyMessage,
  MAX_ASSISTANT_BATCH_ITEMS,
  type InvokeParseClient,
  type ParseMoneyResponsePayload,
  type ProposedMoneyItemPayload,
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
    openingDebtMinor: 300_000, // ₹3,000 debt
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
];

const CATEGORIES: Category[] = [
  {
    id: 'cat-food',
    name: 'Food',
    type: 'expense',
    parentId: null,
    icon: 'restaurant-outline',
    color: '#10B981',
    imageUri: null,
    isDefault: true,
    isArchived: false,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'cat-travel',
    name: 'Travel',
    type: 'expense',
    parentId: null,
    icon: 'bus-outline',
    color: '#3B82F6',
    imageUri: null,
    isDefault: false,
    isArchived: false,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'cat-shop',
    name: 'Shopping',
    type: 'expense',
    parentId: null,
    icon: 'bag-outline',
    color: '#F59E0B',
    imageUri: null,
    isDefault: false,
    isArchived: false,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'cat-income',
    name: 'Freelance',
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
    id: 'pm-cash',
    name: 'Cash',
    icon: 'cash-outline',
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
];

const POT_OPERATIONS: SavingsPotOperation[] = [];

function makeContext(): ReviewContext {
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
  };
}

function makeItem(overrides: Partial<ProposedMoneyItemPayload>): ProposedMoneyItemPayload {
  return {
    operation: 'expense',
    amount: '100',
    currencyCode: 'INR',
    date: '2026-12-24',
    title: 'Expense',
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
    ...overrides,
  };
}

function makeIdFactory() {
  let i = 0;
  return () => `batch-id-${++i}`;
}

function validateAll(drafts: readonly ReviewItemDraft[], ctx: ReviewContext) {
  const map = new Map<string, ReturnType<typeof validateReviewDraftForSave>>();
  for (const draft of drafts) {
    map.set(draft.draftId, validateReviewDraftForSave(draft, ctx));
  }
  return map;
}

function makeMockActions(overrides?: Partial<ExistingFinancialActions>) {
  const savedIds: string[] = [];
  const calls: { action: string; id?: string }[] = [];
  const actions: ExistingFinancialActions = {
    createTransaction: async (input) => {
      calls.push({ action: 'createTransaction', id: input.id });
      savedIds.push(input.id ?? 'tx');
      return { id: input.id ?? 'tx' };
    },
    createTransfer: async (input) => {
      calls.push({ action: 'createTransfer', id: input.id });
      savedIds.push(input.id ?? 'tr');
      return { id: input.id ?? 'tr' };
    },
    allocateToPot: async (input) => {
      calls.push({ action: 'allocateToPot', id: input.id });
      savedIds.push(input.id ?? 'pot-alloc');
      return { id: input.id ?? 'pot-alloc' };
    },
    releaseFromPot: async (input) => {
      calls.push({ action: 'releaseFromPot', id: input.id });
      savedIds.push(input.id ?? 'pot-rel');
      return { id: input.id ?? 'pot-rel' };
    },
    ...overrides,
  };
  return { actions, savedIds, calls };
}

describe('Stage 6: Smart Batch Transaction Entry', () => {
  it('1. computes totals accurately for multiple expenses in one description', () => {
    const ctx = makeContext();
    const response: ParseMoneyResponsePayload = {
      status: 'parsed',
      summary: '3 expenses.',
      items: [
        makeItem({ amount: '250', title: 'Food', categoryId: 'cat-food', date: '2026-12-23' }),
        makeItem({ amount: '120', title: 'Bus travel', categoryId: 'cat-travel', date: '2026-12-23' }),
        makeItem({ amount: '500', title: 'Shopping', categoryId: 'cat-shop', date: '2026-12-23' }),
      ],
      clarificationQuestions: [],
    };
    const drafts = createReviewDraftsFromResponse(response, ctx, makeIdFactory());
    const summary = computeBatchSummary(drafts, validateAll(drafts, ctx));

    expect(summary.totalCount).toBe(3);
    expect(summary.readyCount).toBe(3);
    expect(summary.needsClarificationCount).toBe(0);
    expect(summary.invalidCount).toBe(0);
    expect(summary.currencyTotals).toEqual([
      {
        currencyCode: 'INR',
        incomeMinor: 0,
        expenseMinor: 87_000, // ₹870
        incomeCount: 0,
        expenseCount: 3,
      },
    ]);
  });

  it('2. computes totals accurately for multiple incomes in one description', () => {
    const ctx = makeContext();
    const drafts = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: '2 incomes.',
        items: [
          makeItem({
            operation: 'income',
            amount: '2000',
            title: 'Client A',
            categoryId: 'cat-income',
            sourceAccountId: null,
            destinationAccountId: 'acc-hdfc',
            paymentMethodId: 'pm-bank',
          }),
          makeItem({
            operation: 'income',
            amount: '1500.50',
            title: 'Client B',
            categoryId: 'cat-income',
            sourceAccountId: null,
            destinationAccountId: 'acc-cash',
            paymentMethodId: 'pm-cash',
          }),
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeIdFactory(),
    );
    const summary = computeBatchSummary(drafts, validateAll(drafts, ctx));
    expect(summary.readyCount).toBe(2);
    expect(summary.currencyTotals[0].incomeMinor).toBe(350_050);
    expect(summary.currencyTotals[0].expenseMinor).toBe(0);
    expect(summary.currencyTotals[0].incomeCount).toBe(2);
  });

  it('3. handles mixed income and expense batches across currencies without merging them', () => {
    const ctx = makeContext();
    const drafts = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: 'Mixed batch.',
        items: [
          makeItem({ amount: '250', title: 'Food', currencyCode: 'INR', sourceAccountId: 'acc-hdfc' }),
          makeItem({
            operation: 'income',
            amount: '2000',
            title: 'Client',
            currencyCode: 'INR',
            categoryId: 'cat-income',
            sourceAccountId: null,
            destinationAccountId: 'acc-hdfc',
            paymentMethodId: 'pm-bank',
          }),
          makeItem({
            amount: '25',
            title: 'Cloud hosting',
            currencyCode: 'USD',
            sourceAccountId: 'acc-usd',
            paymentMethodId: 'pm-bank',
          }),
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeIdFactory(),
    );
    const summary = computeBatchSummary(drafts, validateAll(drafts, ctx));
    expect(summary.currencyTotals.length).toBe(2);
    expect(summary.currencyTotals[0]).toEqual({
      currencyCode: 'INR',
      incomeMinor: 200_000,
      expenseMinor: 25_000,
      incomeCount: 1,
      expenseCount: 1,
    });
    expect(summary.currencyTotals[1]).toEqual({
      currencyCode: 'USD',
      incomeMinor: 0,
      expenseMinor: 2_500,
      incomeCount: 0,
      expenseCount: 1,
    });
  });

  it('4. groups different transaction dates most-recent-first with unknown dates last and sorts by operation type', () => {
    const ctx = makeContext();
    const drafts = createReviewDraftsFromResponse(
      {
        status: 'needs_clarification',
        summary: 'Multiple dates.',
        items: [
          makeItem({ amount: '120', title: 'Bus', date: '2026-12-23' }),
          makeItem({ amount: '50', title: 'Snack', date: null }),
          makeItem({ amount: '250', title: 'Dinner', date: '2026-12-24' }),
          makeItem({
            operation: 'income',
            amount: '2000',
            title: 'Client',
            date: '2026-12-24',
            categoryId: 'cat-income',
            sourceAccountId: null,
            destinationAccountId: 'acc-hdfc',
            paymentMethodId: 'pm-bank',
          }),
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeIdFactory(),
    );

    const groups = groupDraftsByDateAndOperation(drafts, validateAll(drafts, ctx));
    expect(groups.map((g) => g.dateKey)).toEqual(['2026-12-24', '2026-12-23', '__unknown__']);
    expect(groups[2].isUnknownDate).toBe(true);
    // Within 2026-12-24, income sorts before expense.
    expect(groups[0].items.map((x) => x.draft.operation)).toEqual(['income', 'expense']);
  });

  it('5. excludes transfers, credit-card repayments, and savings-pot operations from income/expense totals', () => {
    const ctx = makeContext();
    const drafts = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: 'Mixed operation types.',
        items: [
          makeItem({ amount: '500', title: 'Food' }),
          makeItem({
            operation: 'transfer',
            amount: '2000',
            title: null,
            categoryId: null,
            sourceAccountId: 'acc-cash',
            destinationAccountId: 'acc-hdfc',
            paymentMethodId: null,
          }),
          makeItem({
            operation: 'credit_card_repayment',
            amount: '1500',
            title: null,
            categoryId: null,
            sourceAccountId: 'acc-hdfc',
            destinationAccountId: 'acc-cc',
            paymentMethodId: null,
          }),
          makeItem({
            operation: 'pot_allocation',
            amount: '500',
            title: null,
            categoryId: null,
            sourceAccountId: 'acc-hdfc',
            destinationAccountId: null,
            paymentMethodId: null,
            savingsPotId: 'pot-emergency',
          }),
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeIdFactory(),
    );

    const summary = computeBatchSummary(drafts, validateAll(drafts, ctx));
    expect(summary.readyCount).toBe(4);
    expect(summary.nonCashFlowIncludedCount).toBe(3);
    expect(summary.currencyTotals[0].expenseMinor).toBe(50_000); // Only the ₹500 expense
    expect(summary.currencyTotals[0].incomeMinor).toBe(0);
  });

  it('6. accepts exactly MAX_ASSISTANT_BATCH_ITEMS (20) and rejects >20 with batch_limit_exceeded without silent truncation', async () => {
    const payload = buildParseMoneyRequestPayload({
      message: 'Twenty expenses',
      localDate: '2026-12-24',
      timezone: 'UTC',
      currencyCode: 'INR',
      accounts: ACCOUNTS,
      categories: CATEGORIES,
      paymentMethods: PAYMENT_METHODS,
      savingsPots: SAVINGS_POTS,
    });

    const makeClientWithCount = (count: number): InvokeParseClient => ({
      isConfigured: () => true,
      isOnline: async () => true,
      getAccessToken: async () => 'jwt',
      invoke: async () => ({
        data: {
          status: 'parsed',
          summary: `${count} items`,
          items: Array.from({ length: count }, (_, idx) =>
            makeItem({ amount: '10', title: `Item ${idx + 1}` }),
          ),
          clarificationQuestions: [],
        },
        error: null,
      }),
    });

    const ok20 = await invokeParseMoneyMessage(payload, {
      client: makeClientWithCount(MAX_ASSISTANT_BATCH_ITEMS),
    });
    expect(ok20.ok).toBe(true);
    if (ok20.ok) expect(ok20.data.items.length).toBe(MAX_ASSISTANT_BATCH_ITEMS);

    const over20 = await invokeParseMoneyMessage(payload, {
      client: makeClientWithCount(MAX_ASSISTANT_BATCH_ITEMS + 1),
    });
    expect(over20.ok).toBe(false);
    if (!over20.ok) {
      expect(over20.code).toBe('batch_limit_exceeded');
      expect(over20.message.includes(String(MAX_ASSISTANT_BATCH_ITEMS))).toBe(true);
      expect(over20.message.toLowerCase().includes('split')).toBe(true);
    }

    const explicitExceededClient: InvokeParseClient = {
      isConfigured: () => true,
      isOnline: async () => true,
      getAccessToken: async () => 'jwt',
      invoke: async () => ({
        data: {
          status: 'batch_limit_exceeded',
          summary: 'Your description contains more than 20 operations. Please split it into smaller batches.',
          items: [],
          clarificationQuestions: ['Please split into smaller batches of up to 20 operations.'],
        },
        error: null,
      }),
    };
    const explicitExceeded = await invokeParseMoneyMessage(payload, {
      client: explicitExceededClient,
    });
    expect(explicitExceeded.ok).toBe(false);
    if (!explicitExceeded.ok) {
      expect(explicitExceeded.code).toBe('batch_limit_exceeded');
      expect(explicitExceeded.message.toLowerCase().includes('split')).toBe(true);
    }

    const vagueExceededWithStrayItems: InvokeParseClient = {
      isConfigured: () => true,
      isOnline: async () => true,
      getAccessToken: async () => 'jwt',
      invoke: async () => ({
        data: {
          status: 'batch_limit_exceeded',
          summary: 'Limit hit.',
          items: [makeItem({ amount: '10', title: 'Stray item' })],
          clarificationQuestions: [],
        },
        error: null,
      }),
    };
    const vagueExceeded = await invokeParseMoneyMessage(payload, {
      client: vagueExceededWithStrayItems,
    });
    expect(vagueExceeded.ok).toBe(false);
    if (!vagueExceeded.ok) {
      expect(vagueExceeded.code).toBe('batch_limit_exceeded');
      expect(vagueExceeded.message.toLowerCase().includes('split')).toBe(true);
      expect(vagueExceeded.message.includes(String(MAX_ASSISTANT_BATCH_ITEMS))).toBe(true);
    }
  });

  it('7. editing one proposal preserves all others and updates totals immediately', () => {
    const ctx = makeContext();
    const initial = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: 'Two items.',
        items: [
          makeItem({ amount: '200', title: 'Food' }),
          makeItem({ amount: '300', title: 'Shopping', categoryId: 'cat-shop' }),
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeIdFactory(),
    );

    const updated = initial.map((d, idx) =>
      idx === 0 ? { ...d, amountText: '450', title: 'Groceries' } : d,
    );
    expect(updated[1]).toEqual(initial[1]); // Other proposal untouched
    const summary = computeBatchSummary(updated, validateAll(updated, ctx));
    expect(summary.currencyTotals[0].expenseMinor).toBe(75_000); // ₹450 + ₹300
  });

  it('8. excluding an item removes it from totals and skips it during batch save', async () => {
    const ctx = makeContext();
    const drafts = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: 'Two items.',
        items: [
          makeItem({ amount: '200', title: 'Keep' }),
          makeItem({ amount: '800', title: 'Skip' }),
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeIdFactory(),
    );
    drafts[1] = { ...drafts[1], included: false };

    const summary = computeBatchSummary(drafts, validateAll(drafts, ctx));
    expect(summary.includedCount).toBe(1);
    expect(summary.excludedCount).toBe(1);
    expect(summary.currencyTotals[0].expenseMinor).toBe(20_000);

    const { actions, calls } = makeMockActions();
    const res = await saveConfirmedReviewDrafts({
      drafts,
      context: ctx,
      actions,
      inFlightIds: new Set(),
    });
    expect(res.savedCount).toBe(1);
    expect(res.skippedCount).toBe(1);
    expect(calls.length).toBe(1);
  });

  it('9. counts invalid and unresolved items separately and blocks saving them', async () => {
    const ctx = makeContext();
    const drafts = createReviewDraftsFromResponse(
      {
        status: 'needs_clarification',
        summary: 'Mixed validity.',
        items: [
          makeItem({ amount: '150', title: 'Valid' }),
          makeItem({ amount: null, title: 'Missing amount' }),
          makeItem({ amount: '100', title: 'Wrong currency', sourceAccountId: 'acc-usd' }),
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeIdFactory(),
    );

    const validations = validateAll(drafts, ctx);
    const summary = computeBatchSummary(drafts, validations);
    expect(summary.readyCount).toBe(1);
    expect(summary.needsClarificationCount).toBe(1);
    expect(summary.invalidCount).toBe(1);
    expect(summary.currencyTotals[0].expenseMinor).toBe(15_000); // Only valid item counted

    const { actions, calls } = makeMockActions();
    const res = await saveConfirmedReviewDrafts({
      drafts,
      context: ctx,
      actions,
      inFlightIds: new Set(),
    });
    expect(res.savedCount).toBe(1);
    expect(res.failedCount).toBe(2);
    expect(calls.length).toBe(1);
  });

  it('10. prevents duplicate saves and retries only failed items without duplicating succeeded ones', async () => {
    const ctx = makeContext();
    const drafts = createReviewDraftsFromResponse(
      {
        status: 'parsed',
        summary: 'Two expenses.',
        items: [
          makeItem({ amount: '200', title: 'First' }),
          makeItem({ amount: '300', title: 'Second' }),
        ],
        clarificationQuestions: [],
      },
      ctx,
      makeIdFactory(),
    );

    const inFlight = new Set<string>();
    const firstAttemptCalls: string[] = [];
    let attempt = 0;

    const actions: ExistingFinancialActions = {
      createTransaction: async (input) => {
        firstAttemptCalls.push(input.id ?? '');
        attempt += 1;
        if (attempt === 2) {
          throw new Error('Temporary write error');
        }
        return { id: input.id ?? '' };
      },
      createTransfer: async (input) => ({ id: input.id ?? '' }),
      allocateToPot: async (input) => ({ id: input.id ?? '' }),
      releaseFromPot: async (input) => ({ id: input.id ?? '' }),
    };

    const statusById = new Map<string, ReviewItemDraft['saveStatus']>();
    const firstOutcome = await saveConfirmedReviewDrafts({
      drafts,
      context: ctx,
      actions,
      inFlightIds: inFlight,
      onItemStatusChange: (id, status) => statusById.set(id, status),
    });

    expect(firstOutcome.savedCount).toBe(1);
    expect(firstOutcome.failedCount).toBe(1);

    // Update drafts to reflect first-attempt outcomes before retry.
    const afterFirst = drafts.map((d) => ({
      ...d,
      saveStatus: statusById.get(d.draftId) ?? d.saveStatus,
    }));

    const retryCalls: string[] = [];
    const retryOutcome = await saveConfirmedReviewDrafts({
      drafts: afterFirst,
      context: ctx,
      actions: {
        ...actions,
        createTransaction: async (input) => {
          retryCalls.push(input.id ?? '');
          return { id: input.id ?? '' };
        },
      },
      inFlightIds: inFlight,
    });

    expect(retryOutcome.savedCount).toBe(1);
    expect(retryOutcome.failedCount).toBe(0);
    expect(retryOutcome.skippedCount).toBe(1);
    // Only the failed item's stable idempotency ID was retried!
    expect(retryCalls).toEqual([drafts[1].idempotencyId]);
    expect(retryCalls.includes(drafts[0].idempotencyId)).toBe(false);
  });
});
