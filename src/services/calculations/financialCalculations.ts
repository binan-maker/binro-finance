import { DEFAULT_CURRENCY_CODE } from '@/constants/currencies';
import type {
  Account,
  AppSettings,
  Budget,
  BudgetPeriod,
  Category,
  PaymentMethodRecord,
  SavingsPot,
  SavingsPotOperation,
  Tag,
  Transaction,
  TransactionType,
  Transfer,
} from '@/types/models';
import type {
  AccountActivityItem,
  AccountActivityReport,
  AccountBalanceSummary,
  AccountPotReservationItem,
  AccountReservationSummary,
  ActiveBudgetsReport,
  BudgetHealthStatus,
  BudgetOverviewStats,
  BudgetProgress,
  CategoryBreakdownItem,
  ComparisonBucket,
  CurrencyAccountsSummary,
  CurrencyPotsSummary,
  CurrencySummary,
  DailyTotalItem,
  DashboardAccountItem,
  DashboardFinancialOverview,
  DashboardPeriod,
  FinancialSummary,
  LargestExpenseInsight,
  PeriodComparison,
  PeriodSummary,
  PotAccountBackingBreakdown,
  RecentActivityItem,
  ReportAnalytics,
  ReportGranularity,
  ReportPeriodComparison,
  ReportPeriodPreset,
  SavingsPotPeriodItem,
  SavingsPotSummary,
  SavingsReport,
  SpendingTrendPoint,
  SpendingTrendSeries,
  TransactionFilterState,
  TrendPoint,
} from '@/types/reports';
import {
  addDaysToISODate,
  diffDaysISODate,
  enumerateDatesInRange,
  getBiweeklyPeriodForDate,
  getDaysInMonth,
  getMonthLabel,
  getMonthRange,
  getTodayISODate,
  getWeekRange,
  getYearRange,
  isValidISODate,
  normalizeDateRange,
  parseISODateParts,
  resolveDatePresetRange,
  toISODate,
} from '@/utils/date';

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export function calculateNetMovementMinor(
  totalIncomeMinor: number,
  totalExpensesMinor: number,
): number {
  return totalIncomeMinor - totalExpensesMinor;
}

export function calculateCurrentBalanceMinor(
  openingBalanceMinor: number,
  totalIncomeMinor: number,
  totalExpensesMinor: number,
): number {
  return openingBalanceMinor + totalIncomeMinor - totalExpensesMinor;
}

/**
 * Groups financial totals strictly per currency. Distinct currencies are never summed together.
 */
export function summarizeByCurrency(
  transactions: readonly Transaction[],
  settings: Pick<
    AppSettings,
    'currencyCode' | 'openingBalanceMinor' | 'openingBalanceCurrencyCode'
  >,
): CurrencySummary[] {
  const groups = new Map<string, { incomeMinor: number; expensesMinor: number }>();

  const openingCurrency = settings.openingBalanceCurrencyCode || settings.currencyCode;
  if (openingCurrency) {
    groups.set(openingCurrency, { incomeMinor: 0, expensesMinor: 0 });
  }

  for (const tx of transactions) {
    const code = tx.currencyCode || settings.currencyCode || DEFAULT_CURRENCY_CODE;
    const entry = groups.get(code) ?? { incomeMinor: 0, expensesMinor: 0 };
    if (tx.type === 'income') {
      entry.incomeMinor += tx.amountMinor;
    } else {
      entry.expensesMinor += tx.amountMinor;
    }
    groups.set(code, entry);
  }

  return Array.from(groups.entries())
    .map(([currencyCode, entry]) => {
      const openingBalanceMinor =
        currencyCode === openingCurrency ? settings.openingBalanceMinor : 0;
      const netMovementMinor = calculateNetMovementMinor(
        entry.incomeMinor,
        entry.expensesMinor,
      );
      const currentBalanceMinor = calculateCurrentBalanceMinor(
        openingBalanceMinor,
        entry.incomeMinor,
        entry.expensesMinor,
      );
      return {
        currencyCode,
        openingBalanceMinor,
        totalIncomeMinor: entry.incomeMinor,
        totalExpensesMinor: entry.expensesMinor,
        netMovementMinor,
        currentBalanceMinor,
      };
    })
    .sort((a, b) => {
      if (a.currencyCode === settings.currencyCode) return -1;
      if (b.currencyCode === settings.currencyCode) return 1;
      return a.currencyCode.localeCompare(b.currencyCode);
    });
}

export function summarizeTransactions(
  transactions: readonly Transaction[],
  openingBalanceMinor: number,
  currencyCode: string = DEFAULT_CURRENCY_CODE,
  openingBalanceCurrencyCode: string = currencyCode,
): FinancialSummary {
  const normalizedCode = currencyCode.trim().toUpperCase();
  const scoped = transactions.filter(
    (tx) => (tx.currencyCode || normalizedCode).toUpperCase() === normalizedCode,
  );

  let totalIncomeMinor = 0;
  let totalExpensesMinor = 0;

  for (const tx of scoped) {
    if (tx.type === 'income') {
      totalIncomeMinor += tx.amountMinor;
    } else {
      totalExpensesMinor += tx.amountMinor;
    }
  }

  const effectiveOpening =
    normalizedCode === openingBalanceCurrencyCode.trim().toUpperCase()
      ? openingBalanceMinor
      : 0;

  const netMovementMinor = calculateNetMovementMinor(
    totalIncomeMinor,
    totalExpensesMinor,
  );
  const currentBalanceMinor = calculateCurrentBalanceMinor(
    effectiveOpening,
    totalIncomeMinor,
    totalExpensesMinor,
  );

  return {
    currencyCode: normalizedCode,
    openingBalanceMinor: effectiveOpening,
    totalIncomeMinor,
    totalExpensesMinor,
    netMovementMinor,
    currentBalanceMinor,
  };
}

export function calculateAccountBalanceSummary(
  account: Account,
  transactions: readonly Transaction[],
  transfers: readonly Transfer[] = [],
): AccountBalanceSummary {
  const normalizedCurrency = account.currencyCode.trim().toUpperCase();
  let totalIncomeMinor = 0;
  let totalExpensesMinor = 0;
  let outgoingTransfersMinor = 0;
  let incomingTransfersMinor = 0;
  let transactionCount = 0;

  for (const tx of transactions) {
    if (tx.accountId !== account.id) continue;
    if ((tx.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency) {
      continue;
    }
    transactionCount += 1;
    if (tx.type === 'income') {
      totalIncomeMinor += tx.amountMinor;
    } else {
      totalExpensesMinor += tx.amountMinor;
    }
  }

  for (const tr of transfers) {
    if ((tr.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency) {
      continue;
    }
    if (tr.fromAccountId === account.id) {
      outgoingTransfersMinor += tr.amountMinor;
    }
    if (tr.toAccountId === account.id) {
      incomingTransfersMinor += tr.amountMinor;
    }
  }

  const netMovementMinor = calculateNetMovementMinor(totalIncomeMinor, totalExpensesMinor);

  if (account.type === 'credit_card') {
    const rawDebtMinor =
      account.openingDebtMinor +
      totalExpensesMinor -
      totalIncomeMinor -
      incomingTransfersMinor +
      outgoingTransfersMinor;
    const debtMinor = Math.max(0, rawDebtMinor);
    const creditSurplusMinor = Math.max(0, -rawDebtMinor);
    return {
      account,
      currencyCode: normalizedCurrency,
      openingBalanceMinor: 0,
      openingDebtMinor: account.openingDebtMinor,
      creditLimitMinor: account.creditLimitMinor ?? null,
      totalIncomeMinor,
      totalExpensesMinor,
      outgoingTransfersMinor,
      incomingTransfersMinor,
      netMovementMinor,
      transactionCount,
      assetBalanceMinor: 0,
      debtMinor,
      creditSurplusMinor,
      rawDebtMinor,
      signedNetMinor: -rawDebtMinor,
    };
  }

  const assetBalanceMinor =
    account.openingBalanceMinor +
    totalIncomeMinor -
    totalExpensesMinor +
    incomingTransfersMinor -
    outgoingTransfersMinor;

  return {
    account,
    currencyCode: normalizedCurrency,
    openingBalanceMinor: account.openingBalanceMinor,
    openingDebtMinor: 0,
    creditLimitMinor: null,
    totalIncomeMinor,
    totalExpensesMinor,
    outgoingTransfersMinor,
    incomingTransfersMinor,
    netMovementMinor,
    transactionCount,
    assetBalanceMinor,
    debtMinor: 0,
    creditSurplusMinor: 0,
    rawDebtMinor: 0,
    signedNetMinor: assetBalanceMinor,
  };
}

export function calculateAccountAvailableBalanceMinor(
  account: Account,
  transactions: readonly Transaction[],
  transfers: readonly Transfer[] = [],
  excludeTransferId?: string | null,
): number {
  const scopedTransfers = excludeTransferId
    ? transfers.filter((tr) => tr.id !== excludeTransferId)
    : transfers;
  const summary = calculateAccountBalanceSummary(account, transactions, scopedTransfers);
  return summary.assetBalanceMinor;
}

export function calculateCreditCardDebtMinor(
  account: Account,
  transactions: readonly Transaction[],
  transfers: readonly Transfer[] = [],
  excludeTransferId?: string | null,
): number {
  const scopedTransfers = excludeTransferId
    ? transfers.filter((tr) => tr.id !== excludeTransferId)
    : transfers;
  const summary = calculateAccountBalanceSummary(account, transactions, scopedTransfers);
  return summary.debtMinor;
}

export function summarizeCurrencyAccounts(
  accounts: readonly Account[],
  transactions: readonly Transaction[],
  currencyCode: string,
  transfers: readonly Transfer[] = [],
): CurrencyAccountsSummary {
  const normalizedCurrency = currencyCode.trim().toUpperCase() || DEFAULT_CURRENCY_CODE;
  const scopedAccounts = accounts.filter(
    (a) => a.currencyCode.trim().toUpperCase() === normalizedCurrency,
  );

  const accountSummaries = scopedAccounts.map((acc) =>
    calculateAccountBalanceSummary(acc, transactions, transfers),
  );

  let totalAssetsMinor = 0;
  let totalDebtMinor = 0;
  let totalCreditSurplusMinor = 0;
  let netPositionMinor = 0;
  let activeAccountCount = 0;
  let archivedAccountCount = 0;
  let creditCardCount = 0;

  for (const summary of accountSummaries) {
    if (summary.account.isArchived) {
      archivedAccountCount += 1;
    } else {
      activeAccountCount += 1;
    }
    if (summary.account.type === 'credit_card') {
      creditCardCount += 1;
    }

    if (!summary.account.includeInNetWorth) {
      continue;
    }

    if (summary.account.type === 'credit_card') {
      totalDebtMinor += summary.debtMinor;
      if (summary.creditSurplusMinor > 0) {
        totalCreditSurplusMinor += summary.creditSurplusMinor;
        totalAssetsMinor += summary.creditSurplusMinor;
      }
      netPositionMinor += summary.signedNetMinor;
    } else {
      totalAssetsMinor += summary.assetBalanceMinor;
      netPositionMinor += summary.assetBalanceMinor;
    }
  }

  return {
    currencyCode: normalizedCurrency,
    accounts: accountSummaries,
    totalAssetsMinor,
    totalDebtMinor,
    totalCreditSurplusMinor,
    netPositionMinor,
    activeAccountCount,
    archivedAccountCount,
    creditCardCount,
  };
}

export function summarizeAccountsByCurrency(
  accounts: readonly Account[],
  transactions: readonly Transaction[],
  preferredCurrency: string = DEFAULT_CURRENCY_CODE,
  transfers: readonly Transfer[] = [],
): CurrencyAccountsSummary[] {
  const normalizedPreferred = preferredCurrency.trim().toUpperCase();
  const currencySet = new Set<string>();
  for (const acc of accounts) {
    if (acc.currencyCode) {
      currencySet.add(acc.currencyCode.trim().toUpperCase());
    }
  }
  if (currencySet.size === 0 && normalizedPreferred) {
    currencySet.add(normalizedPreferred);
  }

  return Array.from(currencySet)
    .sort((a, b) => {
      if (a === normalizedPreferred) return -1;
      if (b === normalizedPreferred) return 1;
      return a.localeCompare(b);
    })
    .map((code) => summarizeCurrencyAccounts(accounts, transactions, code, transfers));
}

export interface DistinctCurrenciesExtraSources {
  transfers?: readonly Transfer[];
  pots?: readonly SavingsPot[];
  budgets?: readonly Budget[];
}

export function getDistinctTransactionCurrencies(
  transactions: readonly Transaction[],
  preferredCurrency: string,
  openingCurrency?: string,
  accounts?: readonly Account[],
  extraSources?: DistinctCurrenciesExtraSources,
): string[] {
  const normalizedPreferred = preferredCurrency.trim().toUpperCase();
  const set = new Set<string>();
  if (normalizedPreferred) {
    set.add(normalizedPreferred);
  }
  if (openingCurrency) {
    const normalizedOpening = openingCurrency.trim().toUpperCase();
    if (normalizedOpening) set.add(normalizedOpening);
  }
  if (accounts) {
    for (const acc of accounts) {
      if (!acc.isArchived && acc.currencyCode) {
        set.add(acc.currencyCode.trim().toUpperCase());
      }
    }
  }
  for (const tx of transactions) {
    if (tx.currencyCode) {
      set.add(tx.currencyCode.trim().toUpperCase());
    }
  }
  if (extraSources?.transfers) {
    for (const tr of extraSources.transfers) {
      if (tr.currencyCode) {
        set.add(tr.currencyCode.trim().toUpperCase());
      }
    }
  }
  if (extraSources?.pots) {
    for (const pot of extraSources.pots) {
      if (!pot.isArchived && pot.currencyCode) {
        set.add(pot.currencyCode.trim().toUpperCase());
      }
    }
  }
  if (extraSources?.budgets) {
    for (const budget of extraSources.budgets) {
      if (budget.currencyCode) {
        set.add(budget.currencyCode.trim().toUpperCase());
      }
    }
  }
  return Array.from(set).sort((a, b) => {
    if (a === normalizedPreferred) return -1;
    if (b === normalizedPreferred) return 1;
    return a.localeCompare(b);
  });
}

/**
 * Dynamically derives selectable years from actual stored transaction dates and the current calendar year.
 * Never returns a hardcoded static year window.
 */
export function getAvailableTransactionYears(
  transactions: readonly Transaction[],
  currentYear: number = new Date().getFullYear(),
): number[] {
  const yearSet = new Set<number>([currentYear]);
  for (const tx of transactions) {
    if (isValidISODate(tx.transactionDate)) {
      const { year } = parseISODateParts(tx.transactionDate);
      yearSet.add(year);
    }
  }
  return Array.from(yearSet).sort((a, b) => b - a);
}

export function filterAndSortTransactions(params: {
  transactions: readonly Transaction[];
  categories: readonly Category[];
  paymentMethods?: readonly PaymentMethodRecord[];
  tags?: readonly Tag[];
  typeFilter?: 'all' | TransactionType;
  searchQuery?: string;
  filters: TransactionFilterState;
  referenceToday?: string;
}): Transaction[] {
  const {
    transactions,
    categories,
    paymentMethods = [],
    tags = [],
    typeFilter = 'all',
    searchQuery = '',
    filters,
    referenceToday,
  } = params;

  const categoryMap = new Map(categories.map((c) => [c.id, c]));
  const tagMap = new Map(tags.map((t) => [t.id, t]));
  const pmById = new Map(paymentMethods.map((pm) => [pm.id, pm]));

  // Include subcategories when a parent category is selected
  const selectedCategorySet = new Set(filters.categoryIds);
  if (selectedCategorySet.size > 0) {
    for (const cat of categories) {
      if (cat.parentId && selectedCategorySet.has(cat.parentId)) {
        selectedCategorySet.add(cat.id);
      }
    }
  }

  const selectedPmNames = new Set(
    filters.paymentMethodIds
      .map((id) => pmById.get(id)?.name.trim().toLowerCase() ?? id.trim().toLowerCase())
      .filter(Boolean),
  );
  const selectedPmIds = new Set(filters.paymentMethodIds);
  const selectedTagIds = new Set(filters.tagIds);
  const selectedYearsSet = new Set(filters.selectedYears);

  const dateRange = resolveDatePresetRange({
    preset: filters.datePreset,
    referenceToday,
    customStartDate: filters.customStartDate,
    customEndDate: filters.customEndDate,
  });

  const term = searchQuery.trim().toLowerCase();

  const filtered = transactions.filter((tx) => {
    if (typeFilter !== 'all' && tx.type !== typeFilter) {
      return false;
    }

    if (
      filters.currencyCode !== 'all' &&
      tx.currencyCode.toUpperCase() !== filters.currencyCode.toUpperCase()
    ) {
      return false;
    }

    if (dateRange.startDate && tx.transactionDate < dateRange.startDate) {
      return false;
    }
    if (dateRange.endDate && tx.transactionDate > dateRange.endDate) {
      return false;
    }

    if (selectedYearsSet.size > 0 && isValidISODate(tx.transactionDate)) {
      const { year } = parseISODateParts(tx.transactionDate);
      if (!selectedYearsSet.has(year)) {
        return false;
      }
    }

    if (selectedCategorySet.size > 0) {
      if (!tx.categoryId || !selectedCategorySet.has(tx.categoryId)) {
        return false;
      }
    }

    if (selectedPmIds.size > 0) {
      const matchesId = Boolean(tx.paymentMethodId && selectedPmIds.has(tx.paymentMethodId));
      const matchesName = selectedPmNames.has(tx.paymentMethod.trim().toLowerCase());
      if (!matchesId && !matchesName) {
        return false;
      }
    }

    if (selectedTagIds.size > 0) {
      const txTags = tx.tagIds ?? [];
      if (!txTags.some((tid) => selectedTagIds.has(tid))) {
        return false;
      }
    }

    if (term) {
      const catName =
        (tx.categoryId ? categoryMap.get(tx.categoryId)?.name : null) ??
        tx.categoryNameSnapshot;
      const tagNames = (tx.tagIds ?? [])
        .map((id) => tagMap.get(id)?.name ?? '')
        .join(' ');
      const haystack =
        `${tx.title} ${tx.note ?? ''} ${catName} ${tx.paymentMethod} ${tx.currencyCode} ${tagNames}`.toLowerCase();
      if (!haystack.includes(term)) {
        return false;
      }
    }

    return true;
  });

  return [...filtered].sort((a, b) => {
    switch (filters.sortBy) {
      case 'oldest': {
        const dateCmp = a.transactionDate.localeCompare(b.transactionDate);
        if (dateCmp !== 0) return dateCmp;
        return a.createdAt.localeCompare(b.createdAt);
      }
      case 'highest_amount': {
        const amtCmp = b.amountMinor - a.amountMinor;
        if (amtCmp !== 0) return amtCmp;
        return b.transactionDate.localeCompare(a.transactionDate);
      }
      case 'lowest_amount': {
        const amtCmp = a.amountMinor - b.amountMinor;
        if (amtCmp !== 0) return amtCmp;
        return b.transactionDate.localeCompare(a.transactionDate);
      }
      case 'newest':
      default: {
        const dateCmp = b.transactionDate.localeCompare(a.transactionDate);
        if (dateCmp !== 0) return dateCmp;
        return b.createdAt.localeCompare(a.createdAt);
      }
    }
  });
}

export function filterAndSortTransfers(params: {
  transfers: readonly Transfer[];
  accounts: readonly Account[];
  searchQuery?: string;
  filters: TransactionFilterState;
  referenceToday?: string;
}): Transfer[] {
  const {
    transfers,
    accounts,
    searchQuery = '',
    filters,
    referenceToday = getTodayISODate(),
  } = params;

  if (
    filters.categoryIds.length > 0 ||
    filters.paymentMethodIds.length > 0 ||
    filters.tagIds.length > 0
  ) {
    return [];
  }

  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  const selectedYearsSet = new Set(filters.selectedYears);
  const dateRange = resolveDatePresetRange({
    preset: filters.datePreset,
    referenceToday,
    customStartDate: filters.customStartDate,
    customEndDate: filters.customEndDate,
  });
  const term = searchQuery.trim().toLowerCase();

  const filtered = transfers.filter((tr) => {
    if (
      filters.currencyCode !== 'all' &&
      tr.currencyCode.toUpperCase() !== filters.currencyCode.toUpperCase()
    ) {
      return false;
    }
    if (dateRange.startDate && tr.transferDate < dateRange.startDate) {
      return false;
    }
    if (dateRange.endDate && tr.transferDate > dateRange.endDate) {
      return false;
    }
    if (selectedYearsSet.size > 0 && isValidISODate(tr.transferDate)) {
      const { year } = parseISODateParts(tr.transferDate);
      if (!selectedYearsSet.has(year)) {
        return false;
      }
    }
    if (term) {
      const fromName = accountMap.get(tr.fromAccountId)?.name ?? '';
      const toName = accountMap.get(tr.toAccountId)?.name ?? '';
      const kindLabel =
        tr.kind === 'credit_card_repayment'
          ? 'credit card repayment card payment'
          : 'transfer internal';
      const haystack =
        `${kindLabel} ${fromName} ${toName} ${tr.note ?? ''} ${tr.currencyCode}`.toLowerCase();
      if (!haystack.includes(term)) {
        return false;
      }
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    switch (filters.sortBy) {
      case 'oldest': {
        const dateCmp = a.transferDate.localeCompare(b.transferDate);
        if (dateCmp !== 0) return dateCmp;
        return a.createdAt.localeCompare(b.createdAt);
      }
      case 'highest_amount': {
        const amtCmp = b.amountMinor - a.amountMinor;
        if (amtCmp !== 0) return amtCmp;
        return b.transferDate.localeCompare(a.transferDate);
      }
      case 'lowest_amount': {
        const amtCmp = a.amountMinor - b.amountMinor;
        if (amtCmp !== 0) return amtCmp;
        return b.transferDate.localeCompare(a.transferDate);
      }
      case 'newest':
      default: {
        const dateCmp = b.transferDate.localeCompare(a.transferDate);
        if (dateCmp !== 0) return dateCmp;
        return b.createdAt.localeCompare(a.createdAt);
      }
    }
  });
}

export function calculatePeriodSummary(params: {
  transactions: readonly Transaction[];
  categories: readonly Category[];
  currencyCode?: string;
  startDate: string;
  endDate: string;
}): PeriodSummary {
  const { transactions, categories } = params;
  const normalized = normalizeDateRange(params.startDate, params.endDate);
  const { startDate, endDate } = normalized;

  const currencyCode = (
    params.currencyCode ??
    transactions[0]?.currencyCode ??
    DEFAULT_CURRENCY_CODE
  )
    .trim()
    .toUpperCase();
  const categoryMap = new Map(categories.map((c) => [c.id, c]));

  const filtered = transactions.filter(
    (tx) =>
      (tx.currencyCode || currencyCode).toUpperCase() === currencyCode &&
      tx.transactionDate >= startDate &&
      tx.transactionDate <= endDate,
  );

  let totalIncomeMinor = 0;
  let totalExpensesMinor = 0;

  const dailyMap = new Map<
    string,
    { incomeMinor: number; expenseMinor: number; transactionCount: number }
  >();
  const categoryExpenseMap = new Map<
    string,
    {
      categoryId: string | null;
      categoryName: string;
      color: string;
      icon: string;
      totalMinor: number;
      transactionCount: number;
    }
  >();

  for (const tx of filtered) {
    const dayEntry = dailyMap.get(tx.transactionDate) ?? {
      incomeMinor: 0,
      expenseMinor: 0,
      transactionCount: 0,
    };
    dayEntry.transactionCount += 1;

    if (tx.type === 'income') {
      totalIncomeMinor += tx.amountMinor;
      dayEntry.incomeMinor += tx.amountMinor;
    } else {
      totalExpensesMinor += tx.amountMinor;
      dayEntry.expenseMinor += tx.amountMinor;

      const cat = tx.categoryId ? categoryMap.get(tx.categoryId) : undefined;
      const key = tx.categoryId ?? `snapshot:${tx.categoryNameSnapshot}`;
      const existingCat = categoryExpenseMap.get(key) ?? {
        categoryId: tx.categoryId,
        categoryName: cat?.name ?? tx.categoryNameSnapshot ?? 'Other',
        color: cat?.color ?? '#059669',
        icon: cat?.icon ?? 'tag',
        totalMinor: 0,
        transactionCount: 0,
      };
      existingCat.totalMinor += tx.amountMinor;
      existingCat.transactionCount += 1;
      categoryExpenseMap.set(key, existingCat);
    }

    dailyMap.set(tx.transactionDate, dayEntry);
  }

  const dates = enumerateDatesInRange(startDate, endDate);
  const dailyTotals: DailyTotalItem[] = dates.map((date) => {
    const entry = dailyMap.get(date);
    const incomeMinor = entry?.incomeMinor ?? 0;
    const expenseMinor = entry?.expenseMinor ?? 0;
    return {
      date,
      incomeMinor,
      expenseMinor,
      netMinor: incomeMinor - expenseMinor,
      transactionCount: entry?.transactionCount ?? 0,
    };
  });

  const dayCount = Math.max(dates.length, 1);
  const averageDailyExpenseMinor = Math.round(totalExpensesMinor / dayCount);

  let highestSpendingDay: { date: string; amountMinor: number } | null = null;
  for (const day of dailyTotals) {
    if (
      day.expenseMinor > 0 &&
      (!highestSpendingDay || day.expenseMinor > highestSpendingDay.amountMinor)
    ) {
      highestSpendingDay = { date: day.date, amountMinor: day.expenseMinor };
    }
  }

  const categoryBreakdown: CategoryBreakdownItem[] = Array.from(categoryExpenseMap.values())
    .sort((a, b) => b.totalMinor - a.totalMinor)
    .map((item) => ({
      ...item,
      percentage:
        totalExpensesMinor > 0
          ? Math.round((item.totalMinor / totalExpensesMinor) * 1000) / 10
          : 0,
    }));

  return {
    currencyCode,
    startDate,
    endDate,
    totalIncomeMinor,
    totalExpensesMinor,
    netMovementMinor: calculateNetMovementMinor(totalIncomeMinor, totalExpensesMinor),
    transactionCount: filtered.length,
    averageDailyExpenseMinor,
    highestSpendingDay,
    highestSpendingCategory: categoryBreakdown[0] ?? null,
    categoryBreakdown,
    dailyTotals,
  };
}

function formatShortDayMonth(isoDate: string): string {
  const { month, day } = parseISODateParts(isoDate);
  return `${day} ${SHORT_MONTHS[month - 1]}`;
}

function enumerateMonthsInRange(startDate: string, endDate: string): { year: number; month: number; key: string; label: string }[] {
  const start = parseISODateParts(startDate);
  const end = parseISODateParts(endDate);
  const months: { year: number; month: number; key: string; label: string }[] = [];

  let y = start.year;
  let m = start.month;
  let guard = 0;
  while ((y < end.year || (y === end.year && m <= end.month)) && guard < 240) {
    const key = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
    months.push({
      year: y,
      month: m,
      key,
      label: start.year === end.year ? SHORT_MONTHS[m - 1] : `${SHORT_MONTHS[m - 1]} ${String(y).slice(2)}`,
    });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    guard += 1;
  }
  return months;
}

export function buildReportAnalytics(params: {
  transactions: readonly Transaction[];
  categories: readonly Category[];
  currencyCode: string;
  startDate: string;
  endDate: string;
  categoryId?: string | null;
  granularity: ReportGranularity;
}): ReportAnalytics {
  const { transactions, categories, currencyCode, categoryId, granularity } = params;
  const normalized = normalizeDateRange(params.startDate, params.endDate);
  const { startDate, endDate } = normalized;
  const normalizedCurrency = currencyCode.trim().toUpperCase();
  const categoryMap = new Map(categories.map((c) => [c.id, c]));

  const allowedCategoryIds = new Set<string>();
  if (categoryId) {
    allowedCategoryIds.add(categoryId);
    for (const c of categories) {
      if (c.parentId === categoryId) {
        allowedCategoryIds.add(c.id);
      }
    }
  }

  const scoped = transactions.filter((tx) => {
    if ((tx.currencyCode || normalizedCurrency).toUpperCase() !== normalizedCurrency) {
      return false;
    }
    if (tx.transactionDate < startDate || tx.transactionDate > endDate) {
      return false;
    }
    if (allowedCategoryIds.size > 0) {
      if (!tx.categoryId || !allowedCategoryIds.has(tx.categoryId)) {
        return false;
      }
    }
    return true;
  });

  let totalIncomeMinor = 0;
  let totalExpensesMinor = 0;
  let incomeTransactionCount = 0;
  let expenseTransactionCount = 0;
  let largestExpenseTransaction: LargestExpenseInsight | null = null;

  const dailyIncomeMap = new Map<string, number>();
  const dailyExpenseMap = new Map<string, number>();
  const categoryExpenseMap = new Map<
    string,
    {
      categoryId: string | null;
      categoryName: string;
      color: string;
      icon: string;
      totalMinor: number;
      transactionCount: number;
    }
  >();

  for (const tx of scoped) {
    if (tx.type === 'income') {
      totalIncomeMinor += tx.amountMinor;
      incomeTransactionCount += 1;
      dailyIncomeMap.set(
        tx.transactionDate,
        (dailyIncomeMap.get(tx.transactionDate) ?? 0) + tx.amountMinor,
      );
    } else {
      totalExpensesMinor += tx.amountMinor;
      expenseTransactionCount += 1;
      dailyExpenseMap.set(
        tx.transactionDate,
        (dailyExpenseMap.get(tx.transactionDate) ?? 0) + tx.amountMinor,
      );

      const cat = tx.categoryId ? categoryMap.get(tx.categoryId) : undefined;
      const catName = cat?.name ?? tx.categoryNameSnapshot ?? 'Other';

      if (
        !largestExpenseTransaction ||
        tx.amountMinor > largestExpenseTransaction.amountMinor
      ) {
        largestExpenseTransaction = {
          id: tx.id,
          title: tx.title,
          amountMinor: tx.amountMinor,
          transactionDate: tx.transactionDate,
          categoryName: catName,
        };
      }

      const key = tx.categoryId ?? `snapshot:${tx.categoryNameSnapshot}`;
      const existingCat = categoryExpenseMap.get(key) ?? {
        categoryId: tx.categoryId,
        categoryName: catName,
        color: cat?.color ?? '#059669',
        icon: cat?.icon ?? 'tag',
        totalMinor: 0,
        transactionCount: 0,
      };
      existingCat.totalMinor += tx.amountMinor;
      existingCat.transactionCount += 1;
      categoryExpenseMap.set(key, existingCat);
    }
  }

  const allDates = enumerateDatesInRange(startDate, endDate);
  const dayCount = Math.max(allDates.length, 1);
  const averageDailyExpenseMinor = Math.round(totalExpensesMinor / dayCount);

  let highestSpendingDay: { date: string; amountMinor: number } | null = null;
  for (const [date, amountMinor] of dailyExpenseMap.entries()) {
    if (
      amountMinor > 0 &&
      (!highestSpendingDay || amountMinor > highestSpendingDay.amountMinor)
    ) {
      highestSpendingDay = { date, amountMinor };
    }
  }

  const categoryBreakdown: CategoryBreakdownItem[] = Array.from(categoryExpenseMap.values())
    .sort((a, b) => b.totalMinor - a.totalMinor)
    .map((item) => ({
      ...item,
      percentage:
        totalExpensesMinor > 0
          ? Math.round((item.totalMinor / totalExpensesMinor) * 1000) / 10
          : 0,
    }));

  // 1. Income vs Expense comparison buckets driven directly by `granularity`
  let comparisonBuckets: ComparisonBucket[] = [];

  if (granularity === 'daily') {
    if (allDates.length <= 62) {
      comparisonBuckets = allDates.map((d) => ({
        key: d,
        label: formatShortDayMonth(d),
        incomeMinor: dailyIncomeMap.get(d) ?? 0,
        expenseMinor: dailyExpenseMap.get(d) ?? 0,
      }));
    } else {
      const bucketSize = Math.ceil(allDates.length / 45);
      for (let i = 0; i < allDates.length; i += bucketSize) {
        const slice = allDates.slice(i, i + bucketSize);
        let inc = 0;
        let exp = 0;
        for (const d of slice) {
          inc += dailyIncomeMap.get(d) ?? 0;
          exp += dailyExpenseMap.get(d) ?? 0;
        }
        comparisonBuckets.push({
          key: slice[0],
          label: formatShortDayMonth(slice[0]),
          incomeMinor: inc,
          expenseMinor: exp,
        });
      }
    }
  } else if (granularity === 'weekly') {
    const weekMap = new Map<string, ComparisonBucket>();
    for (const d of allDates) {
      const { startDate: weekStart } = getWeekRange(d);
      const existing = weekMap.get(weekStart) ?? {
        key: weekStart,
        label: formatShortDayMonth(weekStart),
        incomeMinor: 0,
        expenseMinor: 0,
      };
      existing.incomeMinor += dailyIncomeMap.get(d) ?? 0;
      existing.expenseMinor += dailyExpenseMap.get(d) ?? 0;
      weekMap.set(weekStart, existing);
    }
    comparisonBuckets = Array.from(weekMap.values());
  } else {
    const months = enumerateMonthsInRange(startDate, endDate);
    const monthTotals = new Map<string, { inc: number; exp: number }>();
    for (const [d, inc] of dailyIncomeMap.entries()) {
      const key = d.slice(0, 7);
      const cur = monthTotals.get(key) ?? { inc: 0, exp: 0 };
      cur.inc += inc;
      monthTotals.set(key, cur);
    }
    for (const [d, exp] of dailyExpenseMap.entries()) {
      const key = d.slice(0, 7);
      const cur = monthTotals.get(key) ?? { inc: 0, exp: 0 };
      cur.exp += exp;
      monthTotals.set(key, cur);
    }
    comparisonBuckets = months.map((m) => {
      const entry = monthTotals.get(m.key);
      return {
        key: m.key,
        label: m.label,
        incomeMinor: entry?.inc ?? 0,
        expenseMinor: entry?.exp ?? 0,
      };
    });
  }

  // 2. Dynamic Spending Trend aggregation (single day = hourly, 7d = daily, 30d/month = daily/weekly, year/long = monthly/yearly)
  let spendingTrend: SpendingTrendSeries;

  if (allDates.length === 1) {
    const hourSums = Array.from({ length: 24 }, () => 0);
    for (const tx of scoped) {
      if (tx.type !== 'expense') continue;
      const parsed = new Date(tx.createdAt);
      const hour = Number.isNaN(parsed.getTime()) ? 12 : parsed.getHours();
      hourSums[hour] += tx.amountMinor;
    }

    const points: SpendingTrendPoint[] = hourSums.map((amt, hour) => {
      const hour12 = hour % 12 === 0 ? 12 : hour % 12;
      const suffix = hour >= 12 ? 'p' : 'a';
      const detail = `${String(hour).padStart(2, '0')}:00`;
      return {
        key: `h-${hour}`,
        label: `${hour12}${suffix}`,
        detailLabel: detail,
        amountMinor: amt,
      };
    });

    spendingTrend = {
      mode: 'hourly',
      subtitle: 'Hourly spending trend',
      points,
    };
  } else if (allDates.length <= 10 || (allDates.length <= 62 && granularity === 'daily')) {
    const points: SpendingTrendPoint[] = allDates.map((d) => ({
      key: d,
      label: formatShortDayMonth(d),
      detailLabel: d,
      amountMinor: dailyExpenseMap.get(d) ?? 0,
    }));

    spendingTrend = {
      mode: 'daily',
      subtitle: 'Daily spending trend',
      points,
    };
  } else if (allDates.length <= 62 || (allDates.length <= 400 && granularity === 'weekly')) {
    const weekMap = new Map<string, SpendingTrendPoint>();
    for (const d of allDates) {
      const { startDate: weekStart, endDate: weekEnd } = getWeekRange(d);
      const existing = weekMap.get(weekStart) ?? {
        key: weekStart,
        label: formatShortDayMonth(weekStart),
        detailLabel: `${formatShortDayMonth(weekStart)} – ${formatShortDayMonth(weekEnd)}`,
        amountMinor: 0,
      };
      existing.amountMinor += dailyExpenseMap.get(d) ?? 0;
      weekMap.set(weekStart, existing);
    }

    spendingTrend = {
      mode: 'weekly',
      subtitle: 'Weekly spending trend',
      points: Array.from(weekMap.values()),
    };
  } else if (allDates.length <= 548) {
    const months = enumerateMonthsInRange(startDate, endDate);
    const monthTotals = new Map<string, number>();
    for (const [d, exp] of dailyExpenseMap.entries()) {
      const key = d.slice(0, 7);
      monthTotals.set(key, (monthTotals.get(key) ?? 0) + exp);
    }

    spendingTrend = {
      mode: 'monthly',
      subtitle: 'Monthly spending trend',
      points: months.map((m) => ({
        key: m.key,
        label: m.label,
        detailLabel: getMonthLabel(m.year, m.month),
        amountMinor: monthTotals.get(m.key) ?? 0,
      })),
    };
  } else {
    const startYear = parseISODateParts(startDate).year;
    const endYear = parseISODateParts(endDate).year;
    if (endYear - startYear >= 2) {
      const yearTotals = new Map<number, number>();
      for (const [d, exp] of dailyExpenseMap.entries()) {
        const y = parseISODateParts(d).year;
        yearTotals.set(y, (yearTotals.get(y) ?? 0) + exp);
      }
      const points: SpendingTrendPoint[] = [];
      for (let y = startYear; y <= endYear; y += 1) {
        points.push({
          key: String(y),
          label: String(y),
          detailLabel: `Year ${y}`,
          amountMinor: yearTotals.get(y) ?? 0,
        });
      }
      spendingTrend = {
        mode: 'yearly',
        subtitle: 'Yearly spending trend',
        points,
      };
    } else {
      const months = enumerateMonthsInRange(startDate, endDate);
      const monthTotals = new Map<string, number>();
      for (const [d, exp] of dailyExpenseMap.entries()) {
        const key = d.slice(0, 7);
        monthTotals.set(key, (monthTotals.get(key) ?? 0) + exp);
      }
      spendingTrend = {
        mode: 'monthly',
        subtitle: 'Monthly spending trend',
        points: months.map((m) => ({
          key: m.key,
          label: m.label,
          detailLabel: getMonthLabel(m.year, m.month),
          amountMinor: monthTotals.get(m.key) ?? 0,
        })),
      };
    }
  }

  return {
    currencyCode: normalizedCurrency,
    startDate,
    endDate,
    totalIncomeMinor,
    totalExpensesMinor,
    netMovementMinor: calculateNetMovementMinor(totalIncomeMinor, totalExpensesMinor),
    transactionCount: scoped.length,
    incomeTransactionCount,
    expenseTransactionCount,
    averageDailyExpenseMinor,
    highestSpendingDay,
    highestSpendingCategory: categoryBreakdown[0] ?? null,
    largestExpenseTransaction,
    categoryBreakdown,
    comparisonBuckets,
    spendingTrend,
  };
}

export function getDashboardPeriodRanges(
  period: DashboardPeriod,
  referenceToday?: string,
  transactions?: readonly Transaction[],
): {
  label: string;
  comparisonLabel: string;
  startDate: string;
  endDate: string;
  previousStartDate: string | null;
  previousEndDate: string | null;
} {
  const today = referenceToday ?? getTodayISODate();
  const { year, month, day } = parseISODateParts(today);

  switch (period) {
    case 'this_week': {
      const currentWeek = getWeekRange(today);
      const prevAnchor = addDaysToISODate(currentWeek.startDate, -1);
      const previousWeek = getWeekRange(prevAnchor);
      return {
        label: 'This Week',
        comparisonLabel: 'from last week',
        startDate: currentWeek.startDate,
        endDate: today,
        previousStartDate: previousWeek.startDate,
        previousEndDate: addDaysToISODate(
          previousWeek.startDate,
          enumerateDatesInRange(currentWeek.startDate, today).length - 1,
        ),
      };
    }
    case 'last_30': {
      const startDate = addDaysToISODate(today, -29);
      const previousEndDate = addDaysToISODate(startDate, -1);
      const previousStartDate = addDaysToISODate(previousEndDate, -29);
      return {
        label: 'Last 30 Days',
        comparisonLabel: 'from previous 30 days',
        startDate,
        endDate: today,
        previousStartDate,
        previousEndDate,
      };
    }
    case 'this_year': {
      const startDate = toISODate(year, 1, 1);
      const prevYear = year - 1;
      const prevMaxDay = Math.min(day, getDaysInMonth(prevYear, month));
      return {
        label: 'This Year',
        comparisonLabel: 'from last year',
        startDate,
        endDate: today,
        previousStartDate: toISODate(prevYear, 1, 1),
        previousEndDate: toISODate(prevYear, month, prevMaxDay),
      };
    }
    case 'all_time': {
      let earliest = today;
      if (transactions) {
        for (const tx of transactions) {
          if (tx.transactionDate < earliest) {
            earliest = tx.transactionDate;
          }
        }
      }
      return {
        label: 'All Time',
        comparisonLabel: 'across all history',
        startDate: earliest,
        endDate: today,
        previousStartDate: null,
        previousEndDate: null,
      };
    }
    case 'this_month':
    default: {
      const startDate = toISODate(year, month, 1);
      const prevMonth = month === 1 ? 12 : month - 1;
      const prevYear = month === 1 ? year - 1 : year;
      const prevRange = getMonthRange(prevYear, prevMonth);
      const prevDay = Math.min(day, getDaysInMonth(prevYear, prevMonth));
      return {
        label: 'This Month',
        comparisonLabel: 'from last month',
        startDate,
        endDate: today,
        previousStartDate: prevRange.startDate,
        previousEndDate: toISODate(prevYear, prevMonth, prevDay),
      };
    }
  }
}

export function calculatePeriodComparison(params: {
  transactions: readonly Transaction[];
  currencyCode: string;
  startDate: string;
  endDate: string;
  previousStartDate: string | null;
  previousEndDate: string | null;
  comparisonLabel: string;
}): PeriodComparison {
  const {
    transactions,
    currencyCode,
    startDate,
    endDate,
    previousStartDate,
    previousEndDate,
    comparisonLabel,
  } = params;

  const currencyTxs = transactions.filter(
    (tx) => tx.currencyCode.toUpperCase() === currencyCode.toUpperCase(),
  );

  const sumNetInRange = (from: string, to: string): number => {
    let net = 0;
    for (const tx of currencyTxs) {
      if (tx.transactionDate >= from && tx.transactionDate <= to) {
        net += tx.type === 'income' ? tx.amountMinor : -tx.amountMinor;
      }
    }
    return net;
  };

  const currentValueMinor = sumNetInRange(startDate, endDate);
  if (!previousStartDate || !previousEndDate) {
    return {
      currentValueMinor,
      previousValueMinor: 0,
      percentageChange: null,
      direction: currentValueMinor > 0 ? 'up' : currentValueMinor < 0 ? 'down' : 'flat',
      comparisonLabel,
    };
  }

  const previousValueMinor = sumNetInRange(previousStartDate, previousEndDate);
  if (previousValueMinor === 0) {
    return {
      currentValueMinor,
      previousValueMinor,
      percentageChange: null,
      direction: currentValueMinor > 0 ? 'up' : currentValueMinor < 0 ? 'down' : 'flat',
      comparisonLabel,
    };
  }

  const rawPct =
    ((currentValueMinor - previousValueMinor) / Math.abs(previousValueMinor)) * 100;
  const percentageChange = Math.round(rawPct * 100) / 100;
  const direction =
    percentageChange > 0 ? 'up' : percentageChange < 0 ? 'down' : 'flat';

  return {
    currentValueMinor,
    previousValueMinor,
    percentageChange,
    direction,
    comparisonLabel,
  };
}

export function buildFinancialTrendPoints(params: {
  transactions: readonly Transaction[];
  currencyCode: string;
  openingBalanceMinor: number;
  openingBalanceCurrencyCode: string;
  startDate: string;
  endDate: string;
  maxPoints?: number;
}): TrendPoint[] {
  const {
    transactions,
    currencyCode,
    openingBalanceMinor,
    openingBalanceCurrencyCode,
    startDate,
    endDate,
    maxPoints = 12,
  } = params;

  const normalizedCurrency = currencyCode.trim().toUpperCase();
  const scoped = transactions.filter(
    (tx) => (tx.currencyCode || normalizedCurrency).toUpperCase() === normalizedCurrency,
  );

  const initialOpening =
    normalizedCurrency === openingBalanceCurrencyCode.trim().toUpperCase()
      ? openingBalanceMinor
      : 0;

  let runningBalance = initialOpening;
  const dailyNet = new Map<string, number>();

  for (const tx of scoped) {
    const delta = tx.type === 'income' ? tx.amountMinor : -tx.amountMinor;
    if (tx.transactionDate < startDate) {
      runningBalance += delta;
    } else if (tx.transactionDate <= endDate) {
      dailyNet.set(tx.transactionDate, (dailyNet.get(tx.transactionDate) ?? 0) + delta);
    }
  }

  const allDates = enumerateDatesInRange(startDate, endDate);
  if (allDates.length === 0) return [];

  const points: TrendPoint[] = [];
  for (const date of allDates) {
    runningBalance += dailyNet.get(date) ?? 0;
    const { month, day } = parseISODateParts(date);
    points.push({
      date,
      label: `${day}/${month}`,
      valueMinor: runningBalance,
    });
  }

  if (points.length <= maxPoints) {
    return points;
  }

  const sampled: TrendPoint[] = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i += 1) {
    const idx = i === maxPoints - 1 ? points.length - 1 : Math.round(i * step);
    sampled.push(points[idx]);
  }
  return sampled;
}

export function resolveBudgetPeriodRange(params: {
  budget: Budget;
  referenceDate?: string;
}): {
  startDate: string;
  endDate: string;
  nextPeriodStartDate: string | null;
  nextPeriodEndDate: string | null;
} {
  const { budget, referenceDate } = params;
  if (budget.period === 'biweekly') {
    const anchor = budget.startDate ?? toISODate(budget.year, budget.month, 1);
    const biweekly = getBiweeklyPeriodForDate(anchor, referenceDate ?? anchor);
    return {
      startDate: biweekly.startDate,
      endDate: biweekly.endDate,
      nextPeriodStartDate: biweekly.nextStartDate,
      nextPeriodEndDate: biweekly.nextEndDate,
    };
  }

  if (budget.period === 'yearly') {
    const { startDate, endDate } = getYearRange(budget.year);
    return {
      startDate,
      endDate,
      nextPeriodStartDate: null,
      nextPeriodEndDate: null,
    };
  }

  const { startDate, endDate } = getMonthRange(budget.year, budget.month);
  return {
    startDate,
    endDate,
    nextPeriodStartDate: null,
    nextPeriodEndDate: null,
  };
}

export function getBudgetHealthStatus(
  percentageUsed: number,
  isExceeded: boolean,
): BudgetHealthStatus {
  if (isExceeded || percentageUsed > 100) return 'exceeded';
  if (percentageUsed >= 85) return 'warning';
  return 'healthy';
}

export function calculateBudgetProgress(params: {
  budget: Budget;
  transactions: readonly Transaction[];
  category?: Category | null;
  referenceDate?: string;
}): BudgetProgress {
  const { budget, transactions, category, referenceDate } = params;
  const range = resolveBudgetPeriodRange({ budget, referenceDate });

  let spentMinor = 0;
  for (const tx of transactions) {
    if (tx.type !== 'expense') continue;
    if (tx.currencyCode.toUpperCase() !== budget.currencyCode.toUpperCase()) continue;
    if (tx.transactionDate < range.startDate || tx.transactionDate > range.endDate) continue;
    if (budget.categoryId !== null && tx.categoryId !== budget.categoryId) continue;
    spentMinor += tx.amountMinor;
  }

  const dayCount = Math.max(diffDaysISODate(range.startDate, range.endDate) + 1, 1);
  const dailyAverageSpentMinor = Math.round(spentMinor / dayCount);
  const remainingMinor = budget.amountMinor - spentMinor;
  const percentageUsed =
    budget.amountMinor > 0
      ? Math.round((spentMinor / budget.amountMinor) * 1000) / 10
      : 0;
  const isExceeded = spentMinor > budget.amountMinor;
  const monthlyContributionMinor =
    budget.period === 'yearly' ? Math.round(budget.amountMinor / 12) : null;

  return {
    budget,
    categoryName: category?.name ?? null,
    categoryColor: category?.color ?? null,
    categoryIcon: category?.icon ?? null,
    categoryImageUri: category?.imageUri ?? null,
    periodStartDate: range.startDate,
    periodEndDate: range.endDate,
    nextPeriodStartDate: range.nextPeriodStartDate,
    nextPeriodEndDate: range.nextPeriodEndDate,
    monthlyContributionMinor,
    dailyAverageSpentMinor,
    spentMinor,
    remainingMinor,
    percentageUsed,
    isExceeded,
    status: getBudgetHealthStatus(percentageUsed, isExceeded),
  };
}

export function calculateBudgetOverviewStats(params: {
  period: BudgetPeriod;
  periodStartDate: string;
  periodEndDate: string;
  currencyCode: string;
  transactions: readonly Transaction[];
  categories: readonly Category[];
  overallProgress: BudgetProgress | null;
  categoryProgressList: readonly BudgetProgress[];
}): BudgetOverviewStats {
  const {
    period,
    periodStartDate,
    periodEndDate,
    currencyCode,
    transactions,
    categories,
    overallProgress,
    categoryProgressList,
  } = params;

  const analytics = buildReportAnalytics({
    transactions,
    categories,
    currencyCode,
    startDate: periodStartDate,
    endDate: periodEndDate,
    granularity: period === 'yearly' ? 'monthly' : 'daily',
  });

  const hasOverall = Boolean(overallProgress);
  const hasCategories = categoryProgressList.length > 0;
  const hasAnyBudget = hasOverall || hasCategories;

  let totalBudgetMinor = 0;
  let totalSpentMinor = analytics.totalExpensesMinor;

  if (overallProgress) {
    totalBudgetMinor = overallProgress.budget.amountMinor;
    totalSpentMinor = overallProgress.spentMinor;
  } else if (hasCategories) {
    totalSpentMinor = 0;
    for (const item of categoryProgressList) {
      totalBudgetMinor += item.budget.amountMinor;
      totalSpentMinor += item.spentMinor;
    }
  }

  const remainingMinor = hasAnyBudget ? totalBudgetMinor - totalSpentMinor : 0;
  const percentageUsed =
    hasAnyBudget && totalBudgetMinor > 0
      ? Math.round((totalSpentMinor / totalBudgetMinor) * 1000) / 10
      : 0;
  const isExceeded = hasAnyBudget && totalSpentMinor > totalBudgetMinor;

  const monthlyContributionMinor =
    period === 'yearly' && hasAnyBudget ? Math.round(totalBudgetMinor / 12) : null;

  return {
    currencyCode: analytics.currencyCode,
    periodStartDate: analytics.startDate,
    periodEndDate: analytics.endDate,
    totalBudgetMinor,
    totalSpentMinor,
    remainingMinor,
    percentageUsed,
    status: getBudgetHealthStatus(percentageUsed, isExceeded),
    hasAnyBudget,
    hasExpenseData: analytics.expenseTransactionCount > 0,
    dailyAverageSpentMinor: analytics.averageDailyExpenseMinor,
    highestSpendingCategory: analytics.highestSpendingCategory,
    spendingTrend: analytics.spendingTrend,
    monthlyContributionMinor,
  };
}

export function getFullYearRange(year: number): { startDate: string; endDate: string } {
  return getYearRange(year);
}

/**
 * Computes total reserved balance currently held in virtual savings pots for a given asset account.
 * Internal pot-to-pot transfers move funds between pots without changing total reservations on the backing account.
 */
export function calculateAccountReservedInPotsMinor(
  accountId: string,
  potOperations: readonly SavingsPotOperation[],
  excludeOperationId?: string | null,
  currencyCode?: string | null,
): number {
  const normalizedCurrency = currencyCode?.trim().toUpperCase() || null;
  const perPotNet = new Map<string, number>();
  for (const op of potOperations) {
    if (excludeOperationId && op.id === excludeOperationId) continue;
    if (op.sourceAccountId !== accountId) continue;
    if (
      normalizedCurrency &&
      (op.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency
    ) {
      continue;
    }
    if (op.operationType === 'allocation' && op.destinationPotId) {
      perPotNet.set(
        op.destinationPotId,
        (perPotNet.get(op.destinationPotId) ?? 0) + op.amountMinor,
      );
    } else if (
      (op.operationType === 'release' || op.operationType === 'expense_spend') &&
      op.sourcePotId
    ) {
      perPotNet.set(
        op.sourcePotId,
        (perPotNet.get(op.sourcePotId) ?? 0) - op.amountMinor,
      );
    } else if (op.operationType === 'pot_transfer') {
      if (op.sourcePotId) {
        perPotNet.set(
          op.sourcePotId,
          (perPotNet.get(op.sourcePotId) ?? 0) - op.amountMinor,
        );
      }
      if (op.destinationPotId) {
        perPotNet.set(
          op.destinationPotId,
          (perPotNet.get(op.destinationPotId) ?? 0) + op.amountMinor,
        );
      }
    }
  }
  let reserved = 0;
  for (const net of perPotNet.values()) {
    if (net > 0) reserved += net;
  }
  return reserved;
}

/**
 * Computes the unreserved (freely spendable / transferable) balance for an asset account:
 * ledger asset balance minus active reservations held inside savings pots.
 */
export function calculateAccountUnreservedBalanceMinor(
  account: Account,
  transactions: readonly Transaction[],
  transfers: readonly Transfer[] = [],
  potOperations: readonly SavingsPotOperation[] = [],
  options?: {
    excludeTransferId?: string | null;
    excludeOperationId?: string | null;
  },
): number {
  if (account.type === 'credit_card') {
    return 0;
  }
  const actualBalanceMinor = calculateAccountAvailableBalanceMinor(
    account,
    transactions,
    transfers,
    options?.excludeTransferId,
  );
  const reservedMinor = calculateAccountReservedInPotsMinor(
    account.id,
    potOperations,
    options?.excludeOperationId,
    account.currencyCode,
  );
  return actualBalanceMinor - reservedMinor;
}

/**
 * Computes the exact reserved balance of a specific savings pot backed by a specific asset account.
 */
export function calculatePotBalanceOnAccountMinor(
  potId: string,
  accountId: string,
  potOperations: readonly SavingsPotOperation[],
  excludeOperationId?: string | null,
  currencyCode?: string | null,
): number {
  const normalizedCurrency = currencyCode?.trim().toUpperCase() || null;
  let net = 0;
  for (const op of potOperations) {
    if (excludeOperationId && op.id === excludeOperationId) continue;
    if (op.sourceAccountId !== accountId) continue;
    if (
      normalizedCurrency &&
      (op.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency
    ) {
      continue;
    }
    if (op.operationType === 'allocation' && op.destinationPotId === potId) {
      net += op.amountMinor;
    } else if (
      (op.operationType === 'release' || op.operationType === 'expense_spend') &&
      op.sourcePotId === potId
    ) {
      net -= op.amountMinor;
    } else if (op.operationType === 'pot_transfer') {
      if (op.sourcePotId === potId) {
        net -= op.amountMinor;
      } else if (op.destinationPotId === potId) {
        net += op.amountMinor;
      }
    }
  }
  return Math.max(0, net);
}

export function calculatePotBalanceSummary(
  pot: SavingsPot,
  potOperations: readonly SavingsPotOperation[],
  accounts: readonly Account[],
): SavingsPotSummary {
  const normalizedCurrency = pot.currencyCode.trim().toUpperCase();
  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  const perAccountNet = new Map<string, number>();
  let operationCount = 0;
  let lastActivityDate: string | null = null;

  for (const op of potOperations) {
    if ((op.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency) {
      continue;
    }

    let delta = 0;
    if (op.operationType === 'allocation' && op.destinationPotId === pot.id) {
      delta = op.amountMinor;
    } else if (
      (op.operationType === 'release' || op.operationType === 'expense_spend') &&
      op.sourcePotId === pot.id
    ) {
      delta = -op.amountMinor;
    } else if (op.operationType === 'pot_transfer') {
      if (op.sourcePotId === pot.id) {
        delta = -op.amountMinor;
      } else if (op.destinationPotId === pot.id) {
        delta = op.amountMinor;
      }
    }

    if (delta === 0) continue;
    operationCount += 1;
    if (!lastActivityDate || op.operationDate > lastActivityDate) {
      lastActivityDate = op.operationDate;
    }
    perAccountNet.set(
      op.sourceAccountId,
      (perAccountNet.get(op.sourceAccountId) ?? 0) + delta,
    );
  }

  const backingAccounts: PotAccountBackingBreakdown[] = [];
  let currentBalanceMinor = 0;

  for (const [accountId, amountMinor] of perAccountNet.entries()) {
    if (amountMinor <= 0) continue;
    currentBalanceMinor += amountMinor;
    const acc = accountMap.get(accountId);
    backingAccounts.push({
      accountId,
      accountName: acc?.name ?? 'Deleted Account',
      accountType: acc?.type ?? 'cash',
      isArchived: acc?.isArchived ?? true,
      reservedMinor: amountMinor,
    });
  }

  backingAccounts.sort((a, b) => {
    if (b.reservedMinor !== a.reservedMinor) return b.reservedMinor - a.reservedMinor;
    return a.accountName.localeCompare(b.accountName);
  });

  const targetAmountMinor =
    pot.targetAmountMinor !== null && pot.targetAmountMinor > 0
      ? pot.targetAmountMinor
      : null;
  const remainingToTargetMinor =
    targetAmountMinor !== null ? Math.max(0, targetAmountMinor - currentBalanceMinor) : null;
  const overTargetMinor =
    targetAmountMinor !== null ? Math.max(0, currentBalanceMinor - targetAmountMinor) : 0;
  const progressPercent =
    targetAmountMinor !== null
      ? Math.round((currentBalanceMinor / targetAmountMinor) * 1000) / 10
      : 0;
  const isGoalReached =
    targetAmountMinor !== null && currentBalanceMinor >= targetAmountMinor;

  return {
    pot,
    currencyCode: normalizedCurrency,
    currentBalanceMinor,
    targetAmountMinor,
    remainingToTargetMinor,
    overTargetMinor,
    progressPercent,
    isGoalReached,
    backingAccounts,
    operationCount,
    lastActivityDate,
  };
}

export function calculateAccountReservationSummary(
  account: Account,
  transactions: readonly Transaction[],
  transfers: readonly Transfer[],
  potOperations: readonly SavingsPotOperation[],
  pots: readonly SavingsPot[],
): AccountReservationSummary {
  const normalizedCurrency = account.currencyCode.trim().toUpperCase();
  const actualBalanceMinor = calculateAccountAvailableBalanceMinor(
    account,
    transactions,
    transfers,
  );
  if (account.type === 'credit_card') {
    return {
      accountId: account.id,
      currencyCode: normalizedCurrency,
      actualBalanceMinor: 0,
      reservedInPotsMinor: 0,
      unreservedAvailableMinor: 0,
      isOverReserved: false,
      overReservedMinor: 0,
      potBreakdown: [],
    };
  }

  const potMap = new Map(pots.map((p) => [p.id, p]));
  const perPotNet = new Map<string, number>();

  for (const op of potOperations) {
    if (op.sourceAccountId !== account.id) continue;
    if ((op.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency) {
      continue;
    }
    if (op.operationType === 'allocation' && op.destinationPotId) {
      perPotNet.set(
        op.destinationPotId,
        (perPotNet.get(op.destinationPotId) ?? 0) + op.amountMinor,
      );
    } else if (
      (op.operationType === 'release' || op.operationType === 'expense_spend') &&
      op.sourcePotId
    ) {
      perPotNet.set(
        op.sourcePotId,
        (perPotNet.get(op.sourcePotId) ?? 0) - op.amountMinor,
      );
    } else if (op.operationType === 'pot_transfer') {
      if (op.sourcePotId) {
        perPotNet.set(
          op.sourcePotId,
          (perPotNet.get(op.sourcePotId) ?? 0) - op.amountMinor,
        );
      }
      if (op.destinationPotId) {
        perPotNet.set(
          op.destinationPotId,
          (perPotNet.get(op.destinationPotId) ?? 0) + op.amountMinor,
        );
      }
    }
  }

  const potBreakdown: AccountPotReservationItem[] = [];
  let reservedInPotsMinor = 0;

  for (const [potId, amountMinor] of perPotNet.entries()) {
    if (amountMinor <= 0) continue;
    reservedInPotsMinor += amountMinor;
    const pot = potMap.get(potId);
    potBreakdown.push({
      potId,
      potName: pot?.name ?? 'Savings Pot',
      potIcon: pot?.icon ?? 'wallet',
      potColor: pot?.color ?? '#10B981',
      isArchived: pot?.isArchived ?? false,
      reservedMinor: amountMinor,
    });
  }

  potBreakdown.sort((a, b) => {
    if (b.reservedMinor !== a.reservedMinor) return b.reservedMinor - a.reservedMinor;
    return a.potName.localeCompare(b.potName);
  });

  const overReservedMinor = Math.max(0, reservedInPotsMinor - actualBalanceMinor);

  return {
    accountId: account.id,
    currencyCode: normalizedCurrency,
    actualBalanceMinor,
    reservedInPotsMinor,
    unreservedAvailableMinor: actualBalanceMinor - reservedInPotsMinor,
    isOverReserved: overReservedMinor > 0,
    overReservedMinor,
    potBreakdown,
  };
}

export function summarizeCurrencyPots(params: {
  pots: readonly SavingsPot[];
  potOperations: readonly SavingsPotOperation[];
  accounts: readonly Account[];
  transactions: readonly Transaction[];
  transfers?: readonly Transfer[];
  currencyCode: string;
}): CurrencyPotsSummary {
  const normalizedCurrency =
    params.currencyCode.trim().toUpperCase() || DEFAULT_CURRENCY_CODE;
  const scopedPots = params.pots.filter(
    (p) => p.currencyCode.trim().toUpperCase() === normalizedCurrency,
  );
  const potSummaries = scopedPots.map((pot) =>
    calculatePotBalanceSummary(pot, params.potOperations, params.accounts),
  );

  let totalReservedMinor = 0;
  let activePotCount = 0;
  let archivedPotCount = 0;

  for (const item of potSummaries) {
    totalReservedMinor += item.currentBalanceMinor;
    if (item.pot.isArchived) {
      archivedPotCount += 1;
    } else {
      activePotCount += 1;
    }
  }

  let totalAssetsMinor = 0;
  let totalUnreservedAssetsMinor = 0;
  let overReservedAccountCount = 0;
  let totalOverReservedMinor = 0;
  for (const acc of params.accounts) {
    if (acc.currencyCode.trim().toUpperCase() !== normalizedCurrency) continue;
    if (acc.type === 'credit_card') continue;
    const bal = calculateAccountAvailableBalanceMinor(
      acc,
      params.transactions,
      params.transfers ?? [],
    );
    const reservedOnAcc = calculateAccountReservedInPotsMinor(
      acc.id,
      params.potOperations,
      null,
      normalizedCurrency,
    );
    if (reservedOnAcc > bal) {
      overReservedAccountCount += 1;
      totalOverReservedMinor += reservedOnAcc - bal;
    }
    if (!acc.includeInNetWorth) continue;
    totalAssetsMinor += bal;
    totalUnreservedAssetsMinor += bal - reservedOnAcc;
  }

  return {
    currencyCode: normalizedCurrency,
    pots: potSummaries,
    totalReservedMinor,
    totalAssetsMinor,
    totalUnreservedAssetsMinor,
    isOverReserved: overReservedAccountCount > 0,
    overReservedAccountCount,
    totalOverReservedMinor,
    activePotCount,
    archivedPotCount,
  };
}

export function summarizePotsByCurrency(params: {
  pots: readonly SavingsPot[];
  potOperations: readonly SavingsPotOperation[];
  accounts: readonly Account[];
  transactions: readonly Transaction[];
  transfers?: readonly Transfer[];
  preferredCurrency?: string;
}): CurrencyPotsSummary[] {
  const normalizedPreferred = (
    params.preferredCurrency ?? DEFAULT_CURRENCY_CODE
  )
    .trim()
    .toUpperCase();
  const currencySet = new Set<string>();
  for (const pot of params.pots) {
    if (pot.currencyCode) {
      currencySet.add(pot.currencyCode.trim().toUpperCase());
    }
  }
  for (const acc of params.accounts) {
    if (!acc.isArchived && acc.type !== 'credit_card' && acc.currencyCode) {
      currencySet.add(acc.currencyCode.trim().toUpperCase());
    }
  }
  if (currencySet.size === 0 && normalizedPreferred) {
    currencySet.add(normalizedPreferred);
  }

  return Array.from(currencySet)
    .sort((a, b) => {
      if (a === normalizedPreferred) return -1;
      if (b === normalizedPreferred) return 1;
      return a.localeCompare(b);
    })
    .map((currencyCode) =>
      summarizeCurrencyPots({
        ...params,
        currencyCode,
      }),
    );
}

export function getExpenseSpendOperationForTransaction(
  transactionId: string,
  potOperations: readonly SavingsPotOperation[],
): SavingsPotOperation | null {
  return (
    potOperations.find(
      (op) =>
        op.operationType === 'expense_spend' && op.transactionId === transactionId,
    ) ?? null
  );
}

export function calculatePotExpenseSpendTotalMinor(
  potId: string,
  potOperations: readonly SavingsPotOperation[],
): number {
  let total = 0;
  for (const op of potOperations) {
    if (op.operationType === 'expense_spend' && op.sourcePotId === potId) {
      total += op.amountMinor;
    }
  }
  return total;
}

export function buildDashboardFinancialOverview(params: {
  accounts: readonly Account[];
  transactions: readonly Transaction[];
  transfers: readonly Transfer[];
  pots: readonly SavingsPot[];
  potOperations: readonly SavingsPotOperation[];
  currencyCode: string;
}): DashboardFinancialOverview {
  const normalizedCurrency =
    params.currencyCode.trim().toUpperCase() || DEFAULT_CURRENCY_CODE;

  const accountSummary = summarizeCurrencyAccounts(
    params.accounts,
    params.transactions,
    normalizedCurrency,
    params.transfers,
  );
  const potsSummary = summarizeCurrencyPots({
    pots: params.pots,
    potOperations: params.potOperations,
    accounts: params.accounts,
    transactions: params.transactions,
    transfers: params.transfers,
    currencyCode: normalizedCurrency,
  });

  let excludedFromNetWorthCount = 0;
  const dashboardAccounts: DashboardAccountItem[] = [];

  for (const accSummary of accountSummary.accounts) {
    const acc = accSummary.account;
    const isCredit = acc.type === 'credit_card';
    const reservedInPotsMinor = isCredit
      ? 0
      : calculateAccountReservedInPotsMinor(
          acc.id,
          params.potOperations,
          null,
          normalizedCurrency,
        );
    const unreservedAvailableMinor = isCredit
      ? 0
      : accSummary.assetBalanceMinor - reservedInPotsMinor;
    const overReservedMinor = isCredit
      ? 0
      : Math.max(0, reservedInPotsMinor - accSummary.assetBalanceMinor);
    const actualBalanceMinor = isCredit
      ? accSummary.creditSurplusMinor > 0
        ? accSummary.creditSurplusMinor
        : -accSummary.debtMinor
      : accSummary.assetBalanceMinor;

    const hasNonZeroSnapshot =
      accSummary.assetBalanceMinor !== 0 ||
      accSummary.debtMinor !== 0 ||
      accSummary.creditSurplusMinor !== 0 ||
      reservedInPotsMinor !== 0;

    if (!acc.isArchived && !acc.includeInNetWorth) {
      excludedFromNetWorthCount += 1;
    }

    if (acc.isArchived && !hasNonZeroSnapshot) {
      continue;
    }

    dashboardAccounts.push({
      account: acc,
      currencyCode: normalizedCurrency,
      actualBalanceMinor,
      assetBalanceMinor: accSummary.assetBalanceMinor,
      debtMinor: accSummary.debtMinor,
      creditSurplusMinor: accSummary.creditSurplusMinor,
      creditLimitMinor: accSummary.creditLimitMinor,
      reservedInPotsMinor,
      unreservedAvailableMinor,
      isOverReserved: overReservedMinor > 0,
      overReservedMinor,
    });
  }

  dashboardAccounts.sort((a, b) => {
    if (a.account.isArchived !== b.account.isArchived) {
      return a.account.isArchived ? 1 : -1;
    }
    const aCredit = a.account.type === 'credit_card';
    const bCredit = b.account.type === 'credit_card';
    if (aCredit !== bCredit) return aCredit ? 1 : -1;
    if (a.account.isDefault !== b.account.isDefault) {
      return a.account.isDefault ? -1 : 1;
    }
    if (a.account.sortOrder !== b.account.sortOrder) {
      return a.account.sortOrder - b.account.sortOrder;
    }
    return a.account.name.localeCompare(b.account.name);
  });

  return {
    currencyCode: normalizedCurrency,
    netWorthMinor: accountSummary.netPositionMinor,
    totalAssetsMinor: accountSummary.totalAssetsMinor,
    totalDebtMinor: accountSummary.totalDebtMinor,
    totalCreditSurplusMinor: accountSummary.totalCreditSurplusMinor,
    totalReservedMinor: potsSummary.totalReservedMinor,
    totalUnreservedAssetsMinor: potsSummary.totalUnreservedAssetsMinor,
    isOverReserved: potsSummary.isOverReserved,
    overReservedAccountCount: potsSummary.overReservedAccountCount,
    totalOverReservedMinor: potsSummary.totalOverReservedMinor,
    activeAccountCount: accountSummary.activeAccountCount,
    archivedAccountCount: accountSummary.archivedAccountCount,
    excludedFromNetWorthCount,
    creditCardCount: accountSummary.creditCardCount,
    accounts: dashboardAccounts,
  };
}

export function calculateReportPeriodComparison(params: {
  transactions: readonly Transaction[];
  categories: readonly Category[];
  currencyCode: string;
  startDate: string;
  endDate: string;
  categoryId?: string | null;
  preset?: ReportPeriodPreset;
  referenceToday?: string;
}): ReportPeriodComparison | null {
  if (params.preset === 'all_time') {
    return null;
  }

  const normalized = normalizeDateRange(params.startDate, params.endDate, params.referenceToday);
  const { startDate, endDate } = normalized;
  const normalizedCurrency =
    params.currencyCode.trim().toUpperCase() || DEFAULT_CURRENCY_CODE;
  const today =
    params.referenceToday && isValidISODate(params.referenceToday)
      ? params.referenceToday
      : getTodayISODate();

  const allowedCategoryIds = new Set<string>();
  if (params.categoryId) {
    allowedCategoryIds.add(params.categoryId);
    for (const c of params.categories) {
      if (c.parentId === params.categoryId) {
        allowedCategoryIds.add(c.id);
      }
    }
  }

  const scopedTxs = params.transactions.filter((tx) => {
    if ((tx.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency) {
      return false;
    }
    if (allowedCategoryIds.size > 0) {
      if (!tx.categoryId || !allowedCategoryIds.has(tx.categoryId)) {
        return false;
      }
    }
    return true;
  });

  let currentStartDate = startDate;
  let currentEndDate = endDate;
  let previousStartDate: string;
  let previousEndDate: string;
  let comparisonLabel = 'vs prior period';

  const hasFutureTxInWindow =
    today >= startDate &&
    today < endDate &&
    scopedTxs.some((tx) => tx.transactionDate > today && tx.transactionDate <= endDate);

  if (params.preset === 'this_month') {
    const startParts = parseISODateParts(startDate);
    const prevMonth = startParts.month === 1 ? 12 : startParts.month - 1;
    const prevYear = startParts.month === 1 ? startParts.year - 1 : startParts.year;
    const prevRange = getMonthRange(prevYear, prevMonth);

    if (today >= startDate && today < endDate && !hasFutureTxInWindow) {
      const refParts = parseISODateParts(today);
      const prevMaxDay = Math.min(refParts.day, getDaysInMonth(prevYear, prevMonth));
      currentEndDate = today;
      previousStartDate = prevRange.startDate;
      previousEndDate = toISODate(prevYear, prevMonth, prevMaxDay);
      comparisonLabel = 'vs same period last month';
    } else {
      previousStartDate = prevRange.startDate;
      previousEndDate = prevRange.endDate;
      comparisonLabel = 'vs last month';
    }
  } else if (params.preset === 'this_year') {
    const startParts = parseISODateParts(startDate);
    const prevYear = startParts.year - 1;
    if (today >= startDate && today < endDate && !hasFutureTxInWindow) {
      const refParts = parseISODateParts(today);
      const prevMaxDay = Math.min(
        refParts.day,
        getDaysInMonth(prevYear, refParts.month),
      );
      currentEndDate = today;
      previousStartDate = toISODate(prevYear, 1, 1);
      previousEndDate = toISODate(prevYear, refParts.month, prevMaxDay);
      comparisonLabel = 'vs same period last year';
    } else {
      previousStartDate = toISODate(prevYear, 1, 1);
      previousEndDate = toISODate(prevYear, 12, 31);
      comparisonLabel = 'vs last year';
    }
  } else {
    const spanDays = Math.max(0, diffDaysISODate(currentStartDate, currentEndDate));
    previousEndDate = addDaysToISODate(currentStartDate, -1);
    previousStartDate = addDaysToISODate(previousEndDate, -spanDays);
    if (params.preset === 'today') {
      comparisonLabel = 'vs yesterday';
    } else if (params.preset === 'last_7') {
      comparisonLabel = 'vs previous 7 days';
    } else if (params.preset === 'last_30') {
      comparisonLabel = 'vs previous 30 days';
    }
  }

  let currentExpensesMinor = 0;
  let currentIncomeMinor = 0;
  let previousExpensesMinor = 0;
  let previousIncomeMinor = 0;

  for (const tx of scopedTxs) {
    if (tx.transactionDate >= currentStartDate && tx.transactionDate <= currentEndDate) {
      if (tx.type === 'expense') {
        currentExpensesMinor += tx.amountMinor;
      } else {
        currentIncomeMinor += tx.amountMinor;
      }
    }
    if (tx.transactionDate >= previousStartDate && tx.transactionDate <= previousEndDate) {
      if (tx.type === 'expense') {
        previousExpensesMinor += tx.amountMinor;
      } else {
        previousIncomeMinor += tx.amountMinor;
      }
    }
  }

  const expenseDiffMinor = currentExpensesMinor - previousExpensesMinor;
  const expensePercentageChange =
    previousExpensesMinor > 0
      ? Math.round((expenseDiffMinor / previousExpensesMinor) * 10000) / 100
      : null;
  const expenseDirection: 'up' | 'down' | 'flat' =
    expenseDiffMinor > 0 ? 'up' : expenseDiffMinor < 0 ? 'down' : 'flat';

  return {
    currencyCode: normalizedCurrency,
    currentStartDate,
    currentEndDate,
    previousStartDate,
    previousEndDate,
    comparisonLabel,
    currentExpensesMinor,
    previousExpensesMinor,
    expenseDiffMinor,
    expensePercentageChange,
    expenseDirection,
    currentIncomeMinor,
    previousIncomeMinor,
    incomeDiffMinor: currentIncomeMinor - previousIncomeMinor,
    currentNetMinor: calculateNetMovementMinor(currentIncomeMinor, currentExpensesMinor),
    previousNetMinor: calculateNetMovementMinor(previousIncomeMinor, previousExpensesMinor),
  };
}

export function buildAccountActivityReport(params: {
  accounts: readonly Account[];
  transactions: readonly Transaction[];
  transfers: readonly Transfer[];
  potOperations: readonly SavingsPotOperation[];
  currencyCode: string;
  startDate: string;
  endDate: string;
}): AccountActivityReport {
  const normalizedCurrency =
    params.currencyCode.trim().toUpperCase() || DEFAULT_CURRENCY_CODE;
  const { startDate, endDate } = normalizeDateRange(params.startDate, params.endDate);

  const scopedAccounts = params.accounts.filter(
    (a) => a.currencyCode.trim().toUpperCase() === normalizedCurrency,
  );
  const accountSummary = summarizeCurrencyAccounts(
    params.accounts,
    params.transactions,
    normalizedCurrency,
    params.transfers,
  );
  const summaryById = new Map(
    accountSummary.accounts.map((item) => [item.account.id, item]),
  );

  const items: AccountActivityItem[] = [];
  let totalPeriodIncomeMinor = 0;
  let totalPeriodExpenseMinor = 0;
  let totalPeriodTransfersMinor = 0;
  let totalPeriodRepaymentsMinor = 0;
  let totalTransactionCount = 0;
  let totalTransferCount = 0;
  let activeAccountCount = 0;

  for (const tx of params.transactions) {
    if ((tx.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency) {
      continue;
    }
    if (tx.transactionDate < startDate || tx.transactionDate > endDate) continue;
    totalTransactionCount += 1;
    if (tx.type === 'income') {
      totalPeriodIncomeMinor += tx.amountMinor;
    } else {
      totalPeriodExpenseMinor += tx.amountMinor;
    }
  }

  for (const tr of params.transfers) {
    if ((tr.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency) {
      continue;
    }
    if (tr.transferDate < startDate || tr.transferDate > endDate) continue;
    totalTransferCount += 1;
    if (tr.kind === 'credit_card_repayment') {
      totalPeriodRepaymentsMinor += tr.amountMinor;
    } else {
      totalPeriodTransfersMinor += tr.amountMinor;
    }
  }

  for (const acc of scopedAccounts) {
    if (!acc.isArchived) {
      activeAccountCount += 1;
    }

    let periodIncomeMinor = 0;
    let periodExpenseMinor = 0;
    let periodTransfersInMinor = 0;
    let periodTransfersOutMinor = 0;
    let periodCardRepaymentsInMinor = 0;
    let periodCardRepaymentsOutMinor = 0;
    let periodTransactionCount = 0;
    let periodTransferCount = 0;

    for (const tx of params.transactions) {
      if (tx.accountId !== acc.id) continue;
      if ((tx.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency) {
        continue;
      }
      if (tx.transactionDate < startDate || tx.transactionDate > endDate) continue;
      periodTransactionCount += 1;
      if (tx.type === 'income') {
        periodIncomeMinor += tx.amountMinor;
      } else {
        periodExpenseMinor += tx.amountMinor;
      }
    }

    for (const tr of params.transfers) {
      if ((tr.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency) {
        continue;
      }
      if (tr.transferDate < startDate || tr.transferDate > endDate) continue;
      const touchesFrom = tr.fromAccountId === acc.id;
      const touchesTo = tr.toAccountId === acc.id;
      if (!touchesFrom && !touchesTo) continue;

      periodTransferCount += 1;
      if (tr.kind === 'credit_card_repayment') {
        if (touchesFrom) periodCardRepaymentsOutMinor += tr.amountMinor;
        if (touchesTo) periodCardRepaymentsInMinor += tr.amountMinor;
      } else {
        if (touchesFrom) periodTransfersOutMinor += tr.amountMinor;
        if (touchesTo) periodTransfersInMinor += tr.amountMinor;
      }
    }

    const snapshot = summaryById.get(acc.id);
    const currentAssetBalanceMinor = snapshot?.assetBalanceMinor ?? 0;
    const currentDebtMinor = snapshot?.debtMinor ?? 0;
    const currentCreditSurplusMinor = snapshot?.creditSurplusMinor ?? 0;
    const isCredit = acc.type === 'credit_card';
    const reservedInPotsMinor = isCredit
      ? 0
      : calculateAccountReservedInPotsMinor(
          acc.id,
          params.potOperations,
          null,
          normalizedCurrency,
        );
    const unreservedAvailableMinor = isCredit
      ? 0
      : currentAssetBalanceMinor - reservedInPotsMinor;
    const overReservedMinor = isCredit
      ? 0
      : Math.max(0, reservedInPotsMinor - currentAssetBalanceMinor);
    const currentBalanceMinor = isCredit
      ? currentCreditSurplusMinor > 0
        ? currentCreditSurplusMinor
        : -currentDebtMinor
      : currentAssetBalanceMinor;

    const hasSnapshot =
      currentAssetBalanceMinor !== 0 ||
      currentDebtMinor !== 0 ||
      currentCreditSurplusMinor !== 0 ||
      reservedInPotsMinor !== 0;
    const hasActivity = periodTransactionCount > 0 || periodTransferCount > 0;

    if (acc.isArchived && !hasSnapshot && !hasActivity) {
      continue;
    }

    const periodNetFlowMinor = isCredit
      ? periodIncomeMinor +
        periodCardRepaymentsInMinor +
        periodTransfersInMinor -
        periodExpenseMinor -
        periodTransfersOutMinor
      : periodIncomeMinor -
        periodExpenseMinor +
        periodTransfersInMinor -
        periodTransfersOutMinor -
        periodCardRepaymentsOutMinor;

    items.push({
      account: acc,
      currencyCode: normalizedCurrency,
      currentBalanceMinor,
      currentAssetBalanceMinor,
      currentDebtMinor,
      currentCreditSurplusMinor,
      creditLimitMinor: acc.creditLimitMinor ?? null,
      reservedInPotsMinor,
      unreservedAvailableMinor,
      isOverReserved: overReservedMinor > 0,
      overReservedMinor,
      periodIncomeMinor,
      periodExpenseMinor,
      periodTransfersInMinor,
      periodTransfersOutMinor,
      periodCardRepaymentsInMinor,
      periodCardRepaymentsOutMinor,
      periodNetFlowMinor,
      periodTransactionCount,
      periodTransferCount,
    });
  }

  items.sort((a, b) => {
    if (a.account.isArchived !== b.account.isArchived) {
      return a.account.isArchived ? 1 : -1;
    }
    const aVolume =
      a.periodIncomeMinor +
      a.periodExpenseMinor +
      a.periodTransfersInMinor +
      a.periodTransfersOutMinor +
      a.periodCardRepaymentsInMinor +
      a.periodCardRepaymentsOutMinor;
    const bVolume =
      b.periodIncomeMinor +
      b.periodExpenseMinor +
      b.periodTransfersInMinor +
      b.periodTransfersOutMinor +
      b.periodCardRepaymentsInMinor +
      b.periodCardRepaymentsOutMinor;
    if (bVolume !== aVolume) return bVolume - aVolume;
    return a.account.name.localeCompare(b.account.name);
  });

  return {
    currencyCode: normalizedCurrency,
    startDate,
    endDate,
    items,
    totalPeriodIncomeMinor,
    totalPeriodExpenseMinor,
    totalPeriodTransfersMinor,
    totalPeriodRepaymentsMinor,
    totalTransactionCount,
    totalTransferCount,
    activeAccountCount,
  };
}

export function buildSavingsReport(params: {
  pots: readonly SavingsPot[];
  potOperations: readonly SavingsPotOperation[];
  accounts: readonly Account[];
  transactions: readonly Transaction[];
  transfers: readonly Transfer[];
  currencyCode: string;
  startDate: string;
  endDate: string;
}): SavingsReport {
  const normalizedCurrency =
    params.currencyCode.trim().toUpperCase() || DEFAULT_CURRENCY_CODE;
  const { startDate, endDate } = normalizeDateRange(params.startDate, params.endDate);

  const potsSummary = summarizeCurrencyPots({
    pots: params.pots,
    potOperations: params.potOperations,
    accounts: params.accounts,
    transactions: params.transactions,
    transfers: params.transfers,
    currencyCode: normalizedCurrency,
  });

  let totalAllocatedInPeriodMinor = 0;
  let totalReleasedInPeriodMinor = 0;
  let totalMovedInPeriodMinor = 0;
  let totalExpenseSpendInPeriodMinor = 0;
  let periodOperationCount = 0;

  for (const op of params.potOperations) {
    if ((op.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency) {
      continue;
    }
    if (op.operationDate < startDate || op.operationDate > endDate) continue;
    periodOperationCount += 1;
    if (op.operationType === 'allocation') {
      totalAllocatedInPeriodMinor += op.amountMinor;
    } else if (op.operationType === 'release') {
      totalReleasedInPeriodMinor += op.amountMinor;
    } else if (op.operationType === 'pot_transfer') {
      totalMovedInPeriodMinor += op.amountMinor;
    } else if (op.operationType === 'expense_spend') {
      totalExpenseSpendInPeriodMinor += op.amountMinor;
    }
  }

  let totalTargetMinor = 0;
  let totalReservedOnTargetedPotsMinor = 0;
  let potsWithTargetCount = 0;
  const items: SavingsPotPeriodItem[] = [];

  for (const summary of potsSummary.pots) {
    let periodAllocatedMinor = 0;
    let periodReleasedMinor = 0;
    let periodMovedInMinor = 0;
    let periodMovedOutMinor = 0;
    let periodExpenseSpendMinor = 0;
    let potPeriodOpCount = 0;

    for (const op of params.potOperations) {
      if ((op.currencyCode || normalizedCurrency).trim().toUpperCase() !== normalizedCurrency) {
        continue;
      }
      if (op.operationDate < startDate || op.operationDate > endDate) continue;

      if (op.operationType === 'allocation' && op.destinationPotId === summary.pot.id) {
        periodAllocatedMinor += op.amountMinor;
        potPeriodOpCount += 1;
      } else if (op.operationType === 'release' && op.sourcePotId === summary.pot.id) {
        periodReleasedMinor += op.amountMinor;
        potPeriodOpCount += 1;
      } else if (op.operationType === 'expense_spend' && op.sourcePotId === summary.pot.id) {
        periodExpenseSpendMinor += op.amountMinor;
        potPeriodOpCount += 1;
      } else if (op.operationType === 'pot_transfer') {
        let touched = false;
        if (op.sourcePotId === summary.pot.id) {
          periodMovedOutMinor += op.amountMinor;
          touched = true;
        }
        if (op.destinationPotId === summary.pot.id) {
          periodMovedInMinor += op.amountMinor;
          touched = true;
        }
        if (touched) potPeriodOpCount += 1;
      }
    }

    if (summary.pot.isArchived && summary.currentBalanceMinor === 0 && potPeriodOpCount === 0) {
      continue;
    }

    if (!summary.pot.isArchived && summary.targetAmountMinor !== null && summary.targetAmountMinor > 0) {
      totalTargetMinor += summary.targetAmountMinor;
      totalReservedOnTargetedPotsMinor += summary.currentBalanceMinor;
      potsWithTargetCount += 1;
    }

    const periodNetChangeMinor =
      periodAllocatedMinor +
      periodMovedInMinor -
      periodReleasedMinor -
      periodMovedOutMinor -
      periodExpenseSpendMinor;

    items.push({
      summary,
      periodAllocatedMinor,
      periodReleasedMinor,
      periodMovedInMinor,
      periodMovedOutMinor,
      periodExpenseSpendMinor,
      periodNetChangeMinor,
      periodOperationCount: potPeriodOpCount,
    });
  }

  items.sort((a, b) => {
    if (a.summary.pot.isArchived !== b.summary.pot.isArchived) {
      return a.summary.pot.isArchived ? 1 : -1;
    }
    if (b.summary.currentBalanceMinor !== a.summary.currentBalanceMinor) {
      return b.summary.currentBalanceMinor - a.summary.currentBalanceMinor;
    }
    return a.summary.pot.name.localeCompare(b.summary.pot.name);
  });

  return {
    currencyCode: normalizedCurrency,
    startDate,
    endDate,
    potsSummary,
    items,
    totalAllocatedInPeriodMinor,
    totalReleasedInPeriodMinor,
    totalMovedInPeriodMinor,
    totalExpenseSpendInPeriodMinor,
    netSavingsChangeInPeriodMinor:
      totalAllocatedInPeriodMinor -
      totalReleasedInPeriodMinor -
      totalExpenseSpendInPeriodMinor,
    totalTargetMinor,
    totalReservedOnTargetedPotsMinor,
    potsWithTargetCount,
    periodOperationCount,
  };
}

export function buildActiveBudgetsReport(params: {
  budgets: readonly Budget[];
  transactions: readonly Transaction[];
  categories: readonly Category[];
  currencyCode: string;
  referenceDate?: string;
}): ActiveBudgetsReport {
  const normalizedCurrency =
    params.currencyCode.trim().toUpperCase() || DEFAULT_CURRENCY_CODE;
  const referenceDate =
    params.referenceDate && isValidISODate(params.referenceDate)
      ? params.referenceDate
      : getTodayISODate();
  const refParts = parseISODateParts(referenceDate);
  const categoryMap = new Map(params.categories.map((c) => [c.id, c]));

  const activeBudgets = params.budgets.filter((b) => {
    if (b.currencyCode.trim().toUpperCase() !== normalizedCurrency) return false;
    if (b.period === 'biweekly') return true;
    if (b.period === 'yearly') return b.year === refParts.year;
    return b.year === refParts.year && b.month === refParts.month;
  });

  const items = activeBudgets.map((budget) =>
    calculateBudgetProgress({
      budget,
      transactions: params.transactions,
      category: budget.categoryId ? categoryMap.get(budget.categoryId) ?? null : null,
      referenceDate,
    }),
  );

  const statusRank: Record<BudgetHealthStatus, number> = {
    exceeded: 0,
    warning: 1,
    healthy: 2,
  };

  items.sort((a, b) => {
    const aOverall = a.budget.categoryId === null;
    const bOverall = b.budget.categoryId === null;
    if (aOverall !== bOverall) return aOverall ? -1 : 1;
    if (statusRank[a.status] !== statusRank[b.status]) {
      return statusRank[a.status] - statusRank[b.status];
    }
    if (b.percentageUsed !== a.percentageUsed) {
      return b.percentageUsed - a.percentageUsed;
    }
    return (a.categoryName ?? '').localeCompare(b.categoryName ?? '');
  });

  let exceededCount = 0;
  let warningCount = 0;
  let healthyCount = 0;
  for (const item of items) {
    if (item.status === 'exceeded') exceededCount += 1;
    else if (item.status === 'warning') warningCount += 1;
    else healthyCount += 1;
  }

  return {
    currencyCode: normalizedCurrency,
    referenceDate,
    items,
    activeCount: items.length,
    exceededCount,
    warningCount,
    healthyCount,
  };
}

export function buildRecentActivityFeed(params: {
  transactions: readonly Transaction[];
  transfers: readonly Transfer[];
  currencyCode?: string | null;
  limit?: number;
}): RecentActivityItem[] {
  const targetCurrency = params.currencyCode
    ? params.currencyCode.trim().toUpperCase()
    : null;
  const combined: RecentActivityItem[] = [];

  for (const tx of params.transactions) {
    if (
      targetCurrency &&
      (tx.currencyCode || targetCurrency).trim().toUpperCase() !== targetCurrency
    ) {
      continue;
    }
    combined.push({
      kind: 'transaction',
      id: `tx:${tx.id}`,
      date: tx.transactionDate,
      createdAt: tx.createdAt,
      transaction: tx,
    });
  }

  for (const tr of params.transfers) {
    if (
      targetCurrency &&
      (tr.currencyCode || targetCurrency).trim().toUpperCase() !== targetCurrency
    ) {
      continue;
    }
    combined.push({
      kind: 'transfer',
      id: `tr:${tr.id}`,
      date: tr.transferDate,
      createdAt: tr.createdAt,
      transfer: tr,
    });
  }

  combined.sort((a, b) => {
    const dateCmp = b.date.localeCompare(a.date);
    if (dateCmp !== 0) return dateCmp;
    const createdCmp = b.createdAt.localeCompare(a.createdAt);
    if (createdCmp !== 0) return createdCmp;
    return b.id.localeCompare(a.id);
  });

  if (typeof params.limit === 'number' && params.limit >= 0) {
    return combined.slice(0, params.limit);
  }
  return combined;
}

