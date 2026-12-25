import type { CurrencyConfig } from '@/constants/currencies';
import { isValidIsoCurrencyCode } from '@/constants/currencies';
import {
  calculateAccountUnreservedBalanceMinor,
  calculateCreditCardDebtMinor,
  calculatePotBalanceOnAccountMinor,
} from '@/services/calculations/financialCalculations';
import type {
  AllocateToPotInput,
  CreateTransactionInput,
  CreateTransferInput,
  ReleaseFromPotInput,
} from '@/types/database';
import type {
  Account,
  Category,
  PaymentMethodRecord,
  SavingsPot,
  SavingsPotOperation,
  Transaction,
  Transfer,
} from '@/types/models';
import {
  getEligibleCreditCardsForRepayment,
  getEligiblePotBackingAccounts,
  getEligiblePotsForExpense,
  getEligibleTransferDestinationAccounts,
  getEligibleTransferSourceAccounts,
  isAccountEligibleForTransaction,
} from '@/utils/accountSelection';
import { isValidISODate } from '@/utils/date';
import { generateUUID } from '@/utils/uuid';
import {
  validatePotOperationInput,
  validateTransactionInput,
  validateTransferInput,
} from '@/utils/validation';

import {
  SUPPORTED_ASSISTANT_OPERATIONS,
  type AssistantOperationType,
  type ParseMoneyResponsePayload,
  type ProposedMoneyItemPayload,
} from './moneyAssistantService';

export type ReviewItemStatus = 'parsed' | 'needs_clarification' | 'invalid';
export type ReviewSaveStatus = 'pending' | 'saving' | 'saved' | 'failed';

export interface ReviewContext {
  accounts: readonly Account[];
  categories: readonly Category[];
  paymentMethods: readonly PaymentMethodRecord[];
  savingsPots: readonly SavingsPot[];
  savingsPotOperations: readonly SavingsPotOperation[];
  transactions: readonly Transaction[];
  transfers: readonly Transfer[];
  currencies: readonly CurrencyConfig[];
  defaultCurrencyCode: string;
}

export interface ReviewItemDraft {
  draftId: string;
  idempotencyId: string;
  rawOperation: string;
  operation: AssistantOperationType | null;
  included: boolean;
  amountText: string;
  currencyCode: string;
  date: string;
  title: string;
  categoryId: string | null;
  unresolvedCategoryName: string | null;
  sourceAccountId: string | null;
  destinationAccountId: string | null;
  paymentMethodId: string | null;
  savingsPotId: string | null;
  note: string;
  ambiguityReason: string | null;
  parserMissingFields: string[];
  saveStatus: ReviewSaveStatus;
  saveError: string | null;
  savedEntityId: string | null;
}

export interface ReviewValidationResult {
  status: ReviewItemStatus;
  canSave: boolean;
  issues: string[];
  amountMinor?: number;
}

export interface ExistingFinancialActions {
  createTransaction: (input: CreateTransactionInput) => Promise<{ id: string }>;
  createTransfer: (input: CreateTransferInput) => Promise<{ id: string }>;
  allocateToPot: (input: AllocateToPotInput) => Promise<{ id: string }>;
  releaseFromPot: (input: ReleaseFromPotInput) => Promise<{ id: string }>;
}

export interface BatchSaveItemResult {
  draftId: string;
  status: 'saved' | 'failed' | 'skipped';
  entityId?: string;
  error?: string;
}

export interface BatchSaveResult {
  savedCount: number;
  failedCount: number;
  skippedCount: number;
  results: BatchSaveItemResult[];
}

export const OPERATION_LABELS: Record<AssistantOperationType, string> = {
  expense: 'Expense',
  income: 'Income',
  transfer: 'Transfer',
  credit_card_repayment: 'Credit Card Repayment',
  pot_allocation: 'Save to Pot',
  pot_release: 'Release from Pot',
};

function isSupportedOperation(op: string): op is AssistantOperationType {
  return (SUPPORTED_ASSISTANT_OPERATIONS as readonly string[]).includes(op);
}

function cleanPositiveDecimalText(raw: string | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(trimmed) || !/[1-9]/.test(trimmed)) {
    return '';
  }
  return trimmed;
}

/**
 * Converts Edge Function proposals into editable drafts without ever inventing
 * missing amounts, accounts, dates, categories, payment methods, or savings pots.
 */
export function createReviewDraftsFromResponse(
  response: ParseMoneyResponsePayload,
  context: ReviewContext,
  idFactory: () => string = generateUUID,
): ReviewItemDraft[] {
  const accountById = new Map(context.accounts.map((a) => [a.id, a]));
  const categoryById = new Map(context.categories.map((c) => [c.id, c]));
  const pmById = new Map(context.paymentMethods.map((pm) => [pm.id, pm]));
  const potById = new Map(context.savingsPots.map((pot) => [pot.id, pot]));

  return response.items.map((item: ProposedMoneyItemPayload): ReviewItemDraft => {
    const operation = isSupportedOperation(item.operation) ? item.operation : null;
    const rawCurrency = item.currencyCode ? item.currencyCode.trim().toUpperCase() : '';
    const currencyCode = isValidIsoCurrencyCode(rawCurrency) ? rawCurrency : '';
    const date = item.date && isValidISODate(item.date) ? item.date : '';
    const amountText = cleanPositiveDecimalText(item.amount);
    const title = item.title ? item.title.trim() : '';
    const note = item.note ? item.note.trim() : '';

    // Never accept unknown or archived catalog IDs from the parser response.
    const matchedCategory =
      item.categoryId ? categoryById.get(item.categoryId) ?? null : null;
    const categoryId =
      matchedCategory &&
      !matchedCategory.isArchived &&
      ((operation === 'expense' && matchedCategory.type === 'expense') ||
        (operation === 'income' && matchedCategory.type === 'income'))
        ? matchedCategory.id
        : null;

    const matchedSource =
      item.sourceAccountId ? accountById.get(item.sourceAccountId) ?? null : null;
    const sourceAccountId =
      matchedSource && !matchedSource.isArchived ? matchedSource.id : null;

    const matchedDest =
      item.destinationAccountId ? accountById.get(item.destinationAccountId) ?? null : null;
    const destinationAccountId =
      matchedDest && !matchedDest.isArchived ? matchedDest.id : null;

    const matchedPm =
      item.paymentMethodId ? pmById.get(item.paymentMethodId) ?? null : null;
    const paymentMethodId =
      matchedPm && !matchedPm.isArchived ? matchedPm.id : null;

    const matchedPot =
      item.savingsPotId ? potById.get(item.savingsPotId) ?? null : null;
    const savingsPotId =
      operation !== 'income' && matchedPot && !matchedPot.isArchived
        ? matchedPot.id
        : null;

    return {
      draftId: idFactory(),
      idempotencyId: idFactory(),
      rawOperation: item.operation,
      operation,
      included: operation !== null,
      amountText,
      currencyCode,
      date,
      title,
      categoryId,
      unresolvedCategoryName: item.unresolvedCategoryName,
      sourceAccountId,
      destinationAccountId,
      paymentMethodId,
      savingsPotId,
      note,
      ambiguityReason: item.ambiguityReason,
      parserMissingFields: [...item.missingFields],
      saveStatus: 'pending',
      saveError: null,
      savedEntityId: null,
    };
  });
}

/**
 * Validates a review draft strictly using BinRo's existing validators and
 * financial eligibility helpers. AI confidence is never treated as validation.
 */
export function validateReviewDraftForSave(
  draft: ReviewItemDraft,
  context: ReviewContext,
): ReviewValidationResult {
  const issues: string[] = [];

  if (!draft.operation) {
    return {
      status: 'invalid',
      canSave: false,
      issues: [`Unsupported operation type "${draft.rawOperation}". Exclude this item or add it manually.`],
    };
  }

  const accountById = new Map(context.accounts.map((a) => [a.id, a]));
  const categoryById = new Map(context.categories.map((c) => [c.id, c]));
  const pmById = new Map(context.paymentMethods.map((pm) => [pm.id, pm]));
  const potById = new Map(context.savingsPots.map((pot) => [pot.id, pot]));

  if (!draft.currencyCode || !isValidIsoCurrencyCode(draft.currencyCode)) {
    issues.push('Select a valid currency.');
  }
  if (!draft.date || !isValidISODate(draft.date)) {
    issues.push('Which date did you mean?');
  }
  if (!draft.amountText.trim()) {
    issues.push('Enter a valid amount greater than zero.');
  }

  if (draft.operation === 'expense' || draft.operation === 'income') {
    const isExpense = draft.operation === 'expense';
    const selectedAccountId = isExpense ? draft.sourceAccountId : draft.destinationAccountId;
    const selectedAccount = selectedAccountId ? accountById.get(selectedAccountId) ?? null : null;
    const selectedCategory = draft.categoryId ? categoryById.get(draft.categoryId) ?? null : null;
    const selectedPm = draft.paymentMethodId ? pmById.get(draft.paymentMethodId) ?? null : null;

    if (!draft.title.trim()) {
      issues.push('Enter a title for this transaction.');
    }
    if (!selectedCategory || selectedCategory.isArchived || selectedCategory.type !== draft.operation) {
      issues.push(
        draft.unresolvedCategoryName
          ? `Which ${draft.operation} category should "${draft.unresolvedCategoryName}" belong to?`
          : `Which ${draft.operation} category should this belong to?`,
      );
    }
    if (!selectedAccount) {
      issues.push('Which account did you use?');
    } else if (
      draft.currencyCode &&
      !isAccountEligibleForTransaction(selectedAccount, {
        type: draft.operation,
        currencyCode: draft.currencyCode,
      })
    ) {
      return {
        status: 'invalid',
        canSave: false,
        issues: [
          selectedAccount.isArchived
            ? 'Selected account is archived. Choose an active account.'
            : !isExpense && selectedAccount.type === 'credit_card'
              ? 'Income cannot be deposited into a credit card account.'
              : `Account currency (${selectedAccount.currencyCode}) does not match ${draft.currencyCode}.`,
        ],
      };
    }

    if (!selectedPm || selectedPm.isArchived) {
      issues.push('Which payment method did you use?');
    }

    if (isExpense && draft.savingsPotId) {
      const pot = potById.get(draft.savingsPotId) ?? null;
      if (!pot || pot.isArchived) {
        return {
          status: 'invalid',
          canSave: false,
          issues: ['Selected savings pot is unavailable. Choose an active pot or pay without a pot.'],
        };
      }
      if (!selectedAccount || selectedAccount.type === 'credit_card') {
        return {
          status: 'invalid',
          canSave: false,
          issues: ['Savings pots cannot fund credit card expenses.'],
        };
      }
      if (pot.currencyCode !== draft.currencyCode) {
        return {
          status: 'invalid',
          canSave: false,
          issues: [`Savings pot currency (${pot.currencyCode}) does not match ${draft.currencyCode}.`],
        };
      }
      const eligiblePots = getEligiblePotsForExpense({
        pots: context.savingsPots,
        potOperations: context.savingsPotOperations,
        account: selectedAccount,
        currencyCode: draft.currencyCode,
        type: 'expense',
      });
      if (!eligiblePots.some((p) => p.pot.id === pot.id)) {
        return {
          status: 'invalid',
          canSave: false,
          issues: ['Selected savings pot has no funds reserved on this account.'],
        };
      }
    }

    if (issues.length > 0) {
      return { status: 'needs_clarification', canSave: false, issues };
    }

    const txValidation = validateTransactionInput({
      type: draft.operation,
      title: draft.title,
      rawAmount: draft.amountText,
      currencyCode: draft.currencyCode,
      accountId: selectedAccountId,
      requireAccount: true,
      categoryId: selectedCategory!.id,
      transactionDate: draft.date,
      paymentMethod: selectedPm!.name,
      catalog: context.currencies,
    });
    if (!txValidation.valid || !txValidation.value) {
      return {
        status: 'invalid',
        canSave: false,
        issues: [txValidation.error ?? 'Please check transaction details.'],
      };
    }

    if (isExpense && draft.savingsPotId && selectedAccount) {
      const potBalanceOnAccount = calculatePotBalanceOnAccountMinor(
        draft.savingsPotId,
        selectedAccount.id,
        context.savingsPotOperations,
        null,
        draft.currencyCode,
      );
      if (txValidation.value.amountMinor > potBalanceOnAccount) {
        return {
          status: 'invalid',
          canSave: false,
          issues: ['Amount exceeds funds reserved in this savings pot on the selected account.'],
        };
      }
    }

    return {
      status: 'parsed',
      canSave: true,
      issues: [],
      amountMinor: txValidation.value.amountMinor,
    };
  }

  if (draft.operation === 'transfer' || draft.operation === 'credit_card_repayment') {
    const isRepayment = draft.operation === 'credit_card_repayment';
    const src = draft.sourceAccountId ? accountById.get(draft.sourceAccountId) ?? null : null;
    const dst = draft.destinationAccountId ? accountById.get(draft.destinationAccountId) ?? null : null;

    if (!src) {
      issues.push(isRepayment ? 'Which account are you paying from?' : 'Which source account did you use?');
    } else if (src.isArchived || src.type === 'credit_card') {
      return {
        status: 'invalid',
        canSave: false,
        issues: [
          src.isArchived
            ? 'Source account is archived.'
            : 'Transfers and repayments cannot originate from a credit card.',
        ],
      };
    }

    if (!dst) {
      issues.push(
        isRepayment ? 'Which credit card are you repaying?' : 'Which destination account did you use?',
      );
    } else if (dst.isArchived) {
      return {
        status: 'invalid',
        canSave: false,
        issues: ['Destination account is archived.'],
      };
    } else if (isRepayment && dst.type !== 'credit_card') {
      return {
        status: 'invalid',
        canSave: false,
        issues: ['Destination must be a credit card account for a repayment.'],
      };
    } else if (!isRepayment && dst.type === 'credit_card') {
      return {
        status: 'invalid',
        canSave: false,
        issues: ['Use Credit Card Repayment instead of a regular transfer to pay a card.'],
      };
    }

    if (src && dst && src.id === dst.id) {
      return {
        status: 'invalid',
        canSave: false,
        issues: ['Source and destination accounts must be different.'],
      };
    }

    if (src && draft.currencyCode && src.currencyCode !== draft.currencyCode) {
      return {
        status: 'invalid',
        canSave: false,
        issues: [`Source account currency (${src.currencyCode}) does not match ${draft.currencyCode}.`],
      };
    }
    if (dst && draft.currencyCode && dst.currencyCode !== draft.currencyCode) {
      return {
        status: 'invalid',
        canSave: false,
        issues: [`Destination account currency (${dst.currencyCode}) does not match ${draft.currencyCode}.`],
      };
    }

    if (issues.length > 0) {
      return { status: 'needs_clarification', canSave: false, issues };
    }

    const availableSourceBalanceMinor = calculateAccountUnreservedBalanceMinor(
      src!,
      context.transactions,
      context.transfers,
      context.savingsPotOperations,
    );
    const outstandingCardDebtMinor = isRepayment
      ? calculateCreditCardDebtMinor(dst!, context.transactions, context.transfers)
      : undefined;

    const trValidation = validateTransferInput({
      kind: isRepayment ? 'credit_card_repayment' : 'transfer',
      fromAccountId: src!.id,
      toAccountId: dst!.id,
      rawAmount: draft.amountText,
      currencyCode: draft.currencyCode,
      transferDate: draft.date,
      availableSourceBalanceMinor,
      outstandingCardDebtMinor,
      catalog: context.currencies,
    });
    if (!trValidation.valid || !trValidation.value) {
      return {
        status: 'invalid',
        canSave: false,
        issues: [trValidation.error ?? 'Please check transfer details.'],
      };
    }

    return {
      status: 'parsed',
      canSave: true,
      issues: [],
      amountMinor: trValidation.value.amountMinor,
    };
  }

  // Savings pot allocation / release
  const isAllocation = draft.operation === 'pot_allocation';
  const pot = draft.savingsPotId ? potById.get(draft.savingsPotId) ?? null : null;
  const accountId = isAllocation ? draft.sourceAccountId : draft.destinationAccountId;
  const account = accountId ? accountById.get(accountId) ?? null : null;

  if (!pot) {
    issues.push('Which savings pot did you mean?');
  } else if (pot.isArchived) {
    return {
      status: 'invalid',
      canSave: false,
      issues: ['Selected savings pot is archived. Choose an active savings pot.'],
    };
  } else if (draft.currencyCode && pot.currencyCode !== draft.currencyCode) {
    return {
      status: 'invalid',
      canSave: false,
      issues: [`Savings pot currency (${pot.currencyCode}) does not match ${draft.currencyCode}.`],
    };
  }

  if (!account) {
    issues.push(
      isAllocation
        ? 'Which account should fund this savings pot?'
        : 'Which account should receive the released funds?',
    );
  } else if (account.isArchived || account.type === 'credit_card') {
    return {
      status: 'invalid',
      canSave: false,
      issues: [
        account.isArchived
          ? 'Selected account is archived.'
          : 'Credit cards cannot be used with savings pots.',
      ],
    };
  } else if (draft.currencyCode && account.currencyCode !== draft.currencyCode) {
    return {
      status: 'invalid',
      canSave: false,
      issues: [`Account currency (${account.currencyCode}) does not match ${draft.currencyCode}.`],
    };
  }

  if (issues.length > 0) {
    return { status: 'needs_clarification', canSave: false, issues };
  }

  const maxAvailableMinor = isAllocation
    ? calculateAccountUnreservedBalanceMinor(
        account!,
        context.transactions,
        context.transfers,
        context.savingsPotOperations,
      )
    : calculatePotBalanceOnAccountMinor(
        pot!.id,
        account!.id,
        context.savingsPotOperations,
        null,
        draft.currencyCode,
      );

  const potValidation = validatePotOperationInput({
    rawAmount: draft.amountText,
    currencyCode: draft.currencyCode,
    operationDate: draft.date,
    maxAvailableMinor,
    insufficientError: isAllocation
      ? 'Amount exceeds unreserved funds available in the selected account.'
      : 'Release amount exceeds funds held by this pot on the selected account.',
    catalog: context.currencies,
  });

  if (!potValidation.valid || !potValidation.value) {
    return {
      status: 'invalid',
      canSave: false,
      issues: [potValidation.error ?? 'Please check savings pot operation details.'],
    };
  }

  return {
    status: 'parsed',
    canSave: true,
    issues: [],
    amountMinor: potValidation.value.amountMinor,
  };
}

export function getEligibleAccountsForReviewDraft(
  draft: ReviewItemDraft,
  role: 'source' | 'destination',
  context: ReviewContext,
): Account[] {
  const currency = draft.currencyCode && isValidIsoCurrencyCode(draft.currencyCode)
    ? draft.currencyCode
    : undefined;

  if (draft.operation === 'expense') {
    return currency
      ? context.accounts.filter((acc) =>
          isAccountEligibleForTransaction(acc, { type: 'expense', currencyCode: currency }),
        )
      : context.accounts.filter((acc) => !acc.isArchived);
  }
  if (draft.operation === 'income') {
    return currency
      ? context.accounts.filter((acc) =>
          isAccountEligibleForTransaction(acc, { type: 'income', currencyCode: currency }),
        )
      : context.accounts.filter((acc) => !acc.isArchived && acc.type !== 'credit_card');
  }
  if (draft.operation === 'transfer') {
    if (role === 'source') {
      return getEligibleTransferSourceAccounts(context.accounts, { currencyCode: currency });
    }
    const fromAccount = draft.sourceAccountId
      ? context.accounts.find((a) => a.id === draft.sourceAccountId) ?? null
      : null;
    if (fromAccount) {
      return getEligibleTransferDestinationAccounts(context.accounts, { fromAccount });
    }
    return getEligibleTransferSourceAccounts(context.accounts, { currencyCode: currency });
  }
  if (draft.operation === 'credit_card_repayment') {
    return role === 'source'
      ? getEligibleTransferSourceAccounts(context.accounts, { currencyCode: currency })
      : getEligibleCreditCardsForRepayment(context.accounts, { currencyCode: currency });
  }
  if (draft.operation === 'pot_allocation' || draft.operation === 'pot_release') {
    return currency
      ? getEligiblePotBackingAccounts(context.accounts, currency)
      : context.accounts.filter((acc) => !acc.isArchived && acc.type !== 'credit_card');
  }
  return [];
}

/**
 * Executes confirmed items sequentially through existing BinRo app actions.
 * Enforces an in-flight lock set and stable client-generated idempotency IDs.
 * Never reports full success when any item fails.
 */
export async function saveConfirmedReviewDrafts(params: {
  drafts: readonly ReviewItemDraft[];
  context: ReviewContext;
  actions: ExistingFinancialActions;
  inFlightIds: Set<string>;
  onItemStatusChange?: (
    draftId: string,
    status: ReviewSaveStatus,
    extra?: { error?: string | null; savedEntityId?: string | null },
  ) => void;
}): Promise<BatchSaveResult> {
  const results: BatchSaveItemResult[] = [];
  let savedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  const categoryById = new Map(params.context.categories.map((c) => [c.id, c]));
  const pmById = new Map(params.context.paymentMethods.map((pm) => [pm.id, pm]));

  for (const draft of params.drafts) {
    if (!draft.included || draft.saveStatus === 'saved') {
      skippedCount += 1;
      results.push({ draftId: draft.draftId, status: 'skipped' });
      continue;
    }

    if (params.inFlightIds.has(draft.idempotencyId)) {
      skippedCount += 1;
      results.push({ draftId: draft.draftId, status: 'skipped' });
      continue;
    }

    const validation = validateReviewDraftForSave(draft, params.context);
    if (!validation.canSave || !validation.amountMinor || !draft.operation) {
      const errorMessage = validation.issues[0] ?? 'Resolve validation issues before saving.';
      failedCount += 1;
      params.onItemStatusChange?.(draft.draftId, 'failed', { error: errorMessage });
      results.push({ draftId: draft.draftId, status: 'failed', error: errorMessage });
      continue;
    }

    params.inFlightIds.add(draft.idempotencyId);
    params.onItemStatusChange?.(draft.draftId, 'saving', { error: null });

    try {
      let entityId: string;

      if (draft.operation === 'expense' || draft.operation === 'income') {
        const category = categoryById.get(draft.categoryId!);
        const pm = pmById.get(draft.paymentMethodId!);
        const created = await params.actions.createTransaction({
          id: draft.idempotencyId,
          type: draft.operation,
          title: draft.title.trim(),
          amountMinor: validation.amountMinor,
          currencyCode: draft.currencyCode,
          accountId: draft.operation === 'expense' ? draft.sourceAccountId : draft.destinationAccountId,
          savingsPotId: draft.operation === 'expense' ? draft.savingsPotId : null,
          requireExplicitAccount: true,
          categoryId: category!.id,
          categoryNameSnapshot: category!.name,
          paymentMethodId: pm!.id,
          paymentMethod: pm!.name,
          transactionDate: draft.date,
          note: draft.note.trim() || null,
        });
        entityId = created.id;
      } else if (draft.operation === 'transfer' || draft.operation === 'credit_card_repayment') {
        const created = await params.actions.createTransfer({
          id: draft.idempotencyId,
          kind: draft.operation,
          fromAccountId: draft.sourceAccountId!,
          toAccountId: draft.destinationAccountId!,
          amountMinor: validation.amountMinor,
          currencyCode: draft.currencyCode,
          transferDate: draft.date,
          note: draft.note.trim() || null,
        });
        entityId = created.id;
      } else if (draft.operation === 'pot_allocation') {
        const created = await params.actions.allocateToPot({
          id: draft.idempotencyId,
          potId: draft.savingsPotId!,
          sourceAccountId: draft.sourceAccountId!,
          amountMinor: validation.amountMinor,
          currencyCode: draft.currencyCode,
          operationDate: draft.date,
          note: draft.note.trim() || null,
        });
        entityId = created.id;
      } else {
        const created = await params.actions.releaseFromPot({
          id: draft.idempotencyId,
          potId: draft.savingsPotId!,
          destinationAccountId: draft.destinationAccountId!,
          amountMinor: validation.amountMinor,
          currencyCode: draft.currencyCode,
          operationDate: draft.date,
          note: draft.note.trim() || null,
        });
        entityId = created.id;
      }

      savedCount += 1;
      params.onItemStatusChange?.(draft.draftId, 'saved', {
        error: null,
        savedEntityId: entityId,
      });
      results.push({ draftId: draft.draftId, status: 'saved', entityId });
    } catch (error) {
      const errorMessage =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : 'Unable to save this item.';
      failedCount += 1;
      params.onItemStatusChange?.(draft.draftId, 'failed', { error: errorMessage });
      results.push({ draftId: draft.draftId, status: 'failed', error: errorMessage });
    } finally {
      params.inFlightIds.delete(draft.idempotencyId);
    }
  }

  return {
    savedCount,
    failedCount,
    skippedCount,
    results,
  };
}

export interface BatchCurrencyTotals {
  currencyCode: string;
  incomeMinor: number;
  expenseMinor: number;
  incomeCount: number;
  expenseCount: number;
}

export interface BatchSummary {
  totalCount: number;
  includedCount: number;
  excludedCount: number;
  readyCount: number;
  needsClarificationCount: number;
  invalidCount: number;
  savedCount: number;
  failedCount: number;
  nonCashFlowIncludedCount: number;
  currencyTotals: BatchCurrencyTotals[];
}

export interface BatchGroupedItem {
  draft: ReviewItemDraft;
  originalIndex: number;
  validation: ReviewValidationResult;
}

export interface BatchDateGroup {
  dateKey: string;
  isUnknownDate: boolean;
  items: BatchGroupedItem[];
}

const OPERATION_SORT_ORDER: Record<AssistantOperationType, number> = {
  income: 0,
  expense: 1,
  transfer: 2,
  credit_card_repayment: 3,
  pot_allocation: 4,
  pot_release: 5,
};

/**
 * Computes readiness counts and separate per-currency proposed income and expense
 * totals for included items. Never mixes currencies, never computes a cross-operation
 * net total, and strictly excludes transfers, credit-card repayments, and savings-pot
 * allocations/releases from income and expense totals.
 */
export function computeBatchSummary(
  drafts: readonly ReviewItemDraft[],
  validationByDraftId: ReadonlyMap<string, ReviewValidationResult>,
): BatchSummary {
  let includedCount = 0;
  let excludedCount = 0;
  let readyCount = 0;
  let needsClarificationCount = 0;
  let invalidCount = 0;
  let savedCount = 0;
  let failedCount = 0;
  let nonCashFlowIncludedCount = 0;

  const totalsByCurrency = new Map<string, BatchCurrencyTotals>();

  const getOrCreateCurrencyBucket = (code: string): BatchCurrencyTotals => {
    let bucket = totalsByCurrency.get(code);
    if (!bucket) {
      bucket = {
        currencyCode: code,
        incomeMinor: 0,
        expenseMinor: 0,
        incomeCount: 0,
        expenseCount: 0,
      };
      totalsByCurrency.set(code, bucket);
    }
    return bucket;
  };

  for (const draft of drafts) {
    const validation = validationByDraftId.get(draft.draftId);
    if (draft.saveStatus === 'saved') {
      savedCount += 1;
      continue;
    }
    if (draft.saveStatus === 'failed') {
      failedCount += 1;
    }
    if (!draft.included) {
      excludedCount += 1;
      continue;
    }

    includedCount += 1;

    if (!validation || validation.status === 'invalid') {
      invalidCount += 1;
      continue;
    }
    if (validation.status === 'needs_clarification') {
      needsClarificationCount += 1;
      continue;
    }

    if (validation.canSave) {
      readyCount += 1;
    }

    if (
      (draft.operation === 'income' || draft.operation === 'expense') &&
      validation.amountMinor &&
      validation.amountMinor > 0 &&
      isValidIsoCurrencyCode(draft.currencyCode)
    ) {
      const bucket = getOrCreateCurrencyBucket(draft.currencyCode);
      if (draft.operation === 'income') {
        bucket.incomeMinor += validation.amountMinor;
        bucket.incomeCount += 1;
      } else {
        bucket.expenseMinor += validation.amountMinor;
        bucket.expenseCount += 1;
      }
    } else if (
      draft.operation === 'transfer' ||
      draft.operation === 'credit_card_repayment' ||
      draft.operation === 'pot_allocation' ||
      draft.operation === 'pot_release'
    ) {
      nonCashFlowIncludedCount += 1;
    }
  }

  const currencyTotals = Array.from(totalsByCurrency.values()).sort((a, b) =>
    a.currencyCode.localeCompare(b.currencyCode),
  );

  return {
    totalCount: drafts.length,
    includedCount,
    excludedCount,
    readyCount,
    needsClarificationCount,
    invalidCount,
    savedCount,
    failedCount,
    nonCashFlowIncludedCount,
    currencyTotals,
  };
}

/**
 * Groups drafts by valid ISO date (most recent first, unknown dates last),
 * and within each date orders by operation type while preserving original index.
 */
export function groupDraftsByDateAndOperation(
  drafts: readonly ReviewItemDraft[],
  validationByDraftId: ReadonlyMap<string, ReviewValidationResult>,
): BatchDateGroup[] {
  const byDate = new Map<string, BatchGroupedItem[]>();

  for (let i = 0; i < drafts.length; i += 1) {
    const draft = drafts[i];
    const validation = validationByDraftId.get(draft.draftId) ?? {
      status: 'invalid' as const,
      canSave: false,
      issues: ['Unable to validate this item.'],
    };
    const dateKey =
      draft.date && isValidISODate(draft.date) ? draft.date : '__unknown__';
    const list = byDate.get(dateKey) ?? [];
    list.push({ draft, originalIndex: i, validation });
    byDate.set(dateKey, list);
  }

  const sortedDateKeys = Array.from(byDate.keys()).sort((a, b) => {
    if (a === '__unknown__') return 1;
    if (b === '__unknown__') return -1;
    return b.localeCompare(a);
  });

  return sortedDateKeys.map((dateKey) => {
    const items = (byDate.get(dateKey) ?? []).slice().sort((a, b) => {
      const rankA = a.draft.operation ? OPERATION_SORT_ORDER[a.draft.operation] : 99;
      const rankB = b.draft.operation ? OPERATION_SORT_ORDER[b.draft.operation] : 99;
      if (rankA !== rankB) return rankA - rankB;
      return a.originalIndex - b.originalIndex;
    });
    return {
      dateKey,
      isUnknownDate: dateKey === '__unknown__',
      items,
    };
  });
}
