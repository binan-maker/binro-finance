import Ionicons from '@expo/vector-icons/Ionicons';
import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  AppButton,
  AppCard,
  AppHeader,
  AppScreen,
  CategoryIcon,
  EmptyState,
  SegmentedControl,
  type SegmentOption,
} from '@/components/common';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { summarizePotsByCurrency } from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import { formatDateForDisplay } from '@/utils/date';
import { formatMoney } from '@/utils/money';

type PotFilterTab = 'active' | 'archived';

const FILTER_OPTIONS: readonly SegmentOption<PotFilterTab>[] = [
  { label: 'Active', value: 'active' },
  { label: 'Archived', value: 'archived' },
];

export default function SavingsPotsScreen() {
  const theme = useTheme();
  const router = useRouter();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const transactions = useAppStore((s) => s.transactions);
  const transfers = useAppStore((s) => s.transfers);
  const savingsPots = useAppStore((s) => s.savingsPots);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const currencies = useAppStore((s) => s.currencies);

  const [selectedCurrencyOverride, setSelectedCurrencyOverride] = useState<{
    base: string;
    selected: string;
  } | null>(null);
  const [filterTab, setFilterTab] = useState<PotFilterTab>('active');

  const selectedCurrency =
    selectedCurrencyOverride && selectedCurrencyOverride.base === settings.currencyCode
      ? selectedCurrencyOverride.selected
      : settings.currencyCode;

  const currencySummaries = useMemo(
    () =>
      summarizePotsByCurrency({
        pots: savingsPots,
        potOperations: savingsPotOperations,
        accounts,
        transactions,
        transfers,
        preferredCurrency: settings.currencyCode,
      }),
    [
      savingsPots,
      savingsPotOperations,
      accounts,
      transactions,
      transfers,
      settings.currencyCode,
    ],
  );

  const activeCurrencySummary = useMemo(() => {
    const match = currencySummaries.find(
      (c) => c.currencyCode === selectedCurrency.toUpperCase(),
    );
    return match ?? currencySummaries[0] ?? null;
  }, [currencySummaries, selectedCurrency]);

  const activeCurrencyCode =
    activeCurrencySummary?.currencyCode ?? settings.currencyCode;

  const accountMap = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts],
  );

  const visiblePots = useMemo(() => {
    if (!activeCurrencySummary) return [];
    return activeCurrencySummary.pots.filter((item) =>
      filterTab === 'archived' ? item.pot.isArchived : !item.pot.isArchived,
    );
  }, [activeCurrencySummary, filterTab]);

  const hasAnyPotWithBalance = useMemo(
    () =>
      (activeCurrencySummary?.pots ?? []).some((p) => p.currentBalanceMinor > 0),
    [activeCurrencySummary],
  );

  const hasActivePots = (activeCurrencySummary?.activePotCount ?? 0) > 0;

  return (
    <AppScreen
      edges={['top', 'bottom', 'left', 'right']}
      footer={
        <AppButton
          label="Create Savings Pot"
          size="lg"
          onPress={() => router.push(`/pots/new?currencyCode=${activeCurrencyCode}`)}
          fullWidth
        />
      }>
      <AppHeader
        title="Savings Pots"
        subtitle="Virtual goals reserved inside your accounts"
        showBack
      />

      {currencySummaries.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.currencyTabs}>
          {currencySummaries.map((item) => {
            const selected = item.currencyCode === activeCurrencyCode;
            return (
              <Pressable
                key={item.currencyCode}
                onPress={() =>
                  setSelectedCurrencyOverride({
                    base: settings.currencyCode,
                    selected: item.currencyCode,
                  })
                }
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
                  {item.currencyCode}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {activeCurrencySummary ? (
        <AppCard>
          <View style={styles.summaryHeaderRow}>
            <Text style={[styles.summaryTitle, { color: theme.text }]}>
              {activeCurrencySummary.currencyCode} Pot Summary
            </Text>
            <Text style={[styles.summaryCount, { color: theme.textSecondary }]}>
              {activeCurrencySummary.activePotCount} active ·{' '}
              {activeCurrencySummary.archivedPotCount} archived
            </Text>
          </View>

          <View style={styles.summaryGrid}>
            <View style={styles.summaryMetric}>
              <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                Saved in Pots
              </Text>
              <Text
                style={[styles.metricValue, { color: theme.primary }]}
                numberOfLines={1}
                adjustsFontSizeToFit>
                {formatMoney(
                  activeCurrencySummary.totalReservedMinor,
                  activeCurrencyCode,
                  { catalog: currencies },
                )}
              </Text>
            </View>

            <View style={styles.summaryMetric}>
              <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                Unreserved
              </Text>
              <Text
                style={[
                  styles.metricValue,
                  {
                    color:
                      activeCurrencySummary.totalUnreservedAssetsMinor < 0
                        ? theme.danger
                        : theme.text,
                  },
                ]}
                numberOfLines={1}
                adjustsFontSizeToFit>
                {formatMoney(
                  activeCurrencySummary.totalUnreservedAssetsMinor,
                  activeCurrencyCode,
                  { catalog: currencies },
                )}
              </Text>
            </View>

            <View style={styles.summaryMetric}>
              <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                Total Assets
              </Text>
              <Text
                style={[styles.metricValue, { color: theme.income }]}
                numberOfLines={1}
                adjustsFontSizeToFit>
                {formatMoney(
                  activeCurrencySummary.totalAssetsMinor,
                  activeCurrencyCode,
                  { catalog: currencies },
                )}
              </Text>
            </View>
          </View>

          {activeCurrencySummary.isOverReserved ? (
            <View
              style={[
                styles.integrityBanner,
                {
                  backgroundColor: theme.warningSoft,
                  borderColor: theme.warning,
                },
              ]}>
              <Ionicons name="warning-outline" size={16} color={theme.warning} />
              <Text style={[styles.integrityBannerText, { color: theme.warning }]}>
                {activeCurrencySummary.overReservedAccountCount}{' '}
                {activeCurrencySummary.overReservedAccountCount === 1
                  ? 'account is'
                  : 'accounts are'}{' '}
                over-reserved by{' '}
                {formatMoney(
                  activeCurrencySummary.totalOverReservedMinor,
                  activeCurrencyCode,
                  { catalog: currencies },
                )}
                . Release funds from a pot or top up the backing account.
              </Text>
            </View>
          ) : null}

          <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
            Pots earmark funds inside Cash, Bank, and Wallet accounts without changing Net Worth or account balances.
          </Text>
        </AppCard>
      ) : null}

      <View style={styles.quickActionRow}>
        <View style={styles.flex1}>
          <AppButton
            label="Allocate"
            variant="outline"
            size="sm"
            disabled={!hasActivePots}
            icon={<Ionicons name="add-circle-outline" size={16} color={theme.text} />}
            onPress={() => router.push('/pots/allocate')}
            fullWidth
          />
        </View>
        <View style={styles.flex1}>
          <AppButton
            label="Release"
            variant="outline"
            size="sm"
            disabled={!hasAnyPotWithBalance}
            icon={<Ionicons name="arrow-undo-outline" size={16} color={theme.text} />}
            onPress={() => router.push('/pots/release')}
            fullWidth
          />
        </View>
        <View style={styles.flex1}>
          <AppButton
            label="Move"
            variant="outline"
            size="sm"
            disabled={!hasAnyPotWithBalance || !hasActivePots}
            icon={<Ionicons name="swap-horizontal-outline" size={16} color={theme.text} />}
            onPress={() => router.push('/pots/move')}
            fullWidth
          />
        </View>
      </View>

      <SegmentedControl
        options={FILTER_OPTIONS}
        value={filterTab}
        onChange={setFilterTab}
      />

      {visiblePots.length === 0 ? (
        <EmptyState
          icon="sparkles-outline"
          title={
            filterTab === 'archived'
              ? `No archived ${activeCurrencyCode} pots`
              : `No active ${activeCurrencyCode} pots yet`
          }
          description={
            filterTab === 'archived'
              ? 'Archived pots stay hidden from new allocations while preserving any remaining history.'
              : 'Create a virtual savings pot to reserve money toward an emergency fund, travel, or bill.'
          }
          actionLabel={filterTab === 'active' ? 'Create Savings Pot' : undefined}
          onAction={
            filterTab === 'active'
              ? () => router.push(`/pots/new?currencyCode=${activeCurrencyCode}`)
              : undefined
          }
        />
      ) : (
        <View style={styles.list}>
          {visiblePots.map((summary) => {
            const { pot } = summary;
            const linkedAccount = pot.linkedAccountId
              ? accountMap.get(pot.linkedAccountId) ?? null
              : null;
            const progressRatio =
              summary.targetAmountMinor && summary.targetAmountMinor > 0
                ? Math.min(100, Math.round(summary.progressPercent))
                : 0;

            return (
              <Pressable
                key={pot.id}
                onPress={() => router.push(`/pots/${pot.id}`)}
                accessibilityRole="button"
                accessibilityLabel={pot.name}
                style={({ pressed }) => [pressed && styles.pressed]}>
                <AppCard>
                  <View style={styles.potRow}>
                    <CategoryIcon icon={pot.icon} color={pot.color} size={44} />

                    <View style={styles.potMeta}>
                      <View style={styles.potTitleRow}>
                        <Text
                          style={[styles.potName, { color: theme.text }]}
                          numberOfLines={1}>
                          {pot.name}
                        </Text>
                        {pot.isArchived ? (
                          <View
                            style={[
                              styles.badge,
                              { backgroundColor: theme.surfaceElevated },
                            ]}>
                            <Text style={[styles.badgeText, { color: theme.textMuted }]}>
                              Archived
                            </Text>
                          </View>
                        ) : null}
                      </View>

                      <Text
                        style={[styles.potSub, { color: theme.textSecondary }]}
                        numberOfLines={1}>
                        {linkedAccount
                          ? `Preferred: ${linkedAccount.name}`
                          : summary.backingAccounts.length > 0
                            ? `${summary.backingAccounts.length} backing account${summary.backingAccounts.length === 1 ? '' : 's'}`
                            : 'No funds reserved yet'}
                        {pot.targetDate
                          ? ` · Goal ${formatDateForDisplay(pot.targetDate, settings.dateFormat)}`
                          : ''}
                      </Text>
                    </View>

                    <View style={styles.amountCol}>
                      <Text
                        style={[styles.potBalance, { color: theme.text }]}
                        numberOfLines={1}>
                        {formatMoney(summary.currentBalanceMinor, pot.currencyCode, {
                          catalog: currencies,
                        })}
                      </Text>
                      {summary.targetAmountMinor ? (
                        <Text
                          style={[styles.targetSub, { color: theme.textMuted }]}
                          numberOfLines={1}>
                          of{' '}
                          {formatMoney(summary.targetAmountMinor, pot.currencyCode, {
                            catalog: currencies,
                          })}
                        </Text>
                      ) : null}
                    </View>
                  </View>

                  {summary.targetAmountMinor ? (
                    <View style={styles.progressSection}>
                      <View
                        style={[
                          styles.progressTrack,
                          { backgroundColor: theme.surfaceElevated },
                        ]}>
                        <View
                          style={[
                            styles.progressFill,
                            {
                              backgroundColor: summary.isGoalReached
                                ? theme.income
                                : pot.color,
                              width: `${progressRatio}%`,
                            },
                          ]}
                        />
                      </View>
                      <View style={styles.progressFooter}>
                        <Text
                          style={[
                            styles.progressLabel,
                            {
                              color: summary.isGoalReached
                                ? theme.income
                                : theme.textSecondary,
                            },
                          ]}>
                          {summary.isGoalReached
                            ? summary.overTargetMinor > 0
                              ? `Goal reached (+${formatMoney(
                                  summary.overTargetMinor,
                                  pot.currencyCode,
                                  { catalog: currencies },
                                )})`
                              : 'Goal reached'
                            : `${formatMoney(
                                summary.remainingToTargetMinor ?? 0,
                                pot.currencyCode,
                                { catalog: currencies },
                              )} remaining`}
                        </Text>
                        <Text style={[styles.progressPct, { color: theme.textMuted }]}>
                          {Math.round(summary.progressPercent)}%
                        </Text>
                      </View>
                    </View>
                  ) : null}
                </AppCard>
              </Pressable>
            );
          })}
        </View>
      )}
    </AppScreen>
  );
}

const styles = StyleSheet.create({
  pressed: {
    opacity: 0.78,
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
  summaryHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  summaryTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  summaryCount: {
    fontSize: 12,
    fontWeight: '600',
  },
  summaryGrid: {
    flexDirection: 'row',
    gap: Spacing.two,
  },
  summaryMetric: {
    flex: 1,
    gap: 2,
  },
  metricLabel: {
    fontSize: 11,
    fontWeight: '600',
  },
  metricValue: {
    fontSize: 15,
    fontWeight: '700',
  },
  helperCaption: {
    fontSize: 12,
    lineHeight: 17,
  },
  integrityBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.two,
    padding: Spacing.two + 2,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  integrityBannerText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  quickActionRow: {
    flexDirection: 'row',
    gap: Spacing.two,
  },
  flex1: {
    flex: 1,
  },
  list: {
    gap: Spacing.two,
  },
  potRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
  },
  potMeta: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  potTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  potName: {
    fontSize: 15,
    fontWeight: '700',
    flexShrink: 1,
  },
  potSub: {
    fontSize: 12,
  },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: Radius.sm,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '700',
  },
  amountCol: {
    alignItems: 'flex-end',
    gap: 2,
    maxWidth: '38%',
  },
  potBalance: {
    fontSize: 15,
    fontWeight: '700',
  },
  targetSub: {
    fontSize: 11,
  },
  progressSection: {
    gap: 6,
    marginTop: Spacing.one,
  },
  progressTrack: {
    height: 7,
    borderRadius: Radius.full,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: Radius.full,
  },
  progressFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  progressLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  progressPct: {
    fontSize: 12,
    fontWeight: '700',
  },
});
