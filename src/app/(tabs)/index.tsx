import Ionicons from '@expo/vector-icons/Ionicons';
import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import {
  AppCard,
  AppScreen,
  CategoryIcon,
  EmptyState,
  ErrorState,
  LoadingState,
  SignInReminderCard,
} from '@/components/common';
import { CategoryDonutChart } from '@/components/reports/Charts';
import { TransactionRowItem } from '@/components/transactions/TransactionRowItem';
import { TransferRowItem } from '@/components/transactions/TransferRowItem';
import { Radius, Spacing } from '@/constants/theme';
import { useResolvedColorScheme, useTheme } from '@/hooks/use-theme';
import {
  buildActiveBudgetsReport,
  buildDashboardFinancialOverview,
  buildRecentActivityFeed,
  calculatePeriodComparison,
  calculatePeriodSummary,
  getDashboardPeriodRanges,
  getDistinctTransactionCurrencies,
  summarizeCurrencyAccounts,
  summarizeCurrencyPots,
} from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import type { BudgetPeriod } from '@/types/models';
import type { DashboardPeriod } from '@/types/reports';
import { ACCOUNT_TYPE_LABELS } from '@/utils/accountSelection';
import {
  formatTransactionDateTimeRowLabel,
  getTodayISODate,
} from '@/utils/date';
import { formatMoney } from '@/utils/money';
import { shouldPromptProfileCompletion } from '@/utils/profile';

const CYCLING_PERIODS: readonly DashboardPeriod[] = [
  'this_month',
  'this_year',
  'last_30',
  'all_time',
];

const BUDGET_PERIOD_SHORT_LABELS: Record<BudgetPeriod, string> = {
  monthly: 'Monthly',
  biweekly: '2 Weeks',
  yearly: 'Yearly',
};

export default function HomeScreen() {
  const theme = useTheme();
  const resolvedScheme = useResolvedColorScheme();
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
  const budgets = useAppStore((s) => s.budgets);
  const savingsPots = useAppStore((s) => s.savingsPots);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const notifications = useAppStore((s) => s.notifications);
  const authUser = useAppStore((s) => s.authUser);
  const authBusy = useAppStore((s) => s.authBusy);
  const signInWithGoogle = useAppStore((s) => s.signInWithGoogle);
  const homeSignInReminderDismissed = useAppStore((s) => s.homeSignInReminderDismissed);
  const dismissHomeSignInReminder = useAppStore((s) => s.dismissHomeSignInReminder);

  const [period, setPeriod] = useState<DashboardPeriod>('this_month');
  const [selectedCurrency, setSelectedCurrency] = useState<string | null>(null);
  const [syncPromptError, setSyncPromptError] = useState<string | null>(null);

  const todayISO = getTodayISODate();
  const isCompact = width < 360;
  const isDark = resolvedScheme === 'dark';

  const unreadCount = useMemo(
    () => notifications.filter((n) => !n.isRead).length,
    [notifications],
  );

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

  const periodRange = useMemo(
    () => getDashboardPeriodRanges(period, todayISO, transactions),
    [period, todayISO, transactions],
  );

  const accountSummary = useMemo(
    () => summarizeCurrencyAccounts(accounts, transactions, activeCurrencyCode, transfers),
    [accounts, transactions, activeCurrencyCode, transfers],
  );

  const potsSummary = useMemo(
    () =>
      summarizeCurrencyPots({
        pots: savingsPots,
        potOperations: savingsPotOperations,
        accounts,
        transactions,
        transfers,
        currencyCode: activeCurrencyCode,
      }),
    [savingsPots, savingsPotOperations, accounts, transactions, transfers, activeCurrencyCode],
  );

  const financialOverview = useMemo(
    () =>
      buildDashboardFinancialOverview({
        accounts,
        transactions,
        transfers,
        pots: savingsPots,
        potOperations: savingsPotOperations,
        currencyCode: activeCurrencyCode,
      }),
    [
      accounts,
      transactions,
      transfers,
      savingsPots,
      savingsPotOperations,
      activeCurrencyCode,
    ],
  );

  const periodSummary = useMemo(
    () =>
      calculatePeriodSummary({
        transactions,
        categories,
        currencyCode: activeCurrencyCode,
        startDate: periodRange.startDate,
        endDate: periodRange.endDate,
      }),
    [transactions, categories, activeCurrencyCode, periodRange],
  );

  const periodComparison = useMemo(
    () =>
      calculatePeriodComparison({
        transactions,
        currencyCode: activeCurrencyCode,
        startDate: periodRange.startDate,
        endDate: periodRange.endDate,
        previousStartDate: periodRange.previousStartDate,
        previousEndDate: periodRange.previousEndDate,
        comparisonLabel: periodRange.comparisonLabel,
      }),
    [transactions, activeCurrencyCode, periodRange],
  );

  const activeBudgetsReport = useMemo(
    () =>
      buildActiveBudgetsReport({
        budgets,
        transactions,
        categories,
        currencyCode: activeCurrencyCode,
        referenceDate: todayISO,
      }),
    [budgets, transactions, categories, activeCurrencyCode, todayISO],
  );

  const categoryMap = useMemo(
    () => new Map(categories.map((c) => [c.id, c])),
    [categories],
  );
  const accountMap = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts],
  );
  const potMap = useMemo(
    () => new Map(savingsPots.map((p) => [p.id, p])),
    [savingsPots],
  );

  const visiblePotSummaries = useMemo(
    () =>
      potsSummary.pots
        .filter((p) => !p.pot.isArchived || p.currentBalanceMinor > 0)
        .slice(0, 4),
    [potsSummary.pots],
  );

  const visibleAccountItems = useMemo(
    () => financialOverview.accounts.slice(0, 5),
    [financialOverview.accounts],
  );

  const visibleBudgets = useMemo(
    () => activeBudgetsReport.items.slice(0, 4),
    [activeBudgetsReport.items],
  );

  const recentActivity = useMemo(
    () =>
      buildRecentActivityFeed({
        transactions,
        transfers,
        currencyCode: availableCurrencies.length > 1 ? activeCurrencyCode : null,
        limit: 6,
      }),
    [transactions, transfers, availableCurrencies.length, activeCurrencyCode],
  );

  if (!isInitialized) {
    return (
      <AppScreen scrollable={false}>
        <LoadingState message="Loading your financial overview..." />
      </AppScreen>
    );
  }

  if (error) {
    return (
      <AppScreen scrollable={false}>
        <ErrorState
          title="Unable to load dashboard"
          message={error}
          onRetry={() => void refreshData()}
        />
      </AppScreen>
    );
  }

  const cyclePeriod = () => {
    const idx = CYCLING_PERIODS.indexOf(period);
    const next = CYCLING_PERIODS[(idx + 1) % CYCLING_PERIODS.length];
    setPeriod(next);
  };

  const handleHomeGoogleSignIn = async () => {
    if (authBusy) return;
    setSyncPromptError(null);
    try {
      const result = await signInWithGoogle();
      if (result.status === 'error') {
        setSyncPromptError(result.message);
        return;
      }
      if (result.status === 'success') {
        const latest = useAppStore.getState();
        if (
          !latest.accountSwitchConflict &&
          shouldPromptProfileCompletion(latest.settings)
        ) {
          router.push('/profile/complete');
        }
      }
    } catch {
      setSyncPromptError('Unable to complete Google sign-in. Please try again.');
    }
  };

  const hasPreviousPeriod =
    periodRange.previousStartDate !== null && periodRange.previousEndDate !== null;

  const comparisonColor =
    periodComparison.direction === 'up'
      ? theme.income
      : periodComparison.direction === 'down'
        ? theme.expense
        : theme.textSecondary;

  const comparisonArrow =
    periodComparison.direction === 'up'
      ? '↑'
      : periodComparison.direction === 'down'
        ? '↓'
        : '';

  const formattedPct =
    periodComparison.percentageChange !== null
      ? `${Number(Math.abs(periodComparison.percentageChange).toFixed(2))}%`
      : null;

  const balanceCardBg = isDark ? '#1A1F24' : theme.surface;
  const balanceCardBorder = isDark ? '#2A3138' : theme.border;
  const periodTextColor = isDark ? '#FFFFFF' : theme.text;
  const splitAmountColor = isDark ? '#FFFFFF' : theme.text;
  const mutedLabelColor = isDark ? '#9CA3AF' : theme.textSecondary;
  const viewAllBlue = isDark ? '#60A5FA' : '#2563EB';
  const balanceIconBg = '#10B981';
  const incomeIconBg = '#16A34A';
  const expenseIconBg = '#E11D48';

  const hasDebtOrCard =
    accountSummary.totalDebtMinor > 0 ||
    accountSummary.totalCreditSurplusMinor > 0 ||
    accountSummary.creditCardCount > 0;

  return (
    <AppScreen>
      {/* Top Header */}
      <View style={styles.brandHeader}>
        <Pressable
          onPress={() => router.push('/transactions/add')}
          accessibilityRole="button"
          accessibilityLabel="New Transaction"
          style={({ pressed }) => [
            styles.headerIconButton,
            { backgroundColor: theme.surface, borderColor: theme.border },
            pressed && styles.pressed,
          ]}>
          <Ionicons name="add" size={22} color={theme.text} />
        </Pressable>

        <View style={styles.brandTitleWrap}>
          <Text style={[styles.brandPrimaryText, { color: theme.text }]}>BinRo </Text>
          <Text style={[styles.brandAccentText, { color: theme.primary }]}>Finance</Text>
        </View>

        <Pressable
          onPress={() => router.push('/notifications')}
          accessibilityRole="button"
          accessibilityLabel="Notifications"
          style={({ pressed }) => [
            styles.headerIconButton,
            { backgroundColor: theme.surface, borderColor: theme.border },
            pressed && styles.pressed,
          ]}>
          <Ionicons name="notifications-outline" size={20} color={theme.text} />
          {unreadCount > 0 ? (
            <View style={[styles.unreadDot, { backgroundColor: theme.primary }]} />
          ) : null}
        </Pressable>
      </View>

      {/* Multi-currency switcher (only when >1 currency is active) */}
      {availableCurrencies.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.currencyTabs}>
          {availableCurrencies.map((code) => {
            const selected = code === activeCurrencyCode;
            return (
              <Pressable
                key={code}
                onPress={() => setSelectedCurrency(code)}
                accessibilityRole="button"
                accessibilityLabel={`Switch dashboard currency to ${code}`}
                style={[
                  styles.currencyTab,
                  {
                    backgroundColor: selected ? theme.primarySoft : theme.surface,
                    borderColor: selected ? theme.primary : theme.border,
                  },
                ]}>
                <Text
                  style={[
                    styles.currencyTabText,
                    { color: selected ? theme.primary : theme.textSecondary },
                  ]}>
                  {code}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Primary Financial Overview Card */}
      <AppCard
        style={[
          styles.balanceCard,
          {
            backgroundColor: balanceCardBg,
            borderColor: balanceCardBorder,
          },
        ]}>
        <View style={styles.cardTopRow}>
          <Text style={[styles.cardLabel, { color: mutedLabelColor }]}>
            Net Worth
          </Text>
          <Pressable
            onPress={cyclePeriod}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={`Period: ${periodRange.label}. Tap to switch period.`}
            style={({ pressed }) => [
              styles.periodSelectorRow,
              pressed && styles.pressed,
            ]}>
            <Text style={[styles.periodSelectorText, { color: periodTextColor }]}>
              {periodRange.label}
            </Text>
            <Ionicons name="chevron-down" size={14} color={periodTextColor} />
          </Pressable>
        </View>

        <Text
          style={[
            styles.balanceValue,
            {
              color: theme.text,
              fontSize: isCompact ? 28 : 34,
            },
          ]}
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.55}>
          {formatMoney(accountSummary.netPositionMinor, activeCurrencyCode, {
            catalog: currencies,
            symbolSpace: true,
          })}
        </Text>

        {/* Assets, Reserved, Available, Debt Breakdown */}
        <View
          style={[
            styles.positionGrid,
            { borderColor: theme.border, backgroundColor: theme.surfaceElevated },
          ]}>
          <View style={styles.positionCell}>
            <Text style={[styles.positionLabel, { color: mutedLabelColor }]}>
              Total Assets
            </Text>
            <Text
              style={[styles.positionValue, { color: theme.text }]}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.65}>
              {formatMoney(accountSummary.totalAssetsMinor, activeCurrencyCode, {
                catalog: currencies,
              })}
            </Text>
          </View>

          <View style={styles.positionCell}>
            <Text style={[styles.positionLabel, { color: mutedLabelColor }]}>
              Reserved in Pots
            </Text>
            <Text
              style={[styles.positionValue, { color: theme.primary }]}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.65}>
              {formatMoney(potsSummary.totalReservedMinor, activeCurrencyCode, {
                catalog: currencies,
              })}
            </Text>
          </View>

          <View style={styles.positionCell}>
            <Text style={[styles.positionLabel, { color: mutedLabelColor }]}>
              Available to Spend
            </Text>
            <Text
              style={[
                styles.positionValue,
                {
                  color:
                    potsSummary.totalUnreservedAssetsMinor < 0
                      ? theme.expense
                      : theme.income,
                },
              ]}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.65}>
              {formatMoney(potsSummary.totalUnreservedAssetsMinor, activeCurrencyCode, {
                catalog: currencies,
              })}
            </Text>
          </View>

          {hasDebtOrCard ? (
            <View style={styles.positionCell}>
              <Text style={[styles.positionLabel, { color: mutedLabelColor }]}>
                {accountSummary.totalDebtMinor > 0 || accountSummary.totalCreditSurplusMinor === 0
                  ? 'Credit Card Debt'
                  : 'Card Credit'}
              </Text>
              <Text
                style={[
                  styles.positionValue,
                  {
                    color:
                      accountSummary.totalDebtMinor > 0 ? theme.expense : theme.income,
                  },
                ]}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.65}>
                {accountSummary.totalDebtMinor > 0
                  ? formatMoney(accountSummary.totalDebtMinor, activeCurrencyCode, {
                      catalog: currencies,
                    })
                  : formatMoney(
                      accountSummary.totalCreditSurplusMinor,
                      activeCurrencyCode,
                      { catalog: currencies },
                    )}
              </Text>
            </View>
          ) : null}
        </View>

        {potsSummary.isOverReserved ? (
          <Pressable
            onPress={() => router.push('/pots')}
            accessibilityRole="button"
            style={[
              styles.warningBanner,
              {
                backgroundColor: theme.warningSoft,
                borderColor: theme.warning,
              },
            ]}>
            <Ionicons name="warning-outline" size={16} color={theme.warning} />
            <Text style={[styles.warningBannerText, { color: theme.text }]}>
              Over-reserved by{' '}
              {formatMoney(potsSummary.totalOverReservedMinor, activeCurrencyCode, {
                catalog: currencies,
              })}{' '}
              across {potsSummary.overReservedAccountCount}{' '}
              {potsSummary.overReservedAccountCount === 1 ? 'account' : 'accounts'}.
            </Text>
          </Pressable>
        ) : null}

        {financialOverview.excludedFromNetWorthCount > 0 ? (
          <Text style={[styles.excludedHint, { color: mutedLabelColor }]}>
            {financialOverview.excludedFromNetWorthCount}{' '}
            {financialOverview.excludedFromNetWorthCount === 1 ? 'account' : 'accounts'} excluded from Net Worth
          </Text>
        ) : null}

        <View style={styles.balanceBottomRow}>
          <View style={styles.comparisonRow}>
            {hasPreviousPeriod ? (
              formattedPct !== null ? (
                <>
                  <Text style={[styles.comparisonMetric, { color: comparisonColor }]}>
                    {comparisonArrow ? `${comparisonArrow} ` : ''}
                    {formattedPct}
                  </Text>
                  <Text
                    style={[styles.comparisonLabel, { color: mutedLabelColor }]}
                    numberOfLines={1}>
                    {periodComparison.comparisonLabel}
                  </Text>
                </>
              ) : periodComparison.currentValueMinor === 0 ? (
                <>
                  <Text style={[styles.comparisonMetric, { color: mutedLabelColor }]}>
                    0%
                  </Text>
                  <Text
                    style={[styles.comparisonLabel, { color: mutedLabelColor }]}
                    numberOfLines={1}>
                    {periodComparison.comparisonLabel}
                  </Text>
                </>
              ) : (
                <>
                  <Text style={[styles.comparisonMetric, { color: comparisonColor }]}>
                    {comparisonArrow}
                  </Text>
                  <Text
                    style={[styles.comparisonLabel, { color: mutedLabelColor }]}
                    numberOfLines={1}>
                    No prior baseline {periodComparison.comparisonLabel}
                  </Text>
                </>
              )
            ) : (
              <Text
                style={[styles.comparisonLabel, { color: mutedLabelColor }]}
                numberOfLines={1}>
                {periodComparison.comparisonLabel}
              </Text>
            )}
          </View>

          <Pressable
            onPress={() => router.push('/accounts')}
            accessibilityRole="button"
            accessibilityLabel="Open Accounts"
            style={({ pressed }) => [
              styles.balanceIconSquare,
              { backgroundColor: balanceIconBg },
              pressed && styles.pressed,
            ]}>
            <Ionicons name="wallet-outline" size={18} color="#FFFFFF" />
          </Pressable>
        </View>
      </AppCard>

      {/* Income, Expense & Net Cash Flow */}
      <View style={styles.splitRow}>
        <AppCard style={[styles.splitCard, isCompact && styles.splitCardCompact]}>
          <View style={styles.splitHorizontal}>
            <View
              style={[
                styles.flowIconSquare,
                isCompact && styles.flowIconSquareCompact,
                { backgroundColor: incomeIconBg },
              ]}>
              <Ionicons
                name="arrow-down-outline"
                size={isCompact ? 18 : 20}
                color="#FFFFFF"
              />
            </View>
            <View style={styles.splitTextCol}>
              <Text
                style={[styles.splitLabel, { color: mutedLabelColor }]}
                numberOfLines={1}>
                Total Income
              </Text>
              <Text
                style={[
                  styles.splitAmount,
                  {
                    color: splitAmountColor,
                    fontSize: isCompact ? 15 : 17,
                  },
                ]}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.45}>
                {formatMoney(periodSummary.totalIncomeMinor, activeCurrencyCode, {
                  catalog: currencies,
                  symbolSpace: true,
                })}
              </Text>
            </View>
          </View>
        </AppCard>

        <AppCard style={[styles.splitCard, isCompact && styles.splitCardCompact]}>
          <View style={styles.splitHorizontal}>
            <View
              style={[
                styles.flowIconSquare,
                isCompact && styles.flowIconSquareCompact,
                { backgroundColor: expenseIconBg },
              ]}>
              <Ionicons
                name="arrow-up-outline"
                size={isCompact ? 18 : 20}
                color="#FFFFFF"
              />
            </View>
            <View style={styles.splitTextCol}>
              <Text
                style={[styles.splitLabel, { color: mutedLabelColor }]}
                numberOfLines={1}>
                Total Expense
              </Text>
              <Text
                style={[
                  styles.splitAmount,
                  {
                    color: splitAmountColor,
                    fontSize: isCompact ? 15 : 17,
                  },
                ]}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.45}>
                {formatMoney(periodSummary.totalExpensesMinor, activeCurrencyCode, {
                  catalog: currencies,
                  symbolSpace: true,
                })}
              </Text>
            </View>
          </View>
        </AppCard>
      </View>

      <View
        style={[
          styles.netCashFlowStrip,
          { backgroundColor: theme.surface, borderColor: theme.border },
        ]}>
        <Text style={[styles.netCashFlowLabel, { color: theme.textSecondary }]}>
          {periodRange.label} Net Cash Flow
        </Text>
        <Text
          style={[
            styles.netCashFlowValue,
            {
              color:
                periodSummary.netMovementMinor > 0
                  ? theme.income
                  : periodSummary.netMovementMinor < 0
                    ? theme.expense
                    : theme.textSecondary,
            },
          ]}
          numberOfLines={1}>
          {formatMoney(periodSummary.netMovementMinor, activeCurrencyCode, {
            showSign: periodSummary.netMovementMinor !== 0,
            catalog: currencies,
          })}
        </Text>
      </View>

      {/* Optional Discoverable Google Sign-In Card (Signed out & not dismissed) */}
      {!authUser && !homeSignInReminderDismissed ? (
        <SignInReminderCard
          loading={authBusy}
          errorMessage={syncPromptError}
          onSignInPress={() => void handleHomeGoogleSignIn()}
          onDismiss={() => {
            setSyncPromptError(null);
            void dismissHomeSignInReminder();
          }}
        />
      ) : null}

      {/* Account Overview */}
      <AppCard>
        <View style={styles.sectionHeaderRow}>
          <Text style={[styles.sectionTitle, { color: theme.text }]}>
            Accounts
          </Text>
          <Pressable
            onPress={() => router.push('/accounts')}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Manage Accounts">
            <Text style={[styles.viewAllText, { color: viewAllBlue }]}>Manage</Text>
          </Pressable>
        </View>

        {visibleAccountItems.length === 0 ? (
          <EmptyState
            icon="wallet-outline"
            title={`No ${activeCurrencyCode} accounts yet`}
            description="Add a bank, cash, wallet, or credit card account to track balances."
            actionLabel="Add Account"
            onAction={() => router.push('/accounts')}
          />
        ) : (
          <View style={styles.listStack}>
            {visibleAccountItems.map((item) => {
              const isCredit = item.account.type === 'credit_card';
              const typeLabel = ACCOUNT_TYPE_LABELS[item.account.type];
              const subParts: string[] = [typeLabel];
              if (item.account.isArchived) subParts.push('Archived');
              if (!item.account.includeInNetWorth) subParts.push('Excluded');

              let secondaryDetail = '';
              if (isCredit) {
                if (item.creditLimitMinor && item.creditLimitMinor > 0) {
                  const availCredit = Math.max(0, item.creditLimitMinor - item.debtMinor);
                  secondaryDetail = `Limit ${formatMoney(item.creditLimitMinor, activeCurrencyCode, { catalog: currencies })} · Avail ${formatMoney(availCredit, activeCurrencyCode, { catalog: currencies })}`;
                } else {
                  secondaryDetail = 'Credit card account';
                }
              } else if (item.reservedInPotsMinor > 0) {
                secondaryDetail = `Reserved ${formatMoney(item.reservedInPotsMinor, activeCurrencyCode, { catalog: currencies })} · Free ${formatMoney(item.unreservedAvailableMinor, activeCurrencyCode, { catalog: currencies })}`;
              } else if (item.account.isDefault) {
                secondaryDetail = 'Default account';
              }

              return (
                <Pressable
                  key={item.account.id}
                  onPress={() => router.push(`/accounts/${item.account.id}`)}
                  accessibilityRole="button"
                  accessibilityLabel={`Open account ${item.account.name}`}
                  style={({ pressed }) => [
                    styles.itemRow,
                    {
                      backgroundColor: theme.surfaceElevated,
                      borderColor: item.isOverReserved ? theme.warning : theme.border,
                    },
                    pressed && styles.pressed,
                  ]}>
                  <View
                    style={[
                      styles.itemIconBox,
                      {
                        backgroundColor: isCredit
                          ? theme.warningSoft
                          : theme.primarySoft,
                      },
                    ]}>
                    <Ionicons
                      name={
                        isCredit
                          ? 'card-outline'
                          : item.account.type === 'cash'
                            ? 'cash-outline'
                            : item.account.type === 'wallet'
                              ? 'phone-portrait-outline'
                              : 'business-outline'
                      }
                      size={18}
                      color={isCredit ? theme.warning : theme.primary}
                    />
                  </View>

                  <View style={styles.itemCenter}>
                    <View style={styles.itemTitleRow}>
                      <Text
                        style={[styles.itemTitle, { color: theme.text }]}
                        numberOfLines={1}>
                        {item.account.name}
                      </Text>
                      <Text
                        style={[styles.itemBadgeText, { color: theme.textSecondary }]}
                        numberOfLines={1}>
                        {subParts.join(' · ')}
                      </Text>
                    </View>
                    {secondaryDetail ? (
                      <Text
                        style={[
                          styles.itemSub,
                          {
                            color: item.isOverReserved
                              ? theme.warning
                              : theme.textSecondary,
                          },
                        ]}
                        numberOfLines={1}>
                        {secondaryDetail}
                      </Text>
                    ) : null}
                  </View>

                  <View style={styles.itemRight}>
                    {isCredit ? (
                      <>
                        <Text
                          style={[
                            styles.itemAmt,
                            {
                              color:
                                item.debtMinor > 0
                                  ? theme.expense
                                  : item.creditSurplusMinor > 0
                                    ? theme.income
                                    : theme.text,
                            },
                          ]}
                          numberOfLines={1}>
                          {item.debtMinor > 0
                            ? formatMoney(item.debtMinor, activeCurrencyCode, {
                                catalog: currencies,
                              })
                            : item.creditSurplusMinor > 0
                              ? `+${formatMoney(item.creditSurplusMinor, activeCurrencyCode, { catalog: currencies })}`
                              : formatMoney(0, activeCurrencyCode, { catalog: currencies })}
                        </Text>
                        <Text
                          style={[
                            styles.itemAmtSub,
                            {
                              color:
                                item.debtMinor > 0
                                  ? theme.expense
                                  : theme.textSecondary,
                            },
                          ]}>
                          {item.debtMinor > 0
                            ? 'Debt'
                            : item.creditSurplusMinor > 0
                              ? 'Credit'
                              : 'Settled'}
                        </Text>
                      </>
                    ) : (
                      <Text
                        style={[
                          styles.itemAmt,
                          {
                            color:
                              item.assetBalanceMinor < 0 ? theme.expense : theme.text,
                          },
                        ]}
                        numberOfLines={1}>
                        {formatMoney(item.assetBalanceMinor, activeCurrencyCode, {
                          catalog: currencies,
                        })}
                      </Text>
                    )}
                  </View>
                </Pressable>
              );
            })}

            {financialOverview.accounts.length > visibleAccountItems.length ? (
              <Pressable
                onPress={() => router.push('/accounts')}
                style={styles.moreLinkRow}>
                <Text style={[styles.viewAllText, { color: viewAllBlue }]}>
                  View all {financialOverview.accounts.length} accounts
                </Text>
              </Pressable>
            ) : null}
          </View>
        )}
      </AppCard>

      {/* Compact Expense Overview Card */}
      <AppCard>
        <View style={styles.cardTopRow}>
          <Text style={[styles.sectionTitle, { color: theme.text }]}>
            Expense Overview
          </Text>
          <Text style={[styles.periodCaption, { color: theme.textSecondary }]}>
            {periodRange.label}
          </Text>
        </View>
        <CategoryDonutChart
          items={periodSummary.categoryBreakdown}
          totalMinor={periodSummary.totalExpensesMinor}
          currencyCode={activeCurrencyCode}
          catalog={currencies}
          compact
          maxLegendItems={5}
        />
      </AppCard>

      {/* Virtual Savings Pots Section */}
      <AppCard>
        <View style={styles.sectionHeaderRow}>
          <View>
            <Text style={[styles.sectionTitle, { color: theme.text }]}>
              Savings Pots ({potsSummary.activePotCount})
            </Text>
            <Text style={[styles.sectionSubCaption, { color: theme.textSecondary }]}>
              Reserved{' '}
              {formatMoney(potsSummary.totalReservedMinor, activeCurrencyCode, {
                catalog: currencies,
              })}{' '}
              · Available{' '}
              {formatMoney(potsSummary.totalUnreservedAssetsMinor, activeCurrencyCode, {
                catalog: currencies,
              })}
            </Text>
          </View>
          <Pressable
            onPress={() => router.push('/pots')}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Manage Savings Pots">
            <Text style={[styles.viewAllText, { color: viewAllBlue }]}>Manage</Text>
          </Pressable>
        </View>

        {visiblePotSummaries.length === 0 ? (
          <EmptyState
            icon="sparkles-outline"
            title={`No ${activeCurrencyCode} savings pots yet`}
            description="Reserve money toward goals inside your existing asset accounts."
            actionLabel="Create Pot"
            onAction={() => router.push('/pots/new')}
          />
        ) : (
          <View style={styles.listStack}>
            {visiblePotSummaries.map((potSummary) => {
              const { pot } = potSummary;
              const backingLabel =
                potSummary.backingAccounts.length === 0
                  ? 'No reserved funds yet'
                  : potSummary.backingAccounts.length === 1
                    ? `Backed by ${potSummary.backingAccounts[0].accountName}`
                    : `Backed by ${potSummary.backingAccounts[0].accountName} +${potSummary.backingAccounts.length - 1}`;
              const hasTarget =
                potSummary.targetAmountMinor !== null && potSummary.targetAmountMinor > 0;
              const clampedProgress = Math.min(Math.max(potSummary.progressPercent, 0), 100);

              return (
                <Pressable
                  key={pot.id}
                  onPress={() => router.push(`/pots/${pot.id}`)}
                  accessibilityRole="button"
                  accessibilityLabel={`Open savings pot ${pot.name}`}
                  style={({ pressed }) => [
                    styles.potRowCard,
                    {
                      backgroundColor: theme.surfaceElevated,
                      borderColor: theme.border,
                    },
                    pressed && styles.pressed,
                  ]}>
                  <View style={styles.potRowTop}>
                    <View
                      style={[
                        styles.itemIconBox,
                        { backgroundColor: `${pot.color || theme.primary}20` },
                      ]}>
                      <Ionicons
                        name="sparkles-outline"
                        size={17}
                        color={pot.color || theme.primary}
                      />
                    </View>
                    <View style={styles.itemCenter}>
                      <Text
                        style={[styles.itemTitle, { color: theme.text }]}
                        numberOfLines={1}>
                        {pot.name}
                        {pot.isArchived ? ' (Archived)' : ''}
                      </Text>
                      <Text
                        style={[styles.itemSub, { color: theme.textSecondary }]}
                        numberOfLines={1}>
                        {backingLabel}
                      </Text>
                    </View>
                    <View style={styles.itemRight}>
                      <Text style={[styles.itemAmt, { color: theme.text }]} numberOfLines={1}>
                        {formatMoney(potSummary.currentBalanceMinor, activeCurrencyCode, {
                          catalog: currencies,
                        })}
                      </Text>
                      {hasTarget && potSummary.targetAmountMinor !== null ? (
                        <Text
                          style={[
                            styles.itemAmtSub,
                            {
                              color: potSummary.isGoalReached
                                ? theme.income
                                : theme.textSecondary,
                            },
                          ]}>
                          {potSummary.isGoalReached
                            ? 'Goal reached'
                            : `of ${formatMoney(potSummary.targetAmountMinor, activeCurrencyCode, { catalog: currencies })}`}
                        </Text>
                      ) : null}
                    </View>
                  </View>

                  {hasTarget ? (
                    <View style={styles.progressWrap}>
                      <View
                        style={[
                          styles.progressTrack,
                          { backgroundColor: theme.border },
                        ]}>
                        <View
                          style={[
                            styles.progressFill,
                            {
                              width: `${clampedProgress}%`,
                              backgroundColor: potSummary.isGoalReached
                                ? theme.income
                                : pot.color || theme.primary,
                            },
                          ]}
                        />
                      </View>
                      <Text style={[styles.progressCaption, { color: theme.textSecondary }]}>
                        {potSummary.progressPercent.toFixed(0)}%
                      </Text>
                    </View>
                  ) : null}
                </Pressable>
              );
            })}

            {potsSummary.pots.filter((p) => !p.pot.isArchived || p.currentBalanceMinor > 0)
              .length > visiblePotSummaries.length ? (
              <Pressable
                onPress={() => router.push('/pots')}
                style={styles.moreLinkRow}>
                <Text style={[styles.viewAllText, { color: viewAllBlue }]}>
                  View all savings pots
                </Text>
              </Pressable>
            ) : null}
          </View>
        )}
      </AppCard>

      {/* Budget Progress Section */}
      <AppCard>
        <View style={styles.sectionHeaderRow}>
          <View>
            <Text style={[styles.sectionTitle, { color: theme.text }]}>
              Budget Progress
            </Text>
            {activeBudgetsReport.activeCount > 0 ? (
              <Text style={[styles.sectionSubCaption, { color: theme.textSecondary }]}>
                {activeBudgetsReport.activeCount} active ·{' '}
                {activeBudgetsReport.exceededCount > 0
                  ? `${activeBudgetsReport.exceededCount} exceeded`
                  : activeBudgetsReport.warningCount > 0
                    ? `${activeBudgetsReport.warningCount} near limit`
                    : 'All on track'}
              </Text>
            ) : null}
          </View>
          <Pressable
            onPress={() => router.push('/budgets')}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Manage Budgets">
            <Text style={[styles.viewAllText, { color: viewAllBlue }]}>Manage</Text>
          </Pressable>
        </View>

        {visibleBudgets.length === 0 ? (
          <EmptyState
            icon="pie-chart-outline"
            title={`No active ${activeCurrencyCode} budgets`}
            description="Set monthly, biweekly, or yearly spending limits to monitor your pace."
            actionLabel="Set Budget"
            onAction={() => router.push('/budgets')}
          />
        ) : (
          <View style={styles.listStack}>
            {visibleBudgets.map((progress) => {
              const title = progress.categoryName ?? 'Overall Budget';
              const barColor =
                progress.status === 'exceeded'
                  ? theme.expense
                  : progress.status === 'warning'
                    ? theme.warning
                    : theme.primary;
              const clampedPct = Math.min(Math.max(progress.percentageUsed, 0), 100);
              const periodLabel = BUDGET_PERIOD_SHORT_LABELS[progress.budget.period];

              return (
                <Pressable
                  key={progress.budget.id}
                  onPress={() => router.push('/budgets')}
                  accessibilityRole="button"
                  accessibilityLabel={`Open budget ${title}`}
                  style={({ pressed }) => [
                    styles.potRowCard,
                    {
                      backgroundColor: theme.surfaceElevated,
                      borderColor:
                        progress.status === 'exceeded' ? theme.expense : theme.border,
                    },
                    pressed && styles.pressed,
                  ]}>
                  <View style={styles.potRowTop}>
                    {progress.budget.categoryId ? (
                      <CategoryIcon
                        icon={progress.categoryIcon ?? 'tag'}
                        color={progress.categoryColor ?? theme.primary}
                        imageUri={progress.categoryImageUri}
                        size={34}
                      />
                    ) : (
                      <View
                        style={[
                          styles.itemIconBox,
                          { backgroundColor: theme.primarySoft },
                        ]}>
                        <Ionicons name="pie-chart-outline" size={18} color={theme.primary} />
                      </View>
                    )}

                    <View style={styles.itemCenter}>
                      <View style={styles.itemTitleRow}>
                        <Text
                          style={[styles.itemTitle, { color: theme.text }]}
                          numberOfLines={1}>
                          {title}
                        </Text>
                        <Text
                          style={[styles.itemBadgeText, { color: theme.textSecondary }]}>
                          {periodLabel}
                        </Text>
                      </View>
                      <Text
                        style={[styles.itemSub, { color: theme.textSecondary }]}
                        numberOfLines={1}>
                        {formatMoney(progress.spentMinor, activeCurrencyCode, {
                          catalog: currencies,
                        })}{' '}
                        of{' '}
                        {formatMoney(progress.budget.amountMinor, activeCurrencyCode, {
                          catalog: currencies,
                        })}
                      </Text>
                    </View>

                    <View style={styles.itemRight}>
                      <Text style={[styles.itemAmt, { color: barColor }]} numberOfLines={1}>
                        {progress.percentageUsed.toFixed(0)}%
                      </Text>
                      <Text style={[styles.itemAmtSub, { color: barColor }]} numberOfLines={1}>
                        {progress.isExceeded
                          ? `Over ${formatMoney(Math.abs(progress.remainingMinor), activeCurrencyCode, { catalog: currencies })}`
                          : `${formatMoney(progress.remainingMinor, activeCurrencyCode, { catalog: currencies })} left`}
                      </Text>
                    </View>
                  </View>

                  <View style={styles.progressWrap}>
                    <View
                      style={[
                        styles.progressTrack,
                        { backgroundColor: theme.border },
                      ]}>
                      <View
                        style={[
                          styles.progressFill,
                          {
                            width: `${clampedPct}%`,
                            backgroundColor: barColor,
                          },
                        ]}
                      />
                    </View>
                  </View>
                </Pressable>
              );
            })}

            {activeBudgetsReport.items.length > visibleBudgets.length ? (
              <Pressable
                onPress={() => router.push('/budgets')}
                style={styles.moreLinkRow}>
                <Text style={[styles.viewAllText, { color: viewAllBlue }]}>
                  View all {activeBudgetsReport.items.length} budgets
                </Text>
              </Pressable>
            ) : null}
          </View>
        )}
      </AppCard>

      {/* Recent Activity (Transactions & Transfers) */}
      <View style={styles.recentHeader}>
        <Text style={[styles.sectionTitle, { color: theme.text }]}>
          Recent Activity
        </Text>
        {transactions.length > 0 || transfers.length > 0 ? (
          <Pressable
            onPress={() => router.push('/(tabs)/transactions')}
            hitSlop={8}
            accessibilityRole="button">
            <Text style={[styles.viewAllText, { color: viewAllBlue }]}>View All</Text>
          </Pressable>
        ) : null}
      </View>

      {recentActivity.length === 0 ? (
        <EmptyState
          icon="receipt-outline"
          title="No activity recorded yet"
          description="Tap the + button to record your first income, expense, or transfer."
          actionLabel="Add Transaction"
          onAction={() => router.push('/transactions/add')}
        />
      ) : (
        <View style={styles.recentList}>
          {recentActivity.map((entry) => {
            if (entry.kind === 'transfer') {
              const tr = entry.transfer;
              return (
                <TransferRowItem
                  key={entry.id}
                  transfer={tr}
                  fromAccount={accountMap.get(tr.fromAccountId) ?? null}
                  toAccount={accountMap.get(tr.toAccountId) ?? null}
                  catalog={currencies}
                  subtitle={formatTransactionDateTimeRowLabel(
                    tr.transferDate,
                    tr.createdAt,
                    settings.dateFormat,
                    todayISO,
                  )}
                  onPress={() => router.push(`/transfers/${tr.id}`)}
                />
              );
            }

            const tx = entry.transaction;
            return (
              <TransactionRowItem
                key={entry.id}
                transaction={tx}
                category={tx.categoryId ? categoryMap.get(tx.categoryId) : undefined}
                account={tx.accountId ? (accountMap.get(tx.accountId) ?? null) : null}
                potName={tx.savingsPotId ? (potMap.get(tx.savingsPotId)?.name ?? null) : null}
                showAccountLabel
                catalog={currencies}
                subtitle={formatTransactionDateTimeRowLabel(
                  tx.transactionDate,
                  tx.createdAt,
                  settings.dateFormat,
                  todayISO,
                )}
                onPress={() => router.push(`/transactions/${tx.id}`)}
              />
            );
          })}
        </View>
      )}
    </AppScreen>
  );
}

const styles = StyleSheet.create({
  brandHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: Spacing.one,
  },
  headerIconButton: {
    width: 40,
    height: 40,
    borderRadius: Radius.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: {
    opacity: 0.72,
  },
  brandTitleWrap: {
    flexDirection: 'row',
    alignItems: 'baseline',
  },
  brandPrimaryText: {
    fontSize: 22,
    fontWeight: '800',
    letterSpacing: -0.4,
  },
  brandAccentText: {
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.4,
  },
  unreadDot: {
    position: 'absolute',
    top: 8,
    right: 9,
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  currencyTabs: {
    gap: Spacing.two,
    paddingVertical: 2,
  },
  currencyTab: {
    paddingHorizontal: Spacing.three,
    paddingVertical: 6,
    borderRadius: Radius.full,
    borderWidth: 1,
  },
  currencyTabText: {
    fontSize: 12,
    fontWeight: '700',
  },
  balanceCard: {
    gap: Spacing.two,
  },
  cardTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  cardLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  periodSelectorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  periodSelectorText: {
    fontSize: 13,
    fontWeight: '600',
  },
  balanceValue: {
    fontWeight: '800',
    letterSpacing: -0.6,
  },
  positionGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    borderRadius: Radius.md,
    borderWidth: 1,
    padding: Spacing.two + 2,
    gap: Spacing.two,
  },
  positionCell: {
    minWidth: '45%',
    flex: 1,
    gap: 2,
  },
  positionLabel: {
    fontSize: 11,
    fontWeight: '600',
  },
  positionValue: {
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
  excludedHint: {
    fontSize: 11,
    fontWeight: '500',
  },
  balanceBottomRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  comparisonRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
  },
  comparisonMetric: {
    fontSize: 13,
    fontWeight: '700',
  },
  comparisonLabel: {
    fontSize: 13,
    fontWeight: '500',
    flexShrink: 1,
  },
  balanceIconSquare: {
    width: 36,
    height: 36,
    borderRadius: Radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  splitRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: Spacing.two + 2,
  },
  splitCard: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'center',
    paddingVertical: Spacing.two + 6,
    paddingHorizontal: Spacing.two + 4,
  },
  splitCardCompact: {
    paddingVertical: Spacing.two + 4,
    paddingHorizontal: Spacing.two + 2,
  },
  splitHorizontal: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
  },
  flowIconSquare: {
    width: 40,
    height: 40,
    borderRadius: Radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  flowIconSquareCompact: {
    width: 34,
    height: 34,
  },
  splitTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  splitLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  splitAmount: {
    fontWeight: '700',
  },
  netCashFlowStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two + 2,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  netCashFlowLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  netCashFlowValue: {
    fontSize: 14,
    fontWeight: '800',
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  sectionSubCaption: {
    fontSize: 12,
    fontWeight: '500',
    marginTop: 2,
  },
  periodCaption: {
    fontSize: 12,
    fontWeight: '600',
  },
  listStack: {
    gap: Spacing.two,
    marginTop: Spacing.one,
  },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: Spacing.two + 2,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  itemIconBox: {
    width: 34,
    height: 34,
    borderRadius: Radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  itemCenter: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  itemTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  itemTitle: {
    fontSize: 14,
    fontWeight: '700',
    flexShrink: 1,
  },
  itemBadgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  itemSub: {
    fontSize: 11,
    fontWeight: '500',
  },
  itemRight: {
    alignItems: 'flex-end',
    gap: 1,
    flexShrink: 0,
  },
  itemAmt: {
    fontSize: 14,
    fontWeight: '700',
  },
  itemAmtSub: {
    fontSize: 11,
    fontWeight: '600',
  },
  potRowCard: {
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: Spacing.two + 2,
    borderRadius: Radius.md,
    borderWidth: 1,
    gap: Spacing.two,
  },
  potRowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
  },
  progressWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
  },
  progressTrack: {
    flex: 1,
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 3,
  },
  progressCaption: {
    fontSize: 11,
    fontWeight: '700',
    minWidth: 32,
    textAlign: 'right',
  },
  moreLinkRow: {
    alignItems: 'center',
    paddingVertical: Spacing.one,
  },
  recentHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  viewAllText: {
    fontSize: 13,
    fontWeight: '700',
  },
  recentList: {
    gap: Spacing.two,
  },
});
