import { describe, expect, test } from 'bun:test';

import type { Account, Category, PaymentMethodRecord } from '@/types/models';
import {
  buildAccountDefaultKey,
  buildCategoryDefaultKey,
  buildCurrencyDefaultKey,
  buildPaymentMethodDefaultKey,
  clearSmartDefaults,
  createEmptySmartDefaultsState,
  getPreferredTransactionDefaults,
  getSmartDefaultId,
  isValidSmartDefaultKey,
  loadSmartDefaults,
  parseSmartDefaultsState,
  recordAndPersistTransactionSmartDefaults,
  recordStreakSelection,
  recordTransactionSmartDefaults,
  resetSmartDefaultSlot,
  resolveAccountDefaultWithLegacyFallback,
  saveSmartDefaults,
  serializeSmartDefaultsState,
  shouldRecordSmartDefaults,
  SMART_DEFAULTS_STORAGE_KEY,
  type SmartDefaultsStorageAdapter,
} from '@/utils/smartDefaults';

function createMemoryStorage(initial?: Record<string, string>): SmartDefaultsStorageAdapter & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getItem: async (key) => data.get(key) ?? null,
    setItem: async (key, value) => {
      data.set(key, value);
    },
    removeItem: async (key) => {
      data.delete(key);
    },
  };
}

const now = '2026-12-24T00:00:00.000Z';

function makeAccount(overrides: Partial<Account> & Pick<Account, 'id' | 'name' | 'type' | 'currencyCode'>): Account {
  return {
    isSavingsAccount: false,
    openingBalanceMinor: 0,
    openingDebtMinor: 0,
    creditLimitMinor: null,
    includeInNetWorth: true,
    icon: 'wallet',
    color: '#10B981',
    sortOrder: 0,
    isDefault: false,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeCategory(overrides: Partial<Category> & Pick<Category, 'id' | 'name' | 'type'>): Category {
  return {
    parentId: null,
    icon: 'tag',
    color: '#10B981',
    imageUri: null,
    isDefault: false,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makePm(overrides: Partial<PaymentMethodRecord> & Pick<PaymentMethodRecord, 'id' | 'name'>): PaymentMethodRecord {
  return {
    icon: 'wallet',
    imageUri: null,
    isBuiltin: true,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const accounts: Account[] = [
  makeAccount({ id: 'acc-cash-inr', name: 'Cash', type: 'cash', currencyCode: 'INR', isDefault: true }),
  makeAccount({ id: 'acc-bank-inr', name: 'Bank', type: 'bank', currencyCode: 'INR' }),
  makeAccount({ id: 'acc-wallet-inr', name: 'Wallet', type: 'wallet', currencyCode: 'INR' }),
  makeAccount({ id: 'acc-card-inr', name: 'Card', type: 'credit_card', currencyCode: 'INR' }),
  makeAccount({ id: 'acc-bank-usd', name: 'US Bank', type: 'bank', currencyCode: 'USD', isDefault: true }),
  makeAccount({ id: 'acc-cash-usd', name: 'US Cash', type: 'cash', currencyCode: 'USD' }),
  makeAccount({ id: 'acc-arch-inr', name: 'Old Bank', type: 'bank', currencyCode: 'INR', isArchived: true }),
];

const categories: Category[] = [
  makeCategory({ id: 'cat-food', name: 'Food', type: 'expense' }),
  makeCategory({ id: 'cat-travel', name: 'Travel', type: 'expense' }),
  makeCategory({ id: 'cat-bills', name: 'Bills', type: 'expense' }),
  makeCategory({ id: 'cat-arch-exp', name: 'Archived Expense', type: 'expense', isArchived: true }),
  makeCategory({ id: 'cat-salary', name: 'Salary', type: 'income' }),
  makeCategory({ id: 'cat-bonus', name: 'Bonus', type: 'income' }),
];

const paymentMethods: PaymentMethodRecord[] = [
  makePm({ id: 'pm-upi', name: 'UPI' }),
  makePm({ id: 'pm-cash', name: 'Cash' }),
  makePm({ id: 'pm-card', name: 'Card' }),
  makePm({ id: 'pm-arch', name: 'Archived PM', isArchived: true }),
];

const eligibility = { accounts, categories, paymentMethods };

describe('smartDefaults engine (Stage 1)', () => {
  test('1. first selection establishes a default when none exists', () => {
    const slot = recordStreakSelection(undefined, 'acc-cash-inr');
    expect(slot).toEqual({
      activeDefaultId: 'acc-cash-inr',
      pendingCandidateId: null,
      consecutiveCount: 0,
    });
  });

  test('2. one different selection does not change an existing default', () => {
    const initial = recordStreakSelection(undefined, 'acc-cash-inr');
    const afterOne = recordStreakSelection(initial, 'acc-bank-inr');
    expect(afterOne).toEqual({
      activeDefaultId: 'acc-cash-inr',
      pendingCandidateId: 'acc-bank-inr',
      consecutiveCount: 1,
    });
  });

  test('3. two consecutive different selections promote the new default', () => {
    let slot = recordStreakSelection(undefined, 'acc-cash-inr');
    slot = recordStreakSelection(slot, 'acc-bank-inr');
    expect(slot.activeDefaultId).toBe('acc-cash-inr');
    slot = recordStreakSelection(slot, 'acc-bank-inr');
    expect(slot).toEqual({
      activeDefaultId: 'acc-bank-inr',
      pendingCandidateId: null,
      consecutiveCount: 0,
    });
  });

  test('4. returning to the current default cancels the pending candidate', () => {
    let slot = recordStreakSelection(undefined, 'acc-cash-inr');
    slot = recordStreakSelection(slot, 'acc-bank-inr');
    slot = recordStreakSelection(slot, 'acc-cash-inr');
    expect(slot).toEqual({
      activeDefaultId: 'acc-cash-inr',
      pendingCandidateId: null,
      consecutiveCount: 0,
    });
    // A subsequent Bank selection only starts a fresh count of 1
    slot = recordStreakSelection(slot, 'acc-bank-inr');
    expect(slot.activeDefaultId).toBe('acc-cash-inr');
    expect(slot.pendingCandidateId).toBe('acc-bank-inr');
    expect(slot.consecutiveCount).toBe(1);
  });

  test('5. choosing a third value replaces the pending candidate', () => {
    let slot = recordStreakSelection(undefined, 'acc-cash-inr');
    slot = recordStreakSelection(slot, 'acc-bank-inr');
    slot = recordStreakSelection(slot, 'acc-wallet-inr');
    expect(slot).toEqual({
      activeDefaultId: 'acc-cash-inr',
      pendingCandidateId: 'acc-wallet-inr',
      consecutiveCount: 1,
    });
    slot = recordStreakSelection(slot, 'acc-wallet-inr');
    expect(slot.activeDefaultId).toBe('acc-wallet-inr');
  });

  test('6. expense and income categories remain separate', () => {
    let state = createEmptySmartDefaultsState();
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'INR', categoryId: 'cat-food', accountId: 'acc-cash-inr', paymentMethodId: 'pm-upi' },
      eligibility,
    );
    state = recordTransactionSmartDefaults(
      state,
      { type: 'income', currencyCode: 'INR', categoryId: 'cat-salary', accountId: 'acc-bank-inr', paymentMethodId: 'pm-cash' },
      eligibility,
    );
    // Two travel expenses promote expense category without touching income category
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'INR', categoryId: 'cat-travel', accountId: 'acc-cash-inr', paymentMethodId: 'pm-upi' },
      eligibility,
    );
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'INR', categoryId: 'cat-travel', accountId: 'acc-cash-inr', paymentMethodId: 'pm-upi' },
      eligibility,
    );

    expect(getSmartDefaultId(state, buildCategoryDefaultKey('expense'))).toBe('cat-travel');
    expect(getSmartDefaultId(state, buildCategoryDefaultKey('income'))).toBe('cat-salary');
  });

  test('7. different currencies remain separate and track transaction currency with streak rule', () => {
    let state = createEmptySmartDefaultsState();
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'INR', categoryId: 'cat-food', accountId: 'acc-cash-inr', paymentMethodId: 'pm-upi' },
      eligibility,
    );
    // One USD transaction does not promote USD over INR
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'USD', categoryId: 'cat-food', accountId: 'acc-bank-usd', paymentMethodId: 'pm-upi' },
      eligibility,
    );
    expect(getSmartDefaultId(state, buildCurrencyDefaultKey())).toBe('INR');
    expect(getSmartDefaultId(state, buildAccountDefaultKey('expense', 'INR'))).toBe('acc-cash-inr');
    expect(getSmartDefaultId(state, buildAccountDefaultKey('expense', 'USD'))).toBe('acc-bank-usd');

    // Second consecutive USD transaction promotes transaction currency to USD
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'USD', categoryId: 'cat-food', accountId: 'acc-cash-usd', paymentMethodId: 'pm-upi' },
      eligibility,
    );
    expect(getSmartDefaultId(state, buildCurrencyDefaultKey())).toBe('USD');
    // INR account default remains untouched
    expect(getSmartDefaultId(state, buildAccountDefaultKey('expense', 'INR'))).toBe('acc-cash-inr');
    // USD account default stays Bank because Cash was only picked once
    expect(getSmartDefaultId(state, buildAccountDefaultKey('expense', 'USD'))).toBe('acc-bank-usd');
  });

  test('8. account scopes remain separate by transaction type and currency', () => {
    let state = createEmptySmartDefaultsState();
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'INR', accountId: 'acc-card-inr' },
      eligibility,
    );
    state = recordTransactionSmartDefaults(
      state,
      { type: 'income', currencyCode: 'INR', accountId: 'acc-bank-inr' },
      eligibility,
    );
    // Credit card cannot be promoted for income
    state = recordTransactionSmartDefaults(
      state,
      { type: 'income', currencyCode: 'INR', accountId: 'acc-card-inr' },
      eligibility,
    );
    state = recordTransactionSmartDefaults(
      state,
      { type: 'income', currencyCode: 'INR', accountId: 'acc-card-inr' },
      eligibility,
    );

    expect(getSmartDefaultId(state, buildAccountDefaultKey('expense', 'INR'))).toBe('acc-card-inr');
    expect(getSmartDefaultId(state, buildAccountDefaultKey('income', 'INR'))).toBe('acc-bank-inr');
  });

  test('9. payment method preferences remain scoped by transaction type and follow streak rule', () => {
    let state = createEmptySmartDefaultsState();
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'INR', paymentMethodId: 'pm-upi' },
      eligibility,
    );
    state = recordTransactionSmartDefaults(
      state,
      { type: 'income', currencyCode: 'INR', paymentMethodId: 'pm-cash' },
      eligibility,
    );
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'INR', paymentMethodId: 'pm-card' },
      eligibility,
    );
    expect(getSmartDefaultId(state, buildPaymentMethodDefaultKey('expense'))).toBe('pm-upi');
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'INR', paymentMethodId: 'pm-card' },
      eligibility,
    );
    expect(getSmartDefaultId(state, buildPaymentMethodDefaultKey('expense'))).toBe('pm-card');
    expect(getSmartDefaultId(state, buildPaymentMethodDefaultKey('income'))).toBe('pm-cash');
  });

  test('10. invalid, missing, wrong-type, wrong-currency, or archived IDs cannot be promoted', () => {
    let state = createEmptySmartDefaultsState();
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'INR', categoryId: 'cat-food', accountId: 'acc-cash-inr', paymentMethodId: 'pm-upi' },
      eligibility,
    );
    // Repeat archived/invalid values twice each — none should promote
    for (let i = 0; i < 2; i += 1) {
      state = recordTransactionSmartDefaults(
        state,
        {
          type: 'expense',
          currencyCode: 'INR',
          categoryId: 'cat-arch-exp',
          accountId: 'acc-arch-inr',
          paymentMethodId: 'pm-arch',
        },
        eligibility,
      );
      state = recordTransactionSmartDefaults(
        state,
        {
          type: 'expense',
          currencyCode: 'INR',
          categoryId: 'cat-salary', // income category used on expense
          accountId: 'acc-bank-usd', // USD account used on INR
          paymentMethodId: 'pm-does-not-exist',
        },
        eligibility,
      );
    }

    const preferred = getPreferredTransactionDefaults(state, {
      type: 'expense',
      currencyCode: 'INR',
      eligibility,
    });
    expect(preferred).toEqual({
      currencyCode: 'INR',
      categoryId: 'cat-food',
      accountId: 'acc-cash-inr',
      paymentMethodId: 'pm-upi',
    });

    // Lookup also suppresses an ID if the record later becomes archived
    const archivedAfter = {
      accounts: accounts.map((a) => (a.id === 'acc-cash-inr' ? { ...a, isArchived: true } : a)),
      categories,
      paymentMethods,
    };
    const afterArchive = getPreferredTransactionDefaults(state, {
      type: 'expense',
      currencyCode: 'INR',
      eligibility: archivedAfter,
    });
    expect(afterArchive.accountId).toBeNull();
  });

  test('11. failed, cancelled, edit, and delete operations must not record defaults', () => {
    expect(shouldRecordSmartDefaults({ operation: 'create', succeeded: true })).toBe(true);
    expect(shouldRecordSmartDefaults({ operation: 'create', succeeded: false })).toBe(false);
    expect(
      shouldRecordSmartDefaults({ operation: 'create', succeeded: true, cancelled: true }),
    ).toBe(false);
    expect(shouldRecordSmartDefaults({ operation: 'edit', succeeded: true })).toBe(false);
    expect(shouldRecordSmartDefaults({ operation: 'delete', succeeded: true })).toBe(false);
  });

  test('12. corrupted, outdated, or malformed stored JSON recovers safely', async () => {
    const payloads = [
      null,
      '',
      '{not valid json',
      '[]',
      '"string"',
      JSON.stringify({ version: 99, slots: {} }),
      JSON.stringify({ version: 1, slots: 'bad' }),
      JSON.stringify({
        version: 1,
        slots: {
          'expense:savings_pot': { activeDefaultId: 'pot-1', pendingCandidateId: null, consecutiveCount: 0 },
          'expense:INR:account': { activeDefaultId: 'acc-bank-inr', pendingCandidateId: 'acc-cash-inr', consecutiveCount: 5 },
          'transaction:currency': { activeDefaultId: 'INVALID', pendingCandidateId: null, consecutiveCount: 0 },
          'unknown:key': { activeDefaultId: 'foo', pendingCandidateId: null, consecutiveCount: 0 },
        },
      }),
    ];

    for (const raw of payloads.slice(0, 7)) {
      expect(parseSmartDefaultsState(raw)).toEqual(createEmptySmartDefaultsState());
    }

    const sanitized = parseSmartDefaultsState(payloads[7]);
    expect(Object.keys(sanitized.slots)).toEqual(['expense:INR:account']);
    // Count clamped below promotion threshold (1)
    expect(sanitized.slots['expense:INR:account']).toEqual({
      activeDefaultId: 'acc-bank-inr',
      pendingCandidateId: 'acc-cash-inr',
      consecutiveCount: 1,
    });

    const failingStorage: SmartDefaultsStorageAdapter = {
      getItem: async () => {
        throw new Error('disk failure');
      },
      setItem: async () => {},
      removeItem: async () => {},
    };
    expect(await loadSmartDefaults(failingStorage)).toEqual(createEmptySmartDefaultsState());
  });

  test('13. clearing removes only the new smart defaults preference key', async () => {
    const legacyKey = 'binro_last_used_account_by_type_currency';
    const otherKey = 'binro_home_signin_reminder_dismissed';
    const storage = createMemoryStorage({
      [legacyKey]: JSON.stringify({ 'expense:INR': 'acc-bank-inr' }),
      [otherKey]: 'true',
    });

    const next = await recordAndPersistTransactionSmartDefaults(
      { type: 'expense', currencyCode: 'INR', accountId: 'acc-cash-inr', categoryId: 'cat-food' },
      eligibility,
      storage,
    );
    expect(next.slots['expense:INR:account']?.activeDefaultId).toBe('acc-cash-inr');
    expect(storage.data.has(SMART_DEFAULTS_STORAGE_KEY)).toBe(true);

    await clearSmartDefaults(storage);
    expect(storage.data.has(SMART_DEFAULTS_STORAGE_KEY)).toBe(false);
    expect(storage.data.get(legacyKey)).toBe(JSON.stringify({ 'expense:INR': 'acc-bank-inr' }));
    expect(storage.data.get(otherKey)).toBe('true');
  });

  test('14. savings pots and sensitive transaction details are never stored or accepted', async () => {
    expect(isValidSmartDefaultKey('expense:savingsPotId')).toBe(false);
    expect(isValidSmartDefaultKey('expense:INR:savings_pot')).toBe(false);
    expect(isValidSmartDefaultKey('savings_pot')).toBe(false);
    expect(isValidSmartDefaultKey('expense:amount')).toBe(false);
    expect(isValidSmartDefaultKey('expense:title')).toBe(false);
    expect(isValidSmartDefaultKey('expense:note')).toBe(false);

    const storage = createMemoryStorage();
    const state = recordTransactionSmartDefaults(
      createEmptySmartDefaultsState(),
      {
        type: 'expense',
        currencyCode: 'INR',
        categoryId: 'cat-food',
        accountId: 'acc-cash-inr',
        paymentMethodId: 'pm-upi',
        // Simulate accidental extra runtime fields
        ...({
          savingsPotId: 'pot-secret',
          amountMinor: 50000,
          title: 'Secret Lunch',
          note: 'Private note',
        } as Record<string, unknown>),
      },
      eligibility,
    );

    await saveSmartDefaults(state, storage);
    const serialized = storage.data.get(SMART_DEFAULTS_STORAGE_KEY) ?? '';
    expect(serialized).not.toContain('pot-secret');
    expect(serialized).not.toContain('savingsPot');
    expect(serialized).not.toContain('50000');
    expect(serialized).not.toContain('Secret Lunch');
    expect(serialized).not.toContain('Private note');

    const loaded = await loadSmartDefaults(storage);
    expect(serializeSmartDefaultsState(loaded)).toBe(serialized);

    const afterReset = resetSmartDefaultSlot(loaded, buildCategoryDefaultKey('expense'));
    expect(getSmartDefaultId(afterReset, buildCategoryDefaultKey('expense'))).toBeNull();
  });

  test('15. legacy fallback helper lets smart defaults take precedence without being overridden', () => {
    const legacyMap = { 'expense:INR': 'acc-bank-inr' };

    // Before smart defaults exist: legacy eligible value can seed initial selection
    expect(
      resolveAccountDefaultWithLegacyFallback({
        smartDefaults: createEmptySmartDefaultsState(),
        legacyLastUsedAccountMap: legacyMap,
        type: 'expense',
        currencyCode: 'INR',
        accounts,
      }),
    ).toBe('acc-bank-inr');

    // Once smart defaults holds an active default: legacy 1-save map does NOT override it
    const smartState = recordTransactionSmartDefaults(
      createEmptySmartDefaultsState(),
      { type: 'expense', currencyCode: 'INR', accountId: 'acc-cash-inr' },
      eligibility,
    );
    expect(
      resolveAccountDefaultWithLegacyFallback({
        smartDefaults: smartState,
        legacyLastUsedAccountMap: legacyMap,
        type: 'expense',
        currencyCode: 'INR',
        accounts,
      }),
    ).toBe('acc-cash-inr');
  });
});
