import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Account, Category, PaymentMethodRecord } from '@/types/models';
import {
  buildAccountDefaultKey,
  buildRepaymentCardDefaultKey,
  buildRepaymentSourceDefaultKey,
  buildTransferCurrencyDefaultKey,
  buildTransferDestinationDefaultKey,
  buildTransferPairDefaultKey,
  buildTransferSourceDefaultKey,
  createEmptySmartDefaultsState,
  encodeAccountPair,
  getPreferredRepaymentDefaults,
  getPreferredTransferDefaults,
  getSmartDefaultId,
  isValidSmartDefaultKey,
  parseAccountPair,
  parseSmartDefaultsState,
  recordTransactionSmartDefaults,
  recordTransferSmartDefaults,
  resolveInitialTransactionDefaults,
  serializeSmartDefaultsState,
} from '@/utils/smartDefaults';

const now = '2026-12-24T00:00:00.000Z';

function makeAccount(
  overrides: Partial<Account> & Pick<Account, 'id' | 'name' | 'type' | 'currencyCode'>,
): Account {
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

function makeCategory(
  overrides: Partial<Category> & Pick<Category, 'id' | 'name' | 'type'>,
): Category {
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

function makePm(
  overrides: Partial<PaymentMethodRecord> & Pick<PaymentMethodRecord, 'id' | 'name'>,
): PaymentMethodRecord {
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
  makeAccount({ id: 'acc-cash-inr', name: 'Cash INR', type: 'cash', currencyCode: 'INR', isDefault: true }),
  makeAccount({ id: 'acc-bank-inr', name: 'Bank INR', type: 'bank', currencyCode: 'INR' }),
  makeAccount({ id: 'acc-wallet-inr', name: 'Wallet INR', type: 'wallet', currencyCode: 'INR' }),
  makeAccount({ id: 'acc-card-inr-1', name: 'Visa INR', type: 'credit_card', currencyCode: 'INR' }),
  makeAccount({ id: 'acc-card-inr-2', name: 'Master INR', type: 'credit_card', currencyCode: 'INR' }),
  makeAccount({ id: 'acc-bank-usd', name: 'Bank USD', type: 'bank', currencyCode: 'USD', isDefault: true }),
  makeAccount({ id: 'acc-cash-usd', name: 'Cash USD', type: 'cash', currencyCode: 'USD' }),
  makeAccount({ id: 'acc-card-usd', name: 'Card USD', type: 'credit_card', currencyCode: 'USD' }),
  makeAccount({ id: 'acc-arch-inr', name: 'Old Bank INR', type: 'bank', currencyCode: 'INR', isArchived: true }),
  makeAccount({ id: 'acc-arch-card', name: 'Old Card INR', type: 'credit_card', currencyCode: 'INR', isArchived: true }),
];

const categories: Category[] = [
  makeCategory({ id: 'cat-food', name: 'Food', type: 'expense' }),
  makeCategory({ id: 'cat-travel', name: 'Travel', type: 'expense' }),
  makeCategory({ id: 'cat-salary', name: 'Salary', type: 'income' }),
  makeCategory({ id: 'cat-bonus', name: 'Bonus', type: 'income' }),
];

const paymentMethods: PaymentMethodRecord[] = [
  makePm({ id: 'pm-upi', name: 'UPI' }),
  makePm({ id: 'pm-cash', name: 'Cash' }),
  makePm({ id: 'pm-card', name: 'Card' }),
  makePm({ id: 'pm-arch', name: 'Old PM', isArchived: true }),
];

const eligibility = { accounts, categories, paymentMethods };

function readRepoFile(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), 'utf8');
}

describe('Stage 2 smart defaults integration', () => {
  test('legacy account preference seeds initial slot and still requires 2 consecutive saves to replace', () => {
    const legacyMap = { 'expense:INR': 'acc-bank-inr' };

    // Before smart slot exists, initial form lookup honors eligible legacy preference
    const beforeSave = resolveInitialTransactionDefaults({
      isEditing: false,
      hasActiveDraft: false,
      type: 'expense',
      defaultCurrencyCode: 'INR',
      smartDefaults: createEmptySmartDefaultsState(),
      legacyLastUsedAccountMap: legacyMap,
      accounts,
      categories,
      paymentMethods,
    });
    expect(beforeSave.accountId).toBe('acc-bank-inr');

    // First save with Cash does NOT replace seeded Bank; Cash becomes pending candidate
    let state = recordTransactionSmartDefaults(
      createEmptySmartDefaultsState(),
      { type: 'expense', currencyCode: 'INR', accountId: 'acc-cash-inr' },
      eligibility,
      { legacyLastUsedAccountMap: legacyMap },
    );
    expect(state.slots[buildAccountDefaultKey('expense', 'INR')]).toEqual({
      activeDefaultId: 'acc-bank-inr',
      pendingCandidateId: 'acc-cash-inr',
      consecutiveCount: 1,
    });

    // Second consecutive save with Cash promotes Cash over legacy Bank
    state = recordTransactionSmartDefaults(
      state,
      { type: 'expense', currencyCode: 'INR', accountId: 'acc-cash-inr' },
      eligibility,
      { legacyLastUsedAccountMap: legacyMap },
    );
    expect(state.slots[buildAccountDefaultKey('expense', 'INR')]?.activeDefaultId).toBe(
      'acc-cash-inr',
    );

    // Stale legacy map cannot override established smart default
    const afterPromotion = resolveInitialTransactionDefaults({
      isEditing: false,
      hasActiveDraft: false,
      type: 'expense',
      defaultCurrencyCode: 'INR',
      smartDefaults: state,
      legacyLastUsedAccountMap: { 'expense:INR': 'acc-wallet-inr' },
      accounts,
      categories,
      paymentMethods,
    });
    expect(afterPromotion.accountId).toBe('acc-cash-inr');
  });

  test('ineligible legacy account is ignored when seeding', () => {
    const state = recordTransactionSmartDefaults(
      createEmptySmartDefaultsState(),
      { type: 'income', currencyCode: 'INR', accountId: 'acc-bank-inr' },
      eligibility,
      {
        legacyLastUsedAccountMap: {
          'income:INR': 'acc-card-inr-1', // credit card ineligible for income
        },
      },
    );
    expect(state.slots[buildAccountDefaultKey('income', 'INR')]?.activeDefaultId).toBe(
      'acc-bank-inr',
    );
  });

  test('resolveInitialTransactionDefaults isolates edit mode and active drafts and never returns sensitive fields', () => {
    let smartState = createEmptySmartDefaultsState();
    smartState = recordTransactionSmartDefaults(
      smartState,
      {
        type: 'expense',
        currencyCode: 'USD',
        categoryId: 'cat-travel',
        accountId: 'acc-cash-usd',
        paymentMethodId: 'pm-card',
      },
      eligibility,
    );

    // Create mode with no draft applies all smart defaults
    const createDefaults = resolveInitialTransactionDefaults({
      isEditing: false,
      hasActiveDraft: false,
      type: 'expense',
      defaultCurrencyCode: 'INR',
      smartDefaults: smartState,
      accounts,
      categories,
      paymentMethods,
    });
    expect(createDefaults).toEqual({
      currencyCode: 'USD',
      categoryId: 'cat-travel',
      accountId: 'acc-cash-usd',
      paymentMethodId: 'pm-card',
    });
    expect(Object.keys(createDefaults).sort()).toEqual([
      'accountId',
      'categoryId',
      'currencyCode',
      'paymentMethodId',
    ]);

    // Edit mode ignores smart defaults
    const editDefaults = resolveInitialTransactionDefaults({
      isEditing: true,
      hasActiveDraft: false,
      type: 'expense',
      explicitCurrencyCode: 'INR',
      explicitCategoryId: 'cat-food',
      explicitAccountId: 'acc-bank-inr',
      explicitPaymentMethodId: 'pm-cash',
      defaultCurrencyCode: 'INR',
      smartDefaults: smartState,
      accounts,
      categories,
      paymentMethods,
    });
    expect(editDefaults).toEqual({
      currencyCode: 'INR',
      categoryId: 'cat-food',
      accountId: 'acc-bank-inr',
      paymentMethodId: 'pm-cash',
    });

    // Active draft ignores smart defaults
    const draftDefaults = resolveInitialTransactionDefaults({
      isEditing: false,
      hasActiveDraft: true,
      type: 'expense',
      defaultCurrencyCode: 'INR',
      smartDefaults: smartState,
      accounts,
      categories,
      paymentMethods,
    });
    expect(draftDefaults).toEqual({
      currencyCode: 'INR',
      categoryId: null,
      accountId: null,
      paymentMethodId: null,
    });
  });

  test('transfer defaults follow two-consecutive-selection rule and keep currencies separate', () => {
    let state = createEmptySmartDefaultsState();

    // First INR transfer establishes initial defaults
    state = recordTransferSmartDefaults(
      state,
      {
        kind: 'transfer',
        fromAccountId: 'acc-bank-inr',
        toAccountId: 'acc-wallet-inr',
        currencyCode: 'INR',
      },
      accounts,
    );
    expect(getPreferredTransferDefaults(state, { accounts, currencyCode: 'INR' })).toEqual({
      currencyCode: 'INR',
      fromAccountId: 'acc-bank-inr',
      toAccountId: 'acc-wallet-inr',
      pair: { fromAccountId: 'acc-bank-inr', toAccountId: 'acc-wallet-inr' },
    });

    // One different INR transfer does NOT change the default
    state = recordTransferSmartDefaults(
      state,
      {
        kind: 'transfer',
        fromAccountId: 'acc-cash-inr',
        toAccountId: 'acc-bank-inr',
        currencyCode: 'INR',
      },
      accounts,
    );
    expect(getSmartDefaultId(state, buildTransferSourceDefaultKey('INR'))).toBe('acc-bank-inr');
    expect(getSmartDefaultId(state, buildTransferDestinationDefaultKey('INR'))).toBe('acc-wallet-inr');
    expect(getSmartDefaultId(state, buildTransferPairDefaultKey('INR'))).toBe(
      'acc-bank-inr:acc-wallet-inr',
    );

    // USD transfer does NOT disturb INR defaults
    state = recordTransferSmartDefaults(
      state,
      {
        kind: 'transfer',
        fromAccountId: 'acc-bank-usd',
        toAccountId: 'acc-cash-usd',
        currencyCode: 'USD',
      },
      accounts,
    );
    expect(getSmartDefaultId(state, buildTransferCurrencyDefaultKey())).toBe('INR');
    expect(getSmartDefaultId(state, buildTransferPairDefaultKey('USD'))).toBe(
      'acc-bank-usd:acc-cash-usd',
    );

    // Second consecutive cash -> bank INR transfer promotes it
    state = recordTransferSmartDefaults(
      state,
      {
        kind: 'transfer',
        fromAccountId: 'acc-cash-inr',
        toAccountId: 'acc-bank-inr',
        currencyCode: 'INR',
      },
      accounts,
    );
    expect(getPreferredTransferDefaults(state, { accounts, currencyCode: 'INR' })).toEqual({
      currencyCode: 'INR',
      fromAccountId: 'acc-cash-inr',
      toAccountId: 'acc-bank-inr',
      pair: { fromAccountId: 'acc-cash-inr', toAccountId: 'acc-bank-inr' },
    });

    // Explicit sourceAccountId overrides source without pairing mismatched source
    expect(
      getPreferredTransferDefaults(state, {
        accounts,
        currencyCode: 'INR',
        sourceAccountId: 'acc-wallet-inr',
      }),
    ).toEqual({
      currencyCode: 'INR',
      fromAccountId: 'acc-wallet-inr',
      toAccountId: 'acc-bank-inr',
      pair: null,
    });
  });

  test('transfer defaults reject same-account, credit card, archived, and currency-mismatched accounts', () => {
    let state = createEmptySmartDefaultsState();
    state = recordTransferSmartDefaults(
      state,
      { kind: 'transfer', fromAccountId: 'acc-bank-inr', toAccountId: 'acc-wallet-inr', currencyCode: 'INR' },
      accounts,
    );

    const invalidInputs = [
      { kind: 'transfer' as const, fromAccountId: 'acc-cash-inr', toAccountId: 'acc-cash-inr', currencyCode: 'INR' },
      { kind: 'transfer' as const, fromAccountId: 'acc-card-inr-1', toAccountId: 'acc-cash-inr', currencyCode: 'INR' },
      { kind: 'transfer' as const, fromAccountId: 'acc-cash-inr', toAccountId: 'acc-card-inr-1', currencyCode: 'INR' },
      { kind: 'transfer' as const, fromAccountId: 'acc-arch-inr', toAccountId: 'acc-cash-inr', currencyCode: 'INR' },
      { kind: 'transfer' as const, fromAccountId: 'acc-cash-inr', toAccountId: 'acc-bank-usd', currencyCode: 'INR' },
    ];
    for (const input of invalidInputs) {
      state = recordTransferSmartDefaults(state, input, accounts);
      state = recordTransferSmartDefaults(state, input, accounts);
    }

    expect(getPreferredTransferDefaults(state, { accounts, currencyCode: 'INR' })).toEqual({
      currencyCode: 'INR',
      fromAccountId: 'acc-bank-inr',
      toAccountId: 'acc-wallet-inr',
      pair: { fromAccountId: 'acc-bank-inr', toAccountId: 'acc-wallet-inr' },
    });

    // If destination becomes archived later, lookup suppresses it cleanly
    const withArchivedDest = accounts.map((a) =>
      a.id === 'acc-wallet-inr' ? { ...a, isArchived: true } : a,
    );
    expect(
      getPreferredTransferDefaults(state, { accounts: withArchivedDest, currencyCode: 'INR' }),
    ).toEqual({
      currencyCode: 'INR',
      fromAccountId: 'acc-bank-inr',
      toAccountId: null,
      pair: null,
    });
  });

  test('credit card repayment defaults enforce eligibility, currency matching, and streak rule', () => {
    let state = createEmptySmartDefaultsState();
    state = recordTransferSmartDefaults(
      state,
      {
        kind: 'credit_card_repayment',
        fromAccountId: 'acc-bank-inr',
        toAccountId: 'acc-card-inr-1',
        currencyCode: 'INR',
      },
      accounts,
    );
    expect(getPreferredRepaymentDefaults(state, { accounts })).toEqual({
      cardId: 'acc-card-inr-1',
      fromAccountId: 'acc-bank-inr',
    });

    // Reject credit card as source, non-card as destination, archived card, wrong currency
    const invalidRepayments = [
      { kind: 'credit_card_repayment' as const, fromAccountId: 'acc-card-inr-2', toAccountId: 'acc-card-inr-1', currencyCode: 'INR' },
      { kind: 'credit_card_repayment' as const, fromAccountId: 'acc-cash-inr', toAccountId: 'acc-wallet-inr', currencyCode: 'INR' },
      { kind: 'credit_card_repayment' as const, fromAccountId: 'acc-cash-inr', toAccountId: 'acc-arch-card', currencyCode: 'INR' },
      { kind: 'credit_card_repayment' as const, fromAccountId: 'acc-bank-usd', toAccountId: 'acc-card-inr-1', currencyCode: 'INR' },
    ];
    for (const input of invalidRepayments) {
      state = recordTransferSmartDefaults(state, input, accounts);
      state = recordTransferSmartDefaults(state, input, accounts);
    }
    expect(getSmartDefaultId(state, buildRepaymentCardDefaultKey())).toBe('acc-card-inr-1');
    expect(getSmartDefaultId(state, buildRepaymentSourceDefaultKey('INR'))).toBe('acc-bank-inr');

    // One repayment to Card 2 does not promote it; second promotes it
    state = recordTransferSmartDefaults(
      state,
      {
        kind: 'credit_card_repayment',
        fromAccountId: 'acc-cash-inr',
        toAccountId: 'acc-card-inr-2',
        currencyCode: 'INR',
      },
      accounts,
    );
    expect(getSmartDefaultId(state, buildRepaymentCardDefaultKey())).toBe('acc-card-inr-1');
    state = recordTransferSmartDefaults(
      state,
      {
        kind: 'credit_card_repayment',
        fromAccountId: 'acc-cash-inr',
        toAccountId: 'acc-card-inr-2',
        currencyCode: 'INR',
      },
      accounts,
    );
    expect(getPreferredRepaymentDefaults(state, { accounts })).toEqual({
      cardId: 'acc-card-inr-2',
      fromAccountId: 'acc-cash-inr',
    });

    // Explicit cardId in another currency looks up only matching currency source
    expect(
      getPreferredRepaymentDefaults(state, { accounts, cardId: 'acc-card-usd' }),
    ).toEqual({
      cardId: 'acc-card-usd',
      fromAccountId: null,
    });
  });

  test('v1 stored transaction preferences remain preserved when transfer/repayment scopes are parsed and added', () => {
    const legacyV1Payload = JSON.stringify({
      version: 1,
      slots: {
        'transaction:currency': { activeDefaultId: 'INR', pendingCandidateId: null, consecutiveCount: 0 },
        'expense:category': { activeDefaultId: 'cat-food', pendingCandidateId: null, consecutiveCount: 0 },
        'expense:INR:account': { activeDefaultId: 'acc-bank-inr', pendingCandidateId: null, consecutiveCount: 0 },
        'transfer:INR:pair': { activeDefaultId: 'bad:same:id', pendingCandidateId: null, consecutiveCount: 0 },
        'transfer:USD:pair': { activeDefaultId: 'acc-a:acc-a', pendingCandidateId: null, consecutiveCount: 0 },
        'transfer:currency': { activeDefaultId: 'INVALID', pendingCandidateId: null, consecutiveCount: 0 },
        'expense:savings_pot': { activeDefaultId: 'pot-1', pendingCandidateId: null, consecutiveCount: 0 },
      },
    });

    const parsed = parseSmartDefaultsState(legacyV1Payload);
    expect(Object.keys(parsed.slots).sort()).toEqual([
      'expense:INR:account',
      'expense:category',
      'transaction:currency',
    ]);

    const updated = recordTransferSmartDefaults(
      parsed,
      {
        kind: 'transfer',
        fromAccountId: 'acc-bank-inr',
        toAccountId: 'acc-wallet-inr',
        currencyCode: 'INR',
      },
      accounts,
    );
    const roundTripped = parseSmartDefaultsState(serializeSmartDefaultsState(updated));
    expect(roundTripped.slots['expense:category']?.activeDefaultId).toBe('cat-food');
    expect(roundTripped.slots['transfer:INR:pair']?.activeDefaultId).toBe(
      'acc-bank-inr:acc-wallet-inr',
    );

    expect(encodeAccountPair('a', 'a')).toBeNull();
    expect(encodeAccountPair('a:b', 'c')).toBeNull();
    expect(parseAccountPair('a:b')).toEqual({ fromAccountId: 'a', toAccountId: 'b' });
    expect(parseAccountPair('a:a')).toBeNull();
    expect(isValidSmartDefaultKey('transfer:INR:pair')).toBe(true);
    expect(isValidSmartDefaultKey('transfer:INVALID:pair')).toBe(false);
    expect(isValidSmartDefaultKey('repayment:card')).toBe(true);
    expect(isValidSmartDefaultKey('repayment:INR:source')).toBe(true);
    expect(isValidSmartDefaultKey('repayment:savings_pot')).toBe(false);
  });

  test('store and screen wiring keeps edit/draft/pot safety and clears preferences on account switch or wipe', () => {
    const storeSource = readRepoFile('src/store/app-store.ts');
    expect(storeSource).toContain('loadSmartDefaults()');
    expect(storeSource).toContain('recordTransactionSmartDefaults(');
    expect(storeSource).toContain('recordTransferSmartDefaults(');
    expect(storeSource).toContain('legacyLastUsedAccountMap: prevLastUsedMap');
    expect((storeSource.match(/clearSmartDefaults\(\)/g) ?? []).length).toBe(3);

    // Ensure update/delete handlers never record smart defaults
    const updateTxBlock = storeSource.slice(
      storeSource.indexOf('updateTransaction: async'),
      storeSource.indexOf('deleteTransaction: async'),
    );
    const deleteTxBlock = storeSource.slice(
      storeSource.indexOf('deleteTransaction: async'),
      storeSource.indexOf('createTransfer: async'),
    );
    const updateTransferBlock = storeSource.slice(
      storeSource.indexOf('updateTransfer: async'),
      storeSource.indexOf('deleteTransfer: async'),
    );
    const deleteTransferBlock = storeSource.slice(
      storeSource.indexOf('deleteTransfer: async'),
      storeSource.indexOf('createSavingsPot: async'),
    );
    for (const block of [updateTxBlock, deleteTxBlock, updateTransferBlock, deleteTransferBlock]) {
      expect(block).not.toContain('recordTransactionSmartDefaults');
      expect(block).not.toContain('recordTransferSmartDefaults');
      expect(block).not.toContain('saveSmartDefaults');
    }

    const formSource = readRepoFile('src/components/forms/TransactionForm.tsx');
    expect(formSource).toContain('resolveInitialTransactionDefaults(');
    expect(formSource).toContain('resolveAccountDefaultWithLegacyFallback(');
    expect(formSource).toContain('getPreferredTransactionDefaults(');
    expect(formSource).toContain('hasActiveDraft: Boolean(activeDraft)');
    expect(formSource).toContain('isEditing,');

    const transferSource = readRepoFile('src/app/transfers/new.tsx');
    expect(transferSource).toContain('getPreferredTransferDefaults(');
    expect(
      transferSource.indexOf('initialFromAccountId') <
        transferSource.indexOf('getPreferredTransferDefaults('),
    ).toBe(true);

    const repaySource = readRepoFile('src/app/transfers/repay.tsx');
    expect(repaySource).toContain('getPreferredRepaymentDefaults(');
    expect(
      repaySource.indexOf('initialCardId') <
        repaySource.indexOf('getPreferredRepaymentDefaults('),
    ).toBe(true);
  });
});
