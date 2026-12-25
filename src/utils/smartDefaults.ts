import AsyncStorage from '@react-native-async-storage/async-storage';

import { isValidIsoCurrencyCode } from '@/constants/currencies';
import type {
  Account,
  Category,
  PaymentMethodRecord,
  TransactionType,
  TransferKind,
} from '@/types/models';
import {
  buildAccountPreferenceKey,
  isAccountEligibleForTransaction,
  isNonCreditAssetAccount,
  normalizeAccountCurrencyCode,
} from '@/utils/accountSelection';

export const SMART_DEFAULTS_STORAGE_KEY = 'binro_smart_defaults_v1';
export const SMART_DEFAULTS_SCHEMA_VERSION = 1;
export const SMART_DEFAULTS_PROMOTION_THRESHOLD = 2;

export type SmartDefaultOperation = 'create' | 'edit' | 'delete';

export interface SmartDefaultStreakSlot {
  activeDefaultId: string | null;
  pendingCandidateId: string | null;
  consecutiveCount: number;
}

export interface SmartDefaultsState {
  version: typeof SMART_DEFAULTS_SCHEMA_VERSION;
  slots: Record<string, SmartDefaultStreakSlot>;
}

export interface SmartDefaultTransactionSelectionInput {
  type: TransactionType;
  currencyCode: string;
  categoryId?: string | null;
  accountId?: string | null;
  paymentMethodId?: string | null;
}

export interface SmartDefaultEligibilityContext {
  accounts?: readonly Account[];
  categories?: readonly Category[];
  paymentMethods?: readonly PaymentMethodRecord[];
  validCurrencyCodes?: readonly string[];
}

export interface SmartDefaultLookupResult {
  currencyCode: string | null;
  categoryId: string | null;
  accountId: string | null;
  paymentMethodId: string | null;
}

export interface SmartDefaultTransferSelectionInput {
  kind: TransferKind;
  fromAccountId: string;
  toAccountId: string;
  currencyCode: string;
}

export interface SmartDefaultTransferLookupResult {
  currencyCode: string | null;
  fromAccountId: string | null;
  toAccountId: string | null;
  pair: { fromAccountId: string; toAccountId: string } | null;
}

export interface SmartDefaultRepaymentLookupResult {
  cardId: string | null;
  fromAccountId: string | null;
}

export interface SmartDefaultsStorageAdapter {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
}

const DEFAULT_STORAGE: SmartDefaultsStorageAdapter = AsyncStorage;

const CATEGORY_KEY_RE = /^(income|expense):category$/;
const PAYMENT_METHOD_KEY_RE = /^(income|expense):payment_method$/;
const ACCOUNT_KEY_RE = /^(income|expense):([A-Z]{3}):account$/;
const CURRENCY_KEY = 'transaction:currency';

const TRANSFER_CURRENCY_KEY = 'transfer:currency';
const TRANSFER_SOURCE_KEY_RE = /^transfer:([A-Z]{3}):source$/;
const TRANSFER_DESTINATION_KEY_RE = /^transfer:([A-Z]{3}):destination$/;
const TRANSFER_PAIR_KEY_RE = /^transfer:([A-Z]{3}):pair$/;
const REPAYMENT_CARD_KEY = 'repayment:card';
const REPAYMENT_SOURCE_KEY_RE = /^repayment:([A-Z]{3}):source$/;

export function buildCategoryDefaultKey(type: TransactionType): string {
  return `${type}:category`;
}

export function buildAccountDefaultKey(
  type: TransactionType,
  currencyCode: string,
): string {
  return `${type}:${normalizeAccountCurrencyCode(currencyCode)}:account`;
}

export function buildPaymentMethodDefaultKey(type: TransactionType): string {
  return `${type}:payment_method`;
}

export function buildCurrencyDefaultKey(): string {
  return CURRENCY_KEY;
}

export function buildTransferCurrencyDefaultKey(): string {
  return TRANSFER_CURRENCY_KEY;
}

export function buildTransferSourceDefaultKey(currencyCode: string): string {
  return `transfer:${normalizeAccountCurrencyCode(currencyCode)}:source`;
}

export function buildTransferDestinationDefaultKey(currencyCode: string): string {
  return `transfer:${normalizeAccountCurrencyCode(currencyCode)}:destination`;
}

export function buildTransferPairDefaultKey(currencyCode: string): string {
  return `transfer:${normalizeAccountCurrencyCode(currencyCode)}:pair`;
}

export function buildRepaymentCardDefaultKey(): string {
  return REPAYMENT_CARD_KEY;
}

export function buildRepaymentSourceDefaultKey(currencyCode: string): string {
  return `repayment:${normalizeAccountCurrencyCode(currencyCode)}:source`;
}

export function encodeAccountPair(
  fromAccountId: string,
  toAccountId: string,
): string | null {
  const fromId = normalizeId(fromAccountId);
  const toId = normalizeId(toAccountId);
  if (!fromId || !toId || fromId === toId) return null;
  if (fromId.includes(':') || toId.includes(':')) return null;
  return `${fromId}:${toId}`;
}

export function parseAccountPair(
  raw: string | null | undefined,
): { fromAccountId: string; toAccountId: string } | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split(':');
  if (parts.length !== 2) return null;
  const fromAccountId = normalizeId(parts[0]);
  const toAccountId = normalizeId(parts[1]);
  if (!fromAccountId || !toAccountId || fromAccountId === toAccountId) return null;
  return { fromAccountId, toAccountId };
}

/**
 * Strict allow-list validation ensures only known preference scopes are accepted.
 * Savings pot keys (and any amounts/titles/notes) are intentionally rejected.
 */
export function isValidSmartDefaultKey(key: string): boolean {
  if (typeof key !== 'string' || !key) return false;
  if (key === CURRENCY_KEY || key === TRANSFER_CURRENCY_KEY || key === REPAYMENT_CARD_KEY) {
    return true;
  }
  if (CATEGORY_KEY_RE.test(key)) return true;
  if (PAYMENT_METHOD_KEY_RE.test(key)) return true;
  const accountMatch = ACCOUNT_KEY_RE.exec(key);
  if (accountMatch) {
    return isValidIsoCurrencyCode(accountMatch[2]);
  }
  const transferSourceMatch = TRANSFER_SOURCE_KEY_RE.exec(key);
  if (transferSourceMatch) {
    return isValidIsoCurrencyCode(transferSourceMatch[1]);
  }
  const transferDestMatch = TRANSFER_DESTINATION_KEY_RE.exec(key);
  if (transferDestMatch) {
    return isValidIsoCurrencyCode(transferDestMatch[1]);
  }
  const transferPairMatch = TRANSFER_PAIR_KEY_RE.exec(key);
  if (transferPairMatch) {
    return isValidIsoCurrencyCode(transferPairMatch[1]);
  }
  const repaymentSourceMatch = REPAYMENT_SOURCE_KEY_RE.exec(key);
  if (repaymentSourceMatch) {
    return isValidIsoCurrencyCode(repaymentSourceMatch[1]);
  }
  return false;
}

export function createEmptyStreakSlot(): SmartDefaultStreakSlot {
  return {
    activeDefaultId: null,
    pendingCandidateId: null,
    consecutiveCount: 0,
  };
}

export function createEmptySmartDefaultsState(): SmartDefaultsState {
  return {
    version: SMART_DEFAULTS_SCHEMA_VERSION,
    slots: {},
  };
}

function normalizeId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeSlot(raw: unknown): SmartDefaultStreakSlot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  const activeDefaultId =
    typeof candidate.activeDefaultId === 'string'
      ? normalizeId(candidate.activeDefaultId)
      : candidate.activeDefaultId === null
        ? null
        : undefined;
  const pendingCandidateId =
    typeof candidate.pendingCandidateId === 'string'
      ? normalizeId(candidate.pendingCandidateId)
      : candidate.pendingCandidateId === null
        ? null
        : undefined;

  if (activeDefaultId === undefined || pendingCandidateId === undefined) {
    return null;
  }

  const rawCount = candidate.consecutiveCount;
  const validCount =
    typeof rawCount === 'number' && Number.isSafeInteger(rawCount) && rawCount >= 0
      ? rawCount
      : 0;

  if (activeDefaultId === null) {
    return null;
  }

  if (
    pendingCandidateId === null ||
    pendingCandidateId === activeDefaultId ||
    validCount === 0
  ) {
    return {
      activeDefaultId,
      pendingCandidateId: null,
      consecutiveCount: 0,
    };
  }

  // Clamp persisted count below promotion threshold so unvalidated data cannot skip checks.
  const boundedCount = Math.min(validCount, SMART_DEFAULTS_PROMOTION_THRESHOLD - 1);

  return {
    activeDefaultId,
    pendingCandidateId,
    consecutiveCount: boundedCount,
  };
}

/**
 * Parses stored JSON safely. Any malformed, outdated, or corrupted payload recovers to an empty state.
 */
export function parseSmartDefaultsState(raw: string | null | undefined): SmartDefaultsState {
  if (!raw || typeof raw !== 'string') {
    return createEmptySmartDefaultsState();
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return createEmptySmartDefaultsState();
    }

    const record = parsed as Record<string, unknown>;
    if (record.version !== SMART_DEFAULTS_SCHEMA_VERSION) {
      return createEmptySmartDefaultsState();
    }

    if (!record.slots || typeof record.slots !== 'object' || Array.isArray(record.slots)) {
      return createEmptySmartDefaultsState();
    }

    const slots: Record<string, SmartDefaultStreakSlot> = {};
    for (const [key, value] of Object.entries(record.slots as Record<string, unknown>)) {
      if (!isValidSmartDefaultKey(key)) continue;
      const sanitized = sanitizeSlot(value);
      if (!sanitized) continue;

      if (key === CURRENCY_KEY || key === TRANSFER_CURRENCY_KEY) {
        const normalizedActive = sanitized.activeDefaultId?.toUpperCase() ?? null;
        if (!normalizedActive || !isValidIsoCurrencyCode(normalizedActive)) continue;
        const normalizedPending =
          sanitized.pendingCandidateId && isValidIsoCurrencyCode(sanitized.pendingCandidateId)
            ? sanitized.pendingCandidateId.toUpperCase()
            : null;
        slots[key] = {
          activeDefaultId: normalizedActive,
          pendingCandidateId:
            normalizedPending && normalizedPending !== normalizedActive
              ? normalizedPending
              : null,
          consecutiveCount:
            normalizedPending && normalizedPending !== normalizedActive
              ? sanitized.consecutiveCount
              : 0,
        };
        continue;
      }

      if (TRANSFER_PAIR_KEY_RE.test(key)) {
        const activePair = parseAccountPair(sanitized.activeDefaultId);
        if (!activePair) continue;
        const pendingPair = parseAccountPair(sanitized.pendingCandidateId);
        const normalizedActive = `${activePair.fromAccountId}:${activePair.toAccountId}`;
        const normalizedPending = pendingPair
          ? `${pendingPair.fromAccountId}:${pendingPair.toAccountId}`
          : null;
        slots[key] = {
          activeDefaultId: normalizedActive,
          pendingCandidateId:
            normalizedPending && normalizedPending !== normalizedActive
              ? normalizedPending
              : null,
          consecutiveCount:
            normalizedPending && normalizedPending !== normalizedActive
              ? sanitized.consecutiveCount
              : 0,
        };
        continue;
      }

      slots[key] = sanitized;
    }

    return {
      version: SMART_DEFAULTS_SCHEMA_VERSION,
      slots,
    };
  } catch {
    return createEmptySmartDefaultsState();
  }
}

export function serializeSmartDefaultsState(state: SmartDefaultsState): string {
  const sanitizedSlots: Record<string, SmartDefaultStreakSlot> = {};
  for (const [key, slot] of Object.entries(state.slots)) {
    if (!isValidSmartDefaultKey(key)) continue;
    const clean = sanitizeSlot(slot);
    if (clean) {
      sanitizedSlots[key] = clean;
    }
  }
  const cleanState: SmartDefaultsState = {
    version: SMART_DEFAULTS_SCHEMA_VERSION,
    slots: sanitizedSlots,
  };
  return JSON.stringify(cleanState);
}

/**
 * Only successful create operations that were not cancelled may update smart defaults.
 */
export function shouldRecordSmartDefaults(context: {
  operation: SmartDefaultOperation;
  succeeded: boolean;
  cancelled?: boolean;
}): boolean {
  return context.operation === 'create' && context.succeeded && !context.cancelled;
}

/**
 * Pure two-consecutive-selection state transition for a single preference scope.
 */
export function recordStreakSelection(
  currentSlot: SmartDefaultStreakSlot | undefined,
  rawSelectedId: string | null | undefined,
  options?: {
    isEligible?: (id: string) => boolean;
    normalize?: (id: string) => string;
  },
): SmartDefaultStreakSlot {
  const base: SmartDefaultStreakSlot = currentSlot
    ? {
        activeDefaultId: normalizeId(currentSlot.activeDefaultId),
        pendingCandidateId: normalizeId(currentSlot.pendingCandidateId),
        consecutiveCount:
          Number.isSafeInteger(currentSlot.consecutiveCount) &&
          currentSlot.consecutiveCount >= 0
            ? currentSlot.consecutiveCount
            : 0,
      }
    : createEmptyStreakSlot();

  const normalizedInput = normalizeId(rawSelectedId);
  if (!normalizedInput) {
    return base;
  }

  const selectedId = options?.normalize ? options.normalize(normalizedInput) : normalizedInput;
  if (!selectedId || (options?.isEligible && !options.isEligible(selectedId))) {
    return base;
  }

  // First valid selection establishes the default immediately.
  if (base.activeDefaultId === null) {
    return {
      activeDefaultId: selectedId,
      pendingCandidateId: null,
      consecutiveCount: 0,
    };
  }

  // Returning to the current default cancels any pending candidate.
  if (selectedId === base.activeDefaultId) {
    return {
      activeDefaultId: base.activeDefaultId,
      pendingCandidateId: null,
      consecutiveCount: 0,
    };
  }

  // Second consecutive selection of the same candidate promotes it.
  if (selectedId === base.pendingCandidateId) {
    const nextCount = base.consecutiveCount + 1;
    if (nextCount >= SMART_DEFAULTS_PROMOTION_THRESHOLD) {
      return {
        activeDefaultId: selectedId,
        pendingCandidateId: null,
        consecutiveCount: 0,
      };
    }
    return {
      activeDefaultId: base.activeDefaultId,
      pendingCandidateId: selectedId,
      consecutiveCount: nextCount,
    };
  }

  // A different third candidate replaces the pending candidate and restarts the streak at 1.
  return {
    activeDefaultId: base.activeDefaultId,
    pendingCandidateId: selectedId,
    consecutiveCount: 1,
  };
}

function isCurrencyEligible(
  currencyCode: string,
  eligibility?: SmartDefaultEligibilityContext,
): boolean {
  const normalized = normalizeAccountCurrencyCode(currencyCode);
  if (!isValidIsoCurrencyCode(normalized)) return false;
  if (eligibility?.validCurrencyCodes) {
    return eligibility.validCurrencyCodes.some(
      (code) => normalizeAccountCurrencyCode(code) === normalized,
    );
  }
  return true;
}

function isCategoryEligible(
  categoryId: string,
  type: TransactionType,
  eligibility?: SmartDefaultEligibilityContext,
): boolean {
  if (!eligibility?.categories) return true;
  const matched = eligibility.categories.find((c) => c.id === categoryId);
  return Boolean(matched && !matched.isArchived && matched.type === type);
}

function isPaymentMethodEligible(
  paymentMethodId: string,
  eligibility?: SmartDefaultEligibilityContext,
): boolean {
  if (!eligibility?.paymentMethods) return true;
  const matched = eligibility.paymentMethods.find((pm) => pm.id === paymentMethodId);
  return Boolean(matched && !matched.isArchived);
}

function isAccountIdEligible(
  accountId: string,
  type: TransactionType,
  currencyCode: string,
  eligibility?: SmartDefaultEligibilityContext,
): boolean {
  if (!eligibility?.accounts) return true;
  const matched = eligibility.accounts.find((acc) => acc.id === accountId);
  if (!matched) return false;
  return isAccountEligibleForTransaction(matched, { type, currencyCode });
}

function updateSlotIfChanged(
  slots: Record<string, SmartDefaultStreakSlot>,
  key: string,
  nextSlot: SmartDefaultStreakSlot,
): void {
  if (nextSlot.activeDefaultId === null) {
    return;
  }
  slots[key] = nextSlot;
}

/**
 * Pure update for a successful new transaction creation.
 * Explicitly ignores savingsPotId, amounts, titles, notes, and any unapproved metadata.
 */
export function recordTransactionSmartDefaults(
  state: SmartDefaultsState,
  input: SmartDefaultTransactionSelectionInput,
  eligibility?: SmartDefaultEligibilityContext,
  options?: {
    legacyLastUsedAccountMap?: Readonly<Record<string, string>>;
  },
): SmartDefaultsState {
  const nextSlots: Record<string, SmartDefaultStreakSlot> = {};
  for (const [key, slot] of Object.entries(state.slots)) {
    if (isValidSmartDefaultKey(key)) {
      nextSlots[key] = { ...slot };
    }
  }

  const normalizedCurrency = normalizeAccountCurrencyCode(input.currencyCode);
  const currencyValid = isCurrencyEligible(normalizedCurrency, eligibility);

  if (currencyValid) {
    const currencyKey = buildCurrencyDefaultKey();
    const nextCurrencySlot = recordStreakSelection(nextSlots[currencyKey], normalizedCurrency, {
      normalize: normalizeAccountCurrencyCode,
      isEligible: (code) => isCurrencyEligible(code, eligibility),
    });
    updateSlotIfChanged(nextSlots, currencyKey, nextCurrencySlot);
  }

  const categoryKey = buildCategoryDefaultKey(input.type);
  const nextCategorySlot = recordStreakSelection(nextSlots[categoryKey], input.categoryId, {
    isEligible: (id) => isCategoryEligible(id, input.type, eligibility),
  });
  updateSlotIfChanged(nextSlots, categoryKey, nextCategorySlot);

  if (currencyValid) {
    const accountKey = buildAccountDefaultKey(input.type, normalizedCurrency);
    let baseAccountSlot = nextSlots[accountKey];
    // Seed from legacy 1-save map only before a smart-defaults slot exists for (type, currency).
    if (!baseAccountSlot?.activeDefaultId && options?.legacyLastUsedAccountMap) {
      const legacyKey = buildAccountPreferenceKey(input.type, normalizedCurrency);
      const legacyAccountId = normalizeId(options.legacyLastUsedAccountMap[legacyKey]);
      if (
        legacyAccountId &&
        isAccountIdEligible(legacyAccountId, input.type, normalizedCurrency, eligibility)
      ) {
        baseAccountSlot = {
          activeDefaultId: legacyAccountId,
          pendingCandidateId: null,
          consecutiveCount: 0,
        };
      }
    }
    const nextAccountSlot = recordStreakSelection(baseAccountSlot, input.accountId, {
      isEligible: (id) => isAccountIdEligible(id, input.type, normalizedCurrency, eligibility),
    });
    updateSlotIfChanged(nextSlots, accountKey, nextAccountSlot);
  }

  const paymentMethodKey = buildPaymentMethodDefaultKey(input.type);
  const nextPmSlot = recordStreakSelection(
    nextSlots[paymentMethodKey],
    input.paymentMethodId,
    {
      isEligible: (id) => isPaymentMethodEligible(id, eligibility),
    },
  );
  updateSlotIfChanged(nextSlots, paymentMethodKey, nextPmSlot);

  return {
    version: SMART_DEFAULTS_SCHEMA_VERSION,
    slots: nextSlots,
  };
}

function isTransferAssetAccountEligible(
  account: Account | undefined,
  currencyCode: string,
): account is Account {
  return Boolean(
    account &&
      !account.isArchived &&
      isNonCreditAssetAccount(account) &&
      normalizeAccountCurrencyCode(account.currencyCode) === currencyCode,
  );
}

function isRepaymentCardAccountEligible(
  account: Account | undefined,
  currencyCode?: string,
): account is Account {
  if (!account || account.isArchived || account.type !== 'credit_card') {
    return false;
  }
  if (currencyCode && normalizeAccountCurrencyCode(account.currencyCode) !== currencyCode) {
    return false;
  }
  return true;
}

/**
 * Pure update for a successful new transfer or credit card repayment creation.
 * Strictly enforces account eligibility, currency matching, and distinct endpoints.
 */
export function recordTransferSmartDefaults(
  state: SmartDefaultsState,
  input: SmartDefaultTransferSelectionInput,
  accounts: readonly Account[],
): SmartDefaultsState {
  const nextSlots: Record<string, SmartDefaultStreakSlot> = {};
  for (const [key, slot] of Object.entries(state.slots)) {
    if (isValidSmartDefaultKey(key)) {
      nextSlots[key] = { ...slot };
    }
  }

  const normalizedCurrency = normalizeAccountCurrencyCode(input.currencyCode);
  if (!isValidIsoCurrencyCode(normalizedCurrency)) {
    return {
      version: SMART_DEFAULTS_SCHEMA_VERSION,
      slots: nextSlots,
    };
  }

  const fromAccount = accounts.find((acc) => acc.id === input.fromAccountId);
  const toAccount = accounts.find((acc) => acc.id === input.toAccountId);
  if (!fromAccount || !toAccount || fromAccount.id === toAccount.id) {
    return {
      version: SMART_DEFAULTS_SCHEMA_VERSION,
      slots: nextSlots,
    };
  }

  if (input.kind === 'transfer') {
    if (
      !isTransferAssetAccountEligible(fromAccount, normalizedCurrency) ||
      !isTransferAssetAccountEligible(toAccount, normalizedCurrency)
    ) {
      return {
        version: SMART_DEFAULTS_SCHEMA_VERSION,
        slots: nextSlots,
      };
    }

    const currencyKey = buildTransferCurrencyDefaultKey();
    updateSlotIfChanged(
      nextSlots,
      currencyKey,
      recordStreakSelection(nextSlots[currencyKey], normalizedCurrency, {
        normalize: normalizeAccountCurrencyCode,
        isEligible: isValidIsoCurrencyCode,
      }),
    );

    const sourceKey = buildTransferSourceDefaultKey(normalizedCurrency);
    updateSlotIfChanged(
      nextSlots,
      sourceKey,
      recordStreakSelection(nextSlots[sourceKey], fromAccount.id, {
        isEligible: (id) =>
          isTransferAssetAccountEligible(
            accounts.find((a) => a.id === id),
            normalizedCurrency,
          ),
      }),
    );

    const destKey = buildTransferDestinationDefaultKey(normalizedCurrency);
    updateSlotIfChanged(
      nextSlots,
      destKey,
      recordStreakSelection(nextSlots[destKey], toAccount.id, {
        isEligible: (id) =>
          isTransferAssetAccountEligible(
            accounts.find((a) => a.id === id),
            normalizedCurrency,
          ),
      }),
    );

    const pairValue = encodeAccountPair(fromAccount.id, toAccount.id);
    if (pairValue) {
      const pairKey = buildTransferPairDefaultKey(normalizedCurrency);
      updateSlotIfChanged(
        nextSlots,
        pairKey,
        recordStreakSelection(nextSlots[pairKey], pairValue, {
          isEligible: (encoded) => {
            const pair = parseAccountPair(encoded);
            if (!pair) return false;
            const pairFrom = accounts.find((a) => a.id === pair.fromAccountId);
            const pairTo = accounts.find((a) => a.id === pair.toAccountId);
            return (
              isTransferAssetAccountEligible(pairFrom, normalizedCurrency) &&
              isTransferAssetAccountEligible(pairTo, normalizedCurrency)
            );
          },
        }),
      );
    }

    return {
      version: SMART_DEFAULTS_SCHEMA_VERSION,
      slots: nextSlots,
    };
  }

  if (input.kind === 'credit_card_repayment') {
    if (
      !isTransferAssetAccountEligible(fromAccount, normalizedCurrency) ||
      !isRepaymentCardAccountEligible(toAccount, normalizedCurrency)
    ) {
      return {
        version: SMART_DEFAULTS_SCHEMA_VERSION,
        slots: nextSlots,
      };
    }

    const cardKey = buildRepaymentCardDefaultKey();
    updateSlotIfChanged(
      nextSlots,
      cardKey,
      recordStreakSelection(nextSlots[cardKey], toAccount.id, {
        isEligible: (id) =>
          isRepaymentCardAccountEligible(accounts.find((a) => a.id === id)),
      }),
    );

    const sourceKey = buildRepaymentSourceDefaultKey(normalizedCurrency);
    updateSlotIfChanged(
      nextSlots,
      sourceKey,
      recordStreakSelection(nextSlots[sourceKey], fromAccount.id, {
        isEligible: (id) =>
          isTransferAssetAccountEligible(
            accounts.find((a) => a.id === id),
            normalizedCurrency,
          ),
      }),
    );
  }

  return {
    version: SMART_DEFAULTS_SCHEMA_VERSION,
    slots: nextSlots,
  };
}

export function getSmartDefaultId(
  state: SmartDefaultsState,
  key: string,
  options?: { isEligible?: (id: string) => boolean },
): string | null {
  if (!isValidSmartDefaultKey(key)) return null;
  const activeId = state.slots[key]?.activeDefaultId ?? null;
  if (!activeId) return null;
  if (options?.isEligible && !options.isEligible(activeId)) {
    return null;
  }
  return activeId;
}

export function getPreferredTransactionDefaults(
  state: SmartDefaultsState,
  params: {
    type: TransactionType;
    currencyCode: string;
    eligibility?: SmartDefaultEligibilityContext;
  },
): SmartDefaultLookupResult {
  const normalizedCurrency = normalizeAccountCurrencyCode(params.currencyCode);
  const currencyCode = getSmartDefaultId(state, buildCurrencyDefaultKey(), {
    isEligible: (code) => isCurrencyEligible(code, params.eligibility),
  });
  const categoryId = getSmartDefaultId(state, buildCategoryDefaultKey(params.type), {
    isEligible: (id) => isCategoryEligible(id, params.type, params.eligibility),
  });
  const accountId = isValidIsoCurrencyCode(normalizedCurrency)
    ? getSmartDefaultId(state, buildAccountDefaultKey(params.type, normalizedCurrency), {
        isEligible: (id) =>
          isAccountIdEligible(id, params.type, normalizedCurrency, params.eligibility),
      })
    : null;
  const paymentMethodId = getSmartDefaultId(
    state,
    buildPaymentMethodDefaultKey(params.type),
    {
      isEligible: (id) => isPaymentMethodEligible(id, params.eligibility),
    },
  );

  return {
    currencyCode,
    categoryId,
    accountId,
    paymentMethodId,
  };
}

export function getPreferredTransferDefaults(
  state: SmartDefaultsState,
  params: {
    accounts: readonly Account[];
    currencyCode?: string;
    sourceAccountId?: string | null;
  },
): SmartDefaultTransferLookupResult {
  const preferredCurrency = params.currencyCode
    ? normalizeAccountCurrencyCode(params.currencyCode)
    : getSmartDefaultId(state, buildTransferCurrencyDefaultKey(), {
        isEligible: (code) =>
          isValidIsoCurrencyCode(code) &&
          params.accounts.filter((a) => isTransferAssetAccountEligible(a, code)).length >= 2,
      });

  if (!preferredCurrency || !isValidIsoCurrencyCode(preferredCurrency)) {
    return {
      currencyCode: null,
      fromAccountId: null,
      toAccountId: null,
      pair: null,
    };
  }

  const rawPair = getSmartDefaultId(state, buildTransferPairDefaultKey(preferredCurrency), {
    isEligible: (encoded) => {
      const parsed = parseAccountPair(encoded);
      if (!parsed) return false;
      const fromAcc = params.accounts.find((a) => a.id === parsed.fromAccountId);
      const toAcc = params.accounts.find((a) => a.id === parsed.toAccountId);
      return (
        isTransferAssetAccountEligible(fromAcc, preferredCurrency) &&
        isTransferAssetAccountEligible(toAcc, preferredCurrency)
      );
    },
  });
  const validPair = parseAccountPair(rawPair);

  const explicitSource = params.sourceAccountId
    ? params.accounts.find((a) => a.id === params.sourceAccountId)
    : undefined;
  const resolvedExplicitSourceId = isTransferAssetAccountEligible(
    explicitSource,
    preferredCurrency,
  )
    ? explicitSource.id
    : null;

  const rememberedSourceId = getSmartDefaultId(
    state,
    buildTransferSourceDefaultKey(preferredCurrency),
    {
      isEligible: (id) =>
        isTransferAssetAccountEligible(
          params.accounts.find((a) => a.id === id),
          preferredCurrency,
        ),
    },
  );

  const fromAccountId =
    resolvedExplicitSourceId ?? validPair?.fromAccountId ?? rememberedSourceId ?? null;

  const pairMatchesSource =
    validPair && (!fromAccountId || validPair.fromAccountId === fromAccountId)
      ? validPair
      : null;

  const rememberedDestId = getSmartDefaultId(
    state,
    buildTransferDestinationDefaultKey(preferredCurrency),
    {
      isEligible: (id) =>
        id !== fromAccountId &&
        isTransferAssetAccountEligible(
          params.accounts.find((a) => a.id === id),
          preferredCurrency,
        ),
    },
  );

  const toAccountId = pairMatchesSource?.toAccountId ?? rememberedDestId ?? null;

  return {
    currencyCode: preferredCurrency,
    fromAccountId,
    toAccountId: toAccountId && toAccountId !== fromAccountId ? toAccountId : null,
    pair: pairMatchesSource,
  };
}

export function getPreferredRepaymentDefaults(
  state: SmartDefaultsState,
  params: {
    accounts: readonly Account[];
    cardId?: string | null;
  },
): SmartDefaultRepaymentLookupResult {
  const explicitCard = params.cardId
    ? params.accounts.find((a) => a.id === params.cardId)
    : undefined;
  const cardId = isRepaymentCardAccountEligible(explicitCard)
    ? explicitCard.id
    : getSmartDefaultId(state, buildRepaymentCardDefaultKey(), {
        isEligible: (id) =>
          isRepaymentCardAccountEligible(params.accounts.find((a) => a.id === id)),
      });

  const resolvedCard = cardId ? params.accounts.find((a) => a.id === cardId) : undefined;
  if (!resolvedCard) {
    return { cardId: null, fromAccountId: null };
  }

  const cardCurrency = normalizeAccountCurrencyCode(resolvedCard.currencyCode);
  const fromAccountId = getSmartDefaultId(state, buildRepaymentSourceDefaultKey(cardCurrency), {
    isEligible: (id) =>
      isTransferAssetAccountEligible(
        params.accounts.find((a) => a.id === id),
        cardCurrency,
      ),
  });

  return {
    cardId: resolvedCard.id,
    fromAccountId,
  };
}

/**
 * Stage 2 migration/fallback helper:
 * - Once a smart-defaults slot exists for (type, currency), legacy 1-save preference MUST NOT override it.
 * - Only when no smart-defaults slot has been established yet may the legacy map seed the initial default
 *   (still strictly validated for account eligibility).
 */
export function resolveAccountDefaultWithLegacyFallback(params: {
  smartDefaults: SmartDefaultsState;
  legacyLastUsedAccountMap?: Readonly<Record<string, string>>;
  type: TransactionType;
  currencyCode: string;
  accounts: readonly Account[];
}): string | null {
  const normalizedCurrency = normalizeAccountCurrencyCode(params.currencyCode);
  if (!isValidIsoCurrencyCode(normalizedCurrency)) {
    return null;
  }

  const eligibility: SmartDefaultEligibilityContext = { accounts: params.accounts };
  const smartKey = buildAccountDefaultKey(params.type, normalizedCurrency);
  const hasSmartDefaultSlot = Boolean(params.smartDefaults.slots[smartKey]?.activeDefaultId);

  if (hasSmartDefaultSlot) {
    return getSmartDefaultId(params.smartDefaults, smartKey, {
      isEligible: (id) =>
        isAccountIdEligible(id, params.type, normalizedCurrency, eligibility),
    });
  }

  const legacyKey = buildAccountPreferenceKey(params.type, normalizedCurrency);
  const legacyAccountId = normalizeId(params.legacyLastUsedAccountMap?.[legacyKey]);
  if (
    legacyAccountId &&
    isAccountIdEligible(legacyAccountId, params.type, normalizedCurrency, eligibility)
  ) {
    return legacyAccountId;
  }

  return null;
}

export function resetSmartDefaultSlot(
  state: SmartDefaultsState,
  key: string,
): SmartDefaultsState {
  if (!Object.prototype.hasOwnProperty.call(state.slots, key)) {
    return state;
  }
  const nextSlots = { ...state.slots };
  delete nextSlots[key];
  return {
    version: SMART_DEFAULTS_SCHEMA_VERSION,
    slots: nextSlots,
  };
}

export async function loadSmartDefaults(
  storage: SmartDefaultsStorageAdapter = DEFAULT_STORAGE,
): Promise<SmartDefaultsState> {
  try {
    const raw = await storage.getItem(SMART_DEFAULTS_STORAGE_KEY);
    return parseSmartDefaultsState(raw);
  } catch {
    return createEmptySmartDefaultsState();
  }
}

export async function saveSmartDefaults(
  state: SmartDefaultsState,
  storage: SmartDefaultsStorageAdapter = DEFAULT_STORAGE,
): Promise<void> {
  await storage.setItem(SMART_DEFAULTS_STORAGE_KEY, serializeSmartDefaultsState(state));
}

export async function clearSmartDefaults(
  storage: SmartDefaultsStorageAdapter = DEFAULT_STORAGE,
): Promise<void> {
  try {
    await storage.removeItem(SMART_DEFAULTS_STORAGE_KEY);
  } catch {
    // Non-fatal preference clearing failure
  }
}

export function resolveInitialTransactionDefaults(params: {
  isEditing: boolean;
  hasActiveDraft: boolean;
  type: TransactionType;
  explicitCurrencyCode?: string | null;
  explicitCategoryId?: string | null;
  explicitAccountId?: string | null;
  explicitPaymentMethodId?: string | null;
  defaultCurrencyCode: string;
  smartDefaults: SmartDefaultsState;
  legacyLastUsedAccountMap?: Readonly<Record<string, string>>;
  accounts: readonly Account[];
  categories: readonly Category[];
  paymentMethods: readonly PaymentMethodRecord[];
  validCurrencyCodes?: readonly string[];
}): SmartDefaultLookupResult {
  const baseCurrency = normalizeAccountCurrencyCode(
    params.explicitCurrencyCode ?? params.defaultCurrencyCode,
  );

  if (params.isEditing || params.hasActiveDraft) {
    return {
      currencyCode: baseCurrency,
      categoryId: params.explicitCategoryId ?? null,
      accountId: params.explicitAccountId ?? null,
      paymentMethodId: params.explicitPaymentMethodId ?? null,
    };
  }

  const eligibility: SmartDefaultEligibilityContext = {
    accounts: params.accounts,
    categories: params.categories,
    paymentMethods: params.paymentMethods,
    validCurrencyCodes: params.validCurrencyCodes,
  };

  const smartCurrency = params.explicitCurrencyCode
    ? normalizeAccountCurrencyCode(params.explicitCurrencyCode)
    : (getSmartDefaultId(params.smartDefaults, buildCurrencyDefaultKey(), {
        isEligible: (code) => isCurrencyEligible(code, eligibility),
      }) ?? baseCurrency);

  const preferred = getPreferredTransactionDefaults(params.smartDefaults, {
    type: params.type,
    currencyCode: smartCurrency,
    eligibility,
  });

  const resolvedAccountId =
    params.explicitAccountId ??
    resolveAccountDefaultWithLegacyFallback({
      smartDefaults: params.smartDefaults,
      legacyLastUsedAccountMap: params.legacyLastUsedAccountMap,
      type: params.type,
      currencyCode: smartCurrency,
      accounts: params.accounts,
    });

  return {
    currencyCode: smartCurrency,
    categoryId: params.explicitCategoryId ?? preferred.categoryId,
    accountId: resolvedAccountId,
    paymentMethodId:
      params.explicitPaymentMethodId !== undefined
        ? params.explicitPaymentMethodId
        : preferred.paymentMethodId,
  };
}

export async function recordAndPersistTransactionSmartDefaults(
  input: SmartDefaultTransactionSelectionInput,
  eligibility?: SmartDefaultEligibilityContext,
  storage: SmartDefaultsStorageAdapter = DEFAULT_STORAGE,
  options?: {
    legacyLastUsedAccountMap?: Readonly<Record<string, string>>;
  },
): Promise<SmartDefaultsState> {
  const current = await loadSmartDefaults(storage);
  const next = recordTransactionSmartDefaults(current, input, eligibility, options);
  if (serializeSmartDefaultsState(current) !== serializeSmartDefaultsState(next)) {
    try {
      await saveSmartDefaults(next, storage);
    } catch {
      // Non-fatal preference persistence failure
    }
  }
  return next;
}
