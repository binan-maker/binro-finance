import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Account, Category, PaymentMethodRecord } from '@/types/models';
import {
  createEmptySmartDefaultsState,
  isValidSmartDefaultKey,
  recordTransactionSmartDefaults,
  resolveInitialTransactionDefaults,
} from '@/utils/smartDefaults';
import { validateTransactionInput } from '@/utils/validation';

function readRepoFile(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), 'utf8');
}

const now = '2026-12-24T00:00:00.000Z';

const accounts: Account[] = [
  {
    id: 'acc-bank-inr',
    name: 'Bank',
    type: 'bank',
    currencyCode: 'INR',
    isSavingsAccount: false,
    openingBalanceMinor: 500000,
    openingDebtMinor: 0,
    creditLimitMinor: null,
    includeInNetWorth: true,
    icon: 'business',
    color: '#10B981',
    sortOrder: 0,
    isDefault: true,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'acc-cash-inr',
    name: 'Cash',
    type: 'cash',
    currencyCode: 'INR',
    isSavingsAccount: false,
    openingBalanceMinor: 100000,
    openingDebtMinor: 0,
    creditLimitMinor: null,
    includeInNetWorth: true,
    icon: 'cash',
    color: '#10B981',
    sortOrder: 1,
    isDefault: false,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  },
];

const categories: Category[] = [
  {
    id: 'cat-food',
    name: 'Food',
    type: 'expense',
    parentId: null,
    icon: 'fast-food',
    color: '#EF4444',
    imageUri: null,
    isDefault: true,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'cat-salary',
    name: 'Salary',
    type: 'income',
    parentId: null,
    icon: 'cash',
    color: '#10B981',
    imageUri: null,
    isDefault: true,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  },
];

const paymentMethods: PaymentMethodRecord[] = [
  {
    id: 'pm-upi',
    name: 'UPI',
    icon: 'phone-portrait',
    imageUri: null,
    isBuiltin: true,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'pm-cash',
    name: 'Cash',
    icon: 'wallet',
    imageUri: null,
    isBuiltin: true,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  },
];

describe('Stage 3 reduced-friction transaction entry', () => {
  test('progressive disclosure keeps essential fields visible and optional fields collapsed by default inside More details', () => {
    const formSource = readRepoFile('src/components/forms/TransactionForm.tsx');

    const moreDetailsMarker = formSource.indexOf('accessibilityLabel="More details"');
    expect(moreDetailsMarker > 0).toBe(true);

    const openBlockMarker = formSource.indexOf('{isMoreDetailsOpen ? (', moreDetailsMarker);
    expect(openBlockMarker > moreDetailsMarker).toBe(true);

    // Essential fields appear BEFORE the More details expandable section
    const essentialSection = formSource.slice(
      formSource.indexOf('stepTwoContainer'),
      moreDetailsMarker,
    );
    expect(essentialSection).toContain('label="Title"');
    expect(essentialSection).toContain('label="Date"');
    expect(essentialSection).toContain('>Category<');
    expect(essentialSection).toContain('>Currency<');
    expect(essentialSection).toContain('>Account<');
    expect(essentialSection).toContain('Payment Method');

    // Optional fields are NOT in the essential section
    expect(essentialSection).not.toContain('Tags (Optional)');
    expect(essentialSection).not.toContain('Pay from Savings Pot (Optional)');
    expect(essentialSection).not.toContain('Note (Optional)');

    // Optional fields ARE inside the expandable More details block
    const optionalSection = formSource.slice(
      openBlockMarker,
      formSource.indexOf('</ScrollView>', openBlockMarker),
    );
    expect(optionalSection).toContain('Tags (Optional)');
    expect(optionalSection).toContain('Pay from Savings Pot (Optional)');
    expect(optionalSection).toContain('Note (Optional)');

    // Ordinary new transactions never auto-expand based on eligiblePots
    const initBlock = formSource.slice(
      formSource.indexOf('const hasInitialOptionalDetails ='),
      formSource.indexOf('const [stepError, setStepError] ='),
    );
    expect(initBlock).not.toContain('eligiblePots');
    expect(initBlock).toContain('activeDraft.tagIds.length > 0');
    expect(initBlock).toContain('Boolean(activeDraft.savingsPotId)');
    expect(initBlock).toContain('activeDraft.note.trim().length > 0');
    expect(initBlock).toContain('initialValues?.savingsPotId');

    // Accessibility state reports expansion state clearly
    expect(formSource).toContain('accessibilityState={{ expanded: isMoreDetailsOpen }}');

    // Pot validation errors auto-expand More details so recovery controls are visible
    expect(
      (formSource.match(/setMoreDetailsExpanded\(true\);/g) ?? []).length,
    ).toBe(3);
  });

  test('faster entry ergonomics, double-submit protection, and no extra confirmation step', () => {
    const formSource = readRepoFile('src/components/forms/TransactionForm.tsx');
    const addSource = readRepoFile('src/app/transactions/add.tsx');
    const editSource = readRepoFile('src/app/transactions/[id].tsx');

    // Step 1 keyboard Next advances to Step 2
    expect(formSource).toContain('returnKeyType="next"');
    expect(formSource).toContain('onSubmitEditing={handleNext}');

    // Step 2 Title auto-focuses only on fresh create entry without draft
    expect(formSource).toContain('autoFocus={!isEditing && !activeDraft && !title.trim()}');

    // Error banner is placed outside ScrollView right above sticky footerBar
    const scrollEndIdx = formSource.indexOf('</ScrollView>', formSource.indexOf('stepTwoContainer'));
    const errorWrapIdx = formSource.indexOf('styles.footerErrorWrap');
    const footerBarIdx = formSource.indexOf('styles.footerBar', scrollEndIdx);
    expect(scrollEndIdx > 0).toBe(true);
    expect(errorWrapIdx > scrollEndIdx).toBe(true);
    expect(footerBarIdx > errorWrapIdx).toBe(true);

    // Double-submission protection via synchronous ref lock and disabled button
    expect(formSource).toContain('if (submittingRef.current) return;');
    expect(formSource).toContain('submittingRef.current = true;');
    expect(formSource).toContain('loading={submitting}');
    expect(formSource).toContain('disabled={submitting}');

    // Draft snapshot preserves optional values even when More details is collapsed
    const draftBlock = formSource.slice(
      formSource.indexOf('const buildDraftSnapshot ='),
      formSource.indexOf('const syncDraftPatch ='),
    );
    expect(draftBlock).toContain('tagIds: selectedTagIds');
    expect(draftBlock).toContain('savingsPotId:');
    expect(draftBlock).toContain('note,');

    // Add screen creates offline-first via createTransaction without a confirmation modal
    expect(addSource).toContain('await createTransaction({');
    expect(addSource).toContain('requireExplicitAccount: true');
    expect(addSource).not.toContain('ConfirmDialog');

    // Edit screen keeps isEditing and initialValues intact
    expect(editSource).toContain('isEditing');
    expect(editSource).toContain('savingsPotId: linkedPotId');
    expect(editSource).toContain('note: loadedTx.note');
  });

  test('validation enforces required fields for expense and income creation', () => {
    // Valid expense with only essential fields
    const validExpense = validateTransactionInput({
      type: 'expense',
      title: 'Coffee',
      rawAmount: '150',
      currencyCode: 'INR',
      accountId: 'acc-bank-inr',
      requireAccount: true,
      categoryId: 'cat-food',
      transactionDate: '2026-12-24',
      paymentMethod: 'UPI',
    });
    expect(validExpense.valid).toBe(true);
    expect(validExpense.value?.title).toBe('Coffee');
    expect(validExpense.value?.amountMinor).toBe(15000);

    // Valid income with only essential fields
    const validIncome = validateTransactionInput({
      type: 'income',
      title: 'December Salary',
      rawAmount: '50000',
      currencyCode: 'INR',
      accountId: 'acc-bank-inr',
      requireAccount: true,
      categoryId: 'cat-salary',
      transactionDate: '2026-12-24',
      paymentMethod: 'Bank Transfer',
    });
    expect(validIncome.valid).toBe(true);

    // Missing required fields show helpful errors
    expect(
      validateTransactionInput({
        type: 'expense',
        title: '   ',
        rawAmount: '100',
        currencyCode: 'INR',
        accountId: 'acc-bank-inr',
        requireAccount: true,
        categoryId: 'cat-food',
        transactionDate: '2026-12-24',
        paymentMethod: 'UPI',
      }).error,
    ).toBe('Title is required.');

    expect(
      validateTransactionInput({
        type: 'expense',
        title: 'Lunch',
        rawAmount: '0',
        currencyCode: 'INR',
        accountId: 'acc-bank-inr',
        requireAccount: true,
        categoryId: 'cat-food',
        transactionDate: '2026-12-24',
        paymentMethod: 'UPI',
      }).error,
    ).toBe('Enter a valid amount greater than zero.');

    expect(
      validateTransactionInput({
        type: 'expense',
        title: 'Lunch',
        rawAmount: '250',
        currencyCode: 'INR',
        accountId: null,
        requireAccount: true,
        categoryId: 'cat-food',
        transactionDate: '2026-12-24',
        paymentMethod: 'UPI',
      }).error,
    ).toBe('Please select an eligible account.');

    expect(
      validateTransactionInput({
        type: 'expense',
        title: 'Lunch',
        rawAmount: '250',
        currencyCode: 'INR',
        accountId: 'acc-bank-inr',
        requireAccount: true,
        categoryId: null,
        transactionDate: '2026-12-24',
        paymentMethod: 'UPI',
      }).error,
    ).toBe('Please select a category.');

    expect(
      validateTransactionInput({
        type: 'expense',
        title: 'Lunch',
        rawAmount: '250',
        currencyCode: 'INR',
        accountId: 'acc-bank-inr',
        requireAccount: true,
        categoryId: 'cat-food',
        transactionDate: '2026-12-24',
        paymentMethod: '  ',
      }).error,
    ).toBe('Please select a payment method.');

    expect(
      validateTransactionInput({
        type: 'expense',
        title: 'Lunch',
        rawAmount: '250',
        currencyCode: 'INR',
        accountId: 'acc-bank-inr',
        requireAccount: true,
        categoryId: 'cat-food',
        transactionDate: 'not-a-date',
        paymentMethod: 'UPI',
      }).error,
    ).toBe('Please select a valid date.');
  });

  test('smart defaults stay intact and savings pots remain strictly opt-in', () => {
    const eligibility = { accounts, categories, paymentMethods };
    let state = createEmptySmartDefaultsState();
    state = recordTransactionSmartDefaults(
      state,
      {
        type: 'expense',
        currencyCode: 'INR',
        categoryId: 'cat-food',
        accountId: 'acc-cash-inr',
        paymentMethodId: 'pm-cash',
      },
      eligibility,
    );
    state = recordTransactionSmartDefaults(
      state,
      {
        type: 'income',
        currencyCode: 'INR',
        categoryId: 'cat-salary',
        accountId: 'acc-bank-inr',
        paymentMethodId: 'pm-upi',
      },
      eligibility,
    );

    expect(
      resolveInitialTransactionDefaults({
        isEditing: false,
        hasActiveDraft: false,
        type: 'expense',
        defaultCurrencyCode: 'INR',
        smartDefaults: state,
        accounts,
        categories,
        paymentMethods,
      }),
    ).toEqual({
      currencyCode: 'INR',
      categoryId: 'cat-food',
      accountId: 'acc-cash-inr',
      paymentMethodId: 'pm-cash',
    });

    expect(
      resolveInitialTransactionDefaults({
        isEditing: false,
        hasActiveDraft: false,
        type: 'income',
        defaultCurrencyCode: 'INR',
        smartDefaults: state,
        accounts,
        categories,
        paymentMethods,
      }),
    ).toEqual({
      currencyCode: 'INR',
      categoryId: 'cat-salary',
      accountId: 'acc-bank-inr',
      paymentMethodId: 'pm-upi',
    });

    expect(isValidSmartDefaultKey('expense:savings_pot')).toBe(false);
    expect(isValidSmartDefaultKey('expense:savingsPotId')).toBe(false);
  });
});
