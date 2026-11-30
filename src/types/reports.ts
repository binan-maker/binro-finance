import type { Account, Budget, SavingsPot, Transaction, Transfer } from './models';

export type ReportPeriod = 'daily' | 'weekly' | 'monthly' | 'yearly' | 'custom';
export type ReportPeriodPreset =
  | 'today'
  | 'last_7'
  | 'last_30'
  | 'this_month'
  | 'this_year'
  | 'all_time'
  | 'custom';
export type ReportGranularity = 'daily' | 'weekly' | 'monthly';
export type DashboardPeriod = 'this_month' | 'this_year' | 'last_30' | 'all_time' | 'this_week';

export type DateFilterPreset =
  | 'today'
  | 'yesterday'
  | 'last_7'
  | 'last_30'
  | 'this_month'
  | 'this_year'
  | 'all_time'
  | 'custom';

export type TransactionSortBy =
  | 'newest'
  | 'oldest'
  | 'highest_amount'
  | 'lowest_amount';

export interface TransactionFilterState {
  datePreset: DateFilterPreset;
  customStartDate: string;
  customEndDate: string;
  selectedYears: number[]; // empty = all years
  categoryIds: string[]; // empty = all categories
  paymentMethodIds: string[]; // empty = all payment methods
  tagIds: string[]; // empty = all tags
  currencyCode: string | 'all';
  sortBy: TransactionSortBy;
}

export interface CurrencySummary {
  currencyCode: string;
  openingBalanceMinor: number;
  totalIncomeMinor: number;
  totalExpensesMinor: number;
  netMovementMinor: number;
  currentBalanceMinor: number;
}

export interface FinancialSummary {
  currencyCode: string;
  openingBalanceMinor: number;
  totalIncomeMinor: number;
  totalExpensesMinor: number;
  netMovementMinor: number;
  currentBalanceMinor: number;
}

export interface PeriodComparison {
  currentValueMinor: number;
  previousValueMinor: number;
  percentageChange: number | null; // null when previous period has zero baseline
  direction: 'up' | 'down' | 'flat';
  comparisonLabel: string;
}

export interface TrendPoint {
  label: string;
  date: string;
  valueMinor: number;
}

export interface CategoryBreakdownItem {
  categoryId: string | null;
  categoryName: string;
  color: string;
  icon: string;
  totalMinor: number;
  percentage: number;
  transactionCount: number;
}

export interface DailyTotalItem {
  date: string; // YYYY-MM-DD
  incomeMinor: number;
  expenseMinor: number;
  netMinor: number;
  transactionCount: number;
}

export interface PeriodSummary {
  currencyCode: string;
  startDate: string;
  endDate: string;
  totalIncomeMinor: number;
  totalExpensesMinor: number;
  netMovementMinor: number;
  transactionCount: number;
  averageDailyExpenseMinor: number;
  highestSpendingDay: { date: string; amountMinor: number } | null;
  highestSpendingCategory: CategoryBreakdownItem | null;
  categoryBreakdown: CategoryBreakdownItem[];
  dailyTotals: DailyTotalItem[];
}

export interface ComparisonBucket {
  key: string;
  label: string;
  incomeMinor: number;
  expenseMinor: number;
}

export type TrendBucketMode = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface SpendingTrendPoint {
  key: string;
  label: string;
  detailLabel: string;
  amountMinor: number;
}

export interface SpendingTrendSeries {
  mode: TrendBucketMode;
  subtitle: string;
  points: SpendingTrendPoint[];
}

export interface LargestExpenseInsight {
  id: string;
  title: string;
  amountMinor: number;
  transactionDate: string;
  categoryName: string;
}

export interface ReportAnalytics {
  currencyCode: string;
  startDate: string;
  endDate: string;
  totalIncomeMinor: number;
  totalExpensesMinor: number;
  netMovementMinor: number;
  transactionCount: number;
  incomeTransactionCount: number;
  expenseTransactionCount: number;
  averageDailyExpenseMinor: number;
  highestSpendingDay: { date: string; amountMinor: number } | null;
  highestSpendingCategory: CategoryBreakdownItem | null;
  largestExpenseTransaction: LargestExpenseInsight | null;
  categoryBreakdown: CategoryBreakdownItem[];
  comparisonBuckets: ComparisonBucket[];
  spendingTrend: SpendingTrendSeries;
}

export type BudgetHealthStatus = 'healthy' | 'warning' | 'exceeded';

export interface BudgetProgress {
  budget: Budget;
  categoryName: string | null;
  categoryColor: string | null;
  categoryIcon: string | null;
  categoryImageUri: string | null;
  periodStartDate: string;
  periodEndDate: string;
  nextPeriodStartDate: string | null;
  nextPeriodEndDate: string | null;
  monthlyContributionMinor: number | null;
  dailyAverageSpentMinor: number;
  spentMinor: number;
  remainingMinor: number;
  percentageUsed: number;
  isExceeded: boolean;
  status: BudgetHealthStatus;
}

export interface BudgetOverviewStats {
  currencyCode: string;
  periodStartDate: string;
  periodEndDate: string;
  totalBudgetMinor: number;
  totalSpentMinor: number;
  remainingMinor: number;
  percentageUsed: number;
  status: BudgetHealthStatus;
  hasAnyBudget: boolean;
  hasExpenseData: boolean;
  dailyAverageSpentMinor: number;
  highestSpendingCategory: CategoryBreakdownItem | null;
  spendingTrend: SpendingTrendSeries;
  monthlyContributionMinor: number | null;
}

export interface AccountBalanceSummary {
  account: Account;
  currencyCode: string;
  openingBalanceMinor: number;
  openingDebtMinor: number;
  creditLimitMinor: number | null;
  totalIncomeMinor: number;
  totalExpensesMinor: number;
  outgoingTransfersMinor: number;
  incomingTransfersMinor: number;
  netMovementMinor: number;
  transactionCount: number;
  assetBalanceMinor: number;
  debtMinor: number;
  creditSurplusMinor: number;
  rawDebtMinor: number;
  signedNetMinor: number;
}

export interface CurrencyAccountsSummary {
  currencyCode: string;
  accounts: AccountBalanceSummary[];
  totalAssetsMinor: number;
  totalDebtMinor: number;
  totalCreditSurplusMinor: number;
  netPositionMinor: number;
  activeAccountCount: number;
  archivedAccountCount: number;
  creditCardCount: number;
}

export interface PotAccountBackingBreakdown {
  accountId: string;
  accountName: string;
  accountType: Account['type'];
  isArchived: boolean;
  reservedMinor: number;
}

export interface SavingsPotSummary {
  pot: SavingsPot;
  currencyCode: string;
  currentBalanceMinor: number;
  targetAmountMinor: number | null;
  remainingToTargetMinor: number | null;
  overTargetMinor: number;
  progressPercent: number;
  isGoalReached: boolean;
  backingAccounts: PotAccountBackingBreakdown[];
  operationCount: number;
  lastActivityDate: string | null;
}

export interface AccountPotReservationItem {
  potId: string;
  potName: string;
  potIcon: string;
  potColor: string;
  isArchived: boolean;
  reservedMinor: number;
}

export interface AccountReservationSummary {
  accountId: string;
  currencyCode: string;
  actualBalanceMinor: number;
  reservedInPotsMinor: number;
  unreservedAvailableMinor: number;
  isOverReserved: boolean;
  overReservedMinor: number;
  potBreakdown: AccountPotReservationItem[];
}

export interface CurrencyPotsSummary {
  currencyCode: string;
  pots: SavingsPotSummary[];
  totalReservedMinor: number;
  totalAssetsMinor: number;
  totalUnreservedAssetsMinor: number;
  isOverReserved: boolean;
  overReservedAccountCount: number;
  totalOverReservedMinor: number;
  activePotCount: number;
  archivedPotCount: number;
}

export interface DashboardAccountItem {
  account: Account;
  currencyCode: string;
  actualBalanceMinor: number;
  assetBalanceMinor: number;
  debtMinor: number;
  creditSurplusMinor: number;
  creditLimitMinor: number | null;
  reservedInPotsMinor: number;
  unreservedAvailableMinor: number;
  isOverReserved: boolean;
  overReservedMinor: number;
}

export interface DashboardFinancialOverview {
  currencyCode: string;
  netWorthMinor: number;
  totalAssetsMinor: number;
  totalDebtMinor: number;
  totalCreditSurplusMinor: number;
  totalReservedMinor: number;
  totalUnreservedAssetsMinor: number;
  isOverReserved: boolean;
  overReservedAccountCount: number;
  totalOverReservedMinor: number;
  activeAccountCount: number;
  archivedAccountCount: number;
  excludedFromNetWorthCount: number;
  creditCardCount: number;
  accounts: DashboardAccountItem[];
}

export interface ReportPeriodComparison {
  currencyCode: string;
  currentStartDate: string;
  currentEndDate: string;
  previousStartDate: string;
  previousEndDate: string;
  comparisonLabel: string;
  currentExpensesMinor: number;
  previousExpensesMinor: number;
  expenseDiffMinor: number;
  expensePercentageChange: number | null;
  expenseDirection: 'up' | 'down' | 'flat';
  currentIncomeMinor: number;
  previousIncomeMinor: number;
  incomeDiffMinor: number;
  currentNetMinor: number;
  previousNetMinor: number;
}

export interface AccountActivityItem {
  account: Account;
  currencyCode: string;
  currentBalanceMinor: number;
  currentAssetBalanceMinor: number;
  currentDebtMinor: number;
  currentCreditSurplusMinor: number;
  creditLimitMinor: number | null;
  reservedInPotsMinor: number;
  unreservedAvailableMinor: number;
  isOverReserved: boolean;
  overReservedMinor: number;
  periodIncomeMinor: number;
  periodExpenseMinor: number;
  periodTransfersInMinor: number;
  periodTransfersOutMinor: number;
  periodCardRepaymentsInMinor: number;
  periodCardRepaymentsOutMinor: number;
  periodNetFlowMinor: number;
  periodTransactionCount: number;
  periodTransferCount: number;
}

export interface AccountActivityReport {
  currencyCode: string;
  startDate: string;
  endDate: string;
  items: AccountActivityItem[];
  totalPeriodIncomeMinor: number;
  totalPeriodExpenseMinor: number;
  totalPeriodTransfersMinor: number;
  totalPeriodRepaymentsMinor: number;
  totalTransactionCount: number;
  totalTransferCount: number;
  activeAccountCount: number;
}

export interface SavingsPotPeriodItem {
  summary: SavingsPotSummary;
  periodAllocatedMinor: number;
  periodReleasedMinor: number;
  periodMovedInMinor: number;
  periodMovedOutMinor: number;
  periodExpenseSpendMinor: number;
  periodNetChangeMinor: number;
  periodOperationCount: number;
}

export interface SavingsReport {
  currencyCode: string;
  startDate: string;
  endDate: string;
  potsSummary: CurrencyPotsSummary;
  items: SavingsPotPeriodItem[];
  totalAllocatedInPeriodMinor: number;
  totalReleasedInPeriodMinor: number;
  totalMovedInPeriodMinor: number;
  totalExpenseSpendInPeriodMinor: number;
  netSavingsChangeInPeriodMinor: number;
  totalTargetMinor: number;
  totalReservedOnTargetedPotsMinor: number;
  potsWithTargetCount: number;
  periodOperationCount: number;
}

export interface ActiveBudgetsReport {
  currencyCode: string;
  referenceDate: string;
  items: BudgetProgress[];
  activeCount: number;
  exceededCount: number;
  warningCount: number;
  healthyCount: number;
}

export type RecentActivityItem =
  | {
      kind: 'transaction';
      id: string;
      date: string;
      createdAt: string;
      transaction: Transaction;
    }
  | {
      kind: 'transfer';
      id: string;
      date: string;
      createdAt: string;
      transfer: Transfer;
    };

