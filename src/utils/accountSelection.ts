import { calculatePotBalanceOnAccountMinor } from '@/services/calculations/financialCalculations';
import type {
  Account,
  AccountType,
  SavingsPot,
  SavingsPotOperation,
  TransactionType,
} from '@/types/models';

export const ACCOUNT_TYPE_LABELS: Record<AccountType, string> = {
  cash: 'Cash',
  bank: 'Bank',
  wallet: 'Digital Wallet',
  credit_card: 'Credit Card',
};

export interface TransactionAccountEligibilityOptions {
  type: TransactionType;
  currencyCode: string;
  allowArchivedAccountId?: string | null;
}

export interface TransactionAccountDisplay {
  name: string;
  displayName: string;
  typeLabel: string | null;
  detailLabel: string;
  isArchived: boolean;
  isMissing: boolean;
  account: Account | null;
}

export function normalizeAccountCurrencyCode(currencyCode: string): string {
  return currencyCode.trim().toUpperCase();
}

export function buildAccountPreferenceKey(
  type: TransactionType,
  currencyCode: string,
): string {
  return `${type}:${normalizeAccountCurrencyCode(currencyCode)}`;
}

export function parseLastUsedAccountMap(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'string' || !value.trim()) continue;
      const [txType, currency] = key.split(':');
      if (
        (txType === 'income' || txType === 'expense') &&
        typeof currency === 'string' &&
        /^[A-Za-z]{3}$/.test(currency.trim())
      ) {
        clean[buildAccountPreferenceKey(txType, currency)] = value.trim();
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function isAccountEligibleForTransaction(
  account: Account,
  options: TransactionAccountEligibilityOptions,
): boolean {
  const targetCurrency = normalizeAccountCurrencyCode(options.currencyCode);
  if (!targetCurrency) return false;

  if (normalizeAccountCurrencyCode(account.currencyCode) !== targetCurrency) {
    return false;
  }

  const isAllowedHistoricalArchived =
    Boolean(options.allowArchivedAccountId) && account.id === options.allowArchivedAccountId;

  if (account.isArchived && !isAllowedHistoricalArchived) {
    return false;
  }

  if (options.type === 'income' && account.type === 'credit_card') {
    return false;
  }

  return true;
}

export function getEligibleAccountsForTransaction(
  accounts: readonly Account[],
  options: TransactionAccountEligibilityOptions,
): Account[] {
  return accounts
    .filter((acc) => isAccountEligibleForTransaction(acc, options))
    .sort((a, b) => {
      if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if ((a.type === 'credit_card') !== (b.type === 'credit_card')) {
        return a.type === 'credit_card' ? 1 : -1;
      }
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return a.name.localeCompare(b.name);
    });
}

export function resolvePreferredAccountForTransaction(params: {
  accounts: readonly Account[];
  type: TransactionType;
  currencyCode: string;
  currentAccountId?: string | null;
  lastUsedAccountByTypeCurrency?: Readonly<Record<string, string>>;
  allowArchivedAccountId?: string | null;
  preferLastUsedFirst?: boolean;
}): Account | null {
  const eligible = getEligibleAccountsForTransaction(params.accounts, {
    type: params.type,
    currencyCode: params.currencyCode,
    allowArchivedAccountId: params.allowArchivedAccountId,
  });

  if (eligible.length === 0) {
    return null;
  }

  if (!params.preferLastUsedFirst && params.currentAccountId) {
    const matchedCurrent = eligible.find((acc) => acc.id === params.currentAccountId);
    if (matchedCurrent) {
      return matchedCurrent;
    }
  }

  const prefKey = buildAccountPreferenceKey(params.type, params.currencyCode);
  const rememberedId = params.lastUsedAccountByTypeCurrency?.[prefKey];
  if (rememberedId) {
    const matchedRemembered = eligible.find(
      (acc) => acc.id === rememberedId && !acc.isArchived,
    );
    if (matchedRemembered) {
      return matchedRemembered;
    }
  }

  if (params.preferLastUsedFirst && params.currentAccountId) {
    const matchedCurrent = eligible.find((acc) => acc.id === params.currentAccountId);
    if (matchedCurrent) {
      return matchedCurrent;
    }
  }

  const eligibleDefault = eligible.find(
    (acc) => acc.isDefault && !acc.isArchived && acc.type !== 'credit_card',
  );
  if (eligibleDefault) {
    return eligibleDefault;
  }

  return null;
}

export function resolveTransactionAccountDisplay(
  accountId: string | null | undefined,
  accountOrMap: Account | null | undefined | ReadonlyMap<string, Account>,
): TransactionAccountDisplay {
  if (!accountId || !accountId.trim()) {
    return {
      name: 'Unavailable Account',
      displayName: 'Unavailable Account',
      typeLabel: null,
      detailLabel: 'Unavailable Account',
      isArchived: false,
      isMissing: true,
      account: null,
    };
  }

  let resolvedAccount: Account | null = null;
  if (accountOrMap instanceof Map) {
    resolvedAccount = accountOrMap.get(accountId) ?? null;
  } else if (accountOrMap && 'id' in accountOrMap && accountOrMap.id === accountId) {
    resolvedAccount = accountOrMap;
  }

  if (!resolvedAccount) {
    return {
      name: 'Deleted Account',
      displayName: 'Deleted Account',
      typeLabel: null,
      detailLabel: 'Deleted Account',
      isArchived: false,
      isMissing: true,
      account: null,
    };
  }

  const typeLabel = ACCOUNT_TYPE_LABELS[resolvedAccount.type];
  const displayName = resolvedAccount.isArchived
    ? `${resolvedAccount.name} (Archived)`
    : resolvedAccount.name;
  const detailLabel = resolvedAccount.isArchived
    ? `${resolvedAccount.name} · ${typeLabel} (Archived)`
    : `${resolvedAccount.name} · ${typeLabel}`;

  return {
    name: resolvedAccount.name,
    displayName,
    typeLabel,
    detailLabel,
    isArchived: resolvedAccount.isArchived,
    isMissing: false,
    account: resolvedAccount,
  };
}

export function isNonCreditAssetAccount(account: Account): boolean {
  return account.type !== 'credit_card';
}

export function getEligibleTransferSourceAccounts(
  accounts: readonly Account[],
  options?: {
    currencyCode?: string;
    excludeAccountId?: string | null;
    allowArchivedAccountId?: string | null;
  },
): Account[] {
  const targetCurrency = options?.currencyCode
    ? normalizeAccountCurrencyCode(options.currencyCode)
    : null;

  return accounts
    .filter((acc) => {
      if (!isNonCreditAssetAccount(acc)) return false;
      const isAllowedArchived =
        Boolean(options?.allowArchivedAccountId) && acc.id === options?.allowArchivedAccountId;
      if (acc.isArchived && !isAllowedArchived) return false;
      if (options?.excludeAccountId && acc.id === options.excludeAccountId) return false;
      if (targetCurrency && normalizeAccountCurrencyCode(acc.currencyCode) !== targetCurrency) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return a.name.localeCompare(b.name);
    });
}

export function getEligibleTransferDestinationAccounts(
  accounts: readonly Account[],
  options: {
    fromAccount: Account | null;
    allowArchivedAccountId?: string | null;
  },
): Account[] {
  if (!options.fromAccount) return [];
  const sourceCurrency = normalizeAccountCurrencyCode(options.fromAccount.currencyCode);
  return getEligibleTransferSourceAccounts(accounts, {
    currencyCode: sourceCurrency,
    excludeAccountId: options.fromAccount.id,
    allowArchivedAccountId: options.allowArchivedAccountId,
  });
}

export function getEligibleCreditCardsForRepayment(
  accounts: readonly Account[],
  options?: {
    currencyCode?: string;
    allowArchivedAccountId?: string | null;
  },
): Account[] {
  const targetCurrency = options?.currencyCode
    ? normalizeAccountCurrencyCode(options.currencyCode)
    : null;

  return accounts
    .filter((acc) => {
      if (acc.type !== 'credit_card') return false;
      const isAllowedArchived =
        Boolean(options?.allowArchivedAccountId) && acc.id === options?.allowArchivedAccountId;
      if (acc.isArchived && !isAllowedArchived) return false;
      if (targetCurrency && normalizeAccountCurrencyCode(acc.currencyCode) !== targetCurrency) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return a.name.localeCompare(b.name);
    });
}

export function isAccountEligibleForPotBacking(
  account: Account,
  currencyCode: string,
  options?: { allowArchivedAccountId?: string | null },
): boolean {
  const targetCurrency = normalizeAccountCurrencyCode(currencyCode);
  if (!targetCurrency) return false;
  if (account.type === 'credit_card') return false;
  if (normalizeAccountCurrencyCode(account.currencyCode) !== targetCurrency) return false;
  const isAllowedArchived =
    Boolean(options?.allowArchivedAccountId) &&
    account.id === options?.allowArchivedAccountId;
  if (account.isArchived && !isAllowedArchived) return false;
  return true;
}

export function getEligiblePotBackingAccounts(
  accounts: readonly Account[],
  currencyCode: string,
  options?: { allowArchivedAccountId?: string | null },
): Account[] {
  return accounts
    .filter((acc) => isAccountEligibleForPotBacking(acc, currencyCode, options))
    .sort((a, b) => {
      if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
      if (a.isSavingsAccount !== b.isSavingsAccount) return a.isSavingsAccount ? -1 : 1;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return a.name.localeCompare(b.name);
    });
}

export function getEligibleDestinationPotsForMove(
  pots: readonly SavingsPot[],
  sourcePot: SavingsPot | null,
): SavingsPot[] {
  if (!sourcePot) return [];
  const targetCurrency = normalizeAccountCurrencyCode(sourcePot.currencyCode);
  return pots
    .filter(
      (pot) =>
        !pot.isArchived &&
        pot.id !== sourcePot.id &&
        normalizeAccountCurrencyCode(pot.currencyCode) === targetCurrency,
    )
    .sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return a.name.localeCompare(b.name);
    });
}

export interface EligiblePotForExpenseItem {
  pot: SavingsPot;
  availableOnAccountMinor: number;
}

export function getEligiblePotsForExpense(params: {
  pots: readonly SavingsPot[];
  potOperations: readonly SavingsPotOperation[];
  account: Account | null;
  currencyCode: string;
  type: TransactionType;
  allowArchivedPotId?: string | null;
  excludeOperationId?: string | null;
}): EligiblePotForExpenseItem[] {
  const {
    pots,
    potOperations,
    account,
    currencyCode,
    type,
    allowArchivedPotId,
    excludeOperationId,
  } = params;

  if (type !== 'expense' || !account || account.type === 'credit_card') {
    return [];
  }

  const targetCurrency = normalizeAccountCurrencyCode(currencyCode);
  if (
    !targetCurrency ||
    normalizeAccountCurrencyCode(account.currencyCode) !== targetCurrency
  ) {
    return [];
  }

  const eligible: EligiblePotForExpenseItem[] = [];
  for (const pot of pots) {
    if (normalizeAccountCurrencyCode(pot.currencyCode) !== targetCurrency) {
      continue;
    }
    const isAllowedHistorical = Boolean(allowArchivedPotId) && pot.id === allowArchivedPotId;
    if (pot.isArchived && !isAllowedHistorical) {
      continue;
    }
    const availableOnAccountMinor = calculatePotBalanceOnAccountMinor(
      pot.id,
      account.id,
      potOperations,
      excludeOperationId,
      targetCurrency,
    );
    if (availableOnAccountMinor <= 0) {
      continue;
    }
    eligible.push({ pot, availableOnAccountMinor });
  }

  return eligible.sort((a, b) => {
    const aPreferred = a.pot.linkedAccountId === account.id;
    const bPreferred = b.pot.linkedAccountId === account.id;
    if (aPreferred !== bPreferred) return aPreferred ? -1 : 1;
    if (a.pot.isArchived !== b.pot.isArchived) return a.pot.isArchived ? 1 : -1;
    if (b.availableOnAccountMinor !== a.availableOnAccountMinor) {
      return b.availableOnAccountMinor - a.availableOnAccountMinor;
    }
    if (a.pot.sortOrder !== b.pot.sortOrder) return a.pot.sortOrder - b.pot.sortOrder;
    return a.pot.name.localeCompare(b.pot.name);
  });
}


