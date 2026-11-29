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
import { calculatePotBalanceSummary } from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import {
  ACCOUNT_TYPE_LABELS,
  getEligibleDestinationPotsForMove,
} from '@/utils/accountSelection';
import { getTodayISODate } from '@/utils/date';
import { formatMinorToMajorInput, formatMoney, parseMajorToMinor } from '@/utils/money';
import { validatePotOperationInput } from '@/utils/validation';

export default function MoveBetweenPotsScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { sourcePotId: initialSourcePotId } = useLocalSearchParams<{
    sourcePotId?: string;
  }>();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const savingsPots = useAppStore((s) => s.savingsPots);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const currencies = useAppStore((s) => s.currencies);
  const transferBetweenPots = useAppStore((s) => s.transferBetweenPots);

  const sourceCandidates = useMemo(() => {
    return savingsPots
      .map((pot) =>
        calculatePotBalanceSummary(pot, savingsPotOperations, accounts),
      )
      .filter((sum) => {
        if (sum.currentBalanceMinor <= 0) return false;
        return (
          getEligibleDestinationPotsForMove(savingsPots, sum.pot).length > 0
        );
      });
  }, [savingsPots, savingsPotOperations, accounts]);

  const defaultSourceSummary = useMemo(() => {
    if (initialSourcePotId) {
      const matched = sourceCandidates.find(
        (s) => s.pot.id === initialSourcePotId,
      );
      if (matched) return matched;
    }
    return sourceCandidates[0] ?? null;
  }, [sourceCandidates, initialSourcePotId]);

  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(
    defaultSourceSummary?.pot.id ?? null,
  );

  const sourceSummary = useMemo(
    () =>
      sourceCandidates.find((s) => s.pot.id === selectedSourceId) ??
      defaultSourceSummary,
    [sourceCandidates, selectedSourceId, defaultSourceSummary],
  );

  const destinationPots = useMemo(
    () =>
      getEligibleDestinationPotsForMove(
        savingsPots,
        sourceSummary?.pot ?? null,
      ),
    [savingsPots, sourceSummary],
  );

  const [selectedDestId, setSelectedDestId] = useState<string | null>(
    () => destinationPots[0]?.id ?? null,
  );

  const destPot = useMemo(() => {
    if (destinationPots.length === 0) return null;
    return (
      destinationPots.find((p) => p.id === selectedDestId) ??
      destinationPots[0]
    );
  }, [destinationPots, selectedDestId]);

  const destSummary = useMemo(
    () =>
      destPot
        ? calculatePotBalanceSummary(destPot, savingsPotOperations, accounts)
        : null,
    [destPot, savingsPotOperations, accounts],
  );

  const backingChoices = useMemo(
    () => sourceSummary?.backingAccounts ?? [],
    [sourceSummary],
  );

  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(
    () => backingChoices[0]?.accountId ?? null,
  );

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

  const [amountInput, setAmountInput] = useState('');
  const [operationDate, setOperationDate] = useState(getTodayISODate());
  const [noteInput, setNoteInput] = useState('');
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [destPickerOpen, setDestPickerOpen] = useState(false);
  const [accountPickerOpen, setAccountPickerOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const activeCurrency = sourceSummary?.currencyCode ?? settings.currencyCode;
  const currencyConfig = getCurrencyConfig(activeCurrency, currencies);
  const parsedAmountMinor = useMemo(
    () => parseMajorToMinor(amountInput, activeCurrency, currencies),
    [amountInput, activeCurrency, currencies],
  );

  const maxOnAccountMinor = selectedBacking?.reservedMinor ?? 0;

  const handleSelectSource = (potId: string) => {
    setSelectedSourceId(potId);
    const nextSum = sourceCandidates.find((s) => s.pot.id === potId) ?? null;
    if (nextSum) {
      const nextDests = getEligibleDestinationPotsForMove(
        savingsPots,
        nextSum.pot,
      );
      if (!nextDests.some((d) => d.id === selectedDestId)) {
        setSelectedDestId(nextDests[0]?.id ?? null);
      }
      if (
        !nextSum.backingAccounts.some((b) => b.accountId === selectedAccountId)
      ) {
        setSelectedAccountId(nextSum.backingAccounts[0]?.accountId ?? null);
      }
    }
    setSourcePickerOpen(false);
    setFormError(null);
  };

  const handleUseMax = () => {
    if (maxOnAccountMinor <= 0) return;
    setAmountInput(
      formatMinorToMajorInput(maxOnAccountMinor, activeCurrency, currencies),
    );
    setFormError(null);
  };

  const handleSubmit = async () => {
    if (savingRef.current || !sourceSummary || !destPot || !selectedBacking) {
      return;
    }
    setFormError(null);

    const validation = validatePotOperationInput({
      rawAmount: amountInput,
      currencyCode: sourceSummary.currencyCode,
      operationDate,
      maxAvailableMinor: maxOnAccountMinor,
      insufficientError:
        'Move amount exceeds the funds held by the source pot on that account.',
      catalog: currencies,
    });

    if (!validation.valid || !validation.value) {
      setFormError(validation.error ?? 'Please check pot move details.');
      return;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      await transferBetweenPots({
        sourcePotId: sourceSummary.pot.id,
        destinationPotId: destPot.id,
        sourceAccountId: selectedBacking.accountId,
        amountMinor: validation.value.amountMinor,
        currencyCode: sourceSummary.currencyCode,
        operationDate,
        note: noteInput.trim() || null,
      });
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/pots');
      }
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'Unable to move funds between pots.',
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  if (sourceCandidates.length === 0) {
    return (
      <AppScreen edges={['top', 'bottom', 'left', 'right']}>
        <AppHeader title="Move Between Pots" showBack />
        <EmptyState
          icon="swap-horizontal-outline"
          title="Cannot move between pots yet"
          description="You need a pot with reserved balance and at least one other active pot in the same currency."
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
          label="Move Funds"
          size="lg"
          onPress={() => void handleSubmit()}
          loading={saving}
          disabled={
            !sourceSummary ||
            !destPot ||
            !selectedBacking ||
            maxOnAccountMinor <= 0
          }
          fullWidth
        />
      }>
      <AppHeader
        title="Move Between Pots"
        subtitle="Reassigns reserved funds on the same backing account"
        showBack
      />

      <AppCard>
        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>From Pot</Text>
          <Pressable
            onPress={() => setSourcePickerOpen(true)}
            accessibilityRole="button"
            style={[
              styles.selector,
              {
                backgroundColor: theme.surfaceElevated,
                borderColor: theme.border,
              },
            ]}>
            {sourceSummary ? (
              <>
                <CategoryIcon
                  icon={sourceSummary.pot.icon}
                  color={sourceSummary.pot.color}
                  size={36}
                />
                <View style={styles.selectorMeta}>
                  <Text
                    style={[styles.selectorTitle, { color: theme.text }]}
                    numberOfLines={1}>
                    {sourceSummary.pot.name}
                    {sourceSummary.pot.isArchived ? ' (Archived)' : ''}
                  </Text>
                  <Text
                    style={[styles.selectorSub, { color: theme.textSecondary }]}>
                    Balance{' '}
                    {formatMoney(
                      sourceSummary.currentBalanceMinor,
                      activeCurrency,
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
            To Pot ({activeCurrency})
          </Text>
          <Pressable
            onPress={() => setDestPickerOpen(true)}
            accessibilityRole="button"
            style={[
              styles.selector,
              {
                backgroundColor: theme.surfaceElevated,
                borderColor: theme.border,
              },
            ]}>
            {destPot && destSummary ? (
              <>
                <CategoryIcon
                  icon={destPot.icon}
                  color={destPot.color}
                  size={36}
                />
                <View style={styles.selectorMeta}>
                  <Text
                    style={[styles.selectorTitle, { color: theme.text }]}
                    numberOfLines={1}>
                    {destPot.name}
                  </Text>
                  <Text
                    style={[styles.selectorSub, { color: theme.textSecondary }]}>
                    Balance{' '}
                    {formatMoney(destSummary.currentBalanceMinor, activeCurrency, {
                      catalog: currencies,
                    })}
                  </Text>
                </View>
                <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
              </>
            ) : null}
          </Pressable>
        </View>

        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>
            Backing Account (Unchanged)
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
                  icon={accountMap.get(selectedBacking.accountId)?.icon ?? 'wallet'}
                  color={
                    accountMap.get(selectedBacking.accountId)?.color ??
                    theme.primary
                  }
                  size={36}
                />
                <View style={styles.selectorMeta}>
                  <Text
                    style={[styles.selectorTitle, { color: theme.text }]}
                    numberOfLines={1}>
                    {selectedBacking.accountName}
                  </Text>
                  <Text
                    style={[styles.selectorSub, { color: theme.textSecondary }]}>
                    {ACCOUNT_TYPE_LABELS[selectedBacking.accountType]} · Reserved here{' '}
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
            Move Amount ({currencyConfig.code})
          </Text>
          {maxOnAccountMinor > 0 ? (
            <Pressable onPress={handleUseMax} hitSlop={8}>
              <Text style={[styles.quickMaxText, { color: theme.primary }]}>
                Move Max (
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
          label="Move Date"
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
          placeholder="e.g. Reallocating travel surplus"
          maxLength={140}
        />
      </AppCard>

      {sourceSummary &&
      destSummary &&
      selectedBacking &&
      parsedAmountMinor &&
      parsedAmountMinor > 0 ? (
        <AppCard>
          <Text style={[styles.previewTitle, { color: theme.text }]}>
            Pot Balance Preview
          </Text>
          <View style={styles.previewRow}>
            <Text style={[styles.previewLabel, { color: theme.textSecondary }]}>
              {sourceSummary.pot.name}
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
              {formatMoney(sourceSummary.currentBalanceMinor, activeCurrency, {
                catalog: currencies,
              })}{' '}
              →{' '}
              {formatMoney(
                sourceSummary.currentBalanceMinor - parsedAmountMinor,
                activeCurrency,
                { catalog: currencies },
              )}
            </Text>
          </View>
          <View style={styles.previewRow}>
            <Text style={[styles.previewLabel, { color: theme.textSecondary }]}>
              {destSummary.pot.name}
            </Text>
            <Text style={[styles.previewValue, { color: theme.income }]}>
              {formatMoney(destSummary.currentBalanceMinor, activeCurrency, {
                catalog: currencies,
              })}{' '}
              →{' '}
              {formatMoney(
                destSummary.currentBalanceMinor + parsedAmountMinor,
                activeCurrency,
                { catalog: currencies },
              )}
            </Text>
          </View>
          <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
            Funds stay reserved on {selectedBacking.accountName}. Account balances and Net Worth remain unchanged.
          </Text>
        </AppCard>
      ) : null}

      {formError ? (
        <Text style={[styles.errorText, { color: theme.danger }]}>{formError}</Text>
      ) : null}

      <BottomSheetModal
        visible={sourcePickerOpen}
        onClose={() => setSourcePickerOpen(false)}>
        <Text style={[styles.modalTitle, { color: theme.text }]}>
          Select Source Pot
        </Text>
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            {sourceCandidates.map((sum) => {
              const selected = sum.pot.id === sourceSummary?.pot.id;
              return (
                <Pressable
                  key={sum.pot.id}
                  onPress={() => handleSelectSource(sum.pot.id)}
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
                      {sum.currencyCode} ·{' '}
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
        visible={destPickerOpen}
        onClose={() => setDestPickerOpen(false)}>
        <Text style={[styles.modalTitle, { color: theme.text }]}>
          Select Destination Pot ({activeCurrency})
        </Text>
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            {destinationPots.map((pot) => {
              const selected = pot.id === destPot?.id;
              const sum = calculatePotBalanceSummary(
                pot,
                savingsPotOperations,
                accounts,
              );
              return (
                <Pressable
                  key={pot.id}
                  onPress={() => {
                    setSelectedDestId(pot.id);
                    setDestPickerOpen(false);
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
                  <CategoryIcon icon={pot.icon} color={pot.color} size={34} />
                  <View style={styles.selectorMeta}>
                    <Text style={[styles.selectorTitle, { color: theme.text }]}>
                      {pot.name}
                    </Text>
                    <Text
                      style={[styles.selectorSub, { color: theme.textSecondary }]}>
                      Balance{' '}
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
                      Reserved{' '}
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
