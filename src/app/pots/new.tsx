import Ionicons from '@expo/vector-icons/Ionicons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';

import {
  AppButton,
  AppCard,
  AppHeader,
  AppInput,
  AppScreen,
  BottomSheetModal,
  CategoryIcon,
} from '@/components/common';
import { DatePickerField } from '@/components/forms/DatePickerField';
import { getCurrencyConfig } from '@/constants/currencies';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { useAppStore } from '@/store/app-store';
import {
  ACCOUNT_TYPE_LABELS,
  getEligiblePotBackingAccounts,
} from '@/utils/accountSelection';
import { getTodayISODate } from '@/utils/date';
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

export default function NewSavingsPotScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { currencyCode: initialCurrencyParam, accountId: initialAccountParam } =
    useLocalSearchParams<{ currencyCode?: string; accountId?: string }>();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const currencies = useAppStore((s) => s.currencies);
  const createSavingsPot = useAppStore((s) => s.createSavingsPot);

  const initialCurrency = useMemo(() => {
    if (initialAccountParam) {
      const matchedAcc = accounts.find(
        (a) =>
          a.id === initialAccountParam &&
          !a.isArchived &&
          a.type !== 'credit_card',
      );
      if (matchedAcc) return matchedAcc.currencyCode;
    }
    if (initialCurrencyParam && initialCurrencyParam.trim().length === 3) {
      return initialCurrencyParam.trim().toUpperCase();
    }
    return settings.currencyCode;
  }, [initialAccountParam, initialCurrencyParam, accounts, settings.currencyCode]);

  const [nameInput, setNameInput] = useState('');
  const [descriptionInput, setDescriptionInput] = useState('');
  const [currencyInput, setCurrencyInput] = useState(initialCurrency);
  const [targetAmountInput, setTargetAmountInput] = useState('');
  const [hasTargetDate, setHasTargetDate] = useState(false);
  const [targetDateInput, setTargetDateInput] = useState(getTodayISODate());
  const [linkedAccountId, setLinkedAccountId] = useState<string | null>(() => {
    if (!initialAccountParam) return null;
    const matched = accounts.find(
      (a) =>
        a.id === initialAccountParam &&
        !a.isArchived &&
        a.type !== 'credit_card',
    );
    return matched ? matched.id : null;
  });
  const [iconInput, setIconInput] = useState<string>(POT_ICONS[0]);
  const [colorInput, setColorInput] = useState<string>(POT_COLORS[0]);
  const [currencyPickerOpen, setCurrencyPickerOpen] = useState(false);
  const [accountPickerOpen, setAccountPickerOpen] = useState(false);
  const [currencySearch, setCurrencySearch] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const currencyConfig = getCurrencyConfig(currencyInput, currencies);

  const eligibleBackingAccounts = useMemo(
    () => getEligiblePotBackingAccounts(accounts, currencyInput),
    [accounts, currencyInput],
  );

  const selectedLinkedAccount = useMemo(
    () =>
      eligibleBackingAccounts.find((a) => a.id === linkedAccountId) ?? null,
    [eligibleBackingAccounts, linkedAccountId],
  );

  const filteredCurrencies = useMemo(() => {
    const q = currencySearch.trim().toLowerCase();
    if (!q) return currencies;
    return currencies.filter(
      (c) =>
        c.code.toLowerCase().includes(q) ||
        c.name.toLowerCase().includes(q) ||
        c.symbol.toLowerCase().includes(q),
    );
  }, [currencies, currencySearch]);

  const handleSelectCurrency = (code: string) => {
    setCurrencyInput(code);
    const nextAccounts = getEligiblePotBackingAccounts(accounts, code);
    if (!nextAccounts.some((a) => a.id === linkedAccountId)) {
      setLinkedAccountId(null);
    }
    setCurrencyPickerOpen(false);
    setCurrencySearch('');
    setFormError(null);
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    setFormError(null);

    const validation = validateSavingsPotInput({
      name: nameInput,
      currencyCode: currencyInput,
      rawTargetAmount: targetAmountInput,
      targetDate: hasTargetDate ? targetDateInput : null,
      catalog: currencies,
    });

    if (!validation.valid || !validation.value) {
      setFormError(validation.error ?? 'Please check your savings pot details.');
      return;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      const created = await createSavingsPot({
        name: validation.value.name,
        description: descriptionInput.trim() || null,
        icon: iconInput,
        color: colorInput,
        currencyCode: currencyInput,
        targetAmountMinor: validation.value.targetAmountMinor,
        targetDate: validation.value.targetDate,
        linkedAccountId: selectedLinkedAccount?.id ?? null,
      });
      router.replace(`/pots/${created.id}`);
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'Unable to create savings pot.',
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <AppScreen
      edges={['top', 'bottom', 'left', 'right']}
      footer={
        <AppButton
          label="Create Savings Pot"
          size="lg"
          onPress={() => void handleSave()}
          loading={saving}
          fullWidth
        />
      }>
      <AppHeader
        title="New Savings Pot"
        subtitle="Earmark funds inside an existing asset account"
        showBack
      />

      <AppCard>
        <AppInput
          label="Pot Name"
          value={nameInput}
          onChangeText={(text) => {
            setNameInput(text);
            if (formError) setFormError(null);
          }}
          placeholder="e.g. Emergency Fund, Japan Trip, Tax Reserve"
          maxLength={40}
        />

        <AppInput
          label="Description (Optional)"
          value={descriptionInput}
          onChangeText={setDescriptionInput}
          placeholder="What is this goal for?"
          maxLength={120}
        />

        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>Currency</Text>
          <Pressable
            onPress={() => setCurrencyPickerOpen(true)}
            accessibilityRole="button"
            style={[
              styles.selectorButton,
              {
                backgroundColor: theme.surfaceElevated,
                borderColor: theme.border,
              },
            ]}>
            <Text style={[styles.selectorText, { color: theme.text }]}>
              {currencyConfig.code} · {currencyConfig.name} ({currencyConfig.symbol})
            </Text>
            <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
          </Pressable>
        </View>
      </AppCard>

      <AppCard>
        <AppInput
          label="Target Amount (Optional)"
          prefix={currencyConfig.symbol}
          value={targetAmountInput}
          onChangeText={(text) => {
            setTargetAmountInput(text);
            if (formError) setFormError(null);
          }}
          placeholder="Optional goal target"
          keyboardType={currencyConfig.minorUnits === 0 ? 'number-pad' : 'decimal-pad'}
        />

        <View style={styles.switchRow}>
          <View style={styles.switchMeta}>
            <Text style={[styles.label, { color: theme.text }]}>Set Target Date</Text>
            <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
              Optional goal milestone date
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
            onChange={(nextDate) => {
              setTargetDateInput(nextDate);
              if (formError) setFormError(null);
            }}
          />
        ) : null}

        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: theme.text }]}>
            Preferred Backing Account (Optional)
          </Text>
          <Pressable
            onPress={() => setAccountPickerOpen(true)}
            accessibilityRole="button"
            style={[
              styles.selectorButton,
              {
                backgroundColor: theme.surfaceElevated,
                borderColor: theme.border,
              },
            ]}>
            {selectedLinkedAccount ? (
              <View style={styles.selectedAccRow}>
                <CategoryIcon
                  icon={selectedLinkedAccount.icon}
                  color={selectedLinkedAccount.color}
                  size={28}
                />
                <Text
                  style={[styles.selectorText, { color: theme.text }]}
                  numberOfLines={1}>
                  {selectedLinkedAccount.name} ({ACCOUNT_TYPE_LABELS[selectedLinkedAccount.type]})
                </Text>
              </View>
            ) : (
              <Text style={[styles.selectorText, { color: theme.textSecondary }]}>
                Flexible — choose when allocating
              </Text>
            )}
            <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
          </Pressable>
          <Text style={[styles.helperCaption, { color: theme.textMuted }]}>
            Only active {currencyInput} Cash, Bank, and Digital Wallet accounts can back savings pots.
          </Text>
        </View>
      </AppCard>

      <AppCard>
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
      </AppCard>

      {formError ? (
        <Text style={[styles.errorText, { color: theme.danger }]}>{formError}</Text>
      ) : null}

      <BottomSheetModal
        visible={currencyPickerOpen}
        onClose={() => setCurrencyPickerOpen(false)}>
        <Text style={[styles.modalTitle, { color: theme.text }]}>Select Currency</Text>
        <AppInput
          value={currencySearch}
          onChangeText={setCurrencySearch}
          placeholder="Search currency code or name..."
        />
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            {filteredCurrencies.map((cur) => {
              const selected = cur.code === currencyInput;
              return (
                <Pressable
                  key={cur.code}
                  onPress={() => handleSelectCurrency(cur.code)}
                  style={[
                    styles.pickerRow,
                    {
                      backgroundColor: selected
                        ? theme.primarySoft
                        : theme.surfaceElevated,
                      borderColor: selected ? theme.primary : theme.border,
                    },
                  ]}>
                  <View style={styles.flex1}>
                    <Text style={[styles.pickerTitle, { color: theme.text }]}>
                      {cur.code} · {cur.name}
                    </Text>
                    <Text style={[styles.pickerSub, { color: theme.textSecondary }]}>
                      Symbol: {cur.symbol}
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
        visible={accountPickerOpen}
        onClose={() => setAccountPickerOpen(false)}>
        <Text style={[styles.modalTitle, { color: theme.text }]}>
          Preferred Backing Account ({currencyInput})
        </Text>
        <ScrollView style={styles.pickerScroll} showsVerticalScrollIndicator>
          <View style={styles.pickerList}>
            <Pressable
              onPress={() => {
                setLinkedAccountId(null);
                setAccountPickerOpen(false);
              }}
              style={[
                styles.pickerRow,
                {
                  backgroundColor: !linkedAccountId
                    ? theme.primarySoft
                    : theme.surfaceElevated,
                  borderColor: !linkedAccountId ? theme.primary : theme.border,
                },
              ]}>
              <View style={styles.flex1}>
                <Text style={[styles.pickerTitle, { color: theme.text }]}>
                  No specific account
                </Text>
                <Text style={[styles.pickerSub, { color: theme.textSecondary }]}>
                  Choose any eligible {currencyInput} account per allocation
                </Text>
              </View>
              {!linkedAccountId ? (
                <Ionicons name="checkmark-circle" size={18} color={theme.primary} />
              ) : null}
            </Pressable>

            {eligibleBackingAccounts.map((acc) => {
              const selected = acc.id === linkedAccountId;
              return (
                <Pressable
                  key={acc.id}
                  onPress={() => {
                    setLinkedAccountId(acc.id);
                    setAccountPickerOpen(false);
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
                  <View style={styles.flex1}>
                    <Text style={[styles.pickerTitle, { color: theme.text }]}>
                      {acc.name}
                    </Text>
                    <Text style={[styles.pickerSub, { color: theme.textSecondary }]}>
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

const styles = StyleSheet.create({
  fieldGroup: {
    gap: Spacing.one + 2,
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
  },
  selectorButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
    borderRadius: Radius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.three - 2,
    minHeight: 46,
    paddingVertical: Spacing.one + 2,
  },
  selectedAccRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    flex: 1,
  },
  selectorText: {
    fontSize: 14,
    fontWeight: '600',
    flexShrink: 1,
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
    maxHeight: 340,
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
  pickerTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  pickerSub: {
    fontSize: 12,
  },
  flex1: {
    flex: 1,
  },
});
