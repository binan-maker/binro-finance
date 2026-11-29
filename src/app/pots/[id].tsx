import Ionicons from '@expo/vector-icons/Ionicons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';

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
import { DatePickerField } from '@/components/forms/DatePickerField';
import { getCurrencyConfig } from '@/constants/currencies';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { calculatePotBalanceSummary } from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import {
  ACCOUNT_TYPE_LABELS,
  getEligibleDestinationPotsForMove,
  getEligiblePotBackingAccounts,
} from '@/utils/accountSelection';
import { formatDateForDisplay, formatDateTimeForDisplay, getTodayISODate } from '@/utils/date';
import { formatMinorToMajorInput, formatMoney } from '@/utils/money';
import { validateSavingsPotInput } from '@/utils/validation';

const POT_ICONS = [
  'shield',
  'sparkles',
  'plane',
  'home',
  'car',
  'heart-pulse',
  'book-open',
  'gift',
  'wallet',
  'briefcase',
  'laptop',
  'shopping-bag',
] as const;

const POT_COLORS = [
  '#10B981',
  '#2563EB',
  '#7C3AED',
  '#0891B2',
  '#D97706',
  '#DB2777',
  '#059669',
  '#4F46E5',
] as const;

export default function SavingsPotDetailScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const transactions = useAppStore((s) => s.transactions);
  const savingsPots = useAppStore((s) => s.savingsPots);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const currencies = useAppStore((s) => s.currencies);
  const updateSavingsPot = useAppStore((s) => s.updateSavingsPot);
  const archiveSavingsPot = useAppStore((s) => s.archiveSavingsPot);
  const restoreSavingsPot = useAppStore((s) => s.restoreSavingsPot);
  const deleteSavingsPot = useAppStore((s) => s.deleteSavingsPot);

  const pot = savingsPots.find((p) => p.id === id) ?? null;

  const [editVisible, setEditVisible] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [descriptionInput, setDescriptionInput] = useState('');
  const [targetAmountInput, setTargetAmountInput] = useState('');
  const [hasTargetDate, setHasTargetDate] = useState(false);
  const [targetDateInput, setTargetDateInput] = useState(getTodayISODate());
  const [linkedAccountId, setLinkedAccountId] = useState<string | null>(null);
  const [iconInput, setIconInput] = useState('shield');
  const [colorInput, setColorInput] = useState<string>(POT_COLORS[0]);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [archiveDialogVisible, setArchiveDialogVisible] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [deleteDialogVisible, setDeleteDialogVisible] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const summary = useMemo(
    () =>
      pot ? calculatePotBalanceSummary(pot, savingsPotOperations, accounts) : null,
    [pot, savingsPotOperations, accounts],
  );

  const potHistory = useMemo(() => {
    if (!pot) return [];
    return savingsPotOperations
      .filter((op) => op.sourcePotId === pot.id || op.destinationPotId === pot.id)
      .sort((a, b) => {
        const dateCmp = b.operationDate.localeCompare(a.operationDate);
        if (dateCmp !== 0) return dateCmp;
        return b.createdAt.localeCompare(a.createdAt);
      });
  }, [pot, savingsPotOperations]);

  const moveDestinationPots = useMemo(
    () => getEligibleDestinationPotsForMove(savingsPots, pot),
    [savingsPots, pot],
  );

  const eligibleBackingAccounts = useMemo(
    () =>
      pot
        ? getEligiblePotBackingAccounts(accounts, pot.currencyCode, {
            allowArchivedAccountId: pot.linkedAccountId,
          })
        : [],
    [accounts, pot],
  );

  const accountMap = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts],
  );
  const potMap = useMemo(
    () => new Map(savingsPots.map((p) => [p.id, p])),
    [savingsPots],
  );
  const txMap = useMemo(
    () => new Map(transactions.map((t) => [t.id, t])),
    [transactions],
  );

  if (!pot || !summary) {
    return (
      <AppScreen edges={['top', 'bottom', 'left', 'right']}>
        <AppHeader title="Savings Pot" showBack />
        <EmptyState
          icon="alert-circle-outline"
          title="Savings pot not found"
          description="This savings pot may have been deleted."
          actionLabel="Back to Pots"
          onAction={() => router.replace('/pots')}
        />
      </AppScreen>
    );
  }

  const currencyConfig = getCurrencyConfig(pot.currencyCode, currencies);
  const linkedAccount = pot.linkedAccountId
    ? accountMap.get(pot.linkedAccountId) ?? null
    : null;
  const canDelete = potHistory.length === 0;
  const canMoveOut =
    summary.currentBalanceMinor > 0 && moveDestinationPots.length > 0;
  const progressRatio =
    summary.targetAmountMinor && summary.targetAmountMinor > 0
      ? Math.min(100, Math.round(summary.progressPercent))
      : 0;

  const openEditModal = () => {
    setNameInput(pot.name);
    setDescriptionInput(pot.description ?? '');
    setTargetAmountInput(
      pot.targetAmountMinor && pot.targetAmountMinor > 0
        ? formatMinorToMajorInput(
            pot.targetAmountMinor,
            pot.currencyCode,
            currencies,
          )
        : '',
    );
    setHasTargetDate(Boolean(pot.targetDate));
    setTargetDateInput(pot.targetDate ?? getTodayISODate());
    setLinkedAccountId(pot.linkedAccountId);
    setIconInput(pot.icon);
    setColorInput(pot.color);
    setEditError(null);
    setEditVisible(true);
  };

  const handleSaveEdit = async () => {
    if (saving) return;
    setEditError(null);

    const validation = validateSavingsPotInput({
      name: nameInput,
      currencyCode: pot.currencyCode,
      rawTargetAmount: targetAmountInput,
      targetDate: hasTargetDate ? targetDateInput : null,
      catalog: currencies,
    });
    if (!validation.valid || !validation.value) {
      setEditError(validation.error ?? 'Please check your pot details.');
      return;
    }

    setSaving(true);
    try {
      await updateSavingsPot(pot.id, {
        name: validation.value.name,
        description: descriptionInput.trim() || null,
        icon: iconInput,
        color: colorInput,
        targetAmountMinor: validation.value.targetAmountMinor,
        targetDate: validation.value.targetDate,
        linkedAccountId,
      });
      setEditVisible(false);
    } catch (err) {
      setEditError(
        err instanceof Error ? err.message : 'Unable to update savings pot.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleArchiveToggle = async () => {
    if (archiving) return;
    setArchiving(true);
    setActionError(null);
    try {
      if (pot.isArchived) {
        await restoreSavingsPot(pot.id);
      } else {
        await archiveSavingsPot(pot.id);
      }
      setArchiveDialogVisible(false);
    } catch (err) {
      setArchiveDialogVisible(false);
      setActionError(
        err instanceof Error ? err.message : 'Unable to update pot status.',
      );
    } finally {
      setArchiving(false);
    }
  };

  const handleDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    setActionError(null);
    try {
      await deleteSavingsPot(pot.id);
      setDeleteDialogVisible(false);
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/pots');
      }
    } catch (err) {
      setDeleteDialogVisible(false);
      setActionError(
        err instanceof Error ? err.message : 'Unable to delete savings pot.',
      );
    } finally {
      setDeleting(false);
    }
  };

  return (
    <AppScreen
      edges={['top', 'bottom', 'left', 'right']}
      footer={
        <View style={styles.footerCol}>
          <View style={styles.footerRow}>
            <View style={styles.flex1}>
              <AppButton label="Edit" onPress={openEditModal} fullWidth />
            </View>
            <View style={styles.flex1}>
              <AppButton
                label={pot.isArchived ? 'Restore' : 'Archive'}
                variant="outline"
                onPress={() => setArchiveDialogVisible(true)}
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
      <AppHeader title="Pot Details" showBack />

      <AppCard>
        <View style={styles.heroTopRow}>
          <CategoryIcon icon={pot.icon} color={pot.color} size={52} />
          <View style={styles.badges}>
            <View style={[styles.badge, { backgroundColor: theme.surfaceElevated }]}>
              <Text style={[styles.badgeText, { color: theme.textSecondary }]}>
                {pot.currencyCode}
              </Text>
            </View>
            {pot.isArchived ? (
              <View style={[styles.badge, { backgroundColor: theme.warningSoft }]}>
                <Text style={[styles.badgeText, { color: theme.warning }]}>
                  Archived
                </Text>
              </View>
            ) : (
              <View style={[styles.badge, { backgroundColor: theme.primarySoft }]}>
                <Text style={[styles.badgeText, { color: theme.primary }]}>
                  Active Pot
                </Text>
              </View>
            )}
          </View>
        </View>

        <Text style={[styles.potTitle, { color: theme.text }]}>{pot.name}</Text>
        {pot.description ? (
          <Text style={[styles.potDescription, { color: theme.textSecondary }]}>
            {pot.description}
          </Text>
        ) : null}

        <Text style={[styles.primaryLabel, { color: theme.textSecondary }]}>
          Current Reserved Balance
        </Text>
        <Text style={[styles.primaryAmount, { color: theme.text }]}>
          {formatMoney(summary.currentBalanceMinor, pot.currencyCode, {
            catalog: currencies,
            symbolSpace: true,
          })}
        </Text>

        {summary.targetAmountMinor ? (
          <View style={styles.targetBlock}>
            <View style={styles.targetMetaRow}>
              <Text style={[styles.targetMetaText, { color: theme.textSecondary }]}>
                Goal:{' '}
                {formatMoney(summary.targetAmountMinor, pot.currencyCode, {
                  catalog: currencies,
                })}
              </Text>
              <Text
                style={[
                  styles.targetMetaText,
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
                    )} left`}
              </Text>
            </View>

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
          </View>
        ) : null}

        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <View style={styles.metaList}>
          <View style={styles.detailRow}>
            <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
              Preferred Account
            </Text>
            <Text style={[styles.detailValue, { color: theme.text }]}>
              {linkedAccount
                ? `${linkedAccount.name}${linkedAccount.isArchived ? ' (Archived)' : ''}`
                : 'Flexible'}
            </Text>
          </View>
          {pot.targetDate ? (
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
                Target Date
              </Text>
              <Text style={[styles.detailValue, { color: theme.text }]}>
                {formatDateForDisplay(pot.targetDate, settings.dateFormat)}
              </Text>
            </View>
          ) : null}
        </View>
      </AppCard>

      <View style={styles.actionRow}>
        <View style={styles.flex1}>
          <AppButton
            label="Allocate"
            size="sm"
            disabled={pot.isArchived}
            icon={<Ionicons name="add-circle-outline" size={16} color="#FFFFFF" />}
            onPress={() => router.push(`/pots/allocate?potId=${pot.id}`)}
            fullWidth
          />
        </View>
        <View style={styles.flex1}>
          <AppButton
            label="Release"
            variant="secondary"
            size="sm"
            disabled={summary.currentBalanceMinor <= 0}
            icon={
              <Ionicons
                name="arrow-undo-outline"
                size={16}
                color={theme.text}
              />
            }
            onPress={() => router.push(`/pots/release?potId=${pot.id}`)}
            fullWidth
          />
        </View>
        <View style={styles.flex1}>
          <AppButton
            label="Move"
            variant="outline"
            size="sm"
            disabled={!canMoveOut}
            icon={
              <Ionicons
                name="swap-horizontal-outline"
                size={16}
                color={theme.text}
              />
            }
            onPress={() => router.push(`/pots/move?sourcePotId=${pot.id}`)}
            fullWidth
          />
        </View>
      </View>

      {pot.isArchived ? (
        <AppCard
          style={{
            backgroundColor: theme.warningSoft,
            borderColor: theme.warning,
          }}>
          <Text style={[styles.archivedBannerText, { color: theme.warning }]}>
            This pot is archived. New allocations and incoming moves are blocked,
            but you can still release reserved funds or move them to an active
            pot.
          </Text>
        </AppCard>
      ) : null}

      {actionError ? (
        <Text style={[styles.errorText, { color: theme.danger }]}>{actionError}</Text>
      ) : null}

      <View style={styles.sectionHeaderRow}>
        <Text style={[styles.sectionTitle, { color: theme.text }]}>
          Backing Accounts Breakdown ({summary.backingAccounts.length})
        </Text>
      </View>

      {summary.backingAccounts.length === 0 ? (
        <AppCard>
          <Text style={[styles.emptyCardText, { color: theme.textSecondary }]}>
            No funds currently reserved in any account for this pot.
          </Text>
        </AppCard>
      ) : (
        <AppCard>
          {summary.backingAccounts.map((backing, idx) => {
            const acc = accountMap.get(backing.accountId);
            return (
              <View key={backing.accountId}>
                {idx > 0 ? (
                  <View style={[styles.divider, { backgroundColor: theme.border }]} />
                ) : null}
                <Pressable
                  onPress={() => router.push(`/accounts/${backing.accountId}`)}
                  style={({ pressed }) => [
                    styles.backingRow,
                    pressed && styles.pressed,
                  ]}>
                  {acc ? (
                    <CategoryIcon icon={acc.icon} color={acc.color} size={34} />
                  ) : (
                    <CategoryIcon icon="wallet" color={theme.primary} size={34} />
                  )}
                  <View style={styles.flex1}>
                    <Text style={[styles.backingName, { color: theme.text }]}>
                      {backing.accountName}
                      {backing.isArchived ? ' (Archived)' : ''}
                    </Text>
                    <Text style={[styles.backingType, { color: theme.textSecondary }]}>
                      {ACCOUNT_TYPE_LABELS[backing.accountType]}
                    </Text>
                  </View>
                  <Text style={[styles.backingAmount, { color: theme.text }]}>
                    {formatMoney(backing.reservedMinor, pot.currencyCode, {
                      catalog: currencies,
                    })}
                  </Text>
                  <Ionicons
                    name="chevron-forward"
                    size={16}
                    color={theme.textMuted}
                  />
                </Pressable>
              </View>
            );
          })}
        </AppCard>
      )}

      <View style={styles.sectionHeaderRow}>
        <Text style={[styles.sectionTitle, { color: theme.text }]}>
          Pot Activity ({potHistory.length})
        </Text>
      </View>

      {potHistory.length === 0 ? (
        <AppCard>
          <Text style={[styles.emptyCardText, { color: theme.textSecondary }]}>
            No allocations, releases, pot moves, or pot expenses recorded yet.
          </Text>
        </AppCard>
      ) : (
        <View style={styles.historyList}>
          {potHistory.map((op) => {
            const backingAcc = accountMap.get(op.sourceAccountId);
            const isSpend = op.operationType === 'expense_spend';
            const isIncoming = !isSpend && op.destinationPotId === pot.id;
            const otherPotId = isIncoming ? op.sourcePotId : op.destinationPotId;
            const otherPot = otherPotId ? potMap.get(otherPotId) ?? null : null;
            const linkedTx =
              isSpend && op.transactionId ? txMap.get(op.transactionId) ?? null : null;

            const title =
              isSpend
                ? `Spent: ${linkedTx?.title ?? op.note ?? 'Expense'}`
                : op.operationType === 'allocation'
                  ? `Allocated from ${backingAcc?.name ?? 'Account'}`
                  : op.operationType === 'release'
                    ? `Released to ${backingAcc?.name ?? 'Account'}`
                    : isIncoming
                      ? `Moved from ${otherPot?.name ?? 'Pot'}`
                      : `Moved to ${otherPot?.name ?? 'Pot'}`;

            const subtitleParts = [
              formatDateForDisplay(op.operationDate, settings.dateFormat),
              backingAcc ? backingAcc.name : null,
              isSpend ? 'Expense' : null,
              !isSpend && op.note ? op.note : null,
            ].filter(Boolean);

            const rowContent = (
              <AppCard>
                <View style={styles.historyRow}>
                  <View
                    style={[
                      styles.opIconCircle,
                      {
                        backgroundColor: isSpend
                          ? theme.expenseSoft
                          : op.operationType === 'release'
                            ? theme.warningSoft
                            : isIncoming
                              ? theme.incomeSoft
                              : theme.primarySoft,
                      },
                    ]}>
                    <Ionicons
                      name={
                        isSpend
                          ? 'cart-outline'
                          : op.operationType === 'allocation'
                            ? 'arrow-down-outline'
                            : op.operationType === 'release'
                              ? 'arrow-up-outline'
                              : 'swap-horizontal-outline'
                      }
                      size={18}
                      color={
                        isSpend
                          ? theme.expense
                          : op.operationType === 'release'
                            ? theme.warning
                            : isIncoming
                              ? theme.income
                              : theme.primary
                      }
                    />
                  </View>

                  <View style={styles.flex1}>
                    <Text
                      style={[styles.historyTitle, { color: theme.text }]}
                      numberOfLines={1}>
                      {title}
                    </Text>
                    <Text
                      style={[styles.historySub, { color: theme.textSecondary }]}
                      numberOfLines={2}>
                      {subtitleParts.join(' · ')}
                    </Text>
                  </View>

                  <View style={styles.historyAmountCol}>
                    <Text
                      style={[
                        styles.historyAmount,
                        {
                          color: isSpend
                            ? theme.expense
                            : isIncoming
                              ? theme.income
                              : theme.text,
                        },
                      ]}>
                      {isIncoming ? '+' : '-'}
                      {formatMoney(op.amountMinor, op.currencyCode, {
                        catalog: currencies,
                      })}
                    </Text>
                    <Text style={[styles.historyStamp, { color: theme.textMuted }]}>
                      {formatDateTimeForDisplay(op.createdAt, settings.dateFormat)}
                    </Text>
                  </View>
                </View>
              </AppCard>
            );

            if (isSpend && op.transactionId) {
              return (
                <Pressable
                  key={op.id}
                  onPress={() => router.push(`/transactions/${op.transactionId}`)}
                  accessibilityRole="button"
                  style={({ pressed }) => [pressed && styles.pressed]}>
                  {rowContent}
                </Pressable>
              );
            }

            return <View key={op.id}>{rowContent}</View>;
          })}
        </View>
      )}

      <BottomSheetModal
        visible={editVisible}
        onClose={() => setEditVisible(false)}
        keyboardAvoiding>
        <View style={styles.sheetHeader}>
          <Text style={[styles.modalTitle, { color: theme.text }]}>
            Edit Savings Pot
          </Text>
          <Pressable
            onPress={() => setEditVisible(false)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Close edit pot modal">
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
              label="Pot Name"
              value={nameInput}
              onChangeText={(text) => {
                setNameInput(text);
                if (editError) setEditError(null);
              }}
              maxLength={40}
            />

            <AppInput
              label="Description (Optional)"
              value={descriptionInput}
              onChangeText={setDescriptionInput}
              maxLength={120}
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
                  {currencyConfig.code} · {currencyConfig.name}
                  {potHistory.length > 0 ? ' (locked after operations exist)' : ''}
                </Text>
              </View>
            </View>

            <AppInput
              label="Target Amount (Optional)"
              prefix={currencyConfig.symbol}
              value={targetAmountInput}
              onChangeText={(text) => {
                setTargetAmountInput(text);
                if (editError) setEditError(null);
              }}
              placeholder="Leave blank to clear target"
              keyboardType={
                currencyConfig.minorUnits === 0 ? 'number-pad' : 'decimal-pad'
              }
            />

            <View style={styles.switchRow}>
              <View style={styles.switchMeta}>
                <Text style={[styles.label, { color: theme.text }]}>
                  Set Target Date
                </Text>
              </View>
              <Switch
                value={hasTargetDate}
                onValueChange={setHasTargetDate}
                trackColor={{ false: theme.border, true: theme.primarySoft }}
                thumbColor={hasTargetDate ? theme.primary : theme.textMuted}
              />
            </View>

            {hasTargetDate ? (
              <DatePickerField
                label="Target Date"
                value={targetDateInput}
                dateFormat={settings.dateFormat}
                onChange={setTargetDateInput}
              />
            ) : null}

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.text }]}>
                Preferred Backing Account
              </Text>
              <View style={styles.accountChips}>
                <Pressable
                  onPress={() => setLinkedAccountId(null)}
                  style={[
                    styles.accountChip,
                    {
                      backgroundColor: !linkedAccountId
                        ? theme.primarySoft
                        : theme.surfaceElevated,
                      borderColor: !linkedAccountId ? theme.primary : theme.border,
                    },
                  ]}>
                  <Text
                    style={[
                      styles.accountChipText,
                      {
                        color: !linkedAccountId
                          ? theme.primary
                          : theme.textSecondary,
                      },
                    ]}>
                    Flexible
                  </Text>
                </Pressable>
                {eligibleBackingAccounts.map((acc) => {
                  const selected = acc.id === linkedAccountId;
                  return (
                    <Pressable
                      key={acc.id}
                      onPress={() => setLinkedAccountId(acc.id)}
                      style={[
                        styles.accountChip,
                        {
                          backgroundColor: selected
                            ? theme.primarySoft
                            : theme.surfaceElevated,
                          borderColor: selected ? theme.primary : theme.border,
                        },
                      ]}>
                      <Text
                        style={[
                          styles.accountChipText,
                          {
                            color: selected ? theme.primary : theme.textSecondary,
                          },
                        ]}>
                        {acc.name}
                        {acc.isArchived ? ' (Archived)' : ''}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.text }]}>Icon</Text>
              <View style={styles.iconGrid}>
                {POT_ICONS.map((iconKey) => {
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
                {POT_COLORS.map((hex) => {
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

            {editError ? (
              <Text style={[styles.errorText, { color: theme.danger }]}>
                {editError}
              </Text>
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

      <ConfirmDialog
        visible={archiveDialogVisible}
        title={pot.isArchived ? 'Restore Savings Pot?' : 'Archive Savings Pot?'}
        message={
          pot.isArchived
            ? `Restore "${pot.name}" to your active savings pots list?`
            : `Archive "${pot.name}"? New allocations will be blocked, while any existing reserved funds can still be released or moved.`
        }
        confirmLabel={pot.isArchived ? 'Restore' : 'Archive'}
        cancelLabel="Cancel"
        loading={archiving}
        onConfirm={() => void handleArchiveToggle()}
        onCancel={() => setArchiveDialogVisible(false)}
      />

      <ConfirmDialog
        visible={deleteDialogVisible}
        title="Delete Savings Pot?"
        message={`Permanently delete "${pot.name}"? This is allowed because this pot has no operation or expense history.`}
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
  pressed: {
    opacity: 0.78,
  },
  heroTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  badges: {
    flexDirection: 'row',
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
  potTitle: {
    fontSize: 22,
    fontWeight: '700',
    marginTop: Spacing.one,
  },
  potDescription: {
    fontSize: 13,
    lineHeight: 18,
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
  targetBlock: {
    gap: 6,
    marginTop: Spacing.one,
  },
  targetMetaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  targetMetaText: {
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
  divider: {
    height: 1,
    width: '100%',
  },
  metaList: {
    gap: Spacing.one,
  },
  detailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 2,
  },
  detailLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  detailValue: {
    fontSize: 14,
    fontWeight: '700',
  },
  actionRow: {
    flexDirection: 'row',
    gap: Spacing.two,
  },
  flex1: {
    flex: 1,
  },
  archivedBannerText: {
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  errorText: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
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
  emptyCardText: {
    fontSize: 13,
    textAlign: 'center',
    paddingVertical: Spacing.two,
  },
  backingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingVertical: Spacing.one + 2,
  },
  backingName: {
    fontSize: 14,
    fontWeight: '600',
  },
  backingType: {
    fontSize: 12,
  },
  backingAmount: {
    fontSize: 14,
    fontWeight: '700',
  },
  historyList: {
    gap: Spacing.two,
  },
  historyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
  },
  opIconCircle: {
    width: 36,
    height: 36,
    borderRadius: Radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  historyTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  historySub: {
    fontSize: 12,
    lineHeight: 16,
  },
  historyAmountCol: {
    alignItems: 'flex-end',
    gap: 2,
  },
  historyAmount: {
    fontSize: 14,
    fontWeight: '700',
  },
  historyStamp: {
    fontSize: 10,
  },
  footerCol: {
    gap: Spacing.two,
  },
  footerRow: {
    flexDirection: 'row',
    gap: Spacing.two,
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
  accountChips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
  },
  accountChip: {
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.one + 2,
    borderRadius: Radius.full,
    borderWidth: 1,
  },
  accountChipText: {
    fontSize: 12,
    fontWeight: '600',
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
});
