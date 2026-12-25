import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function readRepoFile(relPath: string): string {
  return readFileSync(join(process.cwd(), relPath), 'utf8');
}

describe('Transaction experience refinements (Stages 1, 3 & 4)', () => {
  test('Stage 3: CategoryPickerModal renders green + quick-add button beside search bar and preserves draft on navigation', () => {
    const pickerSrc = readRepoFile('src/components/forms/CategoryPickerModal.tsx');
    const categoriesScreenSrc = readRepoFile('src/app/categories/index.tsx');
    const formSrc = readRepoFile('src/components/forms/TransactionForm.tsx');

    // Green + button next to search bar with clear accessibility label
    expect(pickerSrc).toContain('onAddCategory?: () => void;');
    expect(pickerSrc).toContain('styles.searchRow');
    expect(pickerSrc).toContain('styles.addCategoryButton');
    expect(pickerSrc).toContain('backgroundColor: theme.primary');
    expect(pickerSrc).toContain('accessibilityLabel="Add new category"');
    expect(pickerSrc).toContain('nestedScrollEnabled');
    expect(pickerSrc).toContain('flexShrink: 1');

    // Closes modal before navigating to avoid Android Modal stacking issues
    const addBtnIdx = pickerSrc.indexOf('styles.addCategoryButton');
    const handlerSlice = pickerSrc.slice(Math.max(0, addBtnIdx - 320), addBtnIdx);
    expect(handlerSlice).toContain("setSearch('')");
    expect(handlerSlice).toContain('onClose()');
    expect(handlerSlice).toContain('onAddCategory()');

    // TransactionForm saves full draft snapshot and navigates to /categories?type=${type}
    expect(formSrc).toContain('onAddCategory={openCategoriesPage}');
    expect(formSrc).toContain('setTransactionDraft(buildDraftSnapshot())');
    expect(formSrc).toContain('router.push(`/categories?type=${type}`)');

    // All existing draft fields remain preserved in buildDraftSnapshot
    const draftSlice = formSrc.slice(
      formSrc.indexOf('const buildDraftSnapshot ='),
      formSrc.indexOf('const syncDraftPatch ='),
    );
    for (const field of [
      'amountText',
      'currencyCode: effectiveCurrencyCode',
      'accountId:',
      'savingsPotId:',
      'title',
      'categoryId:',
      'tagIds: selectedTagIds',
      'transactionDate',
      'paymentMethodId: effectivePaymentMethodId',
      'paymentMethod: effectivePaymentMethodName',
      'note',
    ]) {
      expect(draftSlice).toContain(field);
    }

    // Categories screen honors incoming type query param for natural Income/Expense tab targeting
    expect(categoriesScreenSrc).toContain('useLocalSearchParams<{ type?: string }>()');
    expect(categoriesScreenSrc).toContain("params.type === 'income' || params.type === 'expense'");
  });

  test('Stage 4: Currency and Payment Method use consistent BottomSheetModal pickers', () => {
    const currencySrc = readRepoFile('src/components/forms/CurrencyPickerModal.tsx');
    const pmSrc = readRepoFile('src/components/forms/PaymentMethodPickerModal.tsx');
    const formSrc = readRepoFile('src/components/forms/TransactionForm.tsx');

    for (const src of [currencySrc, pmSrc]) {
      expect(src).toContain('<BottomSheetModal');
      expect(src).toContain('keyboardAvoiding');
      expect(src).toContain('nestedScrollEnabled');
      expect(src).toContain('keyboardDismissMode="on-drag"');
      expect(src).toContain('name="chevron-down"');
      expect(src).toContain('accessibilityState={{ selected }}');
      expect(src).toContain('name="checkmark-circle"');
      expect(src).toContain('flexShrink: 1');
    }

    // PaymentMethodPickerModal replaces raw Modal and keeps search threshold, archived selection, and quick-add validation
    expect(pmSrc).not.toContain('<Modal');
    expect(pmSrc).toContain('PAYMENT_METHOD_SEARCH_THRESHOLD = 4');
    expect(pmSrc).toContain('visibleMethods.length > PAYMENT_METHOD_SEARCH_THRESHOLD');
    expect(pmSrc).toContain('!pm.isArchived || pm.id === selectedId');
    expect(pmSrc).toContain('validatePaymentMethodName');

    // TransactionForm uses in-form sheets for Currency and Payment Method instead of full-screen pushes
    expect(formSrc).toContain('<CurrencyPickerModal');
    expect(formSrc).toContain('<PaymentMethodPickerModal');
    expect(formSrc).not.toContain("router.push('/currency?mode=draft')");
    expect(formSrc).not.toContain("router.push('/payment-methods/select')");
    expect(formSrc).toContain('onCreateMethod={createPaymentMethod}');

    // Changing currency clears incompatible savings pot selection
    const currencySelectSlice = formSrc.slice(
      formSrc.indexOf('<CurrencyPickerModal'),
      formSrc.indexOf('<PaymentMethodPickerModal'),
    );
    expect(currencySelectSlice).toContain('sameCurrency');
    expect(currencySelectSlice).toContain('savingsPotId: sameCurrency ? requestedSavingsPotId : null');
  });

  test('Stage 2: optional multi-component tax details are persisted end-to-end and collapsed by default', () => {
    const formSrc = readRepoFile('src/components/forms/TransactionForm.tsx');
    const detailSrc = readRepoFile('src/app/transactions/[id].tsx');
    expect(formSrc).toContain('taxComponents?: TransactionTaxInput[];');
    expect(formSrc).toContain('taxComponents: taxRows,');
    expect(formSrc).toContain('parseAndValidateTaxDraftRows(');
    expect(formSrc).toContain('+ Add tax details');
    expect(formSrc).toContain('Optional · Only if tax applies');
    expect(formSrc).toContain('Tax is included in the total and is never added again.');
    expect(detailSrc).toContain('taxComponents: loadedTx.taxComponents,');
    expect(detailSrc).toContain('Tax Breakdown (included in total)');
    expect(detailSrc).toContain('Sync conflict needs review');
  });
});
