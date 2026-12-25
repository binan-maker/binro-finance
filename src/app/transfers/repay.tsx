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
  calculateAccountReservedInPotsMinor,
  calculateAccountUnreservedBalanceMinor,
  calculateCreditCardDebtMinor,
} from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import {
  ACCOUNT_TYPE_LABELS,
  getEligibleCreditCardsForRepayment,
  getEligibleTransferSourceAccounts,
} from '@/utils/accountSelection';
import { getTodayISODate } from '@/utils/date';
import { formatMinorToMajorInput, formatMoney, parseMajorToMinor } from '@/utils/money';
import { getPreferredRepaymentDefaults } from '@/utils/smartDefaults';
import { validateTransferInput } from '@/utils/validation';

export default function CreditCardRepaymentScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { cardId: initialCardId } = useLocalSearchParams<{ cardId?: string }>();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const transactions = useAppStore((s) => s.transactions);
  const transfers = useAppStore((s) => s.transfers);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const currencies = useAppStore((s) => s.currencies);
  const smartDefaults = useAppStore((s) => s.smartDefaults);
  const createTransfer = useAppStore((s) => s.createTransfer);

  const creditCards = useMemo(
    () => getEligibleCreditCardsForRepayment(accounts),
    [accounts],
  );

  const defaultCard = useMemo(() => {
    if (initialCardId) {
      const matched = creditCards.find((c) => c.id === initialCardId);
      if (matched) return matched;
    }
    const smartCardId = getPreferredRepaymentDefaults(smartDefaults, {
      accounts,
    }).cardId;
    if (smartCardId) {
      const smartMatched = creditCards.find((c) => c.id === smartCardId);
      if (smartMatched) return smartMatched;
    }
    const cardWithDebt = creditCards.find(
      (c) => calculateCreditCardDebtMinor(c, transactions, transfers) > 0,
    );
    return cardWithDebt ?? creditCards[0] ?? null;
  }, [initialCardId, smartDefaults, accounts, creditCards, transactions, transfers]);

  const [selectedCardId, setSelectedCardId] = useState<string | null>(
    defaultCard?.id ?? null,
  );

  const selectedCard = useMemo(
    () => creditCards.find((c) => c.id === selectedCardId) ?? defaultCard,
    [creditCards, selectedCardId, defaultCard],
  );

  const payFromCandidates = useMemo(
    () =>
      selectedCard
        ? getEligibleTransferSourceAccounts(accounts, {
            currencyCode: selectedCard.currencyCode,
          })
        : [],
    [accounts, selectedCard],
  );

  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(() => {
    if (!defaultCard) return null;
    const smartSourceId = getPreferredRepaymentDefaults(smartDefaults, {
      accounts,
      cardId: defaultCard.id,
    }).fromAccountId;
    if (smartSourceId && payFromCandidates.some((s) => s.id === smartSourceId)) {
      return smartSourceId;
    }
    return payFromCandidates[0]?.id ?? null;
  });
  const [amountInput, setAmountInput] = useState('');
  const [transferDate, setTransferDate] = useState(getTodayISODate());
  const [noteInput, setNoteInput] = useState('');
  const [cardPickerOpen, setCardPickerOpen] = useState(false);
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const payFromAccount = useMemo(() => {
    if (payFromCandidates.length === 0) return null;
    return payFromCandidates.find((a) => a.id === selectedSourceId) ?? payFromCandidates[0];
  }, [payFromCandidates, selectedSourceId]);

  const cardDebtMinor = useMemo(
    () =>
      selectedCard
        ? calculateCreditCardDebtMinor(selectedCard, transactions, transfers)
        : 0,
    [selectedCard, transactions, transfers],
  );

  const sourceReservedMinor = useMemo(
    () =>
      payFromAccount
        ? calculateAccountReservedInPotsMinor(
            payFromAccount.id,
            savingsPotOperations,
            null,
            payFromAccount.currencyCode,
          )
        : 0,
    [payFromAccount, savingsPotOperations],
  );

  const sourceAvailableMinor = useMemo(
    () =>
      payFromAccount
        ? calculateAccountUnreservedBalanceMinor(
            payFromAccount,
            transactions,
            transfers,
            savingsPotOperations,
          )
        : 0,
    [payFromAccount, transactions, transfers, savingsPotOperations],
  );

  const activeCurrency = selectedCard?.currencyCode ?? settings.currencyCode;
  const currencyConfig = getCurrencyConfig(activeCurrency, currencies);
  const parsedAmountMinor = useMemo(
    () => parseMajorToMinor(amountInput, activeCurrency, currencies),
    [amountInput, activeCurrency, currencies],
  );

  const maxRepayableMinor = Math.max(0, Math.min(cardDebtMinor, sourceAvailableMinor));

  const handleSelectCard = (cardId: string) => {
    setSelectedCardId(cardId);
    const nextCard = creditCards.find((c) => c.id === cardId) ?? null;
    if (nextCard) {
      const nextSources = getEligibleTransferSourceAccounts(accounts, {
        currencyCode: nextCard.currencyCode,
      });
      if (!nextSources.some((s) => s.id === selectedSourceId)) {
        const smartSourceId = getPreferredRepaymentDefaults(smartDefaults, {
          accounts,
          cardId: nextCard.id,
        }).fromAccountId;
        const nextSourceId =
          smartSourceId && nextSources.some((s) => s.id === smartSourceId)
            ? smartSourceId
            : (nextSources[0]?.id ?? null);
        setSelectedSourceId(nextSourceId);
      }
    }
    setCardPickerOpen(false);
    setFormError(null);
  };

  const handlePayFullDebt = () => {
    if (cardDebtMinor <= 0) return;
    setAmountInput(formatMinorToMajorInput(cardDebtMinor, activeCurrency, currencies));
    setFormError(null);
  };

  const handleSubmit = async () => {
    if (savingRef.current || !selectedCard || !payFromAccount) return;
    setFormError(null);

    const validation = validateTransferInput({
      kind: 'credit_card_repayment',
      fromAccountId: payFromAccount.id,
      toAccountId: selectedCard.id,
      rawAmount: amountInput,
      currencyCode: selectedCard.currencyCode,
      transferDate,
      availableSourceBalanceMinor: sourceAvailableMinor,
      outstandingCardDebtMinor: cardDebtMinor,
      catalog: currencies,
    });

    if (!validation.valid || !validation.value) {
      setFormError(validation.error ?? 'Please check repayment details.');
      return;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      await createTransfer({
        kind: 'credit_card_repayment',
        fromAccountId: payFromAccount.id,
        toAccountId: selectedCard.id,
        amountMinor: validation.value.amountMinor,
        currencyCode: selectedCard.currencyCode,
        transferDate,
        note: noteInput.trim() || null,
      });
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/accounts');
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to record repayment.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  if (creditCards.length === 0) {
    return (
      <AppScreen edges={['top', 'bottom', 'left', 'right']}>
        <AppHeader title="Credit Card Repayment" showBack />
        <EmptyState
          icon="card-outline"
          title="No active credit cards"
          description="Add a Credit Card account first before recording repayments."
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
          label="Record Repayment"
          size="lg"
          onPress={() => void handleSubmit()}
          loading={saving}
          disabled={!selectedCard || !payFromAccount || cardDebtMinor <= 0}
          fullWidth
        />
      }>
      <AppHeader
        title="Repay Credit Card"
        subtitle="Settles card debt without counting as an expense"
        showBack
      />

      <AppCard>
        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>Credit Card</Text>
          <Pressable
            onPress={() => setCardPickerOpen(true)}
            accessibilityRole="button"
            style={[
              styles.accountSelector,
              {
                backgroundColor: theme.surfaceElevated,
                borderColor: theme.border,
              },
            ]}>
            {selectedCard ? (
              <>
                <CategoryIcon icon={selectedCard.icon} color={selectedCard.color} size={36} />
                <View style={styles.accountMeta}>
                  <Text style={[styles.accountName, { color: theme.text }]} numberOfLines={1}>
                    {selectedCard.name}
                  </Text>
                  <Text
                    style={[
                      styles.accountSub,
                      { color: cardDebtMinor > 0 ? theme.danger : theme.textSecondary },
                    ]}>
                    {cardDebtMinor > 0
                      ? `Outstanding debt ${formatMoney(cardDebtMinor, activeCurrency, {
                          catalog: currencies,
                        })}`
                      : 'No outstanding debt'}
                    {selectedCard.creditLimitMinor
                      ? ` · Avail. credit ${formatMoney(
                          Math.max(0, selectedCard.creditLimitMinor - cardDebtMinor),
                          activeCurrency,
                          { catalog: currencies },
                        )}`
                      : ''}
                  </Text>
                </View>
                <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
              </>
            ) : null}
          </Pressable>
          {selectedCard && cardDebtMinor <= 0 ? (
            <Text style={[styles.noteCaption, { color: theme.textSecondary }]}>
              This card currently has no outstanding balance to repay.
            </Text>
          ) : null}
        </View>

        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>Pay From Account</Text>
          {payFromCandidates.length === 0 ? (
            <View
              style={[
                styles.warningBox,
                { backgroundColor: theme.warningSoft, borderColor: theme.warning },
              ]}>
              <Text style={[styles.warningText, { color: theme.warning }]}>
                No active {activeCurrency} Cash, Bank, or Wallet account exists to pay this card.
                Create one in Accounts first.
              </Text>
              <AppButton
                label="Open Accounts"
                variant="outline"
                size="sm"
                onPress={() => router.push('/accounts')}
              />
            </View>
          ) : (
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
              {payFromAccount ? (
                <>
                  <CategoryIcon
                    icon={payFromAccount.icon}
                    color={payFromAccount.color}
                    size={36}
                  />
                  <View style={styles.accountMeta}>
                    <Text
                      style={[styles.accountName, { color: theme.text }]}
                      numberOfLines={1}>
                      {payFromAccount.name}
                    </Text>
                    <Text style={[styles.accountSub, { color: theme.textSecondary }]}>
                      {ACCOUNT_TYPE_LABELS[payFromAccount.type]} · Transferable{' '}
                      {formatMoney(sourceAvailableMinor, activeCurrency, {
                        catalog: currencies,
                      })}
                    </Text>
                  </View>
                  <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
                </>
              ) : null}
            </Pressable>
          )}
          {payFromAccount && sourceReservedMinor > 0 ? (
            <View style={styles.reservedHintRow}>
              <Text style={[styles.noteCaption, { color: theme.textSecondary }]}>
                Reserved in pots:{' '}
                {formatMoney(sourceReservedMinor, activeCurrency, {
                  catalog: currencies,
                })}{' '}
                · Transferable:{' '}
                {formatMoney(sourceAvailableMinor, activeCurrency, {
                  catalog: currencies,
                })}
              </Text>
              <Pressable
                onPress={() => router.push(`/pots/release?accountId=${payFromAccount.id}`)}
                hitSlop={6}>
                <Text style={[styles.reservedLinkText, { color: theme.primary }]}>
                  Release Pot Funds
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      </AppCard>

      <AppCard>
        <View style={styles.amountHeaderRow}>
          <Text style={[styles.label, { color: theme.text }]}>
            Repayment Amount ({currencyConfig.code})
          </Text>
          {cardDebtMinor > 0 ? (
            <Pressable onPress={handlePayFullDebt} hitSlop={8}>
              <Text style={[styles.quickMaxText, { color: theme.primary }]}>
                Pay Full Debt (
                {formatMoney(cardDebtMinor, activeCurrency, { catalog: currencies })})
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
          helperText={
            cardDebtMinor > 0 && payFromAccount
              ? `Max repayable with current source balance: ${formatMoney(
                  maxRepayableMinor,
                  activeCurrency,
                  { catalog: currencies },
                )}`
              : undefined
          }
        />

        <DatePickerField
          label="Repayment Date"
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
          placeholder="e.g. Monthly statement payment"
          maxLength={140}
        />
      </AppCard>

      {selectedCard && payFromAccount && parsedAmountMinor && parsedAmountMinor > 0 ? (
        <AppCard>
          <Text style={[styles.previewTitle, { color: theme.text }]}>Impact Preview</Text>
          <View style={styles.previewRow}>
            <Text style={[styles.previewAccount, { color: theme.textSecondary }]}>
              {payFromAccount.name} Balance
            </Text>
            <Text
              style={[
                styles.previewAmount,
                {
                  color:
                    sourceAvailableMinor - parsedAmountMinor < 0
                      ? theme.danger
                      : theme.text,
                },
              ]}>
              {formatMoney(sourceAvailableMinor, activeCurrency, { catalog: currencies })} →{' '}
              {formatMoney(sourceAvailableMinor - parsedAmountMinor, activeCurrency, {
                catalog: currencies,
              })}
            </Text>
          </View>
          <View style={styles.previewRow}>
            <Text style={[styles.previewAccount, { color: theme.textSecondary }]}>
              {selectedCard.name} Debt
            </Text>
            <Text
              style={[
                styles.previewAmount,
                {
                  color:
                    cardDebtMinor - parsedAmountMinor < 0 ? theme.danger : theme.income,
                },
              ]}>
              {formatMoney(cardDebtMinor, activeCurrency, { catalog: currencies })} →{' '}
              {formatMoney(Math.max(0, cardDebtMinor - parsedAmountMinor), activeCurrency, {
                catalog: currencies,
              })}
            </Text>
          </View>
          {selectedCard.creditLimitMinor ? (
            <View style={styles.previewRow}>
              <Text style={[styles.previewAccount, { color: theme.textSecondary }]}>
                Available Credit After
              </Text>
              <Text style={[styles.previewAmount, { color: theme.text }]}>
                {formatMoney(
                  Math.max(
                    0,
                    selectedCard.creditLimitMinor -
                      Math.max(0, cardDebtMinor - parsedAmountMinor),
                  ),
                  activeCurrency,
                  { catalog: currencies },
                )}
              </Text>
            </View>
          ) : null}
          <Text style={[styles.noteCaption, { color: theme.textMuted }]}>
            Repayments transfer cash toward your card balance and do not count as new expenses.
          </Text>
        </AppCard>
      ) : null}

      {formError ? (
        <Text style={[styles.errorText, { color: theme.danger }]}>{formError}</Text>
      ) : null}

      <BottomSheetModal visible={cardPickerOpen} onClose={() => setCardPickerOpen(false)}>
        <Text style={[styles.modalTitle, { color: theme.text }]}>Select Credit Card</Text>
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            {creditCards.map((card) => {
              const selected = card.id === selectedCard?.id;
              const debt = calculateCreditCardDebtMinor(card, transactions, transfers);
              return (
                <Pressable
                  key={card.id}
                  onPress={() => handleSelectCard(card.id)}
                  style={[
                    styles.pickerRow,
                    {
                      backgroundColor: selected ? theme.primarySoft : theme.surfaceElevated,
                      borderColor: selected ? theme.primary : theme.border,
                    },
                  ]}>
                  <CategoryIcon icon={card.icon} color={card.color} size={34} />
                  <View style={styles.accountMeta}>
                    <Text style={[styles.accountName, { color: theme.text }]}>
                      {card.name}
                    </Text>
                    <Text style={[styles.accountSub, { color: theme.textSecondary }]}>
                      {card.currencyCode} · Debt{' '}
                      {formatMoney(debt, card.currencyCode, { catalog: currencies })}
                      {card.creditLimitMinor
                        ? ` · Avail. ${formatMoney(
                            Math.max(0, card.creditLimitMinor - debt),
                            card.currencyCode,
                            { catalog: currencies },
                          )}`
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
        visible={sourcePickerOpen}
        onClose={() => setSourcePickerOpen(false)}>
        <Text style={[styles.modalTitle, { color: theme.text }]}>
          Pay From ({activeCurrency})
        </Text>
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            {payFromCandidates.map((acc) => {
              const selected = acc.id === payFromAccount?.id;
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
                  onPress={() => {
                    setSelectedSourceId(acc.id);
                    setSourcePickerOpen(false);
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
                      {ACCOUNT_TYPE_LABELS[acc.type]} · Transferable{' '}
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
  noteCaption: {
    fontSize: 12,
    lineHeight: 16,
  },
  warningBox: {
    borderRadius: Radius.md,
    borderWidth: 1,
    padding: Spacing.two + 2,
    gap: Spacing.two,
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
  reservedLinkText: {
    fontSize: 12,
    fontWeight: '700',
  },
});
