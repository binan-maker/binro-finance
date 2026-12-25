import Ionicons from '@expo/vector-icons/Ionicons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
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
} from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import {
  ACCOUNT_TYPE_LABELS,
  getEligibleTransferDestinationAccounts,
  getEligibleTransferSourceAccounts,
} from '@/utils/accountSelection';
import { getTodayISODate } from '@/utils/date';
import { formatMinorToMajorInput, formatMoney, parseMajorToMinor } from '@/utils/money';
import { getPreferredTransferDefaults } from '@/utils/smartDefaults';
import { validateTransferInput } from '@/utils/validation';

export default function NewTransferScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { fromAccountId: initialFromAccountId } = useLocalSearchParams<{
    fromAccountId?: string;
  }>();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const transactions = useAppStore((s) => s.transactions);
  const transfers = useAppStore((s) => s.transfers);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const currencies = useAppStore((s) => s.currencies);
  const smartDefaults = useAppStore((s) => s.smartDefaults);
  const createTransfer = useAppStore((s) => s.createTransfer);

  const sourceCandidates = useMemo(
    () => getEligibleTransferSourceAccounts(accounts),
    [accounts],
  );

  const defaultSource = useMemo(() => {
    if (initialFromAccountId) {
      const matched = sourceCandidates.find((a) => a.id === initialFromAccountId);
      if (matched) return matched;
    }
    const crossCurrencyDefaults = getPreferredTransferDefaults(smartDefaults, {
      accounts,
    });
    if (crossCurrencyDefaults.fromAccountId) {
      const smartMatched = sourceCandidates.find(
        (a) => a.id === crossCurrencyDefaults.fromAccountId,
      );
      if (smartMatched) return smartMatched;
    }
    const workspaceDefaults = getPreferredTransferDefaults(smartDefaults, {
      accounts,
      currencyCode: settings.currencyCode,
    });
    if (workspaceDefaults.fromAccountId) {
      const smartMatched = sourceCandidates.find(
        (a) => a.id === workspaceDefaults.fromAccountId,
      );
      if (smartMatched) return smartMatched;
    }
    const primaryMatch = sourceCandidates.find(
      (a) => a.currencyCode === settings.currencyCode && a.isDefault,
    );
    if (primaryMatch) return primaryMatch;
    return (
      sourceCandidates.find((a) => a.currencyCode === settings.currencyCode) ??
      sourceCandidates[0] ??
      null
    );
  }, [initialFromAccountId, smartDefaults, accounts, sourceCandidates, settings.currencyCode]);

  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(
    defaultSource?.id ?? null,
  );
  const [selectedDestId, setSelectedDestId] = useState<string | null>(() => {
    if (!defaultSource) return null;
    const dests = getEligibleTransferDestinationAccounts(accounts, {
      fromAccount: defaultSource,
    });
    const smartDestId = getPreferredTransferDefaults(smartDefaults, {
      accounts,
      currencyCode: defaultSource.currencyCode,
      sourceAccountId: defaultSource.id,
    }).toAccountId;
    if (smartDestId && dests.some((d) => d.id === smartDestId)) {
      return smartDestId;
    }
    return dests[0]?.id ?? null;
  });
  const [amountInput, setAmountInput] = useState('');
  const [transferDate, setTransferDate] = useState(getTodayISODate());
  const [noteInput, setNoteInput] = useState('');
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [destPickerOpen, setDestPickerOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const fromAccount = useMemo(
    () => sourceCandidates.find((a) => a.id === selectedSourceId) ?? defaultSource,
    [sourceCandidates, selectedSourceId, defaultSource],
  );

  const destCandidates = useMemo(
    () =>
      getEligibleTransferDestinationAccounts(accounts, {
        fromAccount,
      }),
    [accounts, fromAccount],
  );

  const toAccount = useMemo(() => {
    if (destCandidates.length === 0) return null;
    return destCandidates.find((a) => a.id === selectedDestId) ?? destCandidates[0];
  }, [destCandidates, selectedDestId]);

  const activeCurrency = fromAccount?.currencyCode ?? settings.currencyCode;
  const currencyConfig = getCurrencyConfig(activeCurrency, currencies);

  const fromReservedMinor = useMemo(
    () =>
      fromAccount
        ? calculateAccountReservedInPotsMinor(
            fromAccount.id,
            savingsPotOperations,
            null,
            fromAccount.currencyCode,
          )
        : 0,
    [fromAccount, savingsPotOperations],
  );

  const fromAvailableMinor = useMemo(
    () =>
      fromAccount
        ? calculateAccountUnreservedBalanceMinor(
            fromAccount,
            transactions,
            transfers,
            savingsPotOperations,
          )
        : 0,
    [fromAccount, transactions, transfers, savingsPotOperations],
  );

  const toAvailableMinor = useMemo(
    () =>
      toAccount
        ? calculateAccountAvailableBalanceMinor(toAccount, transactions, transfers)
        : 0,
    [toAccount, transactions, transfers],
  );

  const parsedAmountMinor = useMemo(
    () => parseMajorToMinor(amountInput, activeCurrency, currencies),
    [amountInput, activeCurrency, currencies],
  );

  const handleSelectSource = (accountId: string) => {
    setSelectedSourceId(accountId);
    const nextFrom = sourceCandidates.find((a) => a.id === accountId) ?? null;
    const nextDests = getEligibleTransferDestinationAccounts(accounts, {
      fromAccount: nextFrom,
    });
    if (!nextDests.some((d) => d.id === selectedDestId)) {
      const smartDestId = nextFrom
        ? getPreferredTransferDefaults(smartDefaults, {
            accounts,
            currencyCode: nextFrom.currencyCode,
            sourceAccountId: nextFrom.id,
          }).toAccountId
        : null;
      const nextDestId =
        smartDestId && nextDests.some((d) => d.id === smartDestId)
          ? smartDestId
          : (nextDests[0]?.id ?? null);
      setSelectedDestId(nextDestId);
    }
    setSourcePickerOpen(false);
    setFormError(null);
  };

  const handleSwapAccounts = () => {
    if (!fromAccount || !toAccount) return;
    setSelectedSourceId(toAccount.id);
    setSelectedDestId(fromAccount.id);
    setFormError(null);
  };

  const handleUseMax = () => {
    if (!fromAccount || fromAvailableMinor <= 0) return;
    setAmountInput(formatMinorToMajorInput(fromAvailableMinor, activeCurrency, currencies));
    setFormError(null);
  };

  const handleSubmit = async () => {
    if (savingRef.current || !fromAccount || !toAccount) return;
    setFormError(null);

    const validation = validateTransferInput({
      kind: 'transfer',
      fromAccountId: fromAccount.id,
      toAccountId: toAccount.id,
      rawAmount: amountInput,
      currencyCode: fromAccount.currencyCode,
      transferDate,
      availableSourceBalanceMinor: fromAvailableMinor,
      catalog: currencies,
    });

    if (!validation.valid || !validation.value) {
      setFormError(validation.error ?? 'Please check transfer details.');
      return;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      await createTransfer({
        kind: 'transfer',
        fromAccountId: fromAccount.id,
        toAccountId: toAccount.id,
        amountMinor: validation.value.amountMinor,
        currencyCode: fromAccount.currencyCode,
        transferDate,
        note: noteInput.trim() || null,
      });
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/accounts');
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save transfer.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  if (sourceCandidates.length < 2) {
    return (
      <AppScreen edges={['top', 'bottom', 'left', 'right']}>
        <AppHeader title="Transfer Money" showBack />
        <EmptyState
          icon="swap-horizontal-outline"
          title="Need at least two accounts"
          description="Create another active Cash, Bank, or Digital Wallet account in the same currency before transferring funds."
          actionLabel="Manage Accounts"
          onAction={() => router.replace('/accounts')}
        />
      </AppScreen>
    );
  }

  return (
    <AppScreen
      edges={['top', 'bottom', 'left', 'right']}
      footer={
        <AppButton
          label="Save Transfer"
          size="lg"
          onPress={() => void handleSubmit()}
          loading={saving}
          disabled={!fromAccount || !toAccount || fromAvailableMinor <= 0}
          fullWidth
        />
      }>
      <AppHeader
        title="Transfer Money"
        subtitle="Moves money without changing income or expenses"
        showBack
      />

      <AppCard>
        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>From Account</Text>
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
            {fromAccount ? (
              <>
                <CategoryIcon icon={fromAccount.icon} color={fromAccount.color} size={36} />
                <View style={styles.accountMeta}>
                  <Text style={[styles.accountName, { color: theme.text }]} numberOfLines={1}>
                    {fromAccount.name}
                  </Text>
                  <Text style={[styles.accountSub, { color: theme.textSecondary }]}>
                    {ACCOUNT_TYPE_LABELS[fromAccount.type]} · Transferable{' '}
                    {formatMoney(fromAvailableMinor, fromAccount.currencyCode, {
                      catalog: currencies,
                    })}
                  </Text>
                </View>
                <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
              </>
            ) : null}
          </Pressable>
          {fromAccount && fromReservedMinor > 0 ? (
            <View style={styles.reservedHintRow}>
              <Text style={[styles.reservedHintText, { color: theme.textSecondary }]}>
                Reserved in pots:{' '}
                {formatMoney(fromReservedMinor, fromAccount.currencyCode, {
                  catalog: currencies,
                })}{' '}
                · Transferable:{' '}
                {formatMoney(fromAvailableMinor, fromAccount.currencyCode, {
                  catalog: currencies,
                })}
              </Text>
              <Pressable
                onPress={() => router.push(`/pots/release?accountId=${fromAccount.id}`)}
                hitSlop={6}>
                <Text style={[styles.reservedLinkText, { color: theme.primary }]}>
                  Release Pot Funds
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        <View style={styles.swapRow}>
          <View style={[styles.swapLine, { backgroundColor: theme.border }]} />
          <Pressable
            onPress={handleSwapAccounts}
            disabled={!toAccount}
            accessibilityRole="button"
            accessibilityLabel="Swap source and destination accounts"
            style={[
              styles.swapButton,
              {
                backgroundColor: theme.surfaceElevated,
                borderColor: theme.border,
                opacity: toAccount ? 1 : 0.45,
              },
            ]}>
            <Ionicons name="swap-vertical" size={16} color={theme.primary} />
            <Text style={[styles.swapText, { color: theme.primary }]}>Swap</Text>
          </Pressable>
          <View style={[styles.swapLine, { backgroundColor: theme.border }]} />
        </View>

        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>To Account</Text>
          {destCandidates.length === 0 ? (
            <View
              style={[
                styles.warningBox,
                { backgroundColor: theme.warningSoft, borderColor: theme.warning },
              ]}>
              <Text style={[styles.warningText, { color: theme.warning }]}>
                No other active {activeCurrency} non-card account is available as a destination.
              </Text>
            </View>
          ) : (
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
              {toAccount ? (
                <>
                  <CategoryIcon icon={toAccount.icon} color={toAccount.color} size={36} />
                  <View style={styles.accountMeta}>
                    <Text style={[styles.accountName, { color: theme.text }]} numberOfLines={1}>
                      {toAccount.name}
                    </Text>
                    <Text style={[styles.accountSub, { color: theme.textSecondary }]}>
                      {ACCOUNT_TYPE_LABELS[toAccount.type]} · Balance{' '}
                      {formatMoney(toAvailableMinor, toAccount.currencyCode, {
                        catalog: currencies,
                      })}
                    </Text>
                  </View>
                  <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
                </>
              ) : null}
            </Pressable>
          )}
        </View>
      </AppCard>

      <AppCard>
        <View style={styles.amountHeaderRow}>
          <Text style={[styles.label, { color: theme.text }]}>
            Amount ({currencyConfig.code})
          </Text>
          {fromAccount && fromAvailableMinor > 0 ? (
            <Pressable onPress={handleUseMax} hitSlop={8}>
              <Text style={[styles.quickMaxText, { color: theme.primary }]}>
                Use Max (
                {formatMoney(fromAvailableMinor, activeCurrency, {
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
          keyboardType={currencyConfig.minorUnits === 0 ? 'number-pad' : 'decimal-pad'}
        />

        <DatePickerField
          label="Transfer Date"
          value={transferDate}
          dateFormat={settings.dateFormat}
          onChange={(nextDate) => {
            setTransferDate(nextDate);
            if (formError) setFormError(null);
          }}
        />

        <AppInput
          label="Note (Optional)"
          value={noteInput}
          onChangeText={setNoteInput}
          placeholder="e.g. ATM withdrawal or savings move"
          maxLength={140}
        />
      </AppCard>

      {fromAccount && toAccount && parsedAmountMinor && parsedAmountMinor > 0 ? (
        <AppCard>
          <Text style={[styles.previewTitle, { color: theme.text }]}>Balance Preview</Text>
          <View style={styles.previewRow}>
            <Text style={[styles.previewAccount, { color: theme.textSecondary }]}>
              {fromAccount.name}
            </Text>
            <Text
              style={[
                styles.previewAmount,
                {
                  color:
                    fromAvailableMinor - parsedAmountMinor < 0 ? theme.danger : theme.text,
                },
              ]}>
              {formatMoney(fromAvailableMinor, activeCurrency, { catalog: currencies })} →{' '}
              {formatMoney(fromAvailableMinor - parsedAmountMinor, activeCurrency, {
                catalog: currencies,
              })}
            </Text>
          </View>
          <View style={styles.previewRow}>
            <Text style={[styles.previewAccount, { color: theme.textSecondary }]}>
              {toAccount.name}
            </Text>
            <Text style={[styles.previewAmount, { color: theme.income }]}>
              {formatMoney(toAvailableMinor, activeCurrency, { catalog: currencies })} →{' '}
              {formatMoney(toAvailableMinor + parsedAmountMinor, activeCurrency, {
                catalog: currencies,
              })}
            </Text>
          </View>
        </AppCard>
      ) : null}

      {formError ? (
        <Text style={[styles.errorText, { color: theme.danger }]}>{formError}</Text>
      ) : null}

      <BottomSheetModal
        visible={sourcePickerOpen}
        onClose={() => setSourcePickerOpen(false)}>
        <Text style={[styles.modalTitle, { color: theme.text }]}>Select Source Account</Text>
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            {sourceCandidates.map((acc) => {
              const selected = acc.id === fromAccount?.id;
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
              );
              return (
                <Pressable
                  key={acc.id}
                  onPress={() => handleSelectSource(acc.id)}
                  style={[
                    styles.pickerRow,
                    {
                      backgroundColor: selected ? theme.primarySoft : theme.surfaceElevated,
                      borderColor: selected ? theme.primary : theme.border,
                    },
                  ]}>
                  <CategoryIcon icon={acc.icon} color={acc.color} size={34} />
                  <View style={styles.accountMeta}>
                    <Text style={[styles.accountName, { color: theme.text }]}>
                      {acc.name}
                    </Text>
                    <Text style={[styles.accountSub, { color: theme.textSecondary }]}>
                      {ACCOUNT_TYPE_LABELS[acc.type]} · {acc.currencyCode} · Transferable{' '}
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
          Select Destination ({activeCurrency})
        </Text>
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            {destCandidates.map((acc) => {
              const selected = acc.id === toAccount?.id;
              const bal = calculateAccountAvailableBalanceMinor(acc, transactions, transfers);
              return (
                <Pressable
                  key={acc.id}
                  onPress={() => {
                    setSelectedDestId(acc.id);
                    setDestPickerOpen(false);
                    setFormError(null);
                  }}
                  style={[
                    styles.pickerRow,
                    {
                      backgroundColor: selected ? theme.primarySoft : theme.surfaceElevated,
                      borderColor: selected ? theme.primary : theme.border,
                    },
                  ]}>
                  <CategoryIcon icon={acc.icon} color={acc.color} size={34} />
                  <View style={styles.accountMeta}>
                    <Text style={[styles.accountName, { color: theme.text }]}>
                      {acc.name}
                    </Text>
                    <Text style={[styles.accountSub, { color: theme.textSecondary }]}>
                      {ACCOUNT_TYPE_LABELS[acc.type]} ·{' '}
                      {formatMoney(bal, acc.currencyCode, { catalog: currencies })}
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

const styles = StyleSheet.create({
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
  swapRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    marginVertical: Spacing.one,
  },
  swapLine: {
    flex: 1,
    height: 1,
  },
  swapButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: Spacing.two + 4,
    paddingVertical: 5,
    borderRadius: Radius.full,
    borderWidth: 1,
  },
  swapText: {
    fontSize: 12,
    fontWeight: '700',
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
  previewAccount: {
    fontSize: 13,
    fontWeight: '600',
    flex: 1,
  },
  previewAmount: {
    fontSize: 13,
    fontWeight: '700',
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
  reservedHintRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.one,
    paddingTop: 2,
  },
  reservedHintText: {
    fontSize: 12,
    lineHeight: 16,
  },
  reservedLinkText: {
    fontSize: 12,
    fontWeight: '700',
  },
});
