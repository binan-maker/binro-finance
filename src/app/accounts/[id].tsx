import Ionicons from '@expo/vector-icons/Ionicons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';

import {
  AppButton,
  AppCard,
  AppHeader,
  AppInput,
  AppScreen,
  BottomSheetModal,
  CategoryIcon,
  ConfirmDialog,
  EmptyState,
} from '@/components/common';
import { TransactionRowItem } from '@/components/transactions/TransactionRowItem';
import { TransferRowItem } from '@/components/transactions/TransferRowItem';
import { getCurrencyConfig } from '@/constants/currencies';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  calculateAccountBalanceSummary,
  calculateAccountReservationSummary,
} from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import type { AccountType } from '@/types/models';
import {
  formatTransactionDateTimeRowLabel,
  getTodayISODate,
} from '@/utils/date';
import { formatMinorToMajorInput, formatMoney } from '@/utils/money';
import {
  validateAccountName,
  validateNonNegativeAmountInput,
} from '@/utils/validation';

const ACCOUNT_TYPES: readonly { type: AccountType; label: string }[] = [
  { type: 'cash', label: 'Cash' },
  { type: 'bank', label: 'Bank' },
  { type: 'wallet', label: 'Wallet' },
  { type: 'credit_card', label: 'Credit Card' },
];

const ACCOUNT_TYPE_LABELS: Record<AccountType, string> = {
  cash: 'Cash',
  bank: 'Bank',
  wallet: 'Digital Wallet',
  credit_card: 'Credit Card',
};

const ACCOUNT_ICONS = [
  'cash',
  'bank',
  'wallet',
  'card',
  'shield',
  'home',
  'briefcase',
  'sparkles',
] as const;

const ACCOUNT_COLORS = [
  '#10B981',
  '#2563EB',
  '#7C3AED',
  '#DC2626',
  '#D97706',
  '#0891B2',
  '#059669',
  '#4F46E5',
] as const;

export default function AccountDetailScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const categories = useAppStore((s) => s.categories);
  const currencies = useAppStore((s) => s.currencies);
  const transactions = useAppStore((s) => s.transactions);
  const transfers = useAppStore((s) => s.transfers);
  const savingsPots = useAppStore((s) => s.savingsPots);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const updateAccount = useAppStore((s) => s.updateAccount);
  const setDefaultAccount = useAppStore((s) => s.setDefaultAccount);
  const archiveAccount = useAppStore((s) => s.archiveAccount);
  const restoreAccount = useAppStore((s) => s.restoreAccount);
  const deleteAccount = useAppStore((s) => s.deleteAccount);

  const account = accounts.find((a) => a.id === id) ?? null;

  const [editVisible, setEditVisible] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [typeInput, setTypeInput] = useState<AccountType>('cash');
  const [isSavingsInput, setIsSavingsInput] = useState(false);
  const [openingInput, setOpeningInput] = useState('');
  const [creditLimitInput, setCreditLimitInput] = useState('');
  const [iconInput, setIconInput] = useState('cash');
  const [colorInput, setColorInput] = useState<string>(ACCOUNT_COLORS[0]);
  const [includeInNetWorthInput, setIncludeInNetWorthInput] = useState(true);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [archiveDialogVisible, setArchiveDialogVisible] = useState(false);
  const [replacementModalVisible, setReplacementModalVisible] = useState(false);
  const [selectedReplacementId, setSelectedReplacementId] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);

  const [deleteDialogVisible, setDeleteDialogVisible] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const summary = useMemo(
    () =>
      account
        ? calculateAccountBalanceSummary(account, transactions, transfers)
        : null,
    [account, transactions, transfers],
  );

  const linkedTransactions = useMemo(() => {
    if (!account) return [];
    return transactions.filter((tx) => tx.accountId === account.id);
  }, [account, transactions]);

  const linkedTransfers = useMemo(() => {
    if (!account) return [];
    return transfers.filter(
      (tr) => tr.fromAccountId === account.id || tr.toAccountId === account.id,
    );
  }, [account, transfers]);

  const reservationSummary = useMemo(
    () =>
      account && account.type !== 'credit_card'
        ? calculateAccountReservationSummary(
            account,
            transactions,
            transfers,
            savingsPotOperations,
            savingsPots,
          )
        : null,
    [account, transactions, transfers, savingsPotOperations, savingsPots],
  );

  const hasPotLinksOrOps = useMemo(() => {
    if (!account) return false;
    return (
      savingsPots.some((p) => p.linkedAccountId === account.id) ||
      savingsPotOperations.some((op) => op.sourceAccountId === account.id)
    );
  }, [account, savingsPots, savingsPotOperations]);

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

  const otherActiveSameCurrency = useMemo(() => {
    if (!account) return [];
    return accounts.filter(
      (a) =>
        a.id !== account.id &&
        a.currencyCode === account.currencyCode &&
        !a.isArchived &&
        a.type !== 'credit_card',
    );
  }, [account, accounts]);

  if (!account || !summary) {
    return (
      <AppScreen edges={['top', 'bottom', 'left', 'right']}>
        <AppHeader title="Account Details" showBack />
        <EmptyState
          icon="alert-circle-outline"
          title="Account not found"
          description="This account may have been removed or archived on another session."
          actionLabel="Go Back"
          onAction={() => router.back()}
        />
      </AppScreen>
    );
  }

  const currencyConfig = getCurrencyConfig(account.currencyCode, currencies);
  const isCard = account.type === 'credit_card';
  const todayISO = getTodayISODate();
  const canDelete =
    !account.isDefault &&
    summary.transactionCount === 0 &&
    linkedTransfers.length === 0 &&
    !hasPotLinksOrOps;

  const availableCreditMinor =
    isCard && summary.creditLimitMinor !== null
      ? Math.max(0, summary.creditLimitMinor - summary.debtMinor)
      : null;

  const openEditModal = () => {
    setNameInput(account.name);
    setTypeInput(account.type);
    setIsSavingsInput(account.isSavingsAccount);
    setOpeningInput(
      account.type === 'credit_card'
        ? account.openingDebtMinor > 0
          ? formatMinorToMajorInput(account.openingDebtMinor, account.currencyCode, currencies)
          : ''
        : account.openingBalanceMinor > 0
          ? formatMinorToMajorInput(account.openingBalanceMinor, account.currencyCode, currencies)
          : '',
    );
    setCreditLimitInput(
      account.creditLimitMinor && account.creditLimitMinor > 0
        ? formatMinorToMajorInput(account.creditLimitMinor, account.currencyCode, currencies)
        : '',
    );
    setIconInput(account.icon);
    setColorInput(account.color);
    setIncludeInNetWorthInput(account.includeInNetWorth);
    setEditError(null);
    setEditVisible(true);
  };

  const handleSaveEdit = async () => {
    if (saving) return;
    setEditError(null);

    const nameCheck = validateAccountName(nameInput);
    if (!nameCheck.valid || !nameCheck.value) {
      setEditError(nameCheck.error ?? 'Enter a valid account name.');
      return;
    }

    let openingBalanceMinor = 0;
    let openingDebtMinor = 0;
    let creditLimitMinor: number | null = null;

    if (typeInput === 'credit_card') {
      if (openingInput.trim().length > 0) {
        const debtCheck = validateNonNegativeAmountInput(
          openingInput,
          account.currencyCode,
          currencies,
        );
        if (!debtCheck.valid || debtCheck.value === undefined) {
          setEditError(debtCheck.error ?? 'Enter a valid starting debt.');
          return;
        }
        openingDebtMinor = debtCheck.value;
      }
      if (creditLimitInput.trim().length > 0) {
        const limitCheck = validateNonNegativeAmountInput(
          creditLimitInput,
          account.currencyCode,
          currencies,
        );
        if (!limitCheck.valid || limitCheck.value === undefined || limitCheck.value <= 0) {
          setEditError('Credit limit must be greater than zero.');
          return;
        }
        creditLimitMinor = limitCheck.value;
      }
    } else if (openingInput.trim().length > 0) {
      const balCheck = validateNonNegativeAmountInput(
        openingInput,
        account.currencyCode,
        currencies,
      );
      if (!balCheck.valid || balCheck.value === undefined) {
        setEditError(balCheck.error ?? 'Enter a valid starting balance.');
        return;
      }
      openingBalanceMinor = balCheck.value;
    }

    setSaving(true);
    try {
      await updateAccount(account.id, {
        name: nameCheck.value,
        type: typeInput,
        isSavingsAccount: typeInput !== 'credit_card' ? isSavingsInput : false,
        openingBalanceMinor,
        openingDebtMinor,
        creditLimitMinor,
        icon: iconInput,
        color: colorInput,
        includeInNetWorth: includeInNetWorthInput,
      });
      setEditVisible(false);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Unable to update account.');
    } finally {
      setSaving(false);
    }
  };

  const handleSetDefault = async () => {
    setActionError(null);
    try {
      await setDefaultAccount(account.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to set default account.');
    }
  };

  const handleArchivePress = () => {
    setActionError(null);
    if (account.isArchived) {
      setArchiveDialogVisible(true);
      return;
    }
    if (account.isDefault) {
      if (otherActiveSameCurrency.length === 0) {
        setActionError(
          `Create or restore another active non-card ${account.currencyCode} account before archiving the default account.`,
        );
        return;
      }
      if (otherActiveSameCurrency.length === 1) {
        setSelectedReplacementId(otherActiveSameCurrency[0].id);
        setArchiveDialogVisible(true);
        return;
      }
      setSelectedReplacementId(otherActiveSameCurrency[0].id);
      setReplacementModalVisible(true);
      return;
    }
    setSelectedReplacementId(null);
    setArchiveDialogVisible(true);
  };

  const handleConfirmArchiveOrRestore = async (replacementId?: string) => {
    if (archiving) return;
    setArchiving(true);
    setActionError(null);
    try {
      if (account.isArchived) {
        await restoreAccount(account.id);
      } else {
        await archiveAccount(account.id, replacementId ?? selectedReplacementId ?? undefined);
      }
      setArchiveDialogVisible(false);
      setReplacementModalVisible(false);
    } catch (err) {
      setArchiveDialogVisible(false);
      setReplacementModalVisible(false);
      setActionError(err instanceof Error ? err.message : 'Unable to update account status.');
    } finally {
      setArchiving(false);
    }
  };

  const handleDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    setActionError(null);
    try {
      await deleteAccount(account.id);
      setDeleteDialogVisible(false);
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/accounts');
      }
    } catch (err) {
      setDeleteDialogVisible(false);
      setActionError(err instanceof Error ? err.message : 'Unable to delete account.');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <AppScreen
      edges={['top', 'bottom', 'left', 'right']}
      footer={
        <View style={styles.footerCol}>
          {!account.isArchived ? (
            <View style={styles.footerRow}>
              <View style={styles.flex1}>
                <AppButton
                  label={isCard ? 'Make Repayment' : 'Transfer Money'}
                  variant="secondary"
                  icon={
                    <Ionicons
                      name={isCard ? 'card-outline' : 'swap-horizontal-outline'}
                      size={16}
                      color={theme.text}
                    />
                  }
                  onPress={() =>
                    router.push(
                      isCard
                        ? `/transfers/repay?cardId=${account.id}`
                        : `/transfers/new?fromAccountId=${account.id}`,
                    )
                  }
                  fullWidth
                />
              </View>
              {!isCard ? (
                <View style={styles.flex1}>
                  <AppButton
                    label="Allocate to Pot"
                    variant="secondary"
                    icon={
                      <Ionicons
                        name="wallet-outline"
                        size={16}
                        color={theme.text}
                      />
                    }
                    onPress={() => router.push(`/pots/allocate?accountId=${account.id}`)}
                    fullWidth
                  />
                </View>
              ) : null}
            </View>
          ) : null}
          <View style={styles.footerRow}>
            {!account.isArchived && !account.isDefault && !isCard ? (
              <View style={styles.flex1}>
                <AppButton
                  label="Set as Default"
                  variant="outline"
                  onPress={() => void handleSetDefault()}
                  fullWidth
                />
              </View>
            ) : null}
            <View style={styles.flex1}>
              <AppButton label="Edit" onPress={openEditModal} fullWidth />
            </View>
          </View>

          <View style={styles.footerRow}>
            <View style={styles.flex1}>
              <AppButton
                label={account.isArchived ? 'Restore Account' : 'Archive Account'}
                variant="outline"
                onPress={handleArchivePress}
                fullWidth
              />
            </View>
            {canDelete ? (
              <View style={styles.flex1}>
                <AppButton
                  label="Delete"
                  variant="danger"
                  onPress={() => setDeleteDialogVisible(true)}
                  fullWidth
                />
              </View>
            ) : null}
          </View>
        </View>
      }>
      <AppHeader title="Account Details" showBack />

      <AppCard>
        <View style={styles.heroTopRow}>
          <CategoryIcon icon={account.icon} color={account.color} size={52} />
          <View style={styles.badges}>
            <View style={[styles.badge, { backgroundColor: theme.surfaceElevated }]}>
              <Text style={[styles.badgeText, { color: theme.textSecondary }]}>
                {account.currencyCode}
              </Text>
            </View>
            <View style={[styles.badge, { backgroundColor: theme.surfaceElevated }]}>
              <Text style={[styles.badgeText, { color: theme.textSecondary }]}>
                {ACCOUNT_TYPE_LABELS[account.type]}
              </Text>
            </View>
            {account.isSavingsAccount ? (
              <View style={[styles.badge, { backgroundColor: theme.primarySoft }]}>
                <Text style={[styles.badgeText, { color: theme.primary }]}>
                  Physical Savings
                </Text>
              </View>
            ) : null}
            {account.isDefault ? (
              <View style={[styles.badge, { backgroundColor: theme.primarySoft }]}>
                <Text style={[styles.badgeText, { color: theme.primary }]}>
                  Default
                </Text>
              </View>
            ) : null}
            {account.isArchived ? (
              <View style={[styles.badge, { backgroundColor: theme.surfaceElevated }]}>
                <Text style={[styles.badgeText, { color: theme.textMuted }]}>
                  Archived
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        <Text style={[styles.accountTitle, { color: theme.text }]}>{account.name}</Text>

        <Text style={[styles.primaryLabel, { color: theme.textSecondary }]}>
          {isCard
            ? summary.creditSurplusMinor > 0
              ? 'Credit Surplus'
              : 'Current Amount Owed'
            : 'Current Balance'}
        </Text>
        <Text
          style={[
            styles.primaryAmount,
            {
              color: isCard
                ? summary.debtMinor > 0
                  ? theme.danger
                  : summary.creditSurplusMinor > 0
                    ? theme.income
                    : theme.text
                : summary.assetBalanceMinor < 0
                  ? theme.danger
                  : theme.text,
            },
          ]}>
          {formatMoney(
            isCard
              ? summary.creditSurplusMinor > 0
                ? summary.creditSurplusMinor
                : summary.debtMinor
              : summary.assetBalanceMinor,
            account.currencyCode,
            { catalog: currencies, symbolSpace: true },
          )}
        </Text>

        {isCard && summary.creditLimitMinor !== null ? (
          <View style={styles.creditLimitBlock}>
            <View style={styles.creditLimitLabels}>
              <Text style={[styles.creditMetaText, { color: theme.textSecondary }]}>
                Available Credit:{' '}
                {formatMoney(availableCreditMinor ?? 0, account.currencyCode, {
                  catalog: currencies,
                })}
              </Text>
              <Text style={[styles.creditMetaText, { color: theme.textMuted }]}>
                Limit{' '}
                {formatMoney(summary.creditLimitMinor, account.currencyCode, {
                  catalog: currencies,
                })}
              </Text>
            </View>
            <View style={[styles.progressTrack, { backgroundColor: theme.surfaceElevated }]}>
              <View
                style={[
                  styles.progressFill,
                  {
                    backgroundColor:
                      summary.debtMinor > summary.creditLimitMinor
                        ? theme.danger
                        : account.color,
                    width: `${Math.min(
                      100,
                      Math.round((summary.debtMinor / summary.creditLimitMinor) * 100),
                    )}%`,
                  },
                ]}
              />
            </View>
          </View>
        ) : null}
      </AppCard>

      <AppCard>
        <View style={styles.detailRow}>
          <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
            {isCard ? 'Starting Debt' : 'Starting Balance'}
          </Text>
          <Text style={[styles.detailValue, { color: theme.text }]}>
            {formatMoney(
              isCard ? summary.openingDebtMinor : summary.openingBalanceMinor,
              account.currencyCode,
              { catalog: currencies },
            )}
          </Text>
        </View>
        <View style={[styles.divider, { backgroundColor: theme.border }]} />

        <View style={styles.detailRow}>
          <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
            {isCard ? 'Payments / Credits' : 'Total Income'}
          </Text>
          <Text style={[styles.detailValue, { color: theme.income }]}>
            {formatMoney(summary.totalIncomeMinor, account.currencyCode, {
              catalog: currencies,
            })}
          </Text>
        </View>
        <View style={[styles.divider, { backgroundColor: theme.border }]} />

        <View style={styles.detailRow}>
          <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
            {isCard ? 'Charges / Expenses' : 'Total Expenses'}
          </Text>
          <Text style={[styles.detailValue, { color: theme.danger }]}>
            {formatMoney(summary.totalExpensesMinor, account.currencyCode, {
              catalog: currencies,
            })}
          </Text>
        </View>
        <View style={[styles.divider, { backgroundColor: theme.border }]} />

        <View style={styles.detailRow}>
          <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
            {isCard ? 'Card Repayments' : 'Transfers In'}
          </Text>
          <Text style={[styles.detailValue, { color: theme.income }]}>
            {formatMoney(summary.incomingTransfersMinor, account.currencyCode, {
              catalog: currencies,
            })}
          </Text>
        </View>
        {!isCard ? (
          <>
            <View style={[styles.divider, { backgroundColor: theme.border }]} />
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
                Transfers Out
              </Text>
              <Text style={[styles.detailValue, { color: theme.text }]}>
                {formatMoney(summary.outgoingTransfersMinor, account.currencyCode, {
                  catalog: currencies,
                })}
              </Text>
            </View>
          </>
        ) : null}
        {!isCard && reservationSummary ? (
          <>
            <View style={[styles.divider, { backgroundColor: theme.border }]} />
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
                Reserved in Pots
              </Text>
              <Text style={[styles.detailValue, { color: theme.text }]}>
                {formatMoney(reservationSummary.reservedInPotsMinor, account.currencyCode, {
                  catalog: currencies,
                })}
              </Text>
            </View>
            <View style={[styles.divider, { backgroundColor: theme.border }]} />
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
                Unreserved Available
              </Text>
              <Text
                style={[
                  styles.detailValue,
                  {
                    color:
                      reservationSummary.unreservedAvailableMinor < 0
                        ? theme.danger
                        : theme.primary,
                  },
                ]}>
                {formatMoney(
                  reservationSummary.unreservedAvailableMinor,
                  account.currencyCode,
                  { catalog: currencies },
                )}
              </Text>
            </View>
            {reservationSummary.isOverReserved ? (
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
                  Over-reserved by{' '}
                  {formatMoney(
                    reservationSummary.overReservedMinor,
                    account.currencyCode,
                    { catalog: currencies },
                  )}
                  . Pot reservations exceed this account&apos;s balance; release pot funds or add funds to rebalance.
                </Text>
              </View>
            ) : null}
          </>
        ) : null}
        <View style={[styles.divider, { backgroundColor: theme.border }]} />

        <View style={styles.detailRow}>
          <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
            Include in Net Worth
          </Text>
          <Text style={[styles.detailValue, { color: theme.text }]}>
            {account.includeInNetWorth ? 'Yes' : 'Excluded'}
          </Text>
        </View>
      </AppCard>

      {actionError ? (
        <Text style={[styles.errorText, { color: theme.danger }]}>{actionError}</Text>
      ) : null}

      {!isCard && reservationSummary ? (
        <>
          <View style={styles.sectionHeaderRow}>
            <Text style={[styles.sectionTitle, { color: theme.text }]}>
              Savings Pots Backing ({reservationSummary.potBreakdown.length})
            </Text>
            <Pressable onPress={() => router.push('/pots')} hitSlop={8}>
              <Text style={[styles.sectionLinkText, { color: theme.primary }]}>
                Manage Pots
              </Text>
            </Pressable>
          </View>

          {reservationSummary.potBreakdown.length === 0 ? (
            <AppCard>
              <Text style={[styles.emptyTxText, { color: theme.textSecondary }]}>
                No funds reserved in savings pots on this account.
              </Text>
            </AppCard>
          ) : (
            <AppCard>
              {reservationSummary.potBreakdown.map((item, idx) => (
                <View key={item.potId}>
                  {idx > 0 ? (
                    <View style={[styles.divider, { backgroundColor: theme.border }]} />
                  ) : null}
                  <Pressable
                    onPress={() => router.push(`/pots/${item.potId}`)}
                    style={styles.potRow}>
                    <View style={styles.potRowLeft}>
                      <View
                        style={[styles.potDot, { backgroundColor: item.potColor }]}
                      />
                      <Text
                        style={[styles.potRowName, { color: theme.text }]}
                        numberOfLines={1}>
                        {item.potName}
                        {item.isArchived ? ' (Archived)' : ''}
                      </Text>
                    </View>
                    <View style={styles.potRowRight}>
                      <Text style={[styles.detailValue, { color: theme.text }]}>
                        {formatMoney(item.reservedMinor, account.currencyCode, {
                          catalog: currencies,
                        })}
                      </Text>
                      <Ionicons
                        name="chevron-forward"
                        size={16}
                        color={theme.textMuted}
                      />
                    </View>
                  </Pressable>
                </View>
              ))}
            </AppCard>
          )}
        </>
      ) : null}

      <View style={styles.sectionHeaderRow}>
        <Text style={[styles.sectionTitle, { color: theme.text }]}>
          Transfers & Repayments ({linkedTransfers.length})
        </Text>
      </View>

      {linkedTransfers.length === 0 ? (
        <AppCard>
          <Text style={[styles.emptyTxText, { color: theme.textSecondary }]}>
            No transfers or repayments recorded on this account yet.
          </Text>
        </AppCard>
      ) : (
        <View style={styles.txList}>
          {linkedTransfers.slice(0, 20).map((tr) => (
            <TransferRowItem
              key={tr.id}
              transfer={tr}
              fromAccount={accountMap.get(tr.fromAccountId) ?? null}
              toAccount={accountMap.get(tr.toAccountId) ?? null}
              perspectiveAccountId={account.id}
              catalog={currencies}
              subtitle={formatTransactionDateTimeRowLabel(
                tr.transferDate,
                tr.createdAt,
                settings.dateFormat,
                todayISO,
              )}
              onPress={() => router.push(`/transfers/${tr.id}`)}
            />
          ))}
        </View>
      )}

      <View style={styles.sectionHeaderRow}>
        <Text style={[styles.sectionTitle, { color: theme.text }]}>
          Transactions ({linkedTransactions.length})
        </Text>
      </View>

      {linkedTransactions.length === 0 ? (
        <AppCard>
          <Text style={[styles.emptyTxText, { color: theme.textSecondary }]}>
            No transactions recorded on this account yet.
          </Text>
        </AppCard>
      ) : (
        <View style={styles.txList}>
          {linkedTransactions.slice(0, 25).map((tx) => (
            <TransactionRowItem
              key={tx.id}
              transaction={tx}
              category={tx.categoryId ? categoryMap.get(tx.categoryId) : undefined}
              potName={
                tx.savingsPotId ? (potMap.get(tx.savingsPotId)?.name ?? null) : null
              }
              catalog={currencies}
              subtitle={formatTransactionDateTimeRowLabel(
                tx.transactionDate,
                tx.createdAt,
                settings.dateFormat,
                todayISO,
              )}
              onPress={() => router.push(`/transactions/${tx.id}`)}
            />
          ))}
        </View>
      )}

      <BottomSheetModal
        visible={editVisible}
        onClose={() => setEditVisible(false)}
        keyboardAvoiding>
        <View style={styles.sheetHeader}>
          <Text style={[styles.modalTitle, { color: theme.text }]}>Edit Account</Text>
          <Pressable
            onPress={() => setEditVisible(false)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Close edit account modal">
            <Ionicons name="close" size={22} color={theme.textSecondary} />
          </Pressable>
        </View>

        <ScrollView
          style={styles.modalScroll}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          showsVerticalScrollIndicator>
          <View style={styles.modalBody}>
            <AppInput
              label="Account Name"
              value={nameInput}
              onChangeText={(text) => {
                setNameInput(text);
                if (editError) setEditError(null);
              }}
              maxLength={40}
            />

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.text }]}>Currency</Text>
              <View
                style={[
                  styles.lockedField,
                  {
                    backgroundColor: theme.surfaceElevated,
                    borderColor: theme.border,
                  },
                ]}>
                <Text style={[styles.lockedText, { color: theme.textSecondary }]}>
                  {currencyConfig.code} · {currencyConfig.name} (fixed after creation)
                </Text>
              </View>
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.text }]}>Account Type</Text>
              <View style={styles.typeGrid}>
                {ACCOUNT_TYPES.map((item) => {
                  const selected = typeInput === item.type;
                  const crossesCardBoundary =
                    (summary.transactionCount > 0 ||
                      linkedTransfers.length > 0 ||
                      hasPotLinksOrOps) &&
                    (item.type === 'credit_card') !== (account.type === 'credit_card');
                  const lockedDefaultToCard =
                    account.isDefault && item.type === 'credit_card';
                  const typeDisabled = crossesCardBoundary || lockedDefaultToCard;
                  return (
                    <Pressable
                      key={item.type}
                      disabled={typeDisabled}
                      onPress={() => {
                        setTypeInput(item.type);
                        if (item.type === 'credit_card') {
                          setIsSavingsInput(false);
                        }
                      }}
                      style={[
                        styles.typeChip,
                        {
                          backgroundColor: selected
                            ? theme.primarySoft
                            : theme.surfaceElevated,
                          borderColor: selected ? theme.primary : theme.border,
                          opacity: typeDisabled ? 0.45 : 1,
                        },
                      ]}>
                      <Text
                        style={[
                          styles.typeChipText,
                          { color: selected ? theme.primary : theme.textSecondary },
                        ]}>
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              {summary.transactionCount > 0 || linkedTransfers.length > 0 || hasPotLinksOrOps ? (
                <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
                  Switching between Asset and Credit Card types is locked once transactions, transfers, or savings pots reference this account.
                </Text>
              ) : account.isDefault ? (
                <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
                  Default accounts cannot be converted to credit cards.
                </Text>
              ) : null}
            </View>

            {typeInput === 'credit_card' ? (
              <>
                <AppInput
                  label="Starting Amount Owed"
                  prefix={currencyConfig.symbol}
                  value={openingInput}
                  onChangeText={setOpeningInput}
                  placeholder="0"
                  keyboardType={
                    currencyConfig.minorUnits === 0 ? 'number-pad' : 'decimal-pad'
                  }
                />
                <AppInput
                  label="Credit Limit (Optional)"
                  prefix={currencyConfig.symbol}
                  value={creditLimitInput}
                  onChangeText={setCreditLimitInput}
                  placeholder="Optional"
                  keyboardType={
                    currencyConfig.minorUnits === 0 ? 'number-pad' : 'decimal-pad'
                  }
                />
              </>
            ) : (
              <>
                <AppInput
                  label="Starting Balance"
                  prefix={currencyConfig.symbol}
                  value={openingInput}
                  onChangeText={setOpeningInput}
                  placeholder="0"
                  keyboardType={
                    currencyConfig.minorUnits === 0 ? 'number-pad' : 'decimal-pad'
                  }
                />

                <View style={styles.switchRow}>
                  <View style={styles.switchMeta}>
                    <Text style={[styles.label, { color: theme.text }]}>
                      Physical Savings Account
                    </Text>
                    <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
                      Mark if this is a real savings account
                    </Text>
                  </View>
                  <Switch
                    value={isSavingsInput}
                    onValueChange={setIsSavingsInput}
                    trackColor={{ false: theme.border, true: theme.primarySoft }}
                    thumbColor={isSavingsInput ? theme.primary : theme.textMuted}
                  />
                </View>
              </>
            )}

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.text }]}>Icon</Text>
              <View style={styles.iconGrid}>
                {ACCOUNT_ICONS.map((iconKey) => {
                  const selected = iconInput === iconKey;
                  return (
                    <Pressable
                      key={iconKey}
                      onPress={() => setIconInput(iconKey)}
                      style={[
                        styles.iconChoice,
                        {
                          borderColor: selected ? theme.primary : theme.border,
                          backgroundColor: selected
                            ? theme.primarySoft
                            : theme.surfaceElevated,
                        },
                      ]}>
                      <CategoryIcon icon={iconKey} color={colorInput} size={30} />
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.text }]}>Color</Text>
              <View style={styles.colorGrid}>
                {ACCOUNT_COLORS.map((hex) => {
                  const selected = colorInput === hex;
                  return (
                    <Pressable
                      key={hex}
                      onPress={() => setColorInput(hex)}
                      style={[
                        styles.colorChoice,
                        {
                          backgroundColor: hex,
                          borderColor: selected ? theme.text : 'transparent',
                        },
                      ]}>
                      {selected ? (
                        <Ionicons name="checkmark" size={14} color="#FFFFFF" />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.switchRow}>
              <View style={styles.switchMeta}>
                <Text style={[styles.label, { color: theme.text }]}>
                  Include in Net Worth
                </Text>
                <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
                  Count balance or debt in currency totals
                </Text>
              </View>
              <Switch
                value={includeInNetWorthInput}
                onValueChange={setIncludeInNetWorthInput}
                trackColor={{ false: theme.border, true: theme.primarySoft }}
                thumbColor={includeInNetWorthInput ? theme.primary : theme.textMuted}
              />
            </View>

            {editError ? (
              <Text style={[styles.errorText, { color: theme.danger }]}>{editError}</Text>
            ) : null}
          </View>
        </ScrollView>

        <View style={styles.modalActions}>
          <View style={styles.flex1}>
            <AppButton
              label="Cancel"
              variant="outline"
              onPress={() => setEditVisible(false)}
              disabled={saving}
              fullWidth
            />
          </View>
          <View style={styles.flex1}>
            <AppButton
              label="Save Changes"
              onPress={() => void handleSaveEdit()}
              loading={saving}
              fullWidth
            />
          </View>
        </View>
      </BottomSheetModal>

      <BottomSheetModal
        visible={replacementModalVisible}
        onClose={() => setReplacementModalVisible(false)}
        variant="center">
        <Text style={[styles.modalTitle, { color: theme.text }]}>
          Choose Replacement Default
        </Text>
        <Text style={[styles.helperCaption, { color: theme.textSecondary }]}>
          &quot;{account.name}&quot; is currently the default {account.currencyCode} account.
          Select which active account should become the new default before archiving.
        </Text>
        <View style={styles.replacementList}>
          {otherActiveSameCurrency.map((candidate) => {
            const selected = selectedReplacementId === candidate.id;
            return (
              <Pressable
                key={candidate.id}
                onPress={() => setSelectedReplacementId(candidate.id)}
                style={[
                  styles.replacementRow,
                  {
                    backgroundColor: selected ? theme.primarySoft : theme.surfaceElevated,
                    borderColor: selected ? theme.primary : theme.border,
                  },
                ]}>
                <CategoryIcon icon={candidate.icon} color={candidate.color} size={32} />
                <Text style={[styles.replacementName, { color: theme.text }]}>
                  {candidate.name}
                </Text>
                {selected ? (
                  <Ionicons name="checkmark-circle" size={18} color={theme.primary} />
                ) : null}
              </Pressable>
            );
          })}
        </View>
        <View style={styles.modalActions}>
          <View style={styles.flex1}>
            <AppButton
              label="Cancel"
              variant="outline"
              onPress={() => setReplacementModalVisible(false)}
              disabled={archiving}
              fullWidth
            />
          </View>
          <View style={styles.flex1}>
            <AppButton
              label="Archive"
              onPress={() => void handleConfirmArchiveOrRestore(selectedReplacementId ?? undefined)}
              loading={archiving}
              fullWidth
            />
          </View>
        </View>
      </BottomSheetModal>

      <ConfirmDialog
        visible={archiveDialogVisible}
        title={account.isArchived ? 'Restore Account?' : 'Archive Account?'}
        message={
          account.isArchived
            ? `Restore "${account.name}" to your active accounts list?`
            : account.isDefault && otherActiveSameCurrency[0]
              ? `Archive "${account.name}" and promote "${otherActiveSameCurrency[0].name}" as the new default ${account.currencyCode} account?`
              : `Archive "${account.name}"? Existing transactions stay linked and historical totals remain intact.`
        }
        confirmLabel={account.isArchived ? 'Restore' : 'Archive'}
        cancelLabel="Cancel"
        loading={archiving}
        onConfirm={() => void handleConfirmArchiveOrRestore()}
        onCancel={() => setArchiveDialogVisible(false)}
      />

      <ConfirmDialog
        visible={deleteDialogVisible}
        title="Delete Account?"
        message={`Permanently delete "${account.name}"? This is only allowed because no transactions or transfers are assigned to it.`}
        confirmLabel="Delete"
        cancelLabel="Cancel"
        destructive
        loading={deleting}
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleteDialogVisible(false)}
      />
    </AppScreen>
  );
}

const styles = StyleSheet.create({
  heroTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  badges: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: 6,
  },
  badge: {
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 4,
    borderRadius: Radius.full,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
  accountTitle: {
    fontSize: 22,
    fontWeight: '700',
    marginTop: Spacing.one,
  },
  primaryLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  primaryAmount: {
    fontSize: 28,
    fontWeight: '800',
    letterSpacing: -0.4,
  },
  creditLimitBlock: {
    gap: Spacing.one + 2,
    marginTop: Spacing.one,
  },
  creditLimitLabels: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  creditMetaText: {
    fontSize: 12,
    fontWeight: '600',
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
  detailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: Spacing.one,
  },
  detailLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  detailValue: {
    fontSize: 14,
    fontWeight: '700',
  },
  divider: {
    height: 1,
    width: '100%',
  },
  integrityBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.two,
    marginTop: Spacing.two,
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
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  sectionLinkText: {
    fontSize: 13,
    fontWeight: '600',
  },
  potRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
    paddingVertical: Spacing.one + 2,
  },
  potRowLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    minWidth: 0,
  },
  potDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  potRowName: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
  },
  potRowRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.one,
  },
  emptyTxText: {
    fontSize: 13,
    textAlign: 'center',
    paddingVertical: Spacing.two,
  },
  txList: {
    gap: Spacing.two,
  },
  footerCol: {
    gap: Spacing.two,
  },
  footerRow: {
    flexDirection: 'row',
    gap: Spacing.two,
  },
  flex1: {
    flex: 1,
  },
  errorText: {
    fontSize: 13,
    fontWeight: '600',
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexShrink: 0,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: '700',
  },
  modalScroll: {
    flexShrink: 1,
    flexGrow: 0,
    maxHeight: 420,
  },
  modalBody: {
    gap: Spacing.three,
  },
  fieldGroup: {
    gap: Spacing.one + 2,
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
  },
  lockedField: {
    borderRadius: Radius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.two + 2,
  },
  lockedText: {
    fontSize: 13,
    fontWeight: '600',
  },
  typeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
  },
  typeChip: {
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.one + 3,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  typeChipText: {
    fontSize: 13,
    fontWeight: '600',
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  switchMeta: {
    flex: 1,
    gap: 2,
  },
  helperCaption: {
    fontSize: 12,
    lineHeight: 17,
  },
  iconGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
  },
  iconChoice: {
    padding: 6,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  colorGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
  },
  colorChoice: {
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalActions: {
    flexDirection: 'row',
    gap: Spacing.two,
    flexShrink: 0,
  },
  replacementList: {
    gap: Spacing.two,
  },
  replacementRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    padding: Spacing.two + 2,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  replacementName: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
  },
});
