import Ionicons from '@expo/vector-icons/Ionicons';
import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';

import {
  AppCard,
  AppHeader,
  AppScreen,
  BottomSheetModal,
  CategoryIcon,
  EmptyState,
  ErrorState,
  LoadingState,
  SegmentedControl,
  type SegmentOption,
} from '@/components/common';
import { DateRangePicker } from '@/components/forms/DateRangePicker';
import {
  CategoryDonutChart,
  DynamicSpendingTrendChart,
  IncomeExpenseComparisonChart,
} from '@/components/reports/Charts';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  buildAccountActivityReport,
  buildActiveBudgetsReport,
  buildReportAnalytics,
  buildSavingsReport,
  calculateReportPeriodComparison,
  getDistinctTransactionCurrencies,
} from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import type { BudgetPeriod } from '@/types/models';
import type { ReportGranularity, ReportPeriodPreset } from '@/types/reports';
import { ACCOUNT_TYPE_LABELS } from '@/utils/accountSelection';
import {
  addDaysToISODate,
  formatDateForDisplay,
  getTodayISODate,
  resolveDatePresetRange,
} from '@/utils/date';
import { formatMoney } from '@/utils/money';

type ReportSectionFilter = 'all' | 'cash_flow' | 'accounts' | 'savings' | 'budgets';

const SECTION_TABS: readonly { value: ReportSectionFilter; label: string }[] = [
  { value: 'all', label: 'All Reports' },
  { value: 'cash_flow', label: 'Cash Flow' },
  { value: 'accounts', label: 'Accounts' },
  { value: 'savings', label: 'Savings' },
  { value: 'budgets', label: 'Budgets' },
];

const PERIOD_PRESETS: readonly { value: ReportPeriodPreset; label: string }[] = [
  { value: 'today', label: 'Today' },
  { value: 'last_7', label: 'Last 7 Days' },
  { value: 'last_30', label: 'Last 30 Days' },
  { value: 'this_month', label: 'This Month' },
  { value: 'this_year', label: 'This Year' },
  { value: 'all_time', label: 'All Time' },
  { value: 'custom', label: 'Custom' },
];

const GRANULARITY_OPTIONS: readonly SegmentOption<ReportGranularity>[] = [
  { label: 'Daily', value: 'daily' },
  { label: 'Weekly', value: 'weekly' },
  { label: 'Monthly', value: 'monthly' },
];

const BUDGET_PERIOD_LABELS: Record<BudgetPeriod, string> = {
  monthly: 'Monthly',
  biweekly: 'Every 2 Weeks',
  yearly: 'Yearly',
};

export default function ReportsScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { width } = useWindowDimensions();

  const isInitialized = useAppStore((s) => s.isInitialized);
  const error = useAppStore((s) => s.error);
  const refreshData = useAppStore((s) => s.refreshData);

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const categories = useAppStore((s) => s.categories);
  const currencies = useAppStore((s) => s.currencies);
  const transactions = useAppStore((s) => s.transactions);
  const transfers = useAppStore((s) => s.transfers);
  const savingsPots = useAppStore((s) => s.savingsPots);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const budgets = useAppStore((s) => s.budgets);

  const today = getTodayISODate();
  const [sectionFilter, setSectionFilter] = useState<ReportSectionFilter>('all');
  const [periodPreset, setPeriodPreset] = useState<ReportPeriodPreset>('last_7');
  const [customStart, setCustomStart] = useState(addDaysToISODate(today, -29));
  const [customEnd, setCustomEnd] = useState(today);
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [categoryPickerVisible, setCategoryPickerVisible] = useState(false);
  const [periodPickerVisible, setPeriodPickerVisible] = useState(false);
  const [granularity, setGranularity] = useState<ReportGranularity>('daily');
  const [selectedCurrency, setSelectedCurrency] = useState<string | null>(null);
  const [breakdownExpanded, setBreakdownExpanded] = useState(false);

  const isCompact = width < 360;

  const availableCurrencies = useMemo(
    () =>
      getDistinctTransactionCurrencies(
        transactions,
        settings.currencyCode,
        settings.openingBalanceCurrencyCode,
        accounts,
        {
          transfers,
          pots: savingsPots,
          budgets,
        },
      ),
    [
      transactions,
      settings.currencyCode,
      settings.openingBalanceCurrencyCode,
      accounts,
      transfers,
      savingsPots,
      budgets,
    ],
  );

  const activeCurrencyCode =
    selectedCurrency && availableCurrencies.includes(selectedCurrency)
      ? selectedCurrency
      : settings.currencyCode;

  const earliestActivityDate = useMemo(() => {
    const target = activeCurrencyCode.toUpperCase();
    let min = today;
    for (const tx of transactions) {
      if (tx.currencyCode.toUpperCase() === target && tx.transactionDate < min) {
        min = tx.transactionDate;
      }
    }
    for (const tr of transfers) {
      if (tr.currencyCode.toUpperCase() === target && tr.transferDate < min) {
        min = tr.transferDate;
      }
    }
    for (const op of savingsPotOperations) {
      if (
        (op.currencyCode || target).toUpperCase() === target &&
        op.operationDate < min
      ) {
        min = op.operationDate;
      }
    }
    return min;
  }, [transactions, transfers, savingsPotOperations, activeCurrencyCode, today]);

  const { startDate, endDate } = useMemo(() => {
    const resolved = resolveDatePresetRange({
      preset: periodPreset,
      referenceToday: today,
      customStartDate: customStart,
      customEndDate: customEnd,
      earliestTransactionDate: earliestActivityDate,
    });
    return {
      startDate: resolved.startDate ?? today,
      endDate: resolved.endDate ?? today,
    };
  }, [periodPreset, today, customStart, customEnd, earliestActivityDate]);

  const analytics = useMemo(
    () =>
      buildReportAnalytics({
        transactions,
        categories,
        currencyCode: activeCurrencyCode,
        startDate,
        endDate,
        categoryId: selectedCategoryId,
        granularity,
      }),
    [
      transactions,
      categories,
      activeCurrencyCode,
      startDate,
      endDate,
      selectedCategoryId,
      granularity,
    ],
  );

  const periodComparison = useMemo(
    () =>
      calculateReportPeriodComparison({
        transactions,
        categories,
        currencyCode: activeCurrencyCode,
        startDate,
        endDate,
        categoryId: selectedCategoryId,
        preset: periodPreset,
        referenceToday: today,
      }),
    [
      transactions,
      categories,
      activeCurrencyCode,
      startDate,
      endDate,
      selectedCategoryId,
      periodPreset,
      today,
    ],
  );

  const accountActivityReport = useMemo(
    () =>
      buildAccountActivityReport({
        accounts,
        transactions,
        transfers,
        potOperations: savingsPotOperations,
        currencyCode: activeCurrencyCode,
        startDate,
        endDate,
      }),
    [
      accounts,
      transactions,
      transfers,
      savingsPotOperations,
      activeCurrencyCode,
      startDate,
      endDate,
    ],
  );

  const savingsReport = useMemo(
    () =>
      buildSavingsReport({
        pots: savingsPots,
        potOperations: savingsPotOperations,
        accounts,
        transactions,
        transfers,
        currencyCode: activeCurrencyCode,
        startDate,
        endDate,
      }),
    [
      savingsPots,
      savingsPotOperations,
      accounts,
      transactions,
      transfers,
      activeCurrencyCode,
      startDate,
      endDate,
    ],
  );

  const budgetsReport = useMemo(
    () =>
      buildActiveBudgetsReport({
        budgets,
        transactions,
        categories,
        currencyCode: activeCurrencyCode,
        referenceDate: today,
      }),
    [budgets, transactions, categories, activeCurrencyCode, today],
  );

  const categoryMap = useMemo(
    () => new Map(categories.map((c) => [c.id, c])),
    [categories],
  );

  const selectedCategory = useMemo(
    () =>
      selectedCategoryId ? (categoryMap.get(selectedCategoryId) ?? null) : null,
    [categoryMap, selectedCategoryId],
  );

  const orderedCategories = useMemo(
    () =>
      [...categories].sort((a, b) => {
        if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
        return a.name.localeCompare(b.name);
      }),
    [categories],
  );

  if (!isInitialized) {
    return (
      <AppScreen scrollable={false}>
        <LoadingState message="Preparing financial reports..." />
      </AppScreen>
    );
  }

  if (error) {
    return (
      <AppScreen scrollable={false}>
        <ErrorState
          title="Unable to load reports"
          message={error}
          onRetry={() => void refreshData()}
        />
      </AppScreen>
    );
  }

  const visibleBreakdown = breakdownExpanded
    ? analytics.categoryBreakdown
    : analytics.categoryBreakdown.slice(0, 5);

  const activePeriodLabel =
    PERIOD_PRESETS.find((p) => p.value === periodPreset)?.label ?? 'Last 7 Days';

  let trendText = 'Steady';
  let trendColor: string = theme.textSecondary;
  let compareText = 'No prior data';
  if (periodComparison === null) {
    trendText = 'All history';
    compareText = 'No baseline for All Time';
  } else if (periodComparison.previousExpensesMinor > 0) {
    const diff = periodComparison.expenseDiffMinor;
    const pct = Math.abs(Math.round(periodComparison.expensePercentageChange ?? 0));
    if (diff > 0) {
      trendText = `Up ${pct}% (${periodComparison.comparisonLabel})`;
      trendColor = theme.expense;
      compareText = `+${formatMoney(diff, activeCurrencyCode, { catalog: currencies })}`;
    } else if (diff < 0) {
      trendText = `Down ${pct}% (${periodComparison.comparisonLabel})`;
      trendColor = theme.income;
      compareText = `-${formatMoney(Math.abs(diff), activeCurrencyCode, { catalog: currencies })}`;
    } else {
      trendText = `Unchanged (${periodComparison.comparisonLabel})`;
      compareText = formatMoney(periodComparison.previousExpensesMinor, activeCurrencyCode, {
        catalog: currencies,
      });
    }
  } else if (periodComparison.currentExpensesMinor > 0) {
    trendText = `New spending (${periodComparison.comparisonLabel})`;
    trendColor = theme.expense;
    compareText = `Prior: ${formatMoney(0, activeCurrencyCode, { catalog: currencies })}`;
  } else {
    trendText = 'No spending';
    compareText = `Prior: ${formatMoney(0, activeCurrencyCode, { catalog: currencies })}`;
  }

  let alertText = 'On track';
  let alertColor: string = theme.income;
  if (
    analytics.totalExpensesMinor > analytics.totalIncomeMinor &&
    analytics.totalExpensesMinor > 0
  ) {
    alertText = 'Over income';
    alertColor = theme.expense;
  } else if (
    analytics.highestSpendingCategory &&
    analytics.highestSpendingCategory.percentage >= 50
  ) {
    alertText = `${Math.round(analytics.highestSpendingCategory.percentage)}% in ${analytics.highestSpendingCategory.categoryName}`;
    alertColor = theme.warning;
  }

  const showCashFlow = sectionFilter === 'all' || sectionFilter === 'cash_flow';
  const showAccounts = sectionFilter === 'all' || sectionFilter === 'accounts';
  const showSavings = sectionFilter === 'all' || sectionFilter === 'savings';
  const showBudgets = sectionFilter === 'all' || sectionFilter === 'budgets';

  return (
    <AppScreen>
      <AppHeader
        title="Reports"
        leftAction={
          <Pressable
            onPress={() => router.push('/budgets')}
            accessibilityRole="button"
            accessibilityLabel="Open Budgets"
            style={({ pressed }) => [
              styles.headerBadge,
              { backgroundColor: theme.primarySoft, borderColor: theme.border },
              pressed && styles.pressed,
            ]}>
            <Ionicons name="pie-chart-outline" size={16} color={theme.primary} />
            <Text style={[styles.headerBadgeText, { color: theme.primary }]}>
              Budgets
            </Text>
          </Pressable>
        }
        rightAction={
          <Pressable
            onPress={() => router.push('/calendar')}
            accessibilityRole="button"
            accessibilityLabel="Open Calendar"
            style={({ pressed }) => [
              styles.headerIconBtn,
              { backgroundColor: theme.surface, borderColor: theme.border },
              pressed && styles.pressed,
            ]}>
            <Ionicons name="calendar-outline" size={18} color={theme.text} />
          </Pressable>
        }
      />

      {availableCurrencies.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.horizontalRow}>
          {availableCurrencies.map((code) => {
            const selected = code === activeCurrencyCode;
            return (
              <Pressable
                key={code}
                onPress={() => setSelectedCurrency(code)}
                accessibilityRole="button"
                accessibilityLabel={`Filter reports by ${code}`}
                style={[
                  styles.chip,
                  {
                    backgroundColor: selected ? theme.primary : theme.surface,
                    borderColor: selected ? theme.primary : theme.border,
                  },
                ]}>
                <Text
                  style={[
                    styles.chipText,
                    { color: selected ? theme.primaryText : theme.text },
                  ]}>
                  {code}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Report Section Focus Switcher */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.horizontalRow}>
        {SECTION_TABS.map((tab) => {
          const selected = tab.value === sectionFilter;
          return (
            <Pressable
              key={tab.value}
              onPress={() => setSectionFilter(tab.value)}
              accessibilityRole="button"
              accessibilityLabel={`Show ${tab.label}`}
              style={[
                styles.chip,
                {
                  backgroundColor: selected ? theme.primarySoft : theme.surface,
                  borderColor: selected ? theme.primary : theme.border,
                },
              ]}>
              <Text
                style={[
                  styles.chipText,
                  { color: selected ? theme.primary : theme.textSecondary },
                ]}>
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {/* Shared Period & Category Filter Card */}
      <AppCard>
        <View style={styles.selectorRow}>
          <Pressable
            onPress={() => setPeriodPickerVisible(true)}
            accessibilityRole="button"
            accessibilityLabel={`Period: ${activePeriodLabel}`}
            style={({ pressed }) => [
              styles.selectorTrigger,
              { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
              pressed && styles.pressed,
            ]}>
            <Ionicons name="time-outline" size={15} color={theme.primary} />
            <Text style={[styles.selectorText, { color: theme.text }]} numberOfLines={1}>
              {activePeriodLabel}
            </Text>
            <Ionicons name="chevron-down" size={15} color={theme.textSecondary} />
          </Pressable>

          <Pressable
            onPress={() => setCategoryPickerVisible(true)}
            accessibilityRole="button"
            accessibilityLabel="Filter report by category"
            style={({ pressed }) => [
              styles.selectorTrigger,
              {
                backgroundColor: selectedCategory
                  ? theme.primarySoft
                  : theme.surfaceElevated,
                borderColor: selectedCategory ? theme.primary : theme.border,
              },
              pressed && styles.pressed,
            ]}>
            {selectedCategory ? (
              <View
                style={[styles.catDot, { backgroundColor: selectedCategory.color }]}
              />
            ) : (
              <Ionicons name="pricetag-outline" size={15} color={theme.textSecondary} />
            )}
            <Text
              style={[
                styles.selectorText,
                { color: selectedCategory ? theme.primary : theme.text },
              ]}
              numberOfLines={1}>
              {selectedCategory ? selectedCategory.name : 'All Categories'}
            </Text>
            <Ionicons
              name="chevron-down"
              size={15}
              color={selectedCategory ? theme.primary : theme.textSecondary}
            />
          </Pressable>
        </View>

        <Text style={[styles.dateSpanNote, { color: theme.textSecondary }]}>
          {formatDateForDisplay(startDate, settings.dateFormat)} –{' '}
          {formatDateForDisplay(endDate, settings.dateFormat)}
        </Text>

        {periodPreset === 'custom' ? (
          <View style={styles.customRangeWrap}>
            <DateRangePicker
              startDate={customStart}
              endDate={customEnd}
              dateFormat={settings.dateFormat}
              onChange={({ startDate: s, endDate: e }) => {
                setCustomStart(s);
                setCustomEnd(e);
              }}
            />
          </View>
        ) : null}

        {showCashFlow && analytics.transactionCount > 0 ? (
          <>
            <View style={[styles.summaryDividerH, { backgroundColor: theme.border }]} />
            <View style={styles.summaryRow}>
              <View style={styles.summaryTile}>
                <Text style={[styles.summaryLabel, { color: theme.textSecondary }]}>
                  Income
                </Text>
                <Text
                  style={[
                    styles.summaryValue,
                    { color: theme.income, fontSize: isCompact ? 15 : 17 },
                  ]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.55}>
                  {formatMoney(analytics.totalIncomeMinor, activeCurrencyCode, {
                    catalog: currencies,
                  })}
                </Text>
              </View>

              <View style={[styles.summaryDivider, { backgroundColor: theme.border }]} />

              <View style={styles.summaryTile}>
                <Text style={[styles.summaryLabel, { color: theme.textSecondary }]}>
                  Expenses
                </Text>
                <Text
                  style={[
                    styles.summaryValue,
                    { color: theme.expense, fontSize: isCompact ? 15 : 17 },
                  ]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.55}>
                  {formatMoney(analytics.totalExpensesMinor, activeCurrencyCode, {
                    catalog: currencies,
                  })}
                </Text>
              </View>

              <View style={[styles.summaryDivider, { backgroundColor: theme.border }]} />

              <View style={styles.summaryTile}>
                <Text style={[styles.summaryLabel, { color: theme.textSecondary }]}>
                  Net Flow
                </Text>
                <Text
                  style={[
                    styles.summaryValue,
                    {
                      color:
                        analytics.netMovementMinor >= 0
                          ? theme.income
                          : theme.expense,
                      fontSize: isCompact ? 15 : 17,
                    },
                  ]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.55}>
                  {formatMoney(analytics.netMovementMinor, activeCurrencyCode, {
                    showSign: true,
                    catalog: currencies,
                  })}
                </Text>
              </View>
            </View>

            <View style={[styles.summaryDividerH, { backgroundColor: theme.border }]} />

            <IncomeExpenseComparisonChart
              buckets={analytics.comparisonBuckets}
              currencyCode={activeCurrencyCode}
              catalog={currencies}
            />
          </>
        ) : null}
      </AppCard>

      {/* Cash Flow Reports (Spending Trend, Category Breakdown, Insights) */}
      {showCashFlow ? (
        analytics.transactionCount === 0 ? (
          <EmptyState
            icon="bar-chart-outline"
            title="No income or expenses in this period"
            description={
              selectedCategory
                ? `No ${activeCurrencyCode} transactions found for ${selectedCategory.name} in this range.`
                : `No ${activeCurrencyCode} income or expense transactions found in this date range.`
            }
            actionLabel={selectedCategory ? 'Show All Categories' : 'Add Transaction'}
            onAction={() => {
              if (selectedCategory) {
                setSelectedCategoryId(null);
              } else {
                router.push('/transactions/add');
              }
            }}
          />
        ) : (
          <>
            <SegmentedControl
              options={GRANULARITY_OPTIONS}
              value={granularity}
              onChange={setGranularity}
            />

            <AppCard>
              <Text style={[styles.sectionTitle, { color: theme.text }]}>
                Spending Trend
              </Text>
              <DynamicSpendingTrendChart
                trend={analytics.spendingTrend}
                currencyCode={activeCurrencyCode}
                catalog={currencies}
              />
            </AppCard>

            <AppCard>
              <View style={styles.sectionHeaderRow}>
                <Text style={[styles.sectionTitle, { color: theme.text }]}>
                  Spending by Category
                </Text>
                {analytics.categoryBreakdown.length > 5 ? (
                  <Pressable
                    onPress={() => setBreakdownExpanded((v) => !v)}
                    hitSlop={8}
                    accessibilityRole="button">
                    <Text style={[styles.seeAllText, { color: theme.primary }]}>
                      {breakdownExpanded ? 'Show Less' : 'See All'}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              <CategoryDonutChart
                items={analytics.categoryBreakdown}
                totalMinor={analytics.totalExpensesMinor}
                currencyCode={activeCurrencyCode}
                catalog={currencies}
                hideLegend
              />

              {analytics.categoryBreakdown.length > 0 ? (
                <View style={styles.rankedList}>
                  {visibleBreakdown.map((item) => {
                    const isCurrentCategory =
                      Boolean(item.categoryId) && item.categoryId === selectedCategoryId;
                    return (
                      <Pressable
                        key={item.categoryId ?? item.categoryName}
                        onPress={() => {
                          if (item.categoryId) {
                            setSelectedCategoryId((prev) =>
                              prev === item.categoryId ? null : item.categoryId,
                            );
                          }
                        }}
                        style={({ pressed }) => [
                          styles.rankedRow,
                          isCurrentCategory && {
                            backgroundColor: theme.primarySoft,
                            borderRadius: Radius.md,
                          },
                          pressed && styles.pressed,
                        ]}>
                        <CategoryIcon
                          icon={item.icon}
                          color={item.color}
                          imageUri={
                            item.categoryId
                              ? categoryMap.get(item.categoryId)?.imageUri
                              : undefined
                          }
                          size={34}
                        />
                        <View style={styles.rankedNameWrap}>
                          <Text
                            style={[styles.rankedName, { color: theme.text }]}
                            numberOfLines={1}>
                            {item.categoryName}
                          </Text>
                          <Text
                            style={[styles.rankedSub, { color: theme.textSecondary }]}>
                            {item.transactionCount}{' '}
                            {item.transactionCount === 1 ? 'expense' : 'expenses'}
                          </Text>
                        </View>
                        <View style={styles.rankedRight}>
                          <Text style={[styles.rankedAmt, { color: theme.text }]}>
                            {formatMoney(item.totalMinor, activeCurrencyCode, {
                              catalog: currencies,
                            })}
                          </Text>
                          <Text
                            style={[styles.rankedPct, { color: theme.textSecondary }]}>
                            {item.percentage.toFixed(1)}%
                          </Text>
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
            </AppCard>

            <AppCard>
              <Text style={[styles.sectionTitle, { color: theme.text }]}>
                Cash Flow Insights
              </Text>
              <View style={styles.insightsList}>
                <InsightRow
                  label="Spending"
                  value={
                    analytics.highestSpendingCategory
                      ? `${formatMoney(analytics.totalExpensesMinor, activeCurrencyCode, { catalog: currencies })} · ${analytics.highestSpendingCategory.categoryName}`
                      : formatMoney(analytics.totalExpensesMinor, activeCurrencyCode, {
                          catalog: currencies,
                        })
                  }
                />
                <View style={[styles.divider, { backgroundColor: theme.border }]} />

                <InsightRow
                  label="Net Cash Flow"
                  value={formatMoney(analytics.netMovementMinor, activeCurrencyCode, {
                    showSign: true,
                    catalog: currencies,
                  })}
                  valueColor={
                    analytics.netMovementMinor >= 0 ? theme.income : theme.expense
                  }
                />
                <View style={[styles.divider, { backgroundColor: theme.border }]} />

                <InsightRow
                  label="Income"
                  value={formatMoney(analytics.totalIncomeMinor, activeCurrencyCode, {
                    catalog: currencies,
                  })}
                  valueColor={theme.income}
                />
                <View style={[styles.divider, { backgroundColor: theme.border }]} />

                <InsightRow label="Trend" value={trendText} valueColor={trendColor} />
                <View style={[styles.divider, { backgroundColor: theme.border }]} />

                <InsightRow
                  label="Highest Day"
                  value={
                    analytics.highestSpendingDay
                      ? `${formatMoney(analytics.highestSpendingDay.amountMinor, activeCurrencyCode, { catalog: currencies })} · ${formatDateForDisplay(analytics.highestSpendingDay.date, settings.dateFormat)}`
                      : '—'
                  }
                />
                <View style={[styles.divider, { backgroundColor: theme.border }]} />

                {analytics.largestExpenseTransaction ? (
                  <>
                    <InsightRow
                      label="Largest Expense"
                      value={`${analytics.largestExpenseTransaction.title} · ${formatMoney(analytics.largestExpenseTransaction.amountMinor, activeCurrencyCode, { catalog: currencies })}`}
                    />
                    <View style={[styles.divider, { backgroundColor: theme.border }]} />
                  </>
                ) : null}

                <InsightRow
                  label="Daily Average"
                  value={`${formatMoney(analytics.averageDailyExpenseMinor, activeCurrencyCode, { catalog: currencies })}/day`}
                />
                <View style={[styles.divider, { backgroundColor: theme.border }]} />

                <InsightRow label="Prior Diff" value={compareText} />
                <View style={[styles.divider, { backgroundColor: theme.border }]} />

                <InsightRow label="Status" value={alertText} valueColor={alertColor} />
              </View>
            </AppCard>
          </>
        )
      ) : null}

      {/* Account Activity Report */}
      {showAccounts ? (
        <AppCard>
          <View style={styles.sectionHeaderRow}>
            <View>
              <Text style={[styles.sectionTitle, { color: theme.text }]}>
                Account Activity Report
              </Text>
              <Text style={[styles.sectionSub, { color: theme.textSecondary }]}>
                Transfers & repayments move money between accounts and are excluded from expenses
              </Text>
            </View>
            <Pressable
              onPress={() => router.push('/accounts')}
              hitSlop={8}
              accessibilityRole="button">
              <Text style={[styles.seeAllText, { color: theme.primary }]}>Accounts</Text>
            </Pressable>
          </View>

          {accountActivityReport.items.length === 0 ? (
            <EmptyState
              icon="wallet-outline"
              title={`No ${activeCurrencyCode} accounts yet`}
              description="Create an account to review balances, transfers, and repayments."
              actionLabel="Manage Accounts"
              onAction={() => router.push('/accounts')}
            />
          ) : (
            <>
              <View
                style={[
                  styles.metricsStrip,
                  { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
                ]}>
                <View style={styles.metricCell}>
                  <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                    Period Transfers
                  </Text>
                  <Text style={[styles.metricValue, { color: theme.text }]}>
                    {formatMoney(
                      accountActivityReport.totalPeriodTransfersMinor,
                      activeCurrencyCode,
                      { catalog: currencies },
                    )}
                  </Text>
                </View>
                <View style={styles.metricCell}>
                  <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                    Card Repayments
                  </Text>
                  <Text style={[styles.metricValue, { color: theme.text }]}>
                    {formatMoney(
                      accountActivityReport.totalPeriodRepaymentsMinor,
                      activeCurrencyCode,
                      { catalog: currencies },
                    )}
                  </Text>
                </View>
              </View>

              <View style={styles.reportStack}>
                {accountActivityReport.items.map((item) => {
                  const isCredit = item.account.type === 'credit_card';
                  return (
                    <Pressable
                      key={item.account.id}
                      onPress={() => router.push(`/accounts/${item.account.id}`)}
                      accessibilityRole="button"
                      style={({ pressed }) => [
                        styles.entityCard,
                        {
                          backgroundColor: theme.surfaceElevated,
                          borderColor: item.isOverReserved ? theme.warning : theme.border,
                        },
                        pressed && styles.pressed,
                      ]}>
                      <View style={styles.entityHeader}>
                        <View style={styles.entityTitleWrap}>
                          <Text
                            style={[styles.entityTitle, { color: theme.text }]}
                            numberOfLines={1}>
                            {item.account.name}
                          </Text>
                          <Text
                            style={[styles.entityType, { color: theme.textSecondary }]}>
                            {ACCOUNT_TYPE_LABELS[item.account.type]}
                            {item.account.isArchived ? ' · Archived' : ''}
                          </Text>
                        </View>
                        <View style={styles.entityBalanceWrap}>
                          <Text
                            style={[
                              styles.entityBalance,
                              {
                                color: isCredit
                                  ? item.currentDebtMinor > 0
                                    ? theme.expense
                                    : theme.income
                                  : item.currentAssetBalanceMinor < 0
                                    ? theme.expense
                                    : theme.text,
                              },
                            ]}>
                            {isCredit
                              ? item.currentDebtMinor > 0
                                ? formatMoney(item.currentDebtMinor, activeCurrencyCode, {
                                    catalog: currencies,
                                  })
                                : item.currentCreditSurplusMinor > 0
                                  ? `+${formatMoney(item.currentCreditSurplusMinor, activeCurrencyCode, { catalog: currencies })}`
                                  : formatMoney(0, activeCurrencyCode, {
                                      catalog: currencies,
                                    })
                              : formatMoney(
                                  item.currentAssetBalanceMinor,
                                  activeCurrencyCode,
                                  { catalog: currencies },
                                )}
                          </Text>
                          <Text
                            style={[
                              styles.entityBalanceLabel,
                              { color: theme.textSecondary },
                            ]}>
                            {isCredit
                              ? item.currentDebtMinor > 0
                                ? 'Current Debt'
                                : 'Card Balance'
                              : item.reservedInPotsMinor > 0
                                ? `Free ${formatMoney(item.unreservedAvailableMinor, activeCurrencyCode, { catalog: currencies })}`
                                : 'Current Balance'}
                          </Text>
                        </View>
                      </View>

                      <View style={styles.miniGrid}>
                        <MiniStat
                          label="Income"
                          value={formatMoney(item.periodIncomeMinor, activeCurrencyCode, {
                            catalog: currencies,
                          })}
                          color={theme.income}
                        />
                        <MiniStat
                          label="Expenses"
                          value={formatMoney(item.periodExpenseMinor, activeCurrencyCode, {
                            catalog: currencies,
                          })}
                          color={theme.expense}
                        />
                        <MiniStat
                          label="Transfers In"
                          value={formatMoney(
                            item.periodTransfersInMinor,
                            activeCurrencyCode,
                            { catalog: currencies },
                          )}
                        />
                        <MiniStat
                          label="Transfers Out"
                          value={formatMoney(
                            item.periodTransfersOutMinor,
                            activeCurrencyCode,
                            { catalog: currencies },
                          )}
                        />
                        {(item.periodCardRepaymentsInMinor > 0 ||
                          item.periodCardRepaymentsOutMinor > 0 ||
                          isCredit) ? (
                          <MiniStat
                            label={isCredit ? 'Repaid' : 'Card Repay'}
                            value={formatMoney(
                              isCredit
                                ? item.periodCardRepaymentsInMinor
                                : item.periodCardRepaymentsOutMinor,
                              activeCurrencyCode,
                              { catalog: currencies },
                            )}
                          />
                        ) : null}
                        <MiniStat
                          label="Period Flow"
                          value={formatMoney(item.periodNetFlowMinor, activeCurrencyCode, {
                            showSign: item.periodNetFlowMinor !== 0,
                            catalog: currencies,
                          })}
                          color={
                            item.periodNetFlowMinor > 0
                              ? theme.income
                              : item.periodNetFlowMinor < 0
                                ? theme.expense
                                : theme.textSecondary
                          }
                        />
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </>
          )}
        </AppCard>
      ) : null}

      {/* Savings Report */}
      {showSavings ? (
        <AppCard>
          <View style={styles.sectionHeaderRow}>
            <View>
              <Text style={[styles.sectionTitle, { color: theme.text }]}>
                Savings Report
              </Text>
              <Text style={[styles.sectionSub, { color: theme.textSecondary }]}>
                Pots reserve existing account assets and never inflate net worth
              </Text>
            </View>
            <Pressable
              onPress={() => router.push('/pots')}
              hitSlop={8}
              accessibilityRole="button">
              <Text style={[styles.seeAllText, { color: theme.primary }]}>Pots</Text>
            </Pressable>
          </View>

          <View
            style={[
              styles.metricsStrip,
              { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
            ]}>
            <View style={styles.metricCell}>
              <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                Total Reserved
              </Text>
              <Text style={[styles.metricValue, { color: theme.primary }]}>
                {formatMoney(
                  savingsReport.potsSummary.totalReservedMinor,
                  activeCurrencyCode,
                  { catalog: currencies },
                )}
              </Text>
            </View>
            <View style={styles.metricCell}>
              <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                Unreserved Free
              </Text>
              <Text
                style={[
                  styles.metricValue,
                  {
                    color:
                      savingsReport.potsSummary.totalUnreservedAssetsMinor < 0
                        ? theme.expense
                        : theme.income,
                  },
                ]}>
                {formatMoney(
                  savingsReport.potsSummary.totalUnreservedAssetsMinor,
                  activeCurrencyCode,
                  { catalog: currencies },
                )}
              </Text>
            </View>
            <View style={styles.metricCell}>
              <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                Period Allocated
              </Text>
              <Text style={[styles.metricValue, { color: theme.text }]}>
                {formatMoney(
                  savingsReport.totalAllocatedInPeriodMinor,
                  activeCurrencyCode,
                  { catalog: currencies },
                )}
              </Text>
            </View>
            <View style={styles.metricCell}>
              <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                Released / Pot Spend
              </Text>
              <Text style={[styles.metricValue, { color: theme.text }]}>
                {formatMoney(
                  savingsReport.totalReleasedInPeriodMinor +
                    savingsReport.totalExpenseSpendInPeriodMinor,
                  activeCurrencyCode,
                  { catalog: currencies },
                )}
              </Text>
            </View>
          </View>

          {savingsReport.potsSummary.isOverReserved ? (
            <View
              style={[
                styles.warningBanner,
                { backgroundColor: theme.warningSoft, borderColor: theme.warning },
              ]}>
              <Ionicons name="warning-outline" size={16} color={theme.warning} />
              <Text style={[styles.warningBannerText, { color: theme.text }]}>
                Over-reserved by{' '}
                {formatMoney(
                  savingsReport.potsSummary.totalOverReservedMinor,
                  activeCurrencyCode,
                  { catalog: currencies },
                )}{' '}
                across {savingsReport.potsSummary.overReservedAccountCount}{' '}
                {savingsReport.potsSummary.overReservedAccountCount === 1
                  ? 'account'
                  : 'accounts'}
                .
              </Text>
            </View>
          ) : null}

          {savingsReport.items.length === 0 ? (
            <EmptyState
              icon="sparkles-outline"
              title={`No ${activeCurrencyCode} savings pots yet`}
              description="Create a virtual savings pot to track allocations and goal progress."
              actionLabel="Create Pot"
              onAction={() => router.push('/pots/new')}
            />
          ) : (
            <View style={styles.reportStack}>
              {savingsReport.items.map((item) => {
                const { summary } = item;
                const hasTarget =
                  summary.targetAmountMinor !== null && summary.targetAmountMinor > 0;
                const pct = Math.min(Math.max(summary.progressPercent, 0), 100);
                return (
                  <Pressable
                    key={summary.pot.id}
                    onPress={() => router.push(`/pots/${summary.pot.id}`)}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.entityCard,
                      {
                        backgroundColor: theme.surfaceElevated,
                        borderColor: theme.border,
                      },
                      pressed && styles.pressed,
                    ]}>
                    <View style={styles.entityHeader}>
                      <View style={styles.entityTitleWrap}>
                        <Text
                          style={[styles.entityTitle, { color: theme.text }]}
                          numberOfLines={1}>
                          {summary.pot.name}
                          {summary.pot.isArchived ? ' (Archived)' : ''}
                        </Text>
                        <Text
                          style={[styles.entityType, { color: theme.textSecondary }]}
                          numberOfLines={1}>
                          {summary.backingAccounts.length === 0
                            ? 'No active backing balance'
                            : summary.backingAccounts
                                .map((b) => b.accountName)
                                .join(', ')}
                        </Text>
                      </View>
                      <View style={styles.entityBalanceWrap}>
                        <Text style={[styles.entityBalance, { color: theme.text }]}>
                          {formatMoney(
                            summary.currentBalanceMinor,
                            activeCurrencyCode,
                            { catalog: currencies },
                          )}
                        </Text>
                        {hasTarget && summary.targetAmountMinor !== null ? (
                          <Text
                            style={[
                              styles.entityBalanceLabel,
                              {
                                color: summary.isGoalReached
                                  ? theme.income
                                  : theme.textSecondary,
                              },
                            ]}>
                            {summary.progressPercent.toFixed(0)}% of{' '}
                            {formatMoney(summary.targetAmountMinor, activeCurrencyCode, {
                              catalog: currencies,
                            })}
                          </Text>
                        ) : null}
                      </View>
                    </View>

                    {hasTarget ? (
                      <View
                        style={[
                          styles.progressTrack,
                          { backgroundColor: theme.border },
                        ]}>
                        <View
                          style={[
                            styles.progressFill,
                            {
                              width: `${pct}%`,
                              backgroundColor: summary.isGoalReached
                                ? theme.income
                                : summary.pot.color || theme.primary,
                            },
                          ]}
                        />
                      </View>
                    ) : null}

                    <View style={styles.miniGrid}>
                      <MiniStat
                        label="Allocated"
                        value={formatMoney(
                          item.periodAllocatedMinor,
                          activeCurrencyCode,
                          { catalog: currencies },
                        )}
                        color={theme.income}
                      />
                      <MiniStat
                        label="Released"
                        value={formatMoney(
                          item.periodReleasedMinor,
                          activeCurrencyCode,
                          { catalog: currencies },
                        )}
                      />
                      {item.periodMovedInMinor > 0 || item.periodMovedOutMinor > 0 ? (
                        <MiniStat
                          label="Pot Moves"
                          value={`+${formatMoney(item.periodMovedInMinor, activeCurrencyCode, { catalog: currencies })} / -${formatMoney(item.periodMovedOutMinor, activeCurrencyCode, { catalog: currencies })}`}
                        />
                      ) : null}
                      {item.periodExpenseSpendMinor > 0 ? (
                        <MiniStat
                          label="Pot Spending"
                          value={formatMoney(
                            item.periodExpenseSpendMinor,
                            activeCurrencyCode,
                            { catalog: currencies },
                          )}
                          color={theme.expense}
                        />
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
            </View>
          )}
        </AppCard>
      ) : null}

      {/* Budget Report */}
      {showBudgets ? (
        <AppCard>
          <View style={styles.sectionHeaderRow}>
            <View>
              <Text style={[styles.sectionTitle, { color: theme.text }]}>
                Budget Report
              </Text>
              <Text style={[styles.sectionSub, { color: theme.textSecondary }]}>
                Active {activeCurrencyCode} limits as of{' '}
                {formatDateForDisplay(today, settings.dateFormat)}
              </Text>
            </View>
            <Pressable
              onPress={() => router.push('/budgets')}
              hitSlop={8}
              accessibilityRole="button">
              <Text style={[styles.seeAllText, { color: theme.primary }]}>Manage</Text>
            </Pressable>
          </View>

          {budgetsReport.items.length === 0 ? (
            <EmptyState
              icon="pie-chart-outline"
              title={`No active ${activeCurrencyCode} budgets`}
              description="Configure monthly, every-2-weeks, or yearly spending limits to track them here."
              actionLabel="Create Budget"
              onAction={() => router.push('/budgets')}
            />
          ) : (
            <View style={styles.reportStack}>
              {budgetsReport.items.map((progress) => {
                const statusColor =
                  progress.status === 'exceeded'
                    ? theme.expense
                    : progress.status === 'warning'
                      ? theme.warning
                      : theme.primary;
                const pct = Math.min(Math.max(progress.percentageUsed, 0), 100);
                const title = progress.categoryName ?? 'Overall Budget';
                return (
                  <Pressable
                    key={progress.budget.id}
                    onPress={() => router.push('/budgets')}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.entityCard,
                      {
                        backgroundColor: theme.surfaceElevated,
                        borderColor:
                          progress.status === 'exceeded' ? theme.expense : theme.border,
                      },
                      pressed && styles.pressed,
                    ]}>
                    <View style={styles.entityHeader}>
                      <View style={styles.entityTitleWrap}>
                        <Text
                          style={[styles.entityTitle, { color: theme.text }]}
                          numberOfLines={1}>
                          {title}
                        </Text>
                        <Text
                          style={[styles.entityType, { color: theme.textSecondary }]}>
                          {BUDGET_PERIOD_LABELS[progress.budget.period]} ·{' '}
                          {formatDateForDisplay(
                            progress.periodStartDate,
                            settings.dateFormat,
                          )}{' '}
                          –{' '}
                          {formatDateForDisplay(
                            progress.periodEndDate,
                            settings.dateFormat,
                          )}
                        </Text>
                      </View>
                      <View style={styles.entityBalanceWrap}>
                        <Text style={[styles.entityBalance, { color: statusColor }]}>
                          {progress.percentageUsed.toFixed(1)}%
                        </Text>
                        <Text
                          style={[styles.entityBalanceLabel, { color: statusColor }]}>
                          {progress.isExceeded
                            ? 'Over Budget'
                            : progress.status === 'warning'
                              ? 'Near Limit'
                              : 'On Track'}
                        </Text>
                      </View>
                    </View>

                    <View
                      style={[
                        styles.progressTrack,
                        { backgroundColor: theme.border },
                      ]}>
                      <View
                        style={[
                          styles.progressFill,
                          { width: `${pct}%`, backgroundColor: statusColor },
                        ]}
                      />
                    </View>

                    <View style={styles.miniGrid}>
                      <MiniStat
                        label="Limit"
                        value={formatMoney(
                          progress.budget.amountMinor,
                          activeCurrencyCode,
                          { catalog: currencies },
                        )}
                      />
                      <MiniStat
                        label="Spent"
                        value={formatMoney(progress.spentMinor, activeCurrencyCode, {
                          catalog: currencies,
                        })}
                        color={theme.expense}
                      />
                      <MiniStat
                        label={progress.isExceeded ? 'Over By' : 'Remaining'}
                        value={formatMoney(
                          Math.abs(progress.remainingMinor),
                          activeCurrencyCode,
                          { catalog: currencies },
                        )}
                        color={progress.isExceeded ? theme.expense : theme.income}
                      />
                    </View>
                  </Pressable>
                );
              })}
            </View>
          )}
        </AppCard>
      ) : null}

      {/* Period Picker Bottom Sheet */}
      <BottomSheetModal
        visible={periodPickerVisible}
        onClose={() => setPeriodPickerVisible(false)}>
        <View style={styles.modalHeader}>
          <Text style={[styles.modalTitle, { color: theme.text }]}>Select Period</Text>
          <Pressable
            onPress={() => setPeriodPickerVisible(false)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Close period selector">
            <Ionicons name="chevron-down" size={22} color={theme.textSecondary} />
          </Pressable>
        </View>

        <View style={styles.sheetList}>
          {PERIOD_PRESETS.map((opt) => {
            const selected = opt.value === periodPreset;
            return (
              <Pressable
                key={opt.value}
                onPress={() => {
                  setPeriodPreset(opt.value);
                  setPeriodPickerVisible(false);
                }}
                style={[
                  styles.catOptionRow,
                  {
                    backgroundColor: selected ? theme.primarySoft : 'transparent',
                    borderColor: selected ? theme.primary : theme.border,
                  },
                ]}>
                <Text
                  style={[
                    styles.catOptionText,
                    { color: selected ? theme.primary : theme.text },
                  ]}>
                  {opt.label}
                </Text>
                {selected ? (
                  <Ionicons name="checkmark" size={18} color={theme.primary} />
                ) : null}
              </Pressable>
            );
          })}
        </View>
      </BottomSheetModal>

      {/* Category Filter Bottom Sheet */}
      <BottomSheetModal
        visible={categoryPickerVisible}
        onClose={() => setCategoryPickerVisible(false)}>
        <View style={styles.modalHeader}>
          <Text style={[styles.modalTitle, { color: theme.text }]}>
            Filter by Category
          </Text>
          <Pressable
            onPress={() => setCategoryPickerVisible(false)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Close category selector">
            <Ionicons name="chevron-down" size={22} color={theme.textSecondary} />
          </Pressable>
        </View>

        <ScrollView
          style={styles.modalScroll}
          contentContainerStyle={styles.modalScrollContent}
          nestedScrollEnabled
          showsVerticalScrollIndicator>
          <Pressable
            onPress={() => {
              setSelectedCategoryId(null);
              setCategoryPickerVisible(false);
            }}
            style={[
              styles.catOptionRow,
              {
                backgroundColor:
                  selectedCategoryId === null ? theme.primarySoft : 'transparent',
                borderColor:
                  selectedCategoryId === null ? theme.primary : theme.border,
              },
            ]}>
            <Text
              style={[
                styles.catOptionText,
                {
                  color: selectedCategoryId === null ? theme.primary : theme.text,
                },
              ]}>
              All Categories
            </Text>
            {selectedCategoryId === null ? (
              <Ionicons name="checkmark" size={18} color={theme.primary} />
            ) : null}
          </Pressable>

          {orderedCategories.map((cat) => {
            const selected = cat.id === selectedCategoryId;
            return (
              <Pressable
                key={cat.id}
                onPress={() => {
                  setSelectedCategoryId(cat.id);
                  setCategoryPickerVisible(false);
                }}
                style={[
                  styles.catOptionRow,
                  {
                    backgroundColor: selected ? theme.primarySoft : 'transparent',
                    borderColor: selected ? theme.primary : theme.border,
                  },
                ]}>
                <View style={styles.catOptionLeft}>
                  <CategoryIcon
                    icon={cat.icon}
                    color={cat.color}
                    imageUri={cat.imageUri}
                    size={30}
                  />
                  <Text
                    style={[
                      styles.catOptionText,
                      { color: selected ? theme.primary : theme.text },
                    ]}>
                    {cat.name}
                  </Text>
                </View>
                {selected ? (
                  <Ionicons name="checkmark" size={18} color={theme.primary} />
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
      </BottomSheetModal>
    </AppScreen>
  );
}

function InsightRow({
  label,
  value,
  valueColor,
}: {
  label: string;
  value: string;
  valueColor?: string;
}) {
  const theme = useTheme();
  return (
    <View style={styles.insightRow}>
      <Text style={[styles.insightLabel, { color: theme.textSecondary }]}>
        {label}
      </Text>
      <Text
        style={[styles.insightValue, { color: valueColor ?? theme.text }]}
        numberOfLines={2}>
        {value}
      </Text>
    </View>
  );
}

function MiniStat({
  label,
  value,
  color,
}: {
  label: string;
  value: string;
  color?: string;
}) {
  const theme = useTheme();
  return (
    <View style={styles.miniStat}>
      <Text style={[styles.miniStatLabel, { color: theme.textSecondary }]}>
        {label}
      </Text>
      <Text
        style={[styles.miniStatValue, { color: color ?? theme.text }]}
        numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  headerBadge: {
    height: 36,
    paddingHorizontal: Spacing.two + 2,
    borderRadius: Radius.full,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  headerBadgeText: {
    fontSize: 12,
    fontWeight: '700',
  },
  headerIconBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  horizontalRow: {
    gap: Spacing.two,
    paddingVertical: 2,
  },
  chip: {
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: 7,
    borderRadius: Radius.full,
    borderWidth: 1,
  },
  chipText: {
    fontSize: 13,
    fontWeight: '600',
  },
  selectorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
  },
  selectorTrigger: {
    flex: 1,
    minHeight: 40,
    borderRadius: Radius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.two + 4,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  selectorText: {
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
  },
  dateSpanNote: {
    fontSize: 11,
    fontWeight: '500',
    marginTop: 4,
  },
  customRangeWrap: {
    marginTop: Spacing.one,
  },
  catDot: {
    width: 9,
    height: 9,
    borderRadius: 4.5,
  },
  summaryDividerH: {
    height: 1,
    width: '100%',
  },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  summaryTile: {
    flex: 1,
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 4,
  },
  summaryDivider: {
    width: 1,
    height: 36,
  },
  summaryLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  summaryValue: {
    fontWeight: '800',
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  sectionSub: {
    fontSize: 11,
    fontWeight: '500',
    marginTop: 2,
    maxWidth: 260,
  },
  seeAllText: {
    fontSize: 13,
    fontWeight: '700',
  },
  rankedList: {
    gap: Spacing.two,
    marginTop: Spacing.one,
  },
  rankedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
    paddingVertical: 6,
    paddingHorizontal: 6,
  },
  pressed: {
    opacity: 0.72,
  },
  rankedNameWrap: {
    flex: 1,
    gap: 2,
  },
  rankedName: {
    fontSize: 14,
    fontWeight: '600',
  },
  rankedSub: {
    fontSize: 11,
  },
  rankedRight: {
    alignItems: 'flex-end',
    gap: 2,
  },
  rankedAmt: {
    fontSize: 14,
    fontWeight: '700',
  },
  rankedPct: {
    fontSize: 11,
    fontWeight: '600',
  },
  insightsList: {
    gap: Spacing.two,
  },
  insightRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: Spacing.two,
  },
  insightLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  insightValue: {
    flex: 1,
    textAlign: 'right',
    fontSize: 13,
    fontWeight: '700',
  },
  divider: {
    height: 1,
    width: '100%',
  },
  metricsStrip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    borderRadius: Radius.md,
    borderWidth: 1,
    padding: Spacing.two + 2,
    gap: Spacing.two,
  },
  metricCell: {
    minWidth: '45%',
    flex: 1,
    gap: 2,
  },
  metricLabel: {
    fontSize: 11,
    fontWeight: '600',
  },
  metricValue: {
    fontSize: 14,
    fontWeight: '700',
  },
  warningBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: Spacing.two,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  warningBannerText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
  },
  reportStack: {
    gap: Spacing.two,
  },
  entityCard: {
    borderRadius: Radius.md,
    borderWidth: 1,
    padding: Spacing.two + 3,
    gap: Spacing.two,
  },
  entityHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  entityTitleWrap: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  entityTitle: {
    fontSize: 14,
    fontWeight: '700',
  },
  entityType: {
    fontSize: 11,
    fontWeight: '500',
  },
  entityBalanceWrap: {
    alignItems: 'flex-end',
    gap: 1,
    flexShrink: 0,
  },
  entityBalance: {
    fontSize: 14,
    fontWeight: '800',
  },
  entityBalanceLabel: {
    fontSize: 10,
    fontWeight: '600',
  },
  progressTrack: {
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 3,
  },
  miniGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
  },
  miniStat: {
    minWidth: '28%',
    gap: 1,
  },
  miniStatLabel: {
    fontSize: 10,
    fontWeight: '600',
  },
  miniStatValue: {
    fontSize: 12,
    fontWeight: '700',
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexShrink: 0,
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '700',
  },
  sheetList: {
    gap: Spacing.one,
  },
  modalScroll: {
    flexShrink: 1,
    flexGrow: 0,
  },
  modalScrollContent: {
    paddingBottom: Spacing.four,
  },
  catOptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.two + 2,
    borderRadius: Radius.md,
    borderWidth: 1,
    marginBottom: Spacing.two,
  },
  catOptionLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
  },
  catOptionText: {
    fontSize: 14,
    fontWeight: '600',
  },
});
