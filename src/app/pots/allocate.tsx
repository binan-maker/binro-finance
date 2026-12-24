import Ionicons from '@expo/vector-icons/Ionicons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  AppButton,
  AppCard,
  AppHeader,
  AppInput,
  AppScreen,
  BottomSheetModal,
  CategoryIcon,
  EmptyState,
} from '@/components/common';
import { DatePickerField } from '@/components/forms/DatePickerField';
import { getCurrencyConfig } from '@/constants/currencies';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  calculateAccountAvailableBalanceMinor,
  calculateAccountReservedInPotsMinor,
  calculateAccountUnreservedBalanceMinor,
  calculatePotBalanceSummary,
} from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import {
  ACCOUNT_TYPE_LABELS,
  getEligiblePotBackingAccounts,
} from '@/utils/accountSelection';
import { getTodayISODate } from '@/utils/date';
import { formatMinorToMajorInput, formatMoney, parseMajorToMinor } from '@/utils/money';
import { validatePotOperationInput } from '@/utils/validation';

export default function AllocateToPotScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { potId: initialPotId, accountId: initialAccountId } =
    useLocalSearchParams<{ potId?: string; accountId?: string }>();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const transactions = useAppStore((s) => s.transactions);
  const transfers = useAppStore((s) => s.transfers);
  const savingsPots = useAppStore((s) => s.savingsPots);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const currencies = useAppStore((s) => s.currencies);
  const allocateToPot = useAppStore((s) => s.allocateToPot);

  const activePots = useMemo(
    () => savingsPots.filter((p) => !p.isArchived),
    [savingsPots],
  );

  const defaultPot = useMemo(() => {
    if (initialPotId) {
      const matched = activePots.find((p) => p.id === initialPotId);
      if (matched) return matched;
    }
    if (initialAccountId) {
      const acc = accounts.find((a) => a.id === initialAccountId);
      if (acc) {
        const linked = activePots.find(
          (p) => p.linkedAccountId === acc.id && p.currencyCode === acc.currencyCode,
        );
        if (linked) return linked;
        const sameCur = activePots.find((p) => p.currencyCode === acc.currencyCode);
        if (sameCur) return sameCur;
      }
    }
    return (
      activePots.find((p) => p.currencyCode === settings.currencyCode) ??
      activePots[0] ??
      null
    );
  }, [activePots, initialPotId, initialAccountId, accounts, settings.currencyCode]);

  const [selectedPotId, setSelectedPotId] = useState<string | null>(
    defaultPot?.id ?? null,
  );

  const selectedPot = useMemo(
    () => activePots.find((p) => p.id === selectedPotId) ?? defaultPot,
    [activePots, selectedPotId, defaultPot],
  );

  const eligibleAccounts = useMemo(
    () =>
      selectedPot
        ? getEligiblePotBackingAccounts(accounts, selectedPot.currencyCode)
        : [],
    [accounts, selectedPot],
  );

  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(() => {
    if (!selectedPot) return null;
    if (
      initialAccountId &&
      eligibleAccounts.some((a) => a.id === initialAccountId)
    ) {
      return initialAccountId;
    }
    if (
      selectedPot.linkedAccountId &&
      eligibleAccounts.some((a) => a.id === selectedPot.linkedAccountId)
    ) {
      return selectedPot.linkedAccountId;
    }
    return eligibleAccounts[0]?.id ?? null;
  });

  const selectedAccount = useMemo(() => {
    if (eligibleAccounts.length === 0) return null;
    return (
      eligibleAccounts.find((a) => a.id === selectedAccountId) ??
      (selectedPot?.linkedAccountId
        ? eligibleAccounts.find((a) => a.id === selectedPot.linkedAccountId)
        : undefined) ??
      eligibleAccounts[0]
    );
  }, [eligibleAccounts, selectedAccountId, selectedPot]);

  const [amountInput, setAmountInput] = useState('');
  const [operationDate, setOperationDate] = useState(getTodayISODate());
  const [noteInput, setNoteInput] = useState('');
  const [potPickerOpen, setPotPickerOpen] = useState(false);
  const [accountPickerOpen, setAccountPickerOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const potSummary = useMemo(
    () =>
      selectedPot
        ? calculatePotBalanceSummary(selectedPot, savingsPotOperations, accounts)
        : null,
    [selectedPot, savingsPotOperations, accounts],
  );

  const accountActualMinor = useMemo(
    () =>
      selectedAccount
        ? calculateAccountAvailableBalanceMinor(
            selectedAccount,
            transactions,
            transfers,
          )
        : 0,
    [selectedAccount, transactions, transfers],
  );

  const accountReservedMinor = useMemo(
    () =>
      selectedAccount
        ? calculateAccountReservedInPotsMinor(
            selectedAccount.id,
            savingsPotOperations,
            null,
            selectedAccount.currencyCode,
          )
        : 0,
    [selectedAccount, savingsPotOperations],
  );

  const accountUnreservedMinor = useMemo(
    () =>
      selectedAccount
        ? calculateAccountUnreservedBalanceMinor(
            selectedAccount,
            transactions,
            transfers,
            savingsPotOperations,
          )
        : 0,
    [selectedAccount, transactions, transfers, savingsPotOperations],
  );

  const activeCurrency = selectedPot?.currencyCode ?? settings.currencyCode;
  const currencyConfig = getCurrencyConfig(activeCurrency, currencies);
  const parsedAmountMinor = useMemo(
    () => parseMajorToMinor(amountInput, activeCurrency, currencies),
    [amountInput, activeCurrency, currencies],
  );

  const handleSelectPot = (potId: string) => {
    setSelectedPotId(potId);
    const nextPot = activePots.find((p) => p.id === potId) ?? null;
    if (nextPot) {
      const nextAccounts = getEligiblePotBackingAccounts(
        accounts,
        nextPot.currencyCode,
      );
      if (!nextAccounts.some((a) => a.id === selectedAccountId)) {
        const preferred =
          nextPot.linkedAccountId &&
          nextAccounts.some((a) => a.id === nextPot.linkedAccountId)
            ? nextPot.linkedAccountId
            : nextAccounts[0]?.id ?? null;
        setSelectedAccountId(preferred);
      }
    }
    setPotPickerOpen(false);
    setFormError(null);
  };

  const handleUseMaxUnreserved = () => {
    if (!selectedAccount || accountUnreservedMinor <= 0) return;
    setAmountInput(
      formatMinorToMajorInput(accountUnreservedMinor, activeCurrency, currencies),
    );
    setFormError(null);
  };

  const handleSubmit = async () => {
    if (savingRef.current || !selectedPot || !selectedAccount) return;
    setFormError(null);

    const validation = validatePotOperationInput({
      rawAmount: amountInput,
      currencyCode: selectedPot.currencyCode,
      operationDate,
      maxAvailableMinor: Math.max(0, accountUnreservedMinor),
      insufficientError:
        'Allocation exceeds the unreserved balance available on the selected account.',
      catalog: currencies,
    });

    if (!validation.valid || !validation.value) {
      setFormError(validation.error ?? 'Please check allocation details.');
      return;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      await allocateToPot({
        potId: selectedPot.id,
        sourceAccountId: selectedAccount.id,
        amountMinor: validation.value.amountMinor,
        currencyCode: selectedPot.currencyCode,
        operationDate,
        note: noteInput.trim() || null,
      });
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace(`/pots/${selectedPot.id}`);
      }
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'Unable to allocate to savings pot.',
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  if (activePots.length === 0) {
    return (
      <AppScreen edges={['top', 'bottom', 'left', 'right']}>
        <AppHeader title="Allocate to Pot" showBack />
        <EmptyState
          icon="sparkles-outline"
          title="No active savings pots"
          description="Create an active savings pot before allocating funds from an account."
          actionLabel="Create Savings Pot"
          onAction={() => router.replace('/pots/new')}
        />
      </AppScreen>
    );
  }

  return (
    <AppScreen
      edges={['top', 'bottom', 'left', 'right']}
      footer={
        <AppButton
          label="Save Allocation"
          size="lg"
          onPress={() => void handleSubmit()}
          loading={saving}
          disabled={!selectedPot || !selectedAccount || accountUnreservedMinor <= 0}
          fullWidth
        />
      }>
      <AppHeader
        title="Allocate to Pot"
        subtitle="Reserves part of your account balance toward a goal"
        showBack
      />

      <AppCard>
        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>Savings Pot</Text>
          <Pressable
            onPress={() => setPotPickerOpen(true)}
            accessibilityRole="button"
            style={[
              styles.selector,
              {
                backgroundColor: theme.surfaceElevated,
                borderColor: theme.border,
              },
            ]}>
            {selectedPot && potSummary ? (
              <>
                <CategoryIcon
                  icon={selectedPot.icon}
                  color={selectedPot.color}
                  size={36}
                />
                <View style={styles.selectorMeta}>
                  <Text
                    style={[styles.selectorTitle, { color: theme.text }]}
                    numberOfLines={1}>
                    {selectedPot.name}
                  </Text>
                  <Text
                    style={[styles.selectorSub, { color: theme.textSecondary }]}>
                    Saved{' '}
                    {formatMoney(
                      potSummary.currentBalanceMinor,
                      selectedPot.currencyCode,
                      { catalog: currencies },
                    )}
                    {potSummary.targetAmountMinor
                      ? ` of ${formatMoney(
                          potSummary.targetAmountMinor,
                          selectedPot.currencyCode,
                          { catalog: currencies },
                        )}`
                      : ''}
                  </Text>
                </View>
                <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
              </>
            ) : null}
          </Pressable>
        </View>

        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>
            Backing Account ({activeCurrency})
          </Text>
          {eligibleAccounts.length === 0 ? (
            <View
              style={[
                styles.warningBox,
                { backgroundColor: theme.warningSoft, borderColor: theme.warning },
              ]}>
              <Text style={[styles.warningText, { color: theme.warning }]}>
                No active {activeCurrency} Cash, Bank, or Digital Wallet account exists to back this pot.
              </Text>
            </View>
          ) : (
            <Pressable
              onPress={() => setAccountPickerOpen(true)}
              accessibilityRole="button"
              style={[
                styles.selector,
                {
                  backgroundColor: theme.surfaceElevated,
                  borderColor: theme.border,
                },
              ]}>
              {selectedAccount ? (
                <>
                  <CategoryIcon
                    icon={selectedAccount.icon}
                    color={selectedAccount.color}
                    size={36}
                  />
                  <View style={styles.selectorMeta}>
                    <Text
                      style={[styles.selectorTitle, { color: theme.text }]}
                      numberOfLines={1}>
                      {selectedAccount.name}
                    </Text>
                    <Text
                      style={[styles.selectorSub, { color: theme.textSecondary }]}>
                      {ACCOUNT_TYPE_LABELS[selectedAccount.type]} · Unreserved{' '}
                      {formatMoney(
                        accountUnreservedMinor,
                        selectedAccount.currencyCode,
                        { catalog: currencies },
                      )}
                    </Text>
                  </View>
                  <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
                </>
              ) : null}
            </Pressable>
          )}

          {selectedAccount ? (
            <View style={styles.balanceStats}>
              <Text style={[styles.balanceStatLine, { color: theme.textMuted }]}>
                Actual balance:{' '}
                {formatMoney(accountActualMinor, activeCurrency, {
                  catalog: currencies,
                })}{' '}
                · Already reserved:{' '}
                {formatMoney(accountReservedMinor, activeCurrency, {
                  catalog: currencies,
                })}
              </Text>
            </View>
          ) : null}
        </View>
      </AppCard>

      <AppCard>
        <View style={styles.amountHeaderRow}>
          <Text style={[styles.label, { color: theme.text }]}>
            Allocation Amount ({currencyConfig.code})
          </Text>
          {selectedAccount && accountUnreservedMinor > 0 ? (
            <Pressable onPress={handleUseMaxUnreserved} hitSlop={8}>
              <Text style={[styles.quickMaxText, { color: theme.primary }]}>
                Max Unreserved (
                {formatMoney(accountUnreservedMinor, activeCurrency, {
                  catalog: currencies,
                })}
                )
              </Text>
            </Pressable>
          ) : null}
        </View>

        <AppInput
          prefix={currencyConfig.symbol}
          value={amountInput}
          onChangeText={(text) => {
            setAmountInput(text);
            if (formError) setFormError(null);
          }}
          placeholder={currencyConfig.minorUnits === 0 ? '0' : '0.00'}
          keyboardType={
            currencyConfig.minorUnits === 0 ? 'number-pad' : 'decimal-pad'
          }
        />

        <DatePickerField
          label="Allocation Date"
          value={operationDate}
          dateFormat={settings.dateFormat}
          onChange={(nextDate) => {
            setOperationDate(nextDate);
            if (formError) setFormError(null);
          }}
        />

        <AppInput
          label="Note (Optional)"
          value={noteInput}
          onChangeText={setNoteInput}
          placeholder="e.g. Monthly savings set-aside"
          maxLength={140}
        />
      </AppCard>

      {selectedPot &&
      potSummary &&
      selectedAccount &&
      parsedAmountMinor &&
      parsedAmountMinor > 0 ? (
        <AppCard>
          <Text style={[styles.previewTitle, { color: theme.text }]}>
            Reservation Preview
          </Text>
          <View style={styles.previewRow}>
            <Text style={[styles.previewLabel, { color: theme.textSecondary }]}>
              {selectedPot.name} Balance
            </Text>
            <Text style={[styles.previewValue, { color: theme.income }]}>
              {formatMoney(potSummary.currentBalanceMinor, activeCurrency, {
                catalog: currencies,
              })}{' '}
              →{' '}
              {formatMoney(
                potSummary.currentBalanceMinor + parsedAmountMinor,
                activeCurrency,
                { catalog: currencies },
              )}
            </Text>
          </View>
          <View style={styles.previewRow}>
            <Text style={[styles.previewLabel, { color: theme.textSecondary }]}>
              {selectedAccount.name} Unreserved
            </Text>
            <Text
              style={[
                styles.previewValue,
                {
                  color:
                    accountUnreservedMinor - parsedAmountMinor < 0
                      ? theme.danger
                      : theme.text,
                },
              ]}>
              {formatMoney(accountUnreservedMinor, activeCurrency, {
                catalog: currencies,
              })}{' '}
              →{' '}
              {formatMoney(
                accountUnreservedMinor - parsedAmountMinor,
                activeCurrency,
                { catalog: currencies },
              )}
            </Text>
          </View>
          <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
            {selectedAccount.name} ledger balance stays{' '}
            {formatMoney(accountActualMinor, activeCurrency, {
              catalog: currencies,
            })}
            . No expense transaction is created.
          </Text>
        </AppCard>
      ) : null}

      {formError ? (
        <Text style={[styles.errorText, { color: theme.danger }]}>{formError}</Text>
      ) : null}

      <BottomSheetModal
        visible={potPickerOpen}
        onClose={() => setPotPickerOpen(false)}>
        <Text style={[styles.modalTitle, { color: theme.text }]}>
          Select Savings Pot
        </Text>
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            {activePots.map((pot) => {
              const selected = pot.id === selectedPot?.id;
              const sum = calculatePotBalanceSummary(
                pot,
                savingsPotOperations,
                accounts,
              );
              return (
                <Pressable
                  key={pot.id}
                  onPress={() => handleSelectPot(pot.id)}
                  style={[
                    styles.pickerRow,
                    {
                      backgroundColor: selected
                        ? theme.primarySoft
                        : theme.surfaceElevated,
                      borderColor: selected ? theme.primary : theme.border,
                    },
                  ]}>
                  <CategoryIcon icon={pot.icon} color={pot.color} size={34} />
                  <View style={styles.selectorMeta}>
                    <Text style={[styles.selectorTitle, { color: theme.text }]}>
                      {pot.name}
                    </Text>
                    <Text
                      style={[styles.selectorSub, { color: theme.textSecondary }]}>
                      {pot.currencyCode} · Saved{' '}
                      {formatMoney(sum.currentBalanceMinor, pot.currencyCode, {
                        catalog: currencies,
                      })}
                    </Text>
                  </View>
                  {selected ? (
                    <Ionicons
                      name="checkmark-circle"
                      size={18}
                      color={theme.primary}
                    />
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        </ScrollView>
      </BottomSheetModal>

      <BottomSheetModal
        visible={accountPickerOpen}
        onClose={() => setAccountPickerOpen(false)}>
        <Text style={[styles.modalTitle, { color: theme.text }]}>
          Select Backing Account ({activeCurrency})
        </Text>
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            {eligibleAccounts.map((acc) => {
              const selected = acc.id === selectedAccount?.id;
              const unreserved = calculateAccountUnreservedBalanceMinor(
                acc,
                transactions,
                transfers,
                savingsPotOperations,
              );
              return (
                <Pressable
                  key={acc.id}
                  onPress={() => {
                    setSelectedAccountId(acc.id);
                    setAccountPickerOpen(false);
                    setFormError(null);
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
                  <CategoryIcon icon={acc.icon} color={acc.color} size={34} />
                  <View style={styles.selectorMeta}>
                    <Text style={[styles.selectorTitle, { color: theme.text }]}>
                      {acc.name}
                    </Text>
                    <Text
                      style={[styles.selectorSub, { color: theme.textSecondary }]}>
                      {ACCOUNT_TYPE_LABELS[acc.type]} · Unreserved{' '}
                      {formatMoney(unreserved, acc.currencyCode, {
                        catalog: currencies,
                      })}
                    </Text>
                  </View>
                  {selected ? (
                    <Ionicons
                      name="checkmark-circle"
                      size={18}
                      color={theme.primary}
                    />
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

const styles = StyleSheet.create({
  fieldGroup: {
    gap: Spacing.one + 2,
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
  },
  selector: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
    borderRadius: Radius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.two + 2,
  },
  selectorMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  selectorTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  selectorSub: {
    fontSize: 12,
  },
  balanceStats: {
    marginTop: 2,
  },
  balanceStatLine: {
    fontSize: 12,
  },
  amountHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  quickMaxText: {
    fontSize: 12,
    fontWeight: '700',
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
  previewLabel: {
    fontSize: 13,
    fontWeight: '600',
    flex: 1,
  },
  previewValue: {
    fontSize: 13,
    fontWeight: '700',
  },
  helperCaption: {
    fontSize: 12,
    lineHeight: 17,
  },
  warningBox: {
    borderRadius: Radius.md,
    borderWidth: 1,
    padding: Spacing.two + 2,
  },
  warningText: {
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  errorText: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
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
});
