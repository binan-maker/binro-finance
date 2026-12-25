import { isValidIsoCurrencyCode, type CurrencyConfig } from '@/constants/currencies';
import {
  ALLOWED_MIME_TYPES,
  isLocalRelativeImagePath,
} from '@/services/images/mediaPathUtils';
import type { BackupPayload } from '@/types/database';
import type { GenderOption, TransactionType, TransferKind } from '@/types/models';

import { isValidISODate } from './date';
import { parseMajorToMinor } from './money';
import {
  MAX_TAX_CUSTOM_NAME_KEY_LENGTH,
  MAX_TAX_CUSTOM_NAME_LENGTH,
  RESERVED_TAX_TYPE_KEYS,
  buildTaxCustomNameKey,
  normalizeTaxCustomName,
} from './tax';

export interface ValidationResult<T = void> {
  valid: boolean;
  error?: string;
  value?: T;
}

export function validatePositiveAmountInput(
  rawAmount: string,
  currencyCode: string,
  catalog?: readonly CurrencyConfig[],
): ValidationResult<number> {
  const minor = parseMajorToMinor(rawAmount, currencyCode, catalog);
  if (minor === null || minor <= 0) {
    return {
      valid: false,
      error: 'Enter a valid amount greater than zero.',
    };
  }
  return { valid: true, value: minor };
}

export function validateNonNegativeAmountInput(
  rawAmount: string,
  currencyCode: string,
  catalog?: readonly CurrencyConfig[],
): ValidationResult<number> {
  if (!rawAmount.trim()) {
    return { valid: true, value: 0 };
  }
  const minor = parseMajorToMinor(rawAmount, currencyCode, catalog);
  if (minor === null || minor < 0) {
    return {
      valid: false,
      error: 'Enter a valid non-negative amount.',
    };
  }
  return { valid: true, value: minor };
}

export function validateTransactionInput(params: {
  type: TransactionType;
  title: string;
  rawAmount: string;
  currencyCode: string;
  accountId?: string | null;
  requireAccount?: boolean;
  categoryId: string | null;
  transactionDate: string;
  paymentMethod: string;
  catalog?: readonly CurrencyConfig[];
}): ValidationResult<{ amountMinor: number; title: string }> {
  const trimmedTitle = params.title.trim();
  if (!trimmedTitle) {
    return { valid: false, error: 'Title is required.' };
  }
  if (trimmedTitle.length > 100) {
    return { valid: false, error: 'Title must be 100 characters or fewer.' };
  }

  if (!isValidIsoCurrencyCode(params.currencyCode)) {
    return { valid: false, error: 'Please select a valid currency.' };
  }

  const amountResult = validatePositiveAmountInput(
    params.rawAmount,
    params.currencyCode,
    params.catalog,
  );
  if (!amountResult.valid || amountResult.value === undefined) {
    return { valid: false, error: amountResult.error };
  }

  if (
    (params.requireAccount || params.accountId !== undefined) &&
    (!params.accountId || !params.accountId.trim())
  ) {
    return { valid: false, error: 'Please select an eligible account.' };
  }

  if (!params.categoryId) {
    return { valid: false, error: 'Please select a category.' };
  }

  if (!isValidISODate(params.transactionDate)) {
    return { valid: false, error: 'Please select a valid date.' };
  }

  if (!params.paymentMethod || !params.paymentMethod.trim()) {
    return { valid: false, error: 'Please select a payment method.' };
  }

  return {
    valid: true,
    value: {
      amountMinor: amountResult.value,
      title: trimmedTitle,
    },
  };
}

export function validateCategoryName(name: string): ValidationResult<string> {
  const trimmed = name.trim();
  if (!trimmed) {
    return { valid: false, error: 'Category name is required.' };
  }
  if (trimmed.length > 40) {
    return { valid: false, error: 'Category name must be 40 characters or fewer.' };
  }
  return { valid: true, value: trimmed };
}

export function validateTagName(name: string): ValidationResult<string> {
  const trimmed = name.trim();
  if (!trimmed) {
    return { valid: false, error: 'Tag name is required.' };
  }
  if (trimmed.length > 32) {
    return { valid: false, error: 'Tag name must be 32 characters or fewer.' };
  }
  return { valid: true, value: trimmed };
}

export function validatePaymentMethodName(name: string): ValidationResult<string> {
  const trimmed = name.trim();
  if (!trimmed) {
    return { valid: false, error: 'Payment method name is required.' };
  }
  if (trimmed.length > 32) {
    return { valid: false, error: 'Payment method name must be 32 characters or fewer.' };
  }
  return { valid: true, value: trimmed };
}

export function validateAccountName(name: string): ValidationResult<string> {
  const trimmed = name.trim();
  if (!trimmed) {
    return { valid: false, error: 'Account name is required.' };
  }
  if (trimmed.length > 40) {
    return { valid: false, error: 'Account name must be 40 characters or fewer.' };
  }
  return { valid: true, value: trimmed };
}

export function validateTransferInput(params: {
  kind: TransferKind;
  fromAccountId: string | null;
  toAccountId: string | null;
  rawAmount: string;
  currencyCode: string;
  transferDate: string;
  availableSourceBalanceMinor?: number;
  outstandingCardDebtMinor?: number;
  catalog?: readonly CurrencyConfig[];
}): ValidationResult<{ amountMinor: number }> {
  if (!params.fromAccountId || !params.fromAccountId.trim()) {
    return { valid: false, error: 'Please select a source account.' };
  }
  if (!params.toAccountId || !params.toAccountId.trim()) {
    return {
      valid: false,
      error:
        params.kind === 'credit_card_repayment'
          ? 'Please select a credit card to repay.'
          : 'Please select a destination account.',
    };
  }
  if (params.fromAccountId === params.toAccountId) {
    return { valid: false, error: 'Source and destination accounts must be different.' };
  }
  if (!isValidIsoCurrencyCode(params.currencyCode)) {
    return { valid: false, error: 'Please select a valid currency.' };
  }
  const amountResult = validatePositiveAmountInput(
    params.rawAmount,
    params.currencyCode,
    params.catalog,
  );
  if (!amountResult.valid || amountResult.value === undefined) {
    return { valid: false, error: amountResult.error };
  }
  if (!isValidISODate(params.transferDate)) {
    return { valid: false, error: 'Please select a valid transfer date.' };
  }
  if (
    params.availableSourceBalanceMinor !== undefined &&
    amountResult.value > params.availableSourceBalanceMinor
  ) {
    return {
      valid: false,
      error: 'Insufficient balance in source account for this transfer.',
    };
  }
  if (params.kind === 'credit_card_repayment' && params.outstandingCardDebtMinor !== undefined) {
    if (params.outstandingCardDebtMinor <= 0) {
      return {
        valid: false,
        error: 'This credit card has no outstanding debt to repay.',
      };
    }
    if (amountResult.value > params.outstandingCardDebtMinor) {
      return {
        valid: false,
        error: 'Repayment amount cannot exceed the outstanding credit card debt.',
      };
    }
  }
  return { valid: true, value: { amountMinor: amountResult.value } };
}

export function validateSavingsPotName(name: string): ValidationResult<string> {
  const trimmed = name.trim();
  if (!trimmed) {
    return { valid: false, error: 'Savings pot name is required.' };
  }
  if (trimmed.length > 40) {
    return { valid: false, error: 'Savings pot name must be 40 characters or fewer.' };
  }
  return { valid: true, value: trimmed };
}

export function validateSavingsPotInput(params: {
  name: string;
  currencyCode: string;
  rawTargetAmount?: string;
  targetDate?: string | null;
  catalog?: readonly CurrencyConfig[];
}): ValidationResult<{
  name: string;
  targetAmountMinor: number | null;
  targetDate: string | null;
}> {
  const nameCheck = validateSavingsPotName(params.name);
  if (!nameCheck.valid || !nameCheck.value) {
    return { valid: false, error: nameCheck.error };
  }

  if (!isValidIsoCurrencyCode(params.currencyCode)) {
    return { valid: false, error: 'Please select a valid currency.' };
  }

  let targetAmountMinor: number | null = null;
  const rawTarget = params.rawTargetAmount?.trim() ?? '';
  if (rawTarget.length > 0) {
    const parsed = validatePositiveAmountInput(
      rawTarget,
      params.currencyCode,
      params.catalog,
    );
    if (!parsed.valid || parsed.value === undefined) {
      return {
        valid: false,
        error: 'Target amount must be greater than zero when provided.',
      };
    }
    targetAmountMinor = parsed.value;
  }

  const trimmedDate = params.targetDate?.trim() ?? '';
  if (trimmedDate.length > 0 && !isValidISODate(trimmedDate)) {
    return { valid: false, error: 'Target date must be a valid ISO date.' };
  }

  return {
    valid: true,
    value: {
      name: nameCheck.value,
      targetAmountMinor,
      targetDate: trimmedDate.length > 0 ? trimmedDate : null,
    },
  };
}

export function validatePotOperationInput(params: {
  rawAmount: string;
  currencyCode: string;
  operationDate: string;
  maxAvailableMinor?: number;
  insufficientError?: string;
  catalog?: readonly CurrencyConfig[];
}): ValidationResult<{ amountMinor: number }> {
  if (!isValidIsoCurrencyCode(params.currencyCode)) {
    return { valid: false, error: 'Please select a valid currency.' };
  }
  const amountResult = validatePositiveAmountInput(
    params.rawAmount,
    params.currencyCode,
    params.catalog,
  );
  if (!amountResult.valid || amountResult.value === undefined) {
    return { valid: false, error: amountResult.error };
  }
  if (!isValidISODate(params.operationDate)) {
    return { valid: false, error: 'Please select a valid operation date.' };
  }
  if (
    params.maxAvailableMinor !== undefined &&
    amountResult.value > params.maxAvailableMinor
  ) {
    return {
      valid: false,
      error: params.insufficientError ?? 'Amount exceeds the available balance.',
    };
  }
  return { valid: true, value: { amountMinor: amountResult.value } };
}

const VALID_THEMES = ['system', 'light', 'dark'] as const;
const VALID_DATE_FORMATS = ['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY', 'DD MMM YYYY'] as const;
const VALID_GENDERS: readonly GenderOption[] = [
  'prefer_not_to_say',
  'female',
  'male',
  'non_binary',
  'other',
];

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function isValidBackupMediaAssetKey(assetKey: string, schemaVersion: number): boolean {
  if (!assetKey || assetKey.includes('..') || assetKey.includes('\\')) {
    return false;
  }
  const normalized: string = assetKey;
  if (isLocalRelativeImagePath(normalized)) {
    return true;
  }
  if (schemaVersion <= 4) {
    const marker = '/binro_images/';
    const idx = assetKey.indexOf(marker);
    if (assetKey.startsWith('file://') && idx !== -1) {
      return isLocalRelativeImagePath(assetKey.slice(idx + 1));
    }
  }
  return false;
}

export function validateBackupPayload(raw: unknown): ValidationResult<BackupPayload> {
  if (!raw || typeof raw !== 'object') {
    return { valid: false, error: 'Backup file is not a valid JSON object.' };
  }

  const candidate = raw as Record<string, unknown>;
  if (
    !Number.isInteger(candidate.schemaVersion) ||
    (candidate.schemaVersion !== 1 &&
      candidate.schemaVersion !== 2 &&
      candidate.schemaVersion !== 3 &&
      candidate.schemaVersion !== 4 &&
      candidate.schemaVersion !== 5 &&
      candidate.schemaVersion !== 6 &&
      candidate.schemaVersion !== 7 &&
      candidate.schemaVersion !== 8 &&
      candidate.schemaVersion !== 9 &&
      candidate.schemaVersion !== 10)
  ) {
    return { valid: false, error: 'Unsupported or missing backup schema version.' };
  }

  if (!candidate.settings || typeof candidate.settings !== 'object') {
    return { valid: false, error: 'Backup is missing settings data.' };
  }

  const settings = candidate.settings as Record<string, unknown>;
  const settingsCurrency =
    typeof settings.currencyCode === 'string' ? settings.currencyCode.trim().toUpperCase() : '';
  const openingCurrency =
    typeof settings.openingBalanceCurrencyCode === 'string'
      ? settings.openingBalanceCurrencyCode.trim().toUpperCase()
      : settingsCurrency;

  if (
    !isValidIsoCurrencyCode(settingsCurrency) ||
    !isValidIsoCurrencyCode(openingCurrency) ||
    typeof settings.openingBalanceMinor !== 'number' ||
    !Number.isSafeInteger(settings.openingBalanceMinor) ||
    settings.openingBalanceMinor < 0
  ) {
    return { valid: false, error: 'Backup settings contain invalid currency or balance.' };
  }

  if (
    !VALID_THEMES.includes(settings.theme as (typeof VALID_THEMES)[number]) ||
    !VALID_DATE_FORMATS.includes(settings.dateFormat as (typeof VALID_DATE_FORMATS)[number]) ||
    typeof settings.onboardingCompleted !== 'boolean'
  ) {
    return { valid: false, error: 'Backup settings contain invalid preferences.' };
  }

  if (
    settings.gender !== undefined &&
    settings.gender !== null &&
    !VALID_GENDERS.includes(settings.gender as GenderOption)
  ) {
    return { valid: false, error: 'Backup settings contain an invalid gender value.' };
  }

  if (
    settings.dateOfBirth !== undefined &&
    settings.dateOfBirth !== null &&
    (typeof settings.dateOfBirth !== 'string' || !isValidISODate(settings.dateOfBirth))
  ) {
    return { valid: false, error: 'Backup settings contain an invalid date of birth.' };
  }

  if (
    !Array.isArray(candidate.categories) ||
    !Array.isArray(candidate.budgets) ||
    !Array.isArray(candidate.transactions)
  ) {
    return { valid: false, error: 'Backup must include categories, budgets, and transactions lists.' };
  }

  if (candidate.tags !== undefined && !Array.isArray(candidate.tags)) {
    return { valid: false, error: 'Backup tags must be a list.' };
  }

  if (candidate.paymentMethods !== undefined && !Array.isArray(candidate.paymentMethods)) {
    return { valid: false, error: 'Backup payment methods must be a list.' };
  }

  if (candidate.accounts !== undefined && !Array.isArray(candidate.accounts)) {
    return { valid: false, error: 'Backup accounts must be a list.' };
  }

  if (Array.isArray(candidate.accounts)) {
    const seenDefaultCurrencies = new Set<string>();
    for (const acc of candidate.accounts) {
      const rec = acc as Record<string, unknown>;
      const validType =
        rec?.type === 'cash' ||
        rec?.type === 'bank' ||
        rec?.type === 'wallet' ||
        rec?.type === 'credit_card';
      const accCurrency =
        typeof rec?.currencyCode === 'string' ? rec.currencyCode.trim().toUpperCase() : '';
      if (
        !acc ||
        typeof acc !== 'object' ||
        !isNonEmptyString(rec.id) ||
        !isNonEmptyString(rec.name) ||
        !validType ||
        typeof rec.isSavingsAccount !== 'boolean' ||
        !isValidIsoCurrencyCode(accCurrency) ||
        typeof rec.openingBalanceMinor !== 'number' ||
        !Number.isSafeInteger(rec.openingBalanceMinor) ||
        rec.openingBalanceMinor < 0 ||
        typeof rec.openingDebtMinor !== 'number' ||
        !Number.isSafeInteger(rec.openingDebtMinor) ||
        rec.openingDebtMinor < 0 ||
        (rec.creditLimitMinor !== null &&
          rec.creditLimitMinor !== undefined &&
          (typeof rec.creditLimitMinor !== 'number' ||
            !Number.isSafeInteger(rec.creditLimitMinor) ||
            rec.creditLimitMinor <= 0)) ||
        typeof rec.isDefault !== 'boolean' ||
        typeof rec.isArchived !== 'boolean' ||
        !isNonEmptyString(rec.createdAt) ||
        !isNonEmptyString(rec.updatedAt) ||
        (rec.type === 'credit_card' &&
          (rec.isSavingsAccount || rec.openingBalanceMinor !== 0 || rec.isDefault)) ||
        (rec.isArchived && rec.isDefault) ||
        (rec.type !== 'credit_card' &&
          (rec.openingDebtMinor !== 0 ||
            (rec.creditLimitMinor !== null && rec.creditLimitMinor !== undefined)))
      ) {
        return { valid: false, error: 'Backup contains an invalid account record.' };
      }
      if (rec.isDefault) {
        if (seenDefaultCurrencies.has(accCurrency)) {
          return {
            valid: false,
            error: `Backup contains multiple default accounts for ${accCurrency}.`,
          };
        }
        seenDefaultCurrencies.add(accCurrency);
      }
    }
  }

  for (const cat of candidate.categories) {
    const rec = cat as Record<string, unknown>;
    if (
      !cat ||
      typeof cat !== 'object' ||
      !isNonEmptyString(rec.id) ||
      !isNonEmptyString(rec.name) ||
      (rec.type !== 'income' && rec.type !== 'expense') ||
      (rec.parentId !== undefined && rec.parentId !== null && !isNonEmptyString(rec.parentId)) ||
      (isNonEmptyString(rec.parentId) && rec.parentId === rec.id) ||
      typeof rec.icon !== 'string' ||
      typeof rec.color !== 'string' ||
      (rec.imageUri !== undefined && rec.imageUri !== null && typeof rec.imageUri !== 'string') ||
      typeof rec.isDefault !== 'boolean' ||
      typeof rec.isArchived !== 'boolean' ||
      !isNonEmptyString(rec.createdAt) ||
      !isNonEmptyString(rec.updatedAt)
    ) {
      return { valid: false, error: 'Backup contains an invalid category record.' };
    }
  }

  if (Array.isArray(candidate.tags)) {
    for (const tag of candidate.tags) {
      const rec = tag as Record<string, unknown>;
      if (
        !tag ||
        typeof tag !== 'object' ||
        !isNonEmptyString(rec.id) ||
        !isNonEmptyString(rec.name) ||
        typeof rec.color !== 'string' ||
        (rec.isArchived !== undefined && typeof rec.isArchived !== 'boolean') ||
        !isNonEmptyString(rec.createdAt) ||
        !isNonEmptyString(rec.updatedAt)
      ) {
        return { valid: false, error: 'Backup contains an invalid tag record.' };
      }
    }
  }

  if (Array.isArray(candidate.paymentMethods)) {
    for (const pm of candidate.paymentMethods) {
      const rec = pm as Record<string, unknown>;
      if (
        !pm ||
        typeof pm !== 'object' ||
        !isNonEmptyString(rec.id) ||
        !isNonEmptyString(rec.name) ||
        typeof rec.icon !== 'string' ||
        (rec.imageUri !== undefined && rec.imageUri !== null && typeof rec.imageUri !== 'string') ||
        typeof rec.isBuiltin !== 'boolean' ||
        typeof rec.isArchived !== 'boolean' ||
        !isNonEmptyString(rec.createdAt) ||
        !isNonEmptyString(rec.updatedAt)
      ) {
        return { valid: false, error: 'Backup contains an invalid payment method record.' };
      }
    }
  }

  for (const tx of candidate.transactions) {
    const rec = tx as Record<string, unknown>;
    const txCurrency =
      rec.currencyCode === undefined
        ? settingsCurrency
        : typeof rec.currencyCode === 'string'
          ? rec.currencyCode.trim().toUpperCase()
          : '';
    if (
      !tx ||
      typeof tx !== 'object' ||
      !isNonEmptyString(rec.id) ||
      (rec.type !== 'income' && rec.type !== 'expense') ||
      !isNonEmptyString(rec.title) ||
      typeof rec.amountMinor !== 'number' ||
      !Number.isSafeInteger(rec.amountMinor) ||
      rec.amountMinor <= 0 ||
      !isValidIsoCurrencyCode(txCurrency) ||
      (rec.categoryId !== null && !isNonEmptyString(rec.categoryId)) ||
      typeof rec.categoryNameSnapshot !== 'string' ||
      !isNonEmptyString(rec.paymentMethod) ||
      (rec.tagIds !== undefined &&
        (!Array.isArray(rec.tagIds) || !rec.tagIds.every((id) => isNonEmptyString(id)))) ||
      typeof rec.transactionDate !== 'string' ||
      !isValidISODate(rec.transactionDate) ||
      (rec.note !== null && rec.note !== undefined && typeof rec.note !== 'string') ||
      !isNonEmptyString(rec.createdAt) ||
      !isNonEmptyString(rec.updatedAt)
    ) {
      return { valid: false, error: 'Backup contains an invalid transaction record.' };
    }
  }

  for (const b of candidate.budgets) {
    const rec = b as Record<string, unknown>;
    const budgetCurrency =
      rec.currencyCode === undefined
        ? settingsCurrency
        : typeof rec.currencyCode === 'string'
          ? rec.currencyCode.trim().toUpperCase()
          : '';
    const validPeriod =
      rec.period === 'monthly' || rec.period === 'biweekly' || rec.period === 'yearly';
    const validStartDate =
      rec.startDate === undefined ||
      rec.startDate === null ||
      (typeof rec.startDate === 'string' && isValidISODate(rec.startDate));
    if (
      !b ||
      typeof b !== 'object' ||
      !isNonEmptyString(rec.id) ||
      typeof rec.amountMinor !== 'number' ||
      !Number.isSafeInteger(rec.amountMinor) ||
      rec.amountMinor <= 0 ||
      !isValidIsoCurrencyCode(budgetCurrency) ||
      !validPeriod ||
      (rec.period === 'biweekly' && (!rec.startDate || typeof rec.startDate !== 'string' || !isValidISODate(rec.startDate))) ||
      !validStartDate ||
      typeof rec.month !== 'number' ||
      !Number.isInteger(rec.month) ||
      rec.month < 1 ||
      rec.month > 12 ||
      typeof rec.year !== 'number' ||
      !Number.isInteger(rec.year) ||
      rec.year < 1970 ||
      (rec.categoryId !== null && !isNonEmptyString(rec.categoryId)) ||
      !isNonEmptyString(rec.createdAt) ||
      !isNonEmptyString(rec.updatedAt)
    ) {
      return { valid: false, error: 'Backup contains an invalid budget record.' };
    }
  }

  if (candidate.transfers !== undefined) {
    if (!Array.isArray(candidate.transfers)) {
      return { valid: false, error: 'Backup transfers must be a list.' };
    }
    const accountById = new Map<string, { type: string; currencyCode: string }>();
    if (Array.isArray(candidate.accounts)) {
      for (const acc of candidate.accounts) {
        const rec = acc as Record<string, unknown>;
        if (isNonEmptyString(rec.id) && typeof rec.type === 'string' && typeof rec.currencyCode === 'string') {
          accountById.set(rec.id, {
            type: rec.type,
            currencyCode: rec.currencyCode.trim().toUpperCase(),
          });
        }
      }
    }
    for (const tr of candidate.transfers) {
      const rec = tr as Record<string, unknown>;
      const validKind = rec?.kind === 'transfer' || rec?.kind === 'credit_card_repayment';
      const trCurrency =
        typeof rec?.currencyCode === 'string' ? rec.currencyCode.trim().toUpperCase() : '';
      if (
        !tr ||
        typeof tr !== 'object' ||
        !isNonEmptyString(rec.id) ||
        !validKind ||
        !isNonEmptyString(rec.fromAccountId) ||
        !isNonEmptyString(rec.toAccountId) ||
        rec.fromAccountId === rec.toAccountId ||
        typeof rec.amountMinor !== 'number' ||
        !Number.isSafeInteger(rec.amountMinor) ||
        rec.amountMinor <= 0 ||
        !isValidIsoCurrencyCode(trCurrency) ||
        typeof rec.transferDate !== 'string' ||
        !isValidISODate(rec.transferDate) ||
        (rec.note !== null && rec.note !== undefined && typeof rec.note !== 'string') ||
        !isNonEmptyString(rec.createdAt) ||
        !isNonEmptyString(rec.updatedAt)
      ) {
        return { valid: false, error: 'Backup contains an invalid transfer record.' };
      }

      if (Array.isArray(candidate.accounts)) {
        const fromAcc = accountById.get(rec.fromAccountId as string);
        const toAcc = accountById.get(rec.toAccountId as string);
        if (!fromAcc || !toAcc) {
          return { valid: false, error: 'Backup transfer references a missing account.' };
        }
        if (fromAcc.currencyCode !== trCurrency || toAcc.currencyCode !== trCurrency) {
          return { valid: false, error: 'Backup transfer currency does not match its accounts.' };
        }
        if (fromAcc.type === 'credit_card') {
          return { valid: false, error: 'Backup transfer cannot originate from a credit card.' };
        }
        if (rec.kind === 'transfer' && toAcc.type === 'credit_card') {
          return { valid: false, error: 'Backup regular transfer cannot target a credit card.' };
        }
        if (rec.kind === 'credit_card_repayment' && toAcc.type !== 'credit_card') {
          return { valid: false, error: 'Backup credit-card repayment must target a credit card.' };
        }
      }
    }
  }

  const potById = new Map<string, { currencyCode: string }>();
  if (candidate.savingsPots !== undefined) {
    if (!Array.isArray(candidate.savingsPots)) {
      return { valid: false, error: 'Backup savings pots must be a list.' };
    }
    const accountById = new Map<string, { type: string; currencyCode: string }>();
    if (Array.isArray(candidate.accounts)) {
      for (const acc of candidate.accounts) {
        const rec = acc as Record<string, unknown>;
        if (isNonEmptyString(rec.id) && typeof rec.type === 'string' && typeof rec.currencyCode === 'string') {
          accountById.set(rec.id, {
            type: rec.type,
            currencyCode: rec.currencyCode.trim().toUpperCase(),
          });
        }
      }
    }

    for (const pot of candidate.savingsPots) {
      const rec = pot as Record<string, unknown>;
      const potCurrency =
        typeof rec?.currencyCode === 'string' ? rec.currencyCode.trim().toUpperCase() : '';
      if (
        !pot ||
        typeof pot !== 'object' ||
        !isNonEmptyString(rec.id) ||
        !isNonEmptyString(rec.name) ||
        (rec.description !== undefined && rec.description !== null && typeof rec.description !== 'string') ||
        !isValidIsoCurrencyCode(potCurrency) ||
        (rec.targetAmountMinor !== undefined &&
          rec.targetAmountMinor !== null &&
          (typeof rec.targetAmountMinor !== 'number' ||
            !Number.isSafeInteger(rec.targetAmountMinor) ||
            rec.targetAmountMinor <= 0)) ||
        (rec.targetDate !== undefined &&
          rec.targetDate !== null &&
          (typeof rec.targetDate !== 'string' || !isValidISODate(rec.targetDate))) ||
        (rec.linkedAccountId !== undefined &&
          rec.linkedAccountId !== null &&
          !isNonEmptyString(rec.linkedAccountId)) ||
        typeof rec.isArchived !== 'boolean' ||
        !isNonEmptyString(rec.createdAt) ||
        !isNonEmptyString(rec.updatedAt)
      ) {
        return { valid: false, error: 'Backup contains an invalid savings pot record.' };
      }

      if (rec.linkedAccountId && Array.isArray(candidate.accounts)) {
        const linked = accountById.get(rec.linkedAccountId as string);
        if (!linked || linked.type === 'credit_card' || linked.currencyCode !== potCurrency) {
          return {
            valid: false,
            error: 'Backup savings pot linked account is missing, a credit card, or currency mismatched.',
          };
        }
      }

      potById.set(rec.id, { currencyCode: potCurrency });
    }
  }

  if (candidate.savingsPotOperations !== undefined) {
    if (!Array.isArray(candidate.savingsPotOperations)) {
      return { valid: false, error: 'Backup savings pot operations must be a list.' };
    }
    const accountById = new Map<string, { type: string; currencyCode: string }>();
    if (Array.isArray(candidate.accounts)) {
      for (const acc of candidate.accounts) {
        const rec = acc as Record<string, unknown>;
        if (isNonEmptyString(rec.id) && typeof rec.type === 'string' && typeof rec.currencyCode === 'string') {
          accountById.set(rec.id, {
            type: rec.type,
            currencyCode: rec.currencyCode.trim().toUpperCase(),
          });
        }
      }
    }

    const txById = new Map<
      string,
      { type: string; amountMinor: number; currencyCode: string; accountId: string | null }
    >();
    for (const tx of candidate.transactions) {
      const rec = tx as Record<string, unknown>;
      if (isNonEmptyString(rec.id) && typeof rec.type === 'string') {
        const txCurrency =
          rec.currencyCode === undefined
            ? settingsCurrency
            : typeof rec.currencyCode === 'string'
              ? rec.currencyCode.trim().toUpperCase()
              : '';
        txById.set(rec.id, {
          type: rec.type,
          amountMinor: Number(rec.amountMinor),
          currencyCode: txCurrency,
          accountId: isNonEmptyString(rec.accountId) ? rec.accountId : null,
        });
      }
    }

    const seenExpenseSpendTxIds = new Set<string>();
    for (const op of candidate.savingsPotOperations) {
      const rec = op as Record<string, unknown>;
      const opType = rec?.operationType;
      const validType =
        opType === 'allocation' ||
        opType === 'release' ||
        opType === 'pot_transfer' ||
        opType === 'expense_spend';
      const opCurrency =
        typeof rec?.currencyCode === 'string' ? rec.currencyCode.trim().toUpperCase() : '';
      const hasSrc = isNonEmptyString(rec?.sourcePotId);
      const hasDst = isNonEmptyString(rec?.destinationPotId);
      const hasTx = isNonEmptyString(rec?.transactionId);
      const validShape =
        (opType === 'allocation' &&
          (rec.sourcePotId === null || rec.sourcePotId === undefined) &&
          hasDst &&
          (rec.transactionId === null || rec.transactionId === undefined)) ||
        (opType === 'release' &&
          hasSrc &&
          (rec.destinationPotId === null || rec.destinationPotId === undefined) &&
          (rec.transactionId === null || rec.transactionId === undefined)) ||
        (opType === 'pot_transfer' &&
          hasSrc &&
          hasDst &&
          rec.sourcePotId !== rec.destinationPotId &&
          (rec.transactionId === null || rec.transactionId === undefined)) ||
        (opType === 'expense_spend' &&
          hasSrc &&
          (rec.destinationPotId === null || rec.destinationPotId === undefined) &&
          hasTx);

      if (
        !op ||
        typeof op !== 'object' ||
        !isNonEmptyString(rec.id) ||
        !validType ||
        !validShape ||
        !isNonEmptyString(rec.sourceAccountId) ||
        typeof rec.amountMinor !== 'number' ||
        !Number.isSafeInteger(rec.amountMinor) ||
        rec.amountMinor <= 0 ||
        !isValidIsoCurrencyCode(opCurrency) ||
        typeof rec.operationDate !== 'string' ||
        !isValidISODate(rec.operationDate) ||
        (rec.note !== null && rec.note !== undefined && typeof rec.note !== 'string') ||
        !isNonEmptyString(rec.createdAt) ||
        !isNonEmptyString(rec.updatedAt)
      ) {
        return { valid: false, error: 'Backup contains an invalid savings pot operation record.' };
      }

      if (opType === 'expense_spend') {
        const linkedTxId = rec.transactionId as string;
        if (seenExpenseSpendTxIds.has(linkedTxId)) {
          return {
            valid: false,
            error: 'Backup contains duplicate pot spend operations for the same transaction.',
          };
        }
        seenExpenseSpendTxIds.add(linkedTxId);
        const linkedTx = txById.get(linkedTxId);
        if (
          !linkedTx ||
          linkedTx.type !== 'expense' ||
          linkedTx.amountMinor !== rec.amountMinor ||
          linkedTx.currencyCode !== opCurrency ||
          (linkedTx.accountId !== null && linkedTx.accountId !== rec.sourceAccountId)
        ) {
          return {
            valid: false,
            error: 'Backup pot expense spend references a missing or mismatched expense transaction.',
          };
        }
      }

      if (Array.isArray(candidate.accounts)) {
        const acc = accountById.get(rec.sourceAccountId as string);
        if (!acc || acc.type === 'credit_card' || acc.currencyCode !== opCurrency) {
          return {
            valid: false,
            error: 'Backup pot operation references an invalid or mismatched backing account.',
          };
        }
      }

      if (Array.isArray(candidate.savingsPots)) {
        if (hasSrc) {
          const srcPot = potById.get(rec.sourcePotId as string);
          if (!srcPot || srcPot.currencyCode !== opCurrency) {
            return {
              valid: false,
              error: 'Backup pot operation source pot is missing or currency mismatched.',
            };
          }
        }
        if (hasDst) {
          const dstPot = potById.get(rec.destinationPotId as string);
          if (!dstPot || dstPot.currencyCode !== opCurrency) {
            return {
              valid: false,
              error: 'Backup pot operation destination pot is missing or currency mismatched.',
            };
          }
        }
      }
    }
  }

  if (candidate.mediaAssets !== undefined) {
    if (!candidate.mediaAssets || typeof candidate.mediaAssets !== 'object' || Array.isArray(candidate.mediaAssets)) {
      return { valid: false, error: 'Backup mediaAssets must be an object map.' };
    }
    const schemaVer = Number(candidate.schemaVersion);
    for (const [assetKey, assetVal] of Object.entries(candidate.mediaAssets as Record<string, unknown>)) {
      const assetRec = assetVal as Record<string, unknown>;
      if (
        !isValidBackupMediaAssetKey(assetKey, schemaVer) ||
        !assetVal ||
        typeof assetVal !== 'object' ||
        typeof assetRec.mimeType !== 'string' ||
        !ALLOWED_MIME_TYPES.has(assetRec.mimeType.trim().toLowerCase()) ||
        !isNonEmptyString(assetRec.base64)
      ) {
        return { valid: false, error: 'Backup contains an invalid media asset.' };
      }
    }
  }

  if (candidate.transactionTaxes !== undefined) {
    if (!Array.isArray(candidate.transactionTaxes)) {
      return { valid: false, error: 'Backup transaction taxes must be a list.' };
    }
    const txById = new Map<string, { type: string; amountMinor: number }>();
    for (const tx of candidate.transactions) {
      const rec = tx as Record<string, unknown>;
      if (isNonEmptyString(rec.id) && typeof rec.type === 'string' && typeof rec.amountMinor === 'number') {
        txById.set(rec.id, { type: rec.type, amountMinor: rec.amountMinor });
      }
    }

    const seenStandardByTx = new Map<string, Set<string>>();
    const seenCustomKeyByTx = new Map<string, Set<string>>();
    const taxSumByTx = new Map<string, number>();

    for (const tax of candidate.transactionTaxes) {
      const rec = tax as Record<string, unknown>;
      const validTaxType =
        rec?.taxType === 'cgst' ||
        rec?.taxType === 'sgst' ||
        rec?.taxType === 'igst' ||
        rec?.taxType === 'other';
      if (
        !tax ||
        typeof tax !== 'object' ||
        !isNonEmptyString(rec.id) ||
        !isNonEmptyString(rec.transactionId) ||
        !validTaxType ||
        typeof rec.amountMinor !== 'number' ||
        !Number.isSafeInteger(rec.amountMinor) ||
        rec.amountMinor < 0 ||
        (rec.sortOrder !== undefined &&
          (typeof rec.sortOrder !== 'number' ||
            !Number.isInteger(rec.sortOrder) ||
            rec.sortOrder < 0)) ||
        !isNonEmptyString(rec.createdAt) ||
        !isNonEmptyString(rec.updatedAt)
      ) {
        return { valid: false, error: 'Backup contains an invalid transaction tax record.' };
      }

      const parentTx = txById.get(rec.transactionId as string);
      if (!parentTx || (parentTx.type !== 'income' && parentTx.type !== 'expense')) {
        return {
          valid: false,
          error: 'Backup tax component references a missing or unsupported transaction.',
        };
      }

      const txId = rec.transactionId as string;
      if (rec.taxType === 'other') {
        if (typeof rec.customName !== 'string') {
          return {
            valid: false,
            error: 'Backup custom tax component is missing a valid name.',
          };
        }
        const normalizedName = normalizeTaxCustomName(rec.customName);
        if (!normalizedName || normalizedName.length > MAX_TAX_CUSTOM_NAME_LENGTH) {
          return {
            valid: false,
            error: 'Backup custom tax name is empty or exceeds 40 characters.',
          };
        }
        const recomputedKey = buildTaxCustomNameKey(normalizedName);
        if (
          recomputedKey.length > MAX_TAX_CUSTOM_NAME_KEY_LENGTH ||
          RESERVED_TAX_TYPE_KEYS.has(recomputedKey)
        ) {
          return {
            valid: false,
            error: 'Backup custom tax name uses a reserved or invalid tax key.',
          };
        }
        if (
          rec.customNameKey !== undefined &&
          rec.customNameKey !== null &&
          rec.customNameKey !== recomputedKey
        ) {
          return {
            valid: false,
            error: 'Backup custom tax comparison key does not match its canonical name.',
          };
        }
        const usedCustom = seenCustomKeyByTx.get(txId) ?? new Set<string>();
        if (usedCustom.has(recomputedKey)) {
          return {
            valid: false,
            error: `Backup contains duplicate custom tax name "${normalizedName}".`,
          };
        }
        usedCustom.add(recomputedKey);
        seenCustomKeyByTx.set(txId, usedCustom);
      } else {
        if (
          (rec.customName !== undefined && rec.customName !== null) ||
          (rec.customNameKey !== undefined && rec.customNameKey !== null)
        ) {
          return {
            valid: false,
            error: 'Backup standard tax component must not include a custom name.',
          };
        }
        const usedStd = seenStandardByTx.get(txId) ?? new Set<string>();
        if (usedStd.has(rec.taxType as string)) {
          return {
            valid: false,
            error: `Backup contains duplicate ${(rec.taxType as string).toUpperCase()} tax entries for a transaction.`,
          };
        }
        usedStd.add(rec.taxType as string);
        seenStandardByTx.set(txId, usedStd);
      }

      const nextSum = (taxSumByTx.get(txId) ?? 0) + (rec.amountMinor as number);
      if (!Number.isSafeInteger(nextSum) || nextSum > parentTx.amountMinor) {
        return {
          valid: false,
          error: 'Backup combined tax amount exceeds its transaction total.',
        };
      }
      taxSumByTx.set(txId, nextSum);
    }
  }

  return { valid: true, value: candidate as unknown as BackupPayload };
}
