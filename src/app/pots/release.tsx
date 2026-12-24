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
  calculateAccountUnreservedBalanceMinor,
  calculatePotBalanceSummary,
} from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import { ACCOUNT_TYPE_LABELS } from '@/utils/accountSelection';
import { getTodayISODate } from '@/utils/date';
import { formatMinorToMajorInput, formatMoney, parseMajorToMinor } from '@/utils/money';
import { validatePotOperationInput } from '@/utils/validation';

export default function ReleaseFromPotScreen() {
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
  const releaseFromPot = useAppStore((s) => s.releaseFromPot);

  const potsWithBalance = useMemo(() => {
    return savingsPots
      .map((pot) =>
        calculatePotBalanceSummary(pot, savingsPotOperations, accounts),
      )
      .filter((s) => s.currentBalanceMinor > 0);
  }, [savingsPots, savingsPotOperations, accounts]);

  const defaultPotSummary = useMemo(() => {
    if (initialPotId) {
      const matched = potsWithBalance.find((s) => s.pot.id === initialPotId);
      if (matched) return matched;
    }
    if (initialAccountId) {
      const matchedByAcc = potsWithBalance.find((s) =>
        s.backingAccounts.some((b) => b.accountId === initialAccountId),
      );
      if (matchedByAcc) return matchedByAcc;
    }
    return potsWithBalance[0] ?? null;
  }, [potsWithBalance, initialPotId, initialAccountId]);

  const [selectedPotId, setSelectedPotId] = useState<string | null>(
    defaultPotSummary?.pot.id ?? null,
  );

  const selectedPotSummary = useMemo(
    () =>
      potsWithBalance.find((s) => s.pot.id === selectedPotId) ??
      defaultPotSummary,
    [potsWithBalance, selectedPotId, defaultPotSummary],
  );

  const backingChoices = useMemo(
    () => selectedPotSummary?.backingAccounts ?? [],
    [selectedPotSummary],
  );

  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(() => {
    if (
      initialAccountId &&
      backingChoices.some((b) => b.accountId === initialAccountId)
    ) {
      return initialAccountId;
    }
    return backingChoices[0]?.accountId ?? null;
  });

  const selectedBacking = useMemo(() => {
    if (backingChoices.length === 0) return null;
    return (
      backingChoices.find((b) => b.accountId === selectedAccountId) ??
      backingChoices[0]
    );
  }, [backingChoices, selectedAccountId]);

  const accountMap = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts],
  );

  const selectedAccountObj = selectedBacking
    ? accountMap.get(selectedBacking.accountId) ?? null
    : null;

  const [amountInput, setAmountInput] = useState('');
  const [operationDate, setOperationDate] = useState(getTodayISODate());
  const [noteInput, setNoteInput] = useState('');
  const [potPickerOpen, setPotPickerOpen] = useState(false);
  const [accountPickerOpen, setAccountPickerOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const accountUnreservedMinor = useMemo(
    () =>
      selectedAccountObj
        ? calculateAccountUnreservedBalanceMinor(
            selectedAccountObj,
            transactions,
            transfers,
            savingsPotOperations,
          )
        : 0,
    [selectedAccountObj, transactions, transfers, savingsPotOperations],
  );

  const activeCurrency =
    selectedPotSummary?.currencyCode ?? settings.currencyCode;
  const currencyConfig = getCurrencyConfig(activeCurrency, currencies);
  const parsedAmountMinor = useMemo(
    () => parseMajorToMinor(amountInput, activeCurrency, currencies),
    [amountInput, activeCurrency, currencies],
  );

  const maxOnAccountMinor = selectedBacking?.reservedMinor ?? 0;

  const handleSelectPot = (potId: string) => {
    setSelectedPotId(potId);
    const nextSummary =
      potsWithBalance.find((s) => s.pot.id === potId) ?? null;
    if (nextSummary) {
      if (
        !nextSummary.backingAccounts.some(
          (b) => b.accountId === selectedAccountId,
        )
      ) {
        setSelectedAccountId(nextSummary.backingAccounts[0]?.accountId ?? null);
      }
    }
    setPotPickerOpen(false);
    setFormError(null);
  };

  const handleReleaseMax = () => {
    if (maxOnAccountMinor <= 0) return;
    setAmountInput(
      formatMinorToMajorInput(maxOnAccountMinor, activeCurrency, currencies),
    );
    setFormError(null);
  };

  const handleSubmit = async () => {
    if (savingRef.current || !selectedPotSummary || !selectedBacking) return;
    setFormError(null);

    const validation = validatePotOperationInput({
      rawAmount: amountInput,
      currencyCode: selectedPotSummary.currencyCode,
      operationDate,
      maxAvailableMinor: maxOnAccountMinor,
      insufficientError:
        'Release amount exceeds funds held by this pot on the selected backing account.',
      catalog: currencies,
    });

    if (!validation.valid || !validation.value) {
      setFormError(validation.error ?? 'Please check release details.');
      return;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      await releaseFromPot({
        potId: selectedPotSummary.pot.id,
        destinationAccountId: selectedBacking.accountId,
        amountMinor: validation.value.amountMinor,
        currencyCode: selectedPotSummary.currencyCode,
        operationDate,
        note: noteInput.trim() || null,
      });
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace(`/pots/${selectedPotSummary.pot.id}`);
      }
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'Unable to release funds from pot.',
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  if (potsWithBalance.length === 0) {
    return (
      <AppScreen edges={['top', 'bottom', 'left', 'right']}>
        <AppHeader title="Release from Pot" showBack />
        <EmptyState
          icon="arrow-undo-outline"
          title="No reserved pot funds"
          description="Allocate money into a savings pot before releasing funds back to unreserved account balance."
          actionLabel="Back to Pots"
          onAction={() => router.replace('/pots')}
        />
      </AppScreen>
    );
  }

  return (
    <AppScreen
      edges={['top', 'bottom', 'left', 'right']}
      footer={
        <AppButton
          label="Release Funds"
          size="lg"
          onPress={() => void handleSubmit()}
          loading={saving}
          disabled={!selectedPotSummary || !selectedBacking || maxOnAccountMinor <= 0}
          fullWidth
        />
      }>
      <AppHeader
        title="Release from Pot"
        subtitle="Frees reserved funds without recording income or expense"
        showBack
      />

      <AppCard>
        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>Source Pot</Text>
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
            {selectedPotSummary ? (
              <>
                <CategoryIcon
                  icon={selectedPotSummary.pot.icon}
                  color={selectedPotSummary.pot.color}
                  size={36}
                />
                <View style={styles.selectorMeta}>
                  <Text
                    style={[styles.selectorTitle, { color: theme.text }]}
                    numberOfLines={1}>
                    {selectedPotSummary.pot.name}
                    {selectedPotSummary.pot.isArchived ? ' (Archived)' : ''}
                  </Text>
                  <Text
                    style={[styles.selectorSub, { color: theme.textSecondary }]}>
                    Total reserved{' '}
                    {formatMoney(
                      selectedPotSummary.currentBalanceMinor,
                      selectedPotSummary.currencyCode,
                      { catalog: currencies },
                    )}
                  </Text>
                </View>
                <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
              </>
            ) : null}
          </Pressable>
        </View>

        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>
            Release From Backing Account
          </Text>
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
            {selectedBacking ? (
              <>
                <CategoryIcon
                  icon={selectedAccountObj?.icon ?? 'wallet'}
                  color={selectedAccountObj?.color ?? theme.primary}
                  size={36}
                />
                <View style={styles.selectorMeta}>
                  <Text
                    style={[styles.selectorTitle, { color: theme.text }]}
                    numberOfLines={1}>
                    {selectedBacking.accountName}
                    {selectedBacking.isArchived ? ' (Archived)' : ''}
                  </Text>
                  <Text
                    style={[styles.selectorSub, { color: theme.textSecondary }]}>
                    {ACCOUNT_TYPE_LABELS[selectedBacking.accountType]} · Reserved in this pot{' '}
                    {formatMoney(maxOnAccountMinor, activeCurrency, {
                      catalog: currencies,
                    })}
                  </Text>
                </View>
                <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
              </>
            ) : null}
          </Pressable>
        </View>
      </AppCard>

      <AppCard>
        <View style={styles.amountHeaderRow}>
          <Text style={[styles.label, { color: theme.text }]}>
            Release Amount ({currencyConfig.code})
          </Text>
          {maxOnAccountMinor > 0 ? (
            <Pressable onPress={handleReleaseMax} hitSlop={8}>
              <Text style={[styles.quickMaxText, { color: theme.primary }]}>
                Max on Account (
                {formatMoney(maxOnAccountMinor, activeCurrency, {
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
          label="Release Date"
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
          placeholder="e.g. Ready to spend or withdraw"
          maxLength={140}
        />
      </AppCard>

      {selectedPotSummary &&
      selectedBacking &&
      parsedAmountMinor &&
      parsedAmountMinor > 0 ? (
        <AppCard>
          <Text style={[styles.previewTitle, { color: theme.text }]}>
            Release Preview
          </Text>
          <View style={styles.previewRow}>
            <Text style={[styles.previewLabel, { color: theme.textSecondary }]}>
              {selectedPotSummary.pot.name} Total
            </Text>
            <Text
              style={[
                styles.previewValue,
                {
                  color:
                    maxOnAccountMinor - parsedAmountMinor < 0
                      ? theme.danger
                      : theme.text,
                },
              ]}>
              {formatMoney(
                selectedPotSummary.currentBalanceMinor,
                activeCurrency,
                { catalog: currencies },
              )}{' '}
              →{' '}
              {formatMoney(
                selectedPotSummary.currentBalanceMinor - parsedAmountMinor,
                activeCurrency,
                { catalog: currencies },
              )}
            </Text>
          </View>
          {selectedAccountObj ? (
            <View style={styles.previewRow}>
              <Text style={[styles.previewLabel, { color: theme.textSecondary }]}>
                {selectedBacking.accountName} Unreserved
              </Text>
              <Text style={[styles.previewValue, { color: theme.income }]}>
                {formatMoney(accountUnreservedMinor, activeCurrency, {
                  catalog: currencies,
                })}{' '}
                →{' '}
                {formatMoney(
                  accountUnreservedMinor + parsedAmountMinor,
                  activeCurrency,
                  { catalog: currencies },
                )}
              </Text>
            </View>
          ) : null}
          <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
            Releasing funds simply removes the reservation tag and does not record an expense or income transaction.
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
          Select Source Pot
        </Text>
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            {potsWithBalance.map((sum) => {
              const selected = sum.pot.id === selectedPotSummary?.pot.id;
              return (
                <Pressable
                  key={sum.pot.id}
                  onPress={() => handleSelectPot(sum.pot.id)}
                  style={[
                    styles.pickerRow,
                    {
                      backgroundColor: selected
                        ? theme.primarySoft
                        : theme.surfaceElevated,
                      borderColor: selected ? theme.primary : theme.border,
                    },
                  ]}>
                  <CategoryIcon
                    icon={sum.pot.icon}
                    color={sum.pot.color}
                    size={34}
                  />
                  <View style={styles.selectorMeta}>
                    <Text style={[styles.selectorTitle, { color: theme.text }]}>
                      {sum.pot.name}
                      {sum.pot.isArchived ? ' (Archived)' : ''}
                    </Text>
                    <Text
                      style={[styles.selectorSub, { color: theme.textSecondary }]}>
                      {sum.currencyCode} · Reserved{' '}
                      {formatMoney(sum.currentBalanceMinor, sum.currencyCode, {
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
          Select Backing Account
        </Text>
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            {backingChoices.map((b) => {
              const selected = b.accountId === selectedBacking?.accountId;
              const acc = accountMap.get(b.accountId);
              return (
                <Pressable
                  key={b.accountId}
                  onPress={() => {
                    setSelectedAccountId(b.accountId);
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
                  <CategoryIcon
                    icon={acc?.icon ?? 'wallet'}
                    color={acc?.color ?? theme.primary}
                    size={34}
                  />
                  <View style={styles.selectorMeta}>
                    <Text style={[styles.selectorTitle, { color: theme.text }]}>
                      {b.accountName}
                      {b.isArchived ? ' (Archived)' : ''}
                    </Text>
                    <Text
                      style={[styles.selectorSub, { color: theme.textSecondary }]}>
                      {ACCOUNT_TYPE_LABELS[b.accountType]} · Reserved{' '}
                      {formatMoney(b.reservedMinor, activeCurrency, {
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
