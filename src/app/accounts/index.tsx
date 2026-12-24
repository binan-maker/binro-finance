import Ionicons from '@expo/vector-icons/Ionicons';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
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
  EmptyState,
} from '@/components/common';
import { getCurrencyConfig } from '@/constants/currencies';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  calculateAccountReservedInPotsMinor,
  summarizeAccountsByCurrency,
} from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import type { AccountType } from '@/types/models';
import { formatMoney } from '@/utils/money';
import {
  validateAccountName,
  validateNonNegativeAmountInput,
} from '@/utils/validation';

const ACCOUNT_TYPES: readonly { type: AccountType; label: string; icon: string }[] = [
  { type: 'cash', label: 'Cash', icon: 'cash' },
  { type: 'bank', label: 'Bank', icon: 'bank' },
  { type: 'wallet', label: 'Wallet', icon: 'wallet' },
  { type: 'credit_card', label: 'Credit Card', icon: 'card' },
];

const ACCOUNT_TYPE_LABELS: Record<AccountType, string> = {
  cash: 'Cash',
  bank: 'Bank',
  wallet: 'Digital Wallet',
  credit_card: 'Credit Card',
};

const DEFAULT_ICON_BY_TYPE: Record<AccountType, string> = {
  cash: 'cash',
  bank: 'bank',
  wallet: 'wallet',
  credit_card: 'card',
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

export default function AccountsScreen() {
  const theme = useTheme();
  const router = useRouter();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const transactions = useAppStore((s) => s.transactions);
  const transfers = useAppStore((s) => s.transfers);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const currencies = useAppStore((s) => s.currencies);
  const setAccountDraftCurrency = useAppStore((s) => s.setAccountDraftCurrency);
  const createAccount = useAppStore((s) => s.createAccount);

  const [selectedCurrencyOverride, setSelectedCurrencyOverride] = useState<{
    base: string;
    selected: string;
  } | null>(null);
  const selectedCurrency =
    selectedCurrencyOverride && selectedCurrencyOverride.base === settings.currencyCode
      ? selectedCurrencyOverride.selected
      : settings.currencyCode;
  const [showArchived, setShowArchived] = useState(false);

  const [createVisible, setCreateVisible] = useState(false);
  const [typeInput, setTypeInput] = useState<AccountType>('bank');
  const [nameInput, setNameInput] = useState('');
  const [currencyInput, setCurrencyInput] = useState(settings.currencyCode);
  const [isSavingsInput, setIsSavingsInput] = useState(false);
  const [openingInput, setOpeningInput] = useState('');
  const [creditLimitInput, setCreditLimitInput] = useState('');
  const [iconInput, setIconInput] = useState('bank');
  const [iconManuallyPicked, setIconManuallyPicked] = useState(false);
  const [colorInput, setColorInput] = useState<string>(ACCOUNT_COLORS[1]);
  const [includeInNetWorthInput, setIncludeInNetWorthInput] = useState(true);
  const [isDefaultInput, setIsDefaultInput] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const reopenAfterCurrencyPickRef = useRef(false);

  useFocusEffect(
    useCallback(() => {
      if (reopenAfterCurrencyPickRef.current) {
        reopenAfterCurrencyPickRef.current = false;
        const picked = useAppStore.getState().accountDraftCurrency;
        if (picked) {
          setCurrencyInput(picked);
          setAccountDraftCurrency(null);
        }
        setCreateVisible(true);
      }
    }, [setAccountDraftCurrency]),
  );

  const currencySummaries = useMemo(
    () =>
      summarizeAccountsByCurrency(
        accounts,
        transactions,
        settings.currencyCode,
        transfers,
      ),
    [accounts, transactions, settings.currencyCode, transfers],
  );

  const activeCurrencySummary = useMemo(() => {
    const match = currencySummaries.find(
      (c) => c.currencyCode === selectedCurrency.toUpperCase(),
    );
    return match ?? currencySummaries[0] ?? null;
  }, [currencySummaries, selectedCurrency]);

  const visibleAccounts = useMemo(() => {
    if (!activeCurrencySummary) return [];
    return activeCurrencySummary.accounts.filter((item) =>
      showArchived ? true : !item.account.isArchived,
    );
  }, [activeCurrencySummary, showArchived]);

  const activeCurrencyCode = activeCurrencySummary?.currencyCode ?? settings.currencyCode;
  const draftCurrencyConfig = getCurrencyConfig(currencyInput, currencies);

  const openCreateModal = () => {
    const baseCurrency = activeCurrencyCode || settings.currencyCode;
    setTypeInput('bank');
    setNameInput('');
    setCurrencyInput(baseCurrency);
    setAccountDraftCurrency(baseCurrency);
    setIsSavingsInput(false);
    setOpeningInput('');
    setCreditLimitInput('');
    setIconInput('bank');
    setIconManuallyPicked(false);
    setColorInput(ACCOUNT_COLORS[1]);
    setIncludeInNetWorthInput(true);
    setIsDefaultInput(false);
    setFormError(null);
    setCreateVisible(true);
  };

  const closeCreateModal = () => {
    reopenAfterCurrencyPickRef.current = false;
    setAccountDraftCurrency(null);
    setCreateVisible(false);
  };

  const handleTypeSelect = (nextType: AccountType) => {
    setTypeInput(nextType);
    if (!iconManuallyPicked) {
      setIconInput(DEFAULT_ICON_BY_TYPE[nextType]);
    }
    if (nextType === 'credit_card') {
      setIsSavingsInput(false);
      setIsDefaultInput(false);
    }
    if (formError) setFormError(null);
  };

  const handlePickCurrency = () => {
    setAccountDraftCurrency(currencyInput);
    reopenAfterCurrencyPickRef.current = true;
    setCreateVisible(false);
    router.push('/currency?mode=account');
  };

  const handleSave = async () => {
    if (saving) return;
    setFormError(null);

    const nameCheck = validateAccountName(nameInput);
    if (!nameCheck.valid || !nameCheck.value) {
      setFormError(nameCheck.error ?? 'Enter a valid account name.');
      return;
    }

    let openingBalanceMinor = 0;
    let openingDebtMinor = 0;
    let creditLimitMinor: number | null = null;

    if (typeInput === 'credit_card') {
      if (openingInput.trim().length > 0) {
        const debtCheck = validateNonNegativeAmountInput(
          openingInput,
          currencyInput,
          currencies,
        );
        if (!debtCheck.valid || debtCheck.value === undefined) {
          setFormError(debtCheck.error ?? 'Enter a valid starting debt.');
          return;
        }
        openingDebtMinor = debtCheck.value;
      }

      if (creditLimitInput.trim().length > 0) {
        const limitCheck = validateNonNegativeAmountInput(
          creditLimitInput,
          currencyInput,
          currencies,
        );
        if (!limitCheck.valid || limitCheck.value === undefined || limitCheck.value <= 0) {
          setFormError('Credit limit must be greater than zero.');
          return;
        }
        creditLimitMinor = limitCheck.value;
      }
    } else if (openingInput.trim().length > 0) {
      const balanceCheck = validateNonNegativeAmountInput(
        openingInput,
        currencyInput,
        currencies,
      );
      if (!balanceCheck.valid || balanceCheck.value === undefined) {
        setFormError(balanceCheck.error ?? 'Enter a valid starting balance.');
        return;
      }
      openingBalanceMinor = balanceCheck.value;
    }

    setSaving(true);
    try {
      await createAccount({
        name: nameCheck.value,
        type: typeInput,
        isSavingsAccount: typeInput !== 'credit_card' ? isSavingsInput : false,
        currencyCode: currencyInput,
        openingBalanceMinor,
        openingDebtMinor,
        creditLimitMinor,
        icon: iconInput,
        color: colorInput,
        includeInNetWorth: includeInNetWorthInput,
        isDefault: typeInput === 'credit_card' ? false : isDefaultInput,
      });
      setSelectedCurrencyOverride({
        base: settings.currencyCode,
        selected: currencyInput,
      });
      setAccountDraftCurrency(null);
      setCreateVisible(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to create account.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <AppScreen
      edges={['top', 'bottom', 'left', 'right']}
      footer={
        <AppButton
          label="Add Account"
          size="lg"
          onPress={openCreateModal}
          fullWidth
        />
      }>
      <AppHeader title="Accounts" showBack />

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
              {activeCurrencySummary.currencyCode} Overview
            </Text>
            <Text style={[styles.summaryCount, { color: theme.textSecondary }]}>
              {activeCurrencySummary.activeAccountCount} active
            </Text>
          </View>

          <View style={styles.summaryGrid}>
            <View style={styles.summaryMetric}>
              <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                Assets
              </Text>
              <Text
                style={[styles.metricValue, { color: theme.income }]}
                numberOfLines={1}
                adjustsFontSizeToFit>
                {formatMoney(activeCurrencySummary.totalAssetsMinor, activeCurrencyCode, {
                  catalog: currencies,
                })}
              </Text>
            </View>

            <View style={styles.summaryMetric}>
              <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                Credit Card Debt
              </Text>
              <Text
                style={[
                  styles.metricValue,
                  {
                    color:
                      activeCurrencySummary.totalDebtMinor > 0
                        ? theme.danger
                        : theme.textSecondary,
                  },
                ]}
                numberOfLines={1}
                adjustsFontSizeToFit>
                {formatMoney(activeCurrencySummary.totalDebtMinor, activeCurrencyCode, {
                  catalog: currencies,
                })}
              </Text>
            </View>

            <View style={styles.summaryMetric}>
              <Text style={[styles.metricLabel, { color: theme.textSecondary }]}>
                Net Worth
              </Text>
              <Text
                style={[styles.metricValue, { color: theme.text }]}
                numberOfLines={1}
                adjustsFontSizeToFit>
                {formatMoney(activeCurrencySummary.netPositionMinor, activeCurrencyCode, {
                  catalog: currencies,
                })}
              </Text>
            </View>
          </View>

          {activeCurrencySummary.totalCreditSurplusMinor > 0 ? (
            <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
              Assets include{' '}
              {formatMoney(activeCurrencySummary.totalCreditSurplusMinor, activeCurrencyCode, {
                catalog: currencies,
              })}{' '}
              card credit surplus.
            </Text>
          ) : null}
        </AppCard>
      ) : null}

      <View style={styles.quickActionRow}>
        <View style={styles.flex1}>
          <AppButton
            label="Transfer"
            variant="outline"
            size="sm"
            icon={<Ionicons name="swap-horizontal-outline" size={16} color={theme.text} />}
            onPress={() => router.push('/transfers/new')}
            fullWidth
          />
        </View>
        <View style={styles.flex1}>
          <AppButton
            label="Pay Card"
            variant="outline"
            size="sm"
            icon={<Ionicons name="card-outline" size={16} color={theme.text} />}
            onPress={() => router.push('/transfers/repay')}
            fullWidth
          />
        </View>
        <View style={styles.flex1}>
          <AppButton
            label="Pots"
            variant="outline"
            size="sm"
            icon={<Ionicons name="sparkles-outline" size={16} color={theme.text} />}
            onPress={() => router.push('/pots')}
            fullWidth
          />
        </View>
      </View>

      <View style={styles.filterBar}>
        <Pressable
          onPress={() => setShowArchived((v) => !v)}
          style={[
            styles.toggleChip,
            {
              backgroundColor: showArchived ? theme.primarySoft : theme.surfaceElevated,
              borderColor: showArchived ? theme.primary : theme.border,
            },
          ]}>
          <Text
            style={[
              styles.toggleChipText,
              { color: showArchived ? theme.primary : theme.textSecondary },
            ]}>
            {showArchived ? 'Showing Archived' : 'Show Archived'}
          </Text>
        </Pressable>
      </View>

      {visibleAccounts.length === 0 ? (
        <EmptyState
          icon="wallet-outline"
          title="No accounts in this view"
          description="Add an account to track cash, bank balances, wallets, or credit cards separately."
          actionLabel="Add Account"
          onAction={openCreateModal}
        />
      ) : (
        <View style={styles.list}>
          {visibleAccounts.map((summary) => {
            const acc = summary.account;
            const isCard = acc.type === 'credit_card';
            const reservedInPotsMinor = isCard
              ? 0
              : calculateAccountReservedInPotsMinor(
                  acc.id,
                  savingsPotOperations,
                  null,
                  acc.currencyCode,
                );
            const unreservedMinor = summary.assetBalanceMinor - reservedInPotsMinor;
            const amountValue = isCard
              ? summary.creditSurplusMinor > 0
                ? summary.creditSurplusMinor
                : summary.debtMinor
              : summary.assetBalanceMinor;

            return (
              <Pressable
                key={acc.id}
                onPress={() => router.push(`/accounts/${acc.id}`)}
                accessibilityRole="button"
                accessibilityLabel={acc.name}
                style={({ pressed }) => [pressed && styles.pressed]}>
                <AppCard>
                  <View style={styles.row}>
                    <CategoryIcon icon={acc.icon} color={acc.color} size={42} />

                    <View style={styles.meta}>
                      <View style={styles.nameRow}>
                        <Text
                          style={[styles.name, { color: theme.text }]}
                          numberOfLines={1}>
                          {acc.name}
                        </Text>
                      </View>

                      <View style={styles.badgesRow}>
                        <View
                          style={[
                            styles.badge,
                            { backgroundColor: theme.surfaceElevated },
                          ]}>
                          <Text style={[styles.badgeText, { color: theme.textSecondary }]}>
                            {ACCOUNT_TYPE_LABELS[acc.type]}
                          </Text>
                        </View>

                        {acc.isSavingsAccount ? (
                          <View
                            style={[
                              styles.badge,
                              { backgroundColor: theme.primarySoft },
                            ]}>
                            <Text style={[styles.badgeText, { color: theme.primary }]}>
                              Physical Savings
                            </Text>
                          </View>
                        ) : null}

                        {acc.isDefault ? (
                          <View
                            style={[
                              styles.badge,
                              { backgroundColor: theme.primarySoft },
                            ]}>
                            <Text style={[styles.badgeText, { color: theme.primary }]}>
                              Default
                            </Text>
                          </View>
                        ) : null}

                        {!acc.includeInNetWorth ? (
                          <View
                            style={[
                              styles.badge,
                              { backgroundColor: theme.surfaceElevated },
                            ]}>
                            <Text style={[styles.badgeText, { color: theme.textMuted }]}>
                              Excluded
                            </Text>
                          </View>
                        ) : null}

                        {acc.isArchived ? (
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
                    </View>

                    <View style={styles.amountCol}>
                      <Text
                        style={[
                          styles.amountText,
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
                        ]}
                        numberOfLines={1}>
                        {formatMoney(amountValue, acc.currencyCode, {
                          catalog: currencies,
                        })}
                      </Text>

                      <Text style={[styles.amountSub, { color: theme.textMuted }]}>
                        {isCard
                          ? summary.creditSurplusMinor > 0
                            ? 'Credit surplus'
                            : summary.creditLimitMinor
                              ? `Owed · Limit ${formatMoney(
                                  summary.creditLimitMinor,
                                  acc.currencyCode,
                                  { catalog: currencies },
                                )}`
                              : 'Amount owed'
                          : reservedInPotsMinor > 0
                            ? `Pots ${formatMoney(reservedInPotsMinor, acc.currencyCode, { catalog: currencies })} · Free ${formatMoney(unreservedMinor, acc.currencyCode, { catalog: currencies })}`
                            : `${summary.transactionCount} tx${summary.transactionCount === 1 ? '' : 's'}`}
                      </Text>
                    </View>
                  </View>
                </AppCard>
              </Pressable>
            );
          })}
        </View>
      )}

      <BottomSheetModal
        visible={createVisible}
        onClose={closeCreateModal}
        keyboardAvoiding>
        <View style={styles.sheetHeader}>
          <Text style={[styles.modalTitle, { color: theme.text }]}>New Account</Text>
          <Pressable
            onPress={closeCreateModal}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Close new account modal">
            <Ionicons name="close" size={22} color={theme.textSecondary} />
          </Pressable>
        </View>

        <ScrollView
          style={styles.modalScroll}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          showsVerticalScrollIndicator>
          <View style={styles.modalBody}>
            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.text }]}>Account Type</Text>
              <View style={styles.typeGrid}>
                {ACCOUNT_TYPES.map((item) => {
                  const selected = typeInput === item.type;
                  return (
                    <Pressable
                      key={item.type}
                      onPress={() => handleTypeSelect(item.type)}
                      style={[
                        styles.typeChip,
                        {
                          backgroundColor: selected
                            ? theme.primarySoft
                            : theme.surfaceElevated,
                          borderColor: selected ? theme.primary : theme.border,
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
            </View>

            <AppInput
              label="Account Name"
              value={nameInput}
              onChangeText={(text) => {
                setNameInput(text);
                if (formError) setFormError(null);
              }}
              placeholder={
                typeInput === 'credit_card'
                  ? 'e.g. HDFC Regalia Card'
                  : typeInput === 'bank'
                    ? 'e.g. SBI Checking'
                    : typeInput === 'wallet'
                      ? 'e.g. Paytm Wallet'
                      : 'e.g. Daily Cash'
              }
              maxLength={40}
            />

            <View style={styles.fieldGroup}>
              <Text style={[styles.label, { color: theme.text }]}>Currency</Text>
              <Pressable
                onPress={handlePickCurrency}
                style={[
                  styles.currencyPickButton,
                  {
                    backgroundColor: theme.surfaceElevated,
                    borderColor: theme.border,
                  },
                ]}>
                <Text style={[styles.currencyPickText, { color: theme.text }]}>
                  {draftCurrencyConfig.code} · {draftCurrencyConfig.name} (
                  {draftCurrencyConfig.symbol})
                </Text>
                <Ionicons name="chevron-forward" size={16} color={theme.textMuted} />
              </Pressable>
            </View>

            {typeInput === 'credit_card' ? (
              <>
                <AppInput
                  label="Starting Amount Owed (Optional)"
                  prefix={draftCurrencyConfig.symbol}
                  value={openingInput}
                  onChangeText={(text) => {
                    setOpeningInput(text);
                    if (formError) setFormError(null);
                  }}
                  placeholder="0"
                  keyboardType={
                    draftCurrencyConfig.minorUnits === 0 ? 'number-pad' : 'decimal-pad'
                  }
                />
                <AppInput
                  label="Credit Limit (Optional)"
                  helperText="Reference limit only — never counted as cash or net worth."
                  prefix={draftCurrencyConfig.symbol}
                  value={creditLimitInput}
                  onChangeText={(text) => {
                    setCreditLimitInput(text);
                    if (formError) setFormError(null);
                  }}
                  placeholder="Optional"
                  keyboardType={
                    draftCurrencyConfig.minorUnits === 0 ? 'number-pad' : 'decimal-pad'
                  }
                />
              </>
            ) : (
              <>
                <AppInput
                  label="Starting Balance (Optional)"
                  prefix={draftCurrencyConfig.symbol}
                  value={openingInput}
                  onChangeText={(text) => {
                    setOpeningInput(text);
                    if (formError) setFormError(null);
                  }}
                  placeholder="0"
                  keyboardType={
                    draftCurrencyConfig.minorUnits === 0 ? 'number-pad' : 'decimal-pad'
                  }
                />

                <View style={styles.switchRow}>
                  <View style={styles.switchMeta}>
                    <Text style={[styles.label, { color: theme.text }]}>
                      Physical Savings Account
                    </Text>
                    <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
                      Mark if this is a real bank or cash savings account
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
                      onPress={() => {
                        setIconInput(iconKey);
                        setIconManuallyPicked(true);
                      }}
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

            {typeInput !== 'credit_card' ? (
              <View style={styles.switchRow}>
                <View style={styles.switchMeta}>
                  <Text style={[styles.label, { color: theme.text }]}>
                    Set as Default ({currencyInput})
                  </Text>
                  <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
                    New {currencyInput} transactions will use this account
                  </Text>
                </View>
                <Switch
                  value={isDefaultInput}
                  onValueChange={setIsDefaultInput}
                  trackColor={{ false: theme.border, true: theme.primarySoft }}
                  thumbColor={isDefaultInput ? theme.primary : theme.textMuted}
                />
              </View>
            ) : null}

            {formError ? (
              <Text style={[styles.errorText, { color: theme.danger }]}>{formError}</Text>
            ) : null}
          </View>
        </ScrollView>

        <View style={styles.modalActions}>
          <View style={styles.flex1}>
            <AppButton
              label="Cancel"
              variant="outline"
              onPress={closeCreateModal}
              disabled={saving}
              fullWidth
            />
          </View>
          <View style={styles.flex1}>
            <AppButton
              label="Save Account"
              onPress={() => void handleSave()}
              loading={saving}
              fullWidth
            />
          </View>
        </View>
      </BottomSheetModal>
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
  quickActionRow: {
    flexDirection: 'row',
    gap: Spacing.two,
  },
  filterBar: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  toggleChip: {
    alignSelf: 'flex-start',
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.one + 2,
    borderRadius: Radius.full,
    borderWidth: 1,
  },
  toggleChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  list: {
    gap: Spacing.two,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
  },
  meta: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  name: {
    fontSize: 15,
    fontWeight: '700',
  },
  badgesRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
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
  amountText: {
    fontSize: 15,
    fontWeight: '700',
  },
  amountSub: {
    fontSize: 11,
    textAlign: 'right',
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
  currencyPickButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: Radius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.three - 2,
    minHeight: 46,
  },
  currencyPickText: {
    fontSize: 14,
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
  errorText: {
    fontSize: 13,
    fontWeight: '600',
  },
  modalActions: {
    flexDirection: 'row',
    gap: Spacing.two,
    flexShrink: 0,
  },
  flex1: {
    flex: 1,
  },
});
