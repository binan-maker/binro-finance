import Ionicons from '@expo/vector-icons/Ionicons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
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
  LoadingState,
} from '@/components/common';
import { DatePickerField } from '@/components/forms/DatePickerField';
import { getCurrencyConfig } from '@/constants/currencies';
import { Radius, Spacing } from '@/constants/theme';
import { repositories } from '@/database/repositories';
import { useTheme } from '@/hooks/use-theme';
import {
  calculateAccountReservedInPotsMinor,
  calculateAccountUnreservedBalanceMinor,
  calculateCreditCardDebtMinor,
} from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import type { Transfer } from '@/types/models';
import {
  ACCOUNT_TYPE_LABELS,
  getEligibleCreditCardsForRepayment,
  getEligibleTransferDestinationAccounts,
  getEligibleTransferSourceAccounts,
  resolveTransactionAccountDisplay,
} from '@/utils/accountSelection';
import { formatDateForDisplay, formatDateTimeForDisplay } from '@/utils/date';
import { formatMinorToMajorInput, formatMoney, parseMajorToMinor } from '@/utils/money';
import { validateTransferInput } from '@/utils/validation';

export default function TransferDetailsScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const transactions = useAppStore((s) => s.transactions);
  const transfers = useAppStore((s) => s.transfers);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const currencies = useAppStore((s) => s.currencies);
  const updateTransfer = useAppStore((s) => s.updateTransfer);
  const deleteTransfer = useAppStore((s) => s.deleteTransfer);

  const transferFromStore = transfers.find((t) => t.id === id) ?? null;
  const [fetchedTransfer, setFetchedTransfer] = useState<Transfer | null>(null);
  const [loading, setLoading] = useState(!transferFromStore && Boolean(id));
  const [isEditing, setIsEditing] = useState(false);

  const [fromAccountId, setFromAccountId] = useState<string>('');
  const [toAccountId, setToAccountId] = useState<string>('');
  const [amountInput, setAmountInput] = useState('');
  const [transferDate, setTransferDate] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [destPickerOpen, setDestPickerOpen] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const [deleteDialogVisible, setDeleteDialogVisible] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadedTransfer = transferFromStore ?? fetchedTransfer;

  useEffect(() => {
    if (transferFromStore || !id) return;
    let active = true;
    repositories.transfers
      .getById(id)
      .then((found) => {
        if (active) {
          setFetchedTransfer(found);
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [id, transferFromStore]);

  const accountMap = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts],
  );

  const editSourceCandidates = useMemo(() => {
    if (!loadedTransfer) return [];
    return getEligibleTransferSourceAccounts(accounts, {
      currencyCode: loadedTransfer.currencyCode,
      allowArchivedAccountId: loadedTransfer.fromAccountId,
    });
  }, [accounts, loadedTransfer]);

  const editFromAccount = useMemo(
    () => editSourceCandidates.find((a) => a.id === fromAccountId) ?? null,
    [editSourceCandidates, fromAccountId],
  );

  const editDestCandidates = useMemo(() => {
    if (!loadedTransfer) return [];
    if (loadedTransfer.kind === 'credit_card_repayment') {
      return getEligibleCreditCardsForRepayment(accounts, {
        currencyCode: loadedTransfer.currencyCode,
        allowArchivedAccountId: loadedTransfer.toAccountId,
      });
    }
    return getEligibleTransferDestinationAccounts(accounts, {
      fromAccount: editFromAccount,
      allowArchivedAccountId: loadedTransfer.toAccountId,
    });
  }, [accounts, loadedTransfer, editFromAccount]);

  const editToAccount = useMemo(
    () => editDestCandidates.find((a) => a.id === toAccountId) ?? null,
    [editDestCandidates, toAccountId],
  );

  const editFromReservedMinor = useMemo(
    () =>
      editFromAccount
        ? calculateAccountReservedInPotsMinor(
            editFromAccount.id,
            savingsPotOperations,
            null,
            editFromAccount.currencyCode,
          )
        : 0,
    [editFromAccount, savingsPotOperations],
  );

  const preTransferSourceBalanceMinor = useMemo(() => {
    if (!loadedTransfer || !editFromAccount) return 0;
    return calculateAccountUnreservedBalanceMinor(
      editFromAccount,
      transactions,
      transfers,
      savingsPotOperations,
      { excludeTransferId: loadedTransfer.id },
    );
  }, [loadedTransfer, editFromAccount, transactions, transfers, savingsPotOperations]);

  const preTransferCardDebtMinor = useMemo(() => {
    if (
      !loadedTransfer ||
      loadedTransfer.kind !== 'credit_card_repayment' ||
      !editToAccount
    ) {
      return 0;
    }
    return calculateCreditCardDebtMinor(
      editToAccount,
      transactions,
      transfers,
      loadedTransfer.id,
    );
  }, [loadedTransfer, editToAccount, transactions, transfers]);

  if (loading) {
    return (
      <AppScreen>
        <AppHeader title="Transfer Details" showBack />
        <LoadingState message="Loading transfer..." />
      </AppScreen>
    );
  }

  if (!loadedTransfer) {
    return (
      <AppScreen>
        <AppHeader title="Transfer Details" showBack />
        <EmptyState
          icon="alert-circle-outline"
          title="Transfer not found"
          description="This transfer or repayment may have been deleted."
          actionLabel="Go Back"
          onAction={() => router.back()}
        />
      </AppScreen>
    );
  }

  const isRepayment = loadedTransfer.kind === 'credit_card_repayment';
  const fromDisplay = resolveTransactionAccountDisplay(
    loadedTransfer.fromAccountId,
    accountMap,
  );
  const toDisplay = resolveTransactionAccountDisplay(
    loadedTransfer.toAccountId,
    accountMap,
  );
  const currencyConfig = getCurrencyConfig(loadedTransfer.currencyCode, currencies);

  const enterEditMode = () => {
    setFromAccountId(loadedTransfer.fromAccountId);
    setToAccountId(loadedTransfer.toAccountId);
    setAmountInput(
      formatMinorToMajorInput(
        loadedTransfer.amountMinor,
        loadedTransfer.currencyCode,
        currencies,
      ),
    );
    setTransferDate(loadedTransfer.transferDate);
    setNoteInput(loadedTransfer.note ?? '');
    setEditError(null);
    setIsEditing(true);
  };

  const handleSaveEdit = async () => {
    if (savingRef.current) return;
    setEditError(null);

    const validation = validateTransferInput({
      kind: loadedTransfer.kind,
      fromAccountId: editFromAccount?.id ?? fromAccountId,
      toAccountId: editToAccount?.id ?? toAccountId,
      rawAmount: amountInput,
      currencyCode: loadedTransfer.currencyCode,
      transferDate,
      availableSourceBalanceMinor: editFromAccount
        ? preTransferSourceBalanceMinor
        : undefined,
      outstandingCardDebtMinor:
        isRepayment && editToAccount ? preTransferCardDebtMinor : undefined,
      catalog: currencies,
    });

    if (!validation.valid || !validation.value) {
      setEditError(validation.error ?? 'Please check transfer details.');
      return;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      await updateTransfer(loadedTransfer.id, {
        fromAccountId: editFromAccount?.id ?? fromAccountId,
        toAccountId: editToAccount?.id ?? toAccountId,
        amountMinor: validation.value.amountMinor,
        transferDate,
        note: noteInput.trim() || null,
      });
      setIsEditing(false);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Unable to update transfer.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    setActionError(null);
    try {
      await deleteTransfer(loadedTransfer.id);
      setDeleteDialogVisible(false);
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/(tabs)/transactions');
      }
    } catch {
      setDeleteDialogVisible(false);
      setActionError('Unable to delete transfer. Please try again.');
    } finally {
      setDeleting(false);
    }
  };

  const parsedEditAmount = parseMajorToMinor(
    amountInput,
    loadedTransfer.currencyCode,
    currencies,
  );

  if (isEditing) {
    return (
      <AppScreen
        edges={['top', 'bottom', 'left', 'right']}
        footer={
          <View style={styles.footerActions}>
            <View style={styles.footerBtnWrap}>
              <AppButton
                label="Cancel"
                variant="outline"
                onPress={() => setIsEditing(false)}
                disabled={saving}
                fullWidth
              />
            </View>
            <View style={styles.footerBtnWrap}>
              <AppButton
                label="Save Changes"
                onPress={() => void handleSaveEdit()}
                loading={saving}
                fullWidth
              />
            </View>
          </View>
        }>
        <AppHeader
          title={isRepayment ? 'Edit Card Repayment' : 'Edit Transfer'}
          subtitle={`${loadedTransfer.currencyCode} · Balances recalculate automatically`}
          showBack
          onBackPress={() => setIsEditing(false)}
        />

        <AppCard>
          <View style={styles.fieldGroup}>
            <Text style={[styles.label, { color: theme.text }]}>
              {isRepayment ? 'Pay From Account' : 'From Account'}
            </Text>
            <Pressable
              onPress={() => setSourcePickerOpen(true)}
              accessibilityRole="button"
              style={[
                styles.accountSelector,
                {
                  backgroundColor: theme.surfaceElevated,
                  borderColor: theme.border,
                },
              ]}>
              {editFromAccount ? (
                <>
                  <CategoryIcon
                    icon={editFromAccount.icon}
                    color={editFromAccount.color}
                    size={34}
                  />
                  <View style={styles.accountMeta}>
                    <Text style={[styles.accountName, { color: theme.text }]} numberOfLines={1}>
                      {editFromAccount.name}
                      {editFromAccount.isArchived ? ' (Archived)' : ''}
                    </Text>
                    <Text style={[styles.accountSub, { color: theme.textSecondary }]}>
                      Pre-transfer transferable{' '}
                      {formatMoney(preTransferSourceBalanceMinor, loadedTransfer.currencyCode, {
                        catalog: currencies,
                      })}
                    </Text>
                  </View>
                  <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
                </>
              ) : (
                <Text style={[styles.accountSub, { color: theme.textMuted }]}>
                  Select source account
                </Text>
              )}
            </Pressable>
            {editFromAccount && editFromReservedMinor > 0 ? (
              <Text style={[styles.reservedNote, { color: theme.textSecondary }]}>
                Reserved in pots:{' '}
                {formatMoney(editFromReservedMinor, loadedTransfer.currencyCode, {
                  catalog: currencies,
                })}{' '}
                (excluded from transferable funds)
              </Text>
            ) : null}
          </View>

          <View style={styles.fieldGroup}>
            <Text style={[styles.label, { color: theme.text }]}>
              {isRepayment ? 'Credit Card' : 'To Account'}
            </Text>
            <Pressable
              onPress={() => setDestPickerOpen(true)}
              accessibilityRole="button"
              style={[
                styles.accountSelector,
                {
                  backgroundColor: theme.surfaceElevated,
                  borderColor: theme.border,
                },
              ]}>
              {editToAccount ? (
                <>
                  <CategoryIcon
                    icon={editToAccount.icon}
                    color={editToAccount.color}
                    size={34}
                  />
                  <View style={styles.accountMeta}>
                    <Text style={[styles.accountName, { color: theme.text }]} numberOfLines={1}>
                      {editToAccount.name}
                      {editToAccount.isArchived ? ' (Archived)' : ''}
                    </Text>
                    <Text style={[styles.accountSub, { color: theme.textSecondary }]}>
                      {isRepayment
                        ? `Pre-repayment debt ${formatMoney(
                            preTransferCardDebtMinor,
                            loadedTransfer.currencyCode,
                            { catalog: currencies },
                          )}`
                        : ACCOUNT_TYPE_LABELS[editToAccount.type]}
                    </Text>
                  </View>
                  <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
                </>
              ) : (
                <Text style={[styles.accountSub, { color: theme.textMuted }]}>
                  Select destination account
                </Text>
              )}
            </Pressable>
          </View>
        </AppCard>

        <AppCard>
          <AppInput
            label={`Amount (${loadedTransfer.currencyCode})`}
            prefix={currencyConfig.symbol}
            value={amountInput}
            onChangeText={(text) => {
              setAmountInput(text);
              if (editError) setEditError(null);
            }}
            keyboardType={currencyConfig.minorUnits === 0 ? 'number-pad' : 'decimal-pad'}
          />

          <DatePickerField
            label="Date"
            value={transferDate}
            dateFormat={settings.dateFormat}
            onChange={(nextDate) => {
              setTransferDate(nextDate);
              if (editError) setEditError(null);
            }}
          />

          <AppInput
            label="Note (Optional)"
            value={noteInput}
            onChangeText={setNoteInput}
            placeholder="Optional note"
            maxLength={140}
          />
        </AppCard>

        {editFromAccount && editToAccount && parsedEditAmount && parsedEditAmount > 0 ? (
          <AppCard>
            <Text style={[styles.previewTitle, { color: theme.text }]}>Updated Impact</Text>
            <View style={styles.previewRow}>
              <Text style={[styles.previewAccount, { color: theme.textSecondary }]}>
                {editFromAccount.name}
              </Text>
              <Text
                style={[
                  styles.previewAmount,
                  {
                    color:
                      preTransferSourceBalanceMinor - parsedEditAmount < 0
                        ? theme.danger
                        : theme.text,
                  },
                ]}>
                {formatMoney(
                  preTransferSourceBalanceMinor - parsedEditAmount,
                  loadedTransfer.currencyCode,
                  { catalog: currencies },
                )}
              </Text>
            </View>
            {isRepayment ? (
              <View style={styles.previewRow}>
                <Text style={[styles.previewAccount, { color: theme.textSecondary }]}>
                  {editToAccount.name} Debt After
                </Text>
                <Text style={[styles.previewAmount, { color: theme.income }]}>
                  {formatMoney(
                    Math.max(0, preTransferCardDebtMinor - parsedEditAmount),
                    loadedTransfer.currencyCode,
                    { catalog: currencies },
                  )}
                </Text>
              </View>
            ) : null}
          </AppCard>
        ) : null}

        {editError ? (
          <Text style={[styles.errorText, { color: theme.danger }]}>{editError}</Text>
        ) : null}

        <BottomSheetModal
          visible={sourcePickerOpen}
          onClose={() => setSourcePickerOpen(false)}>
          <Text style={[styles.modalTitle, { color: theme.text }]}>
            Select Source ({loadedTransfer.currencyCode})
          </Text>
          <ScrollView style={styles.pickerScroll}>
            <View style={styles.pickerList}>
              {editSourceCandidates.map((acc) => {
                const selected = acc.id === fromAccountId;
                const reserved = calculateAccountReservedInPotsMinor(
                  acc.id,
                  savingsPotOperations,
                  null,
                  acc.currencyCode,
                );
                const bal = calculateAccountUnreservedBalanceMinor(
                  acc,
                  transactions,
                  transfers,
                  savingsPotOperations,
                  { excludeTransferId: loadedTransfer.id },
                );
                return (
                  <Pressable
                    key={acc.id}
                    onPress={() => {
                      setFromAccountId(acc.id);
                      if (acc.id === toAccountId) {
                        const fallbackDest =
                          editDestCandidates.find(
                            (d) => d.id !== acc.id && !d.isArchived,
                          ) ?? editDestCandidates.find((d) => d.id !== acc.id);
                        if (fallbackDest) setToAccountId(fallbackDest.id);
                      }
                      setSourcePickerOpen(false);
                      setEditError(null);
                    }}
                    style={[
                      styles.pickerRow,
                      {
                        backgroundColor: selected
                          ? theme.primarySoft
                          : theme.surfaceElevated,
                        borderColor: selected ? theme.primary : theme.border,
                      },
                    ]}>
                    <CategoryIcon icon={acc.icon} color={acc.color} size={32} />
                    <View style={styles.accountMeta}>
                      <Text style={[styles.accountName, { color: theme.text }]}>
                        {acc.name}
                        {acc.isArchived ? ' (Archived)' : ''}
                      </Text>
                      <Text style={[styles.accountSub, { color: theme.textSecondary }]}>
                        {ACCOUNT_TYPE_LABELS[acc.type]} · Pre-transfer transferable{' '}
                        {formatMoney(bal, acc.currencyCode, { catalog: currencies })}
                        {reserved > 0
                          ? ` · Reserved ${formatMoney(reserved, acc.currencyCode, {
                              catalog: currencies,
                            })}`
                          : ''}
                      </Text>
                    </View>
                    {selected ? (
                      <Ionicons name="checkmark-circle" size={18} color={theme.primary} />
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
        </BottomSheetModal>

        <BottomSheetModal
          visible={destPickerOpen}
          onClose={() => setDestPickerOpen(false)}>
          <Text style={[styles.modalTitle, { color: theme.text }]}>
            {isRepayment ? 'Select Credit Card' : 'Select Destination Account'}
          </Text>
          <ScrollView style={styles.pickerScroll}>
            <View style={styles.pickerList}>
              {editDestCandidates.map((acc) => {
                const selected = acc.id === toAccountId;
                return (
                  <Pressable
                    key={acc.id}
                    onPress={() => {
                      setToAccountId(acc.id);
                      setDestPickerOpen(false);
                      setEditError(null);
                    }}
                    style={[
                      styles.pickerRow,
                      {
                        backgroundColor: selected
                          ? theme.primarySoft
                          : theme.surfaceElevated,
                        borderColor: selected ? theme.primary : theme.border,
                      },
                    ]}>
                    <CategoryIcon icon={acc.icon} color={acc.color} size={32} />
                    <View style={styles.accountMeta}>
                      <Text style={[styles.accountName, { color: theme.text }]}>
                        {acc.name}
                        {acc.isArchived ? ' (Archived)' : ''}
                      </Text>
                      <Text style={[styles.accountSub, { color: theme.textSecondary }]}>
                        {ACCOUNT_TYPE_LABELS[acc.type]} · {acc.currencyCode}
                      </Text>
                    </View>
                    {selected ? (
                      <Ionicons name="checkmark-circle" size={18} color={theme.primary} />
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
        </BottomSheetModal>
      </AppScreen>
    );
  }

  return (
    <AppScreen
      edges={['top', 'bottom', 'left', 'right']}
      footer={
        <View style={styles.footerActions}>
          <View style={styles.footerBtnWrap}>
            <AppButton
              label={isRepayment ? 'Edit Repayment' : 'Edit Transfer'}
              onPress={enterEditMode}
              fullWidth
            />
          </View>
          <View style={styles.footerBtnWrap}>
            <AppButton
              label="Delete"
              variant="danger"
              onPress={() => setDeleteDialogVisible(true)}
              fullWidth
            />
          </View>
        </View>
      }>
      <AppHeader
        title={isRepayment ? 'Repayment Details' : 'Transfer Details'}
        showBack
      />

      <AppCard>
        <View style={styles.heroTop}>
          <View
            style={[
              styles.heroIcon,
              { backgroundColor: isRepayment ? theme.warningSoft : theme.primarySoft },
            ]}>
            <Ionicons
              name={isRepayment ? 'card-outline' : 'swap-horizontal-outline'}
              size={24}
              color={isRepayment ? theme.warning : theme.primary}
            />
          </View>
          <View
            style={[
              styles.kindPill,
              { backgroundColor: isRepayment ? theme.warningSoft : theme.primarySoft },
            ]}>
            <Text
              style={[
                styles.kindPillText,
                { color: isRepayment ? theme.warning : theme.primary },
              ]}>
              {isRepayment ? 'Credit Card Repayment' : 'Internal Transfer'}
            </Text>
          </View>
        </View>

        <Text style={[styles.heroTitle, { color: theme.text }]}>
          {fromDisplay.displayName} → {toDisplay.displayName}
        </Text>
        <Text style={[styles.heroAmount, { color: theme.text }]}>
          {formatMoney(loadedTransfer.amountMinor, loadedTransfer.currencyCode, {
            catalog: currencies,
          })}
        </Text>
        <Text style={[styles.heroHint, { color: theme.textMuted }]}>
          {isRepayment
            ? 'Reduces credit-card debt without counting as an expense.'
            : 'Moves funds between accounts without changing net worth, income, or expenses.'}
        </Text>
      </AppCard>

      <AppCard>
        <DetailRow label="From Account" value={fromDisplay.detailLabel} />
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow
          label={isRepayment ? 'Credit Card' : 'To Account'}
          value={toDisplay.detailLabel}
        />
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow
          label="Date"
          value={formatDateForDisplay(loadedTransfer.transferDate, settings.dateFormat)}
        />
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow label="Currency" value={loadedTransfer.currencyCode} />
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow
          label="Note"
          value={loadedTransfer.note ? loadedTransfer.note : 'No note added'}
        />
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow label="Status" value="Completed" />
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow
          label="Recorded"
          value={formatDateTimeForDisplay(loadedTransfer.createdAt, settings.dateFormat)}
        />
      </AppCard>

      {actionError ? (
        <Text style={[styles.errorText, { color: theme.danger }]}>{actionError}</Text>
      ) : null}

      <ConfirmDialog
        visible={deleteDialogVisible}
        title={isRepayment ? 'Delete Repayment?' : 'Delete Transfer?'}
        message={`Delete this ${isRepayment ? 'repayment' : 'transfer'} of ${formatMoney(
          loadedTransfer.amountMinor,
          loadedTransfer.currencyCode,
          { catalog: currencies },
        )}? Account balances will reverse automatically.`}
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

function DetailRow({ label, value }: { label: string; value: string }) {
  const theme = useTheme();
  return (
    <View style={styles.detailRow}>
      <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>{label}</Text>
      <Text style={[styles.detailValue, { color: theme.text }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  heroTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  heroIcon: {
    width: 48,
    height: 48,
    borderRadius: Radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  kindPill: {
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.one + 2,
    borderRadius: Radius.full,
  },
  kindPillText: {
    fontSize: 12,
    fontWeight: '700',
  },
  heroTitle: {
    fontSize: 19,
    fontWeight: '700',
    marginTop: Spacing.one,
  },
  heroAmount: {
    fontSize: 30,
    fontWeight: '700',
  },
  heroHint: {
    fontSize: 12,
    lineHeight: 16,
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: Spacing.three,
    paddingVertical: Spacing.one,
  },
  detailLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  detailValue: {
    flex: 1,
    fontSize: 14,
    fontWeight: '500',
    textAlign: 'right',
  },
  divider: {
    height: 1,
    width: '100%',
  },
  errorText: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
  footerActions: {
    flexDirection: 'row',
    gap: Spacing.two,
  },
  footerBtnWrap: {
    flex: 1,
  },
  fieldGroup: {
    gap: Spacing.one + 2,
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
  },
  accountSelector: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
    borderRadius: Radius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.two + 2,
  },
  accountMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  accountName: {
    fontSize: 15,
    fontWeight: '600',
  },
  accountSub: {
    fontSize: 12,
  },
  previewTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  previewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  previewAccount: {
    fontSize: 13,
    fontWeight: '600',
    flex: 1,
  },
  previewAmount: {
    fontSize: 13,
    fontWeight: '700',
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '700',
  },
  pickerScroll: {
    maxHeight: 360,
  },
  pickerList: {
    gap: Spacing.two,
  },
  pickerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
    padding: Spacing.two + 2,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  reservedNote: {
    fontSize: 12,
    lineHeight: 16,
  },
});
