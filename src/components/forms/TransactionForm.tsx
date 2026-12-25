import Ionicons from '@expo/vector-icons/Ionicons';
import { useRouter } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import {
  AppButton,
  AppCard,
  AppInput,
  CategoryIcon,
  SegmentedControl,
  type SegmentOption,
} from '@/components/common';
import { getCurrencyConfig, type CurrencyConfig } from '@/constants/currencies';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { getExpenseSpendOperationForTransaction } from '@/services/calculations/financialCalculations';
import { type TransactionDraft, useAppStore } from '@/store/app-store';
import type {
  Account,
  Category,
  DateFormatPreference,
  PaymentMethodRecord,
  Tag,
  TaxType,
  TransactionTaxComponent,
  TransactionTaxInput,
  TransactionType,
} from '@/types/models';
import {
  ACCOUNT_TYPE_LABELS,
  buildAccountPreferenceKey,
  getEligiblePotsForExpense,
  isAccountEligibleForTransaction,
  resolvePreferredAccountForTransaction,
} from '@/utils/accountSelection';
import { getTodayISODate, isValidISODate } from '@/utils/date';
import { formatMinorToMajorInput, formatMoney, parseMajorToMinor } from '@/utils/money';
import {
  getPreferredTransactionDefaults,
  resolveAccountDefaultWithLegacyFallback,
  resolveInitialTransactionDefaults,
  type SmartDefaultsState,
} from '@/utils/smartDefaults';
import {
  MAX_TAX_CUSTOM_NAME_LENGTH,
  TAX_TYPE_OPTIONS,
  computeTaxBreakdown,
  parseAndValidateTaxDraftRows,
  type TaxFormDraftRow,
} from '@/utils/tax';
import { validateTransactionInput } from '@/utils/validation';

import { AccountPickerModal } from './AccountPickerModal';
import { CategoryPickerModal } from './CategoryPickerModal';
import { CurrencyPickerModal } from './CurrencyPickerModal';
import { DatePickerField } from './DatePickerField';
import { PaymentMethodPickerModal } from './PaymentMethodPickerModal';
import { PotPickerModal } from './PotPickerModal';
import { TagSelectionModal } from './TagSelectionModal';

export interface TransactionFormValues {
  type: TransactionType;
  title: string;
  amountMinor: number;
  currencyCode: string;
  accountId: string;
  savingsPotId: string | null;
  categoryId: string;
  categoryNameSnapshot: string;
  paymentMethodId: string | null;
  paymentMethod: string;
  tagIds: string[];
  taxComponents?: TransactionTaxInput[];
  transactionDate: string;
  note: string | null;
}

interface TransactionFormProps {
  transactionId?: string;
  defaultCurrencyCode: string;
  dateFormat: DateFormatPreference;
  accounts: readonly Account[];
  lastUsedAccountByTypeCurrency?: Readonly<Record<string, string>>;
  smartDefaults?: SmartDefaultsState;
  categories: readonly Category[];
  tags: readonly Tag[];
  paymentMethods: readonly PaymentMethodRecord[];
  currencies: readonly CurrencyConfig[];
  isEditing?: boolean;
  initialValues?: {
    type?: TransactionType;
    title?: string;
    amountMinor?: number;
    currencyCode?: string;
    accountId?: string | null;
    savingsPotId?: string | null;
    categoryId?: string | null;
    paymentMethodId?: string | null;
    paymentMethod?: string;
    tagIds?: string[];
    taxComponents?: TransactionTaxComponent[];
    transactionDate?: string;
    note?: string | null;
  };
  submitLabel: string;
  onCreateTag: (input: { name: string; color: string }) => Promise<Tag>;
  onSubmit: (values: TransactionFormValues) => Promise<void>;
  onCancel?: () => void;
}

export function TransactionForm({
  transactionId,
  defaultCurrencyCode,
  dateFormat,
  accounts,
  lastUsedAccountByTypeCurrency,
  smartDefaults: smartDefaultsProp,
  categories,
  tags,
  paymentMethods,
  currencies,
  isEditing = false,
  initialValues,
  submitLabel,
  onCreateTag,
  onSubmit,
  onCancel,
}: TransactionFormProps) {
  const theme = useTheme();
  const router = useRouter();
  const submittingRef = useRef(false);

  const transactionDraft = useAppStore((s) => s.transactionDraft);
  const setTransactionDraft = useAppStore((s) => s.setTransactionDraft);
  const patchTransactionDraft = useAppStore((s) => s.patchTransactionDraft);
  const setAccountDraftCurrency = useAppStore((s) => s.setAccountDraftCurrency);
  const createPaymentMethod = useAppStore((s) => s.createPaymentMethod);
  const savingsPots = useAppStore((s) => s.savingsPots);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const storeSmartDefaults = useAppStore((s) => s.smartDefaults);
  const smartDefaults = smartDefaultsProp ?? storeSmartDefaults;

  const activeDraft =
    transactionDraft &&
    ((!isEditing && transactionDraft.mode === 'create') ||
      (isEditing &&
        transactionDraft.mode === 'edit' &&
        transactionDraft.transactionId === transactionId))
      ? transactionDraft
      : null;

  const allowArchivedAccountId = isEditing ? (initialValues?.accountId ?? null) : null;
  const initialType: TransactionType =
    activeDraft?.type ?? initialValues?.type ?? 'expense';

  const initialSmartDefaults = useMemo(
    () =>
      resolveInitialTransactionDefaults({
        isEditing,
        hasActiveDraft: Boolean(activeDraft),
        type: initialType,
        explicitCurrencyCode: initialValues?.currencyCode ?? null,
        explicitCategoryId: initialValues?.categoryId ?? null,
        explicitAccountId: initialValues?.accountId ?? null,
        explicitPaymentMethodId: initialValues?.paymentMethodId,
        defaultCurrencyCode,
        smartDefaults,
        legacyLastUsedAccountMap: lastUsedAccountByTypeCurrency,
        accounts,
        categories,
        paymentMethods,
        validCurrencyCodes: currencies.map((c) => c.code),
      }),
    // Only snapshot initial defaults on mount; live draft/state changes control the form afterwards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const initialCurrencyCode =
    activeDraft?.currencyCode ??
    initialValues?.currencyCode ??
    initialSmartDefaults.currencyCode ??
    defaultCurrencyCode;

  const [step, setStep] = useState<1 | 2>(activeDraft?.step ?? 1);
  const [type, setType] = useState<TransactionType>(initialType);
  const [currencyCode, setCurrencyCode] = useState(initialCurrencyCode);
  const [accountId, setAccountId] = useState<string | null>(() => {
    if (activeDraft) {
      return activeDraft.accountId;
    }
    if (isEditing && initialValues?.accountId) {
      return initialValues.accountId;
    }
    const prefKey = buildAccountPreferenceKey(initialType, initialCurrencyCode);
    const effectivePrefMap = initialSmartDefaults.accountId
      ? {
          ...lastUsedAccountByTypeCurrency,
          [prefKey]: initialSmartDefaults.accountId,
        }
      : lastUsedAccountByTypeCurrency;
    return (
      resolvePreferredAccountForTransaction({
        accounts,
        type: initialType,
        currencyCode: initialCurrencyCode,
        currentAccountId: initialValues?.accountId ?? null,
        lastUsedAccountByTypeCurrency: effectivePrefMap,
        allowArchivedAccountId,
        preferLastUsedFirst: true,
      })?.id ?? null
    );
  });
  const [amountText, setAmountText] = useState(
    activeDraft?.amountText ??
      (initialValues?.amountMinor
        ? formatMinorToMajorInput(initialValues.amountMinor, initialCurrencyCode, currencies)
        : ''),
  );
  const [title, setTitle] = useState(activeDraft?.title ?? initialValues?.title ?? '');
  const [categoryId, setCategoryId] = useState<string | null>(
    activeDraft?.categoryId ??
      initialValues?.categoryId ??
      initialSmartDefaults.categoryId ??
      null,
  );
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>(
    activeDraft?.tagIds ?? initialValues?.tagIds ?? [],
  );

  const defaultPm =
    paymentMethods.find((pm) => !pm.isArchived && pm.name.toLowerCase() === 'upi') ??
    paymentMethods.find((pm) => !pm.isArchived);
  const smartDefaultPm =
    !isEditing && !activeDraft && initialSmartDefaults.paymentMethodId
      ? paymentMethods.find(
          (pm) => !pm.isArchived && pm.id === initialSmartDefaults.paymentMethodId,
        )
      : undefined;

  const [paymentMethodId, setPaymentMethodId] = useState<string | null>(
    activeDraft
      ? activeDraft.paymentMethodId
      : initialValues?.paymentMethodId !== undefined
        ? initialValues.paymentMethodId
        : (smartDefaultPm?.id ?? defaultPm?.id ?? null),
  );
  const [paymentMethodName, setPaymentMethodName] = useState<string>(
    activeDraft?.paymentMethod ??
      initialValues?.paymentMethod ??
      smartDefaultPm?.name ??
      defaultPm?.name ??
      'Cash',
  );
  const [transactionDate, setTransactionDate] = useState(
    activeDraft?.transactionDate ??
      (initialValues?.transactionDate && isValidISODate(initialValues.transactionDate)
        ? initialValues.transactionDate
        : getTodayISODate()),
  );
  const [savingsPotId, setSavingsPotId] = useState<string | null>(
    activeDraft ? activeDraft.savingsPotId : (initialValues?.savingsPotId ?? null),
  );
  const [note, setNote] = useState(activeDraft?.note ?? initialValues?.note ?? '');

  const taxRowKeySeqRef = useRef(0);
  const nextTaxRowKey = () => {
    taxRowKeySeqRef.current += 1;
    return `tax-row-${taxRowKeySeqRef.current}`;
  };

  const [taxRows, setTaxRows] = useState<TaxFormDraftRow[]>(() => {
    if (activeDraft?.taxComponents) {
      return activeDraft.taxComponents;
    }
    return (initialValues?.taxComponents ?? []).map((component, idx) => ({
      localKey: `tax-init-${component.id || idx}`,
      id: component.id,
      taxType: component.taxType,
      customName: component.customName ?? '',
      amountText: formatMinorToMajorInput(
        component.amountMinor,
        initialCurrencyCode,
        currencies,
      ),
    }));
  });
  const [taxDetailsExpanded, setTaxDetailsExpanded] = useState<boolean>(() => {
    if (activeDraft?.taxComponents && activeDraft.taxComponents.length > 0) {
      return true;
    }
    return (initialValues?.taxComponents?.length ?? 0) > 0;
  });

  const hasInitialOptionalDetails = Boolean(
    activeDraft
      ? activeDraft.tagIds.length > 0 ||
          Boolean(activeDraft.savingsPotId) ||
          activeDraft.note.trim().length > 0
      : (initialValues?.tagIds?.length ?? 0) > 0 ||
          Boolean(initialValues?.savingsPotId) ||
          Boolean(initialValues?.note?.trim()),
  );
  const [moreDetailsExpanded, setMoreDetailsExpanded] = useState<boolean>(
    hasInitialOptionalDetails,
  );

  const [stepError, setStepError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [accountModalVisible, setAccountModalVisible] = useState(false);
  const [potModalVisible, setPotModalVisible] = useState(false);
  const [categoryModalVisible, setCategoryModalVisible] = useState(false);
  const [currencyModalVisible, setCurrencyModalVisible] = useState(false);
  const [paymentMethodModalVisible, setPaymentMethodModalVisible] = useState(false);
  const [tagModalVisible, setTagModalVisible] = useState(false);

  // Reflect draft mutations from dedicated full-screen pickers (/currency & /payment-methods/select)
  const effectiveCurrencyCode =
    !isEditing && activeDraft?.currencyCode ? activeDraft.currencyCode : currencyCode;
  const requestedAccountId = activeDraft ? activeDraft.accountId : accountId;
  const requestedSavingsPotId = activeDraft ? activeDraft.savingsPotId : savingsPotId;
  const effectivePaymentMethodId = activeDraft
    ? activeDraft.paymentMethodId
    : paymentMethodId;
  const effectivePaymentMethodName = activeDraft
    ? activeDraft.paymentMethod
    : paymentMethodName;

  const currency = useMemo(
    () => getCurrencyConfig(effectiveCurrencyCode, currencies),
    [effectiveCurrencyCode, currencies],
  );

  const typeOptions = useMemo<readonly SegmentOption<TransactionType>[]>(
    () => [
      {
        label: 'Expense',
        value: 'expense',
        activeColor: theme.expense,
        activeTextColor: '#FFFFFF',
      },
      {
        label: 'Income',
        value: 'income',
        activeColor: theme.income,
        activeTextColor: '#FFFFFF',
      },
    ],
    [theme.expense, theme.income],
  );

  const visibleCategories = useMemo(
    () =>
      categories.filter(
        (cat) =>
          cat.type === type &&
          (!cat.isArchived ||
            cat.id === categoryId ||
            cat.id === initialValues?.categoryId),
      ),
    [categories, type, categoryId, initialValues?.categoryId],
  );

  const effectiveCategory = useMemo(
    () =>
      visibleCategories.find((c) => c.id === categoryId) ??
      visibleCategories[0] ??
      null,
    [visibleCategories, categoryId],
  );

  const displayTags = useMemo(
    () => tags.filter((t) => !t.isArchived || selectedTagIds.includes(t.id)),
    [tags, selectedTagIds],
  );

  const selectedTags = useMemo(
    () => displayTags.filter((t) => selectedTagIds.includes(t.id)),
    [displayTags, selectedTagIds],
  );

  const selectedPmRecord = useMemo(
    () =>
      paymentMethods.find((pm) => pm.id === effectivePaymentMethodId) ??
      paymentMethods.find(
        (pm) => pm.name.toLowerCase() === effectivePaymentMethodName.toLowerCase(),
      ) ??
      null,
    [paymentMethods, effectivePaymentMethodId, effectivePaymentMethodName],
  );

  const effectiveAccountPreferenceMap = useMemo(() => {
    if (isEditing) {
      return lastUsedAccountByTypeCurrency;
    }
    const smartAccountId = resolveAccountDefaultWithLegacyFallback({
      smartDefaults,
      legacyLastUsedAccountMap: lastUsedAccountByTypeCurrency,
      type,
      currencyCode: effectiveCurrencyCode,
      accounts,
    });
    if (!smartAccountId) {
      return lastUsedAccountByTypeCurrency;
    }
    return {
      ...lastUsedAccountByTypeCurrency,
      [buildAccountPreferenceKey(type, effectiveCurrencyCode)]: smartAccountId,
    };
  }, [isEditing, smartDefaults, lastUsedAccountByTypeCurrency, type, effectiveCurrencyCode, accounts]);

  const effectiveAccount = useMemo(
    () =>
      resolvePreferredAccountForTransaction({
        accounts,
        type,
        currencyCode: effectiveCurrencyCode,
        currentAccountId: requestedAccountId,
        lastUsedAccountByTypeCurrency: effectiveAccountPreferenceMap,
        allowArchivedAccountId,
      }),
    [
      accounts,
      type,
      effectiveCurrencyCode,
      requestedAccountId,
      effectiveAccountPreferenceMap,
      allowArchivedAccountId,
    ],
  );

  const activeEditPotOp = useMemo(
    () =>
      isEditing && transactionId
        ? getExpenseSpendOperationForTransaction(transactionId, savingsPotOperations)
        : null,
    [isEditing, transactionId, savingsPotOperations],
  );

  const allowArchivedPotId =
    isEditing &&
    initialValues?.savingsPotId &&
    effectiveAccount?.id === initialValues?.accountId
      ? initialValues.savingsPotId
      : null;

  const eligiblePots = useMemo(
    () =>
      getEligiblePotsForExpense({
        pots: savingsPots,
        potOperations: savingsPotOperations,
        account: effectiveAccount,
        currencyCode: currency.code,
        type,
        allowArchivedPotId,
        excludeOperationId: activeEditPotOp?.id ?? null,
      }),
    [
      savingsPots,
      savingsPotOperations,
      effectiveAccount,
      currency.code,
      type,
      allowArchivedPotId,
      activeEditPotOp?.id,
    ],
  );

  const selectedPotItem = useMemo(
    () =>
      requestedSavingsPotId
        ? (eligiblePots.find((item) => item.pot.id === requestedSavingsPotId) ?? null)
        : null,
    [requestedSavingsPotId, eligiblePots],
  );

  const requestedPotRecord = useMemo(
    () =>
      requestedSavingsPotId
        ? (savingsPots.find((p) => p.id === requestedSavingsPotId) ?? null)
        : null,
    [requestedSavingsPotId, savingsPots],
  );

  const canPayFromPot =
    type === 'expense' &&
    Boolean(effectiveAccount) &&
    effectiveAccount?.type !== 'credit_card';

  const invalidPotReason = useMemo(() => {
    if (type !== 'expense' || !requestedSavingsPotId) {
      return null;
    }
    const potName = requestedPotRecord?.name ?? 'Selected pot';
    if (!effectiveAccount) {
      return `"${potName}" requires a valid non-card account. Choose an account or remove the pot selection.`;
    }
    if (effectiveAccount.type === 'credit_card') {
      return `"${potName}" cannot be used with a credit card account. Choose a non-card account or remove the pot selection.`;
    }
    if (!requestedPotRecord) {
      return 'Selected savings pot is no longer available. Choose another pot or remove the pot selection.';
    }
    if (requestedPotRecord.currencyCode.trim().toUpperCase() !== currency.code.trim().toUpperCase()) {
      return `"${potName}" is in ${requestedPotRecord.currencyCode} and does not match ${currency.code}. Choose another pot or remove the pot selection.`;
    }
    if (requestedPotRecord.isArchived && allowArchivedPotId !== requestedPotRecord.id) {
      return `"${potName}" is archived and cannot fund an expense on ${effectiveAccount.name}. Choose another pot or remove the pot selection.`;
    }
    if (!selectedPotItem) {
      return `"${potName}" has no reserved balance on ${effectiveAccount.name}. Choose another pot or remove the pot selection.`;
    }
    return null;
  }, [
    type,
    requestedSavingsPotId,
    requestedPotRecord,
    effectiveAccount,
    currency.code,
    allowArchivedPotId,
    selectedPotItem,
  ]);

  const effectiveSavingsPotId = canPayFromPot ? (selectedPotItem?.pot.id ?? null) : null;

  const parsedStepTwoMinor = useMemo(
    () => parseMajorToMinor(amountText, effectiveCurrencyCode, currencies),
    [amountText, effectiveCurrencyCode, currencies],
  );

  const hasPotBalanceError = Boolean(
    type === 'expense' &&
      selectedPotItem &&
      effectiveAccount &&
      parsedStepTwoMinor !== null &&
      parsedStepTwoMinor > selectedPotItem.availableOnAccountMinor,
  );
  const isMoreDetailsOpen =
    moreDetailsExpanded || Boolean(invalidPotReason) || hasPotBalanceError;

  const moreDetailsSummary = useMemo(() => {
    const parts: string[] = [];
    if (selectedTags.length > 0) {
      parts.push(`${selectedTags.length} tag${selectedTags.length === 1 ? '' : 's'}`);
    }
    if (type === 'expense' && (selectedPotItem || requestedPotRecord)) {
      parts.push(selectedPotItem?.pot.name ?? requestedPotRecord?.name ?? 'Savings pot');
    }
    if (note.trim().length > 0) {
      parts.push('Note');
    }
    if (parts.length > 0) {
      return parts.join(' · ');
    }
    return type === 'expense' ? 'Tags, savings pot, note' : 'Tags, note';
  }, [selectedTags.length, type, selectedPotItem, requestedPotRecord, note]);

  const parsedTaxSummary = useMemo(() => {
    const validParsed: { amountMinor: number }[] = [];
    for (const row of taxRows) {
      const minor = parseMajorToMinor(row.amountText, effectiveCurrencyCode, currencies);
      if (minor !== null && minor >= 0) {
        validParsed.push({ amountMinor: minor });
      }
    }
    return computeTaxBreakdown(parsedStepTwoMinor ?? 0, validParsed);
  }, [taxRows, effectiveCurrencyCode, currencies, parsedStepTwoMinor]);

  const buildDraftSnapshot = (
    overrides?: Partial<TransactionDraft>,
  ): TransactionDraft => ({
    mode: isEditing ? 'edit' : 'create',
    transactionId,
    step,
    type,
    amountText,
    currencyCode: effectiveCurrencyCode,
    accountId: effectiveAccount?.id ?? requestedAccountId ?? null,
    savingsPotId: type === 'expense' ? requestedSavingsPotId : null,
    title,
    categoryId: effectiveCategory?.id ?? categoryId,
    tagIds: selectedTagIds,
    transactionDate,
    paymentMethodId: effectivePaymentMethodId,
    paymentMethod: effectivePaymentMethodName,
    taxComponents: taxRows,
    note,
    ...overrides,
  });

  const updateTaxRows = (nextRows: TaxFormDraftRow[]) => {
    setTaxRows(nextRows);
    syncDraftPatch({ taxComponents: nextRows });
    if (stepError) setStepError(null);
  };

  const handleAddTaxRow = () => {
    const usedTypes = new Set(taxRows.map((r) => r.taxType));
    const defaultType: TaxType = !usedTypes.has('cgst')
      ? 'cgst'
      : !usedTypes.has('sgst')
        ? 'sgst'
        : !usedTypes.has('igst')
          ? 'igst'
          : 'other';
    const nextRow: TaxFormDraftRow = {
      localKey: nextTaxRowKey(),
      taxType: defaultType,
      customName: '',
      amountText: '',
    };
    setTaxDetailsExpanded(true);
    updateTaxRows([...taxRows, nextRow]);
  };

  const syncDraftPatch = (patch: Partial<TransactionDraft>) => {
    if (activeDraft) {
      patchTransactionDraft(patch);
    }
  };

  const openCurrencyPage = () => {
    if (isEditing) return;
    setStepError(null);
    setCurrencyModalVisible(true);
  };

  const openPaymentMethodPage = () => {
    setStepError(null);
    setPaymentMethodModalVisible(true);
  };

  const openCategoriesPage = () => {
    setTransactionDraft(buildDraftSnapshot());
    router.push(`/categories?type=${type}`);
  };

  const openAccountsPage = () => {
    setAccountDraftCurrency(effectiveCurrencyCode);
    setTransactionDraft(buildDraftSnapshot());
    router.push('/accounts');
  };

  const handleTypeChange = (nextType: TransactionType) => {
    setType(nextType);
    const eligibility = {
      accounts,
      categories,
      paymentMethods,
      validCurrencyCodes: currencies.map((c) => c.code),
    };
    const nextSmartDefaults = isEditing
      ? null
      : getPreferredTransactionDefaults(smartDefaults, {
          type: nextType,
          currencyCode: effectiveCurrencyCode,
          eligibility,
        });

    const firstForType = categories.find(
      (c) => c.type === nextType && !c.isArchived,
    );
    const nextCatId = nextSmartDefaults?.categoryId ?? firstForType?.id ?? null;
    setCategoryId(nextCatId);

    const nextSmartAccountId = isEditing
      ? null
      : resolveAccountDefaultWithLegacyFallback({
          smartDefaults,
          legacyLastUsedAccountMap: lastUsedAccountByTypeCurrency,
          type: nextType,
          currencyCode: effectiveCurrencyCode,
          accounts,
        });
    const nextPrefMap = nextSmartAccountId
      ? {
          ...lastUsedAccountByTypeCurrency,
          [buildAccountPreferenceKey(nextType, effectiveCurrencyCode)]: nextSmartAccountId,
        }
      : lastUsedAccountByTypeCurrency;

    const nextPreferredAccount = resolvePreferredAccountForTransaction({
      accounts,
      type: nextType,
      currencyCode: effectiveCurrencyCode,
      currentAccountId: effectiveAccount?.id ?? requestedAccountId ?? null,
      lastUsedAccountByTypeCurrency: nextPrefMap,
      allowArchivedAccountId,
      preferLastUsedFirst: true,
    });
    const nextAccountId = nextPreferredAccount?.id ?? null;
    setAccountId(nextAccountId);

    const nextSmartPm =
      !isEditing && nextSmartDefaults?.paymentMethodId
        ? paymentMethods.find(
            (pm) => !pm.isArchived && pm.id === nextSmartDefaults.paymentMethodId,
          )
        : undefined;
    if (nextSmartPm) {
      setPaymentMethodId(nextSmartPm.id);
      setPaymentMethodName(nextSmartPm.name);
    }

    const nextPotId = nextType === 'expense' ? requestedSavingsPotId : null;
    setSavingsPotId(nextPotId);
    setStepError(null);
    syncDraftPatch({
      type: nextType,
      categoryId: nextCatId,
      accountId: nextAccountId,
      savingsPotId: nextPotId,
      ...(nextSmartPm
        ? {
            paymentMethodId: nextSmartPm.id,
            paymentMethod: nextSmartPm.name,
          }
        : {}),
    });
  };

  const handleToggleTag = (tagId: string) => {
    const next = selectedTagIds.includes(tagId)
      ? selectedTagIds.filter((id) => id !== tagId)
      : [...selectedTagIds, tagId];
    setSelectedTagIds(next);
    syncDraftPatch({ tagIds: next });
  };

  const handleAutoSelectTag = (tagId: string) => {
    const next = selectedTagIds.includes(tagId)
      ? selectedTagIds
      : [...selectedTagIds, tagId];
    setSelectedTagIds(next);
    syncDraftPatch({ tagIds: next });
  };

  const handleNext = () => {
    setStepError(null);
    const parsedMinor = parseMajorToMinor(
      amountText,
      effectiveCurrencyCode,
      currencies,
    );
    if (parsedMinor === null || parsedMinor <= 0) {
      setStepError(`Enter a valid positive amount in ${currency.code}.`);
      return;
    }
    setStep(2);
    syncDraftPatch({ step: 2 });
  };

  const handleSubmit = async () => {
    if (submittingRef.current) return;
    setStepError(null);

    const validation = validateTransactionInput({
      type,
      title,
      rawAmount: amountText,
      currencyCode: effectiveCurrencyCode,
      accountId: effectiveAccount?.id ?? null,
      requireAccount: true,
      categoryId: effectiveCategory?.id ?? null,
      transactionDate,
      paymentMethod: effectivePaymentMethodName,
      catalog: currencies,
    });

    if (!validation.valid || !validation.value) {
      setStepError(validation.error ?? 'Please check all required fields.');
      return;
    }

    if (
      !effectiveAccount ||
      !isAccountEligibleForTransaction(effectiveAccount, {
        type,
        currencyCode: currency.code,
        allowArchivedAccountId,
      })
    ) {
      setStepError(`Please select an eligible ${currency.code} account.`);
      return;
    }

    if (!effectiveCategory) {
      setStepError('Please select a category.');
      return;
    }

    if (invalidPotReason) {
      setMoreDetailsExpanded(true);
      setStepError(invalidPotReason);
      return;
    }

    if (canPayFromPot && selectedPotItem) {
      if (selectedPotItem.pot.isArchived) {
        const isSameHistoricalArchivedSpend =
          isEditing &&
          initialValues?.savingsPotId === selectedPotItem.pot.id &&
          effectiveAccount.id === initialValues?.accountId &&
          validation.value.amountMinor <= (initialValues?.amountMinor ?? 0);
        if (!isSameHistoricalArchivedSpend) {
          setMoreDetailsExpanded(true);
          setStepError('Archived savings pots cannot fund new or increased expenses.');
          return;
        }
      }
      if (validation.value.amountMinor > selectedPotItem.availableOnAccountMinor) {
        const availableFormatted = formatMoney(
          selectedPotItem.availableOnAccountMinor,
          currency.code,
          { catalog: currencies },
        );
        setMoreDetailsExpanded(true);
        setStepError(
          `Insufficient reserved balance in "${selectedPotItem.pot.name}" on ${effectiveAccount.name} (${availableFormatted} available).`,
        );
        return;
      }
    }

    const taxValidation = parseAndValidateTaxDraftRows({
      transactionType: type,
      totalMinor: validation.value.amountMinor,
      currencyCode: currency.code,
      rows: taxRows,
      catalog: currencies,
    });
    if (!taxValidation.valid) {
      setTaxDetailsExpanded(true);
      setStepError(taxValidation.error?.message ?? 'Please check the tax details.');
      return;
    }

    const submittedTaxes: TransactionTaxInput[] | undefined =
      isEditing || taxValidation.components.length > 0
        ? taxValidation.components.map((c, idx) => ({
            id: c.id,
            taxType: c.taxType,
            customName: c.taxType === 'other' ? c.customName : null,
            amountMinor: c.amountMinor,
            sortOrder: idx,
          }))
        : undefined;

    submittingRef.current = true;
    setSubmitting(true);
    try {
      await onSubmit({
        type,
        title: validation.value.title,
        amountMinor: validation.value.amountMinor,
        currencyCode: currency.code,
        accountId: effectiveAccount.id,
        savingsPotId: effectiveSavingsPotId,
        categoryId: effectiveCategory.id,
        categoryNameSnapshot: effectiveCategory.name,
        paymentMethodId: effectivePaymentMethodId,
        paymentMethod: effectivePaymentMethodName,
        tagIds: selectedTagIds,
        ...(submittedTaxes !== undefined ? { taxComponents: submittedTaxes } : {}),
        transactionDate,
        note: note.trim() || null,
      });
    } catch (error) {
      setStepError(
        error instanceof Error ? error.message : 'Could not save transaction.',
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const activeAccent = type === 'income' ? theme.income : theme.expense;

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 12 : 0}>
      {step === 1 ? (
        <View style={styles.stepOneContainer}>
          <View style={styles.stepOneTopBar}>
            <SegmentedControl
              options={typeOptions}
              value={type}
              onChange={handleTypeChange}
            />
          </View>

          <ScrollView
            style={styles.flex}
            contentContainerStyle={styles.stepOneScroll}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}>
            <View style={styles.amountCenter}>
              <Pressable
                onPress={openCurrencyPage}
                disabled={isEditing}
                accessibilityRole="button"
                accessibilityLabel="Select currency"
                style={[
                  styles.currencyBadge,
                  {
                    backgroundColor: theme.surface,
                    borderColor: theme.border,
                  },
                ]}>
                <Text style={[styles.currencyBadgeText, { color: theme.text }]}>
                  {currency.code} ({currency.symbol})
                </Text>
                {!isEditing ? (
                  <Ionicons name="chevron-down" size={14} color={theme.textSecondary} />
                ) : (
                  <Ionicons name="lock-closed" size={13} color={theme.textMuted} />
                )}
              </Pressable>

              <View style={styles.amountInputRow}>
                <Text style={[styles.currencySymbolBig, { color: activeAccent }]}>
                  {currency.symbol}
                </Text>
                <TextInput
                  value={amountText}
                  onChangeText={(text) => {
                    setAmountText(text);
                    syncDraftPatch({ amountText: text });
                    if (stepError) setStepError(null);
                  }}
                  placeholder={currency.minorUnits === 0 ? '0' : '0.00'}
                  placeholderTextColor={theme.textMuted}
                  keyboardType={
                    currency.minorUnits === 0 ? 'number-pad' : 'decimal-pad'
                  }
                  returnKeyType="next"
                  onSubmitEditing={handleNext}
                  autoFocus
                  style={[styles.amountInputBig, { color: theme.text }]}
                  maxLength={14}
                />
              </View>

              <Text style={[styles.amountHint, { color: theme.textMuted }]}>
                {isEditing
                  ? 'Currency is locked to protect historical record accuracy.'
                  : `Enter ${type} amount in ${currency.name}`}
              </Text>

              {stepError ? (
                <Text style={[styles.errorText, { color: theme.danger }]}>
                  {stepError}
                </Text>
              ) : null}
            </View>
          </ScrollView>

          <View
            style={[
              styles.footerBar,
              { backgroundColor: theme.background, borderTopColor: theme.border },
            ]}>
            {onCancel ? (
              <View style={styles.footerSmallBtn}>
                <AppButton label="Cancel" variant="outline" onPress={onCancel} fullWidth />
              </View>
            ) : null}
            <View style={styles.footerPrimaryBtn}>
              <AppButton
                label="Next"
                onPress={handleNext}
                style={{ backgroundColor: activeAccent, borderColor: activeAccent }}
                fullWidth
              />
            </View>
          </View>
        </View>
      ) : (
        <View style={styles.stepTwoContainer}>
          <ScrollView
            style={styles.flex}
            contentContainerStyle={styles.stepTwoScroll}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}>
            {/* Summary banner for Step 1 */}
            <Pressable
              onPress={() => {
                setStep(1);
                syncDraftPatch({ step: 1 });
              }}
              style={[
                styles.amountSummaryBanner,
                { backgroundColor: theme.surface, borderColor: theme.border },
              ]}>
              <View>
                <Text style={[styles.summaryLabel, { color: theme.textSecondary }]}>
                  {type === 'income' ? 'Income Amount' : 'Expense Amount'}
                </Text>
                <Text style={[styles.summaryValue, { color: activeAccent }]}>
                  {currency.symbol} {amountText} {currency.code}
                </Text>
              </View>
              <View
                style={[
                  styles.editAmountPill,
                  { backgroundColor: theme.surfaceElevated },
                ]}>
                <Text style={[styles.editAmountText, { color: theme.primary }]}>
                  Edit
                </Text>
              </View>
            </Pressable>

            <AppCard>
              <AppInput
                label="Title"
                value={title}
                onChangeText={(text) => {
                  setTitle(text);
                  syncDraftPatch({ title: text });
                  if (stepError) setStepError(null);
                }}
                placeholder="Transaction name"
                autoFocus={!isEditing && !activeDraft && !title.trim()}
                returnKeyType="done"
                maxLength={100}
              />

              <DatePickerField
                label="Date"
                value={transactionDate}
                dateFormat={dateFormat}
                onChange={(nextDate) => {
                  setTransactionDate(nextDate);
                  syncDraftPatch({ transactionDate: nextDate });
                }}
              />

              {/* Category selector */}
              <View style={styles.selectorField}>
                <Text style={[styles.fieldLabel, { color: theme.text }]}>Category</Text>
                <Pressable
                  onPress={() => setCategoryModalVisible(true)}
                  accessibilityRole="button"
                  style={[
                    styles.selectorButton,
                    { backgroundColor: theme.surface, borderColor: theme.border },
                  ]}>
                  {effectiveCategory ? (
                    <View style={styles.selectorLeft}>
                      <CategoryIcon
                        icon={effectiveCategory.icon}
                        color={effectiveCategory.color}
                        imageUri={effectiveCategory.imageUri}
                        size={30}
                      />
                      <Text style={[styles.selectorValue, { color: theme.text }]}>
                        {effectiveCategory.name}
                      </Text>
                    </View>
                  ) : (
                    <Text style={[styles.selectorPlaceholder, { color: theme.textMuted }]}>
                      Select category
                    </Text>
                  )}
                  <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
                </Pressable>
              </View>

              {/* Currency selector */}
              <View style={styles.selectorField}>
                <Text style={[styles.fieldLabel, { color: theme.text }]}>Currency</Text>
                <Pressable
                  onPress={openCurrencyPage}
                  disabled={isEditing}
                  accessibilityRole="button"
                  style={[
                    styles.selectorButton,
                    { backgroundColor: theme.surface, borderColor: theme.border },
                  ]}>
                  <View style={styles.selectorLeft}>
                    <Text style={[styles.selectorValue, { color: theme.text }]}>
                      {currency.code} · {currency.name} ({currency.symbol})
                    </Text>
                  </View>
                  {isEditing ? (
                    <Ionicons name="lock-closed" size={16} color={theme.textMuted} />
                  ) : (
                    <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
                  )}
                </Pressable>
              </View>

              {/* Account selector */}
              <View style={styles.selectorField}>
                <Text style={[styles.fieldLabel, { color: theme.text }]}>Account</Text>
                <Pressable
                  onPress={() => setAccountModalVisible(true)}
                  accessibilityRole="button"
                  accessibilityLabel="Select Account"
                  style={[
                    styles.selectorButton,
                    {
                      backgroundColor: theme.surface,
                      borderColor: !effectiveAccount ? theme.danger : theme.border,
                    },
                  ]}>
                  {effectiveAccount ? (
                    <View style={styles.selectorLeft}>
                      <CategoryIcon
                        icon={effectiveAccount.icon}
                        color={effectiveAccount.color}
                        size={28}
                      />
                      <View style={styles.accountTextWrap}>
                        <Text
                          style={[styles.selectorValue, { color: theme.text }]}
                          numberOfLines={1}>
                          {effectiveAccount.name}
                        </Text>
                        <Text style={[styles.accountTypeSub, { color: theme.textMuted }]}>
                          {ACCOUNT_TYPE_LABELS[effectiveAccount.type]}
                          {effectiveAccount.isArchived ? ' · Archived' : ''}
                        </Text>
                      </View>
                    </View>
                  ) : (
                    <Text style={[styles.selectorPlaceholder, { color: theme.danger }]}>
                      Select eligible {currency.code} account
                    </Text>
                  )}
                  <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
                </Pressable>
                {!effectiveAccount ? (
                  <Pressable onPress={openAccountsPage} hitSlop={4}>
                    <Text style={[styles.accountHelperLink, { color: theme.primary }]}>
                      No eligible {currency.code} account found. Tap to create one.
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {/* Payment method selector */}
              <View style={styles.selectorField}>
                <Text style={[styles.fieldLabel, { color: theme.text }]}>
                  Payment Method
                </Text>
                <Pressable
                  onPress={openPaymentMethodPage}
                  accessibilityRole="button"
                  style={[
                    styles.selectorButton,
                    { backgroundColor: theme.surface, borderColor: theme.border },
                  ]}>
                  <View style={styles.selectorLeft}>
                    <CategoryIcon
                      icon={selectedPmRecord?.icon ?? 'wallet'}
                      color={theme.primary}
                      imageUri={selectedPmRecord?.imageUri}
                      size={28}
                    />
                    <Text style={[styles.selectorValue, { color: theme.text }]}>
                      {effectivePaymentMethodName}
                    </Text>
                  </View>
                  <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
                </Pressable>
              </View>

              {/* Optional multi-component tax details (collapsed by default) */}
              <View style={[styles.taxSectionDivider, { backgroundColor: theme.border }]} />
              <Pressable
                onPress={() => {
                  const nextExpanded = !taxDetailsExpanded;
                  setTaxDetailsExpanded(nextExpanded);
                  if (nextExpanded && taxRows.length === 0) {
                    updateTaxRows([
                      {
                        localKey: nextTaxRowKey(),
                        taxType: 'cgst',
                        customName: '',
                        amountText: '',
                      },
                    ]);
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel="Add tax details"
                accessibilityState={{ expanded: taxDetailsExpanded }}
                style={styles.taxToggleRow}>
                <View style={styles.moreDetailsTextWrap}>
                  <Text style={[styles.taxToggleTitle, { color: theme.primary }]}>
                    {taxDetailsExpanded && taxRows.length > 0
                      ? 'Tax details'
                      : '+ Add tax details'}
                  </Text>
                  <Text style={[styles.moreDetailsSubtitle, { color: theme.textMuted }]}>
                    {taxRows.length > 0 && parsedTaxSummary.totalTaxMinor > 0
                      ? `${taxRows.length} component${taxRows.length === 1 ? '' : 's'} · ${formatMoney(parsedTaxSummary.totalTaxMinor, currency.code, { catalog: currencies })} included`
                      : 'Optional · Only if tax applies'}
                  </Text>
                </View>
                <Ionicons
                  name={taxDetailsExpanded ? 'chevron-up' : 'chevron-down'}
                  size={18}
                  color={theme.textMuted}
                />
              </Pressable>

              {taxDetailsExpanded ? (
                <View style={styles.taxEditorWrap}>
                  {taxRows.map((row, idx) => (
                    <View
                      key={row.localKey}
                      style={[
                        styles.taxRowCard,
                        { backgroundColor: theme.background, borderColor: theme.border },
                      ]}>
                      <View style={styles.taxTypeChipsRow}>
                        {TAX_TYPE_OPTIONS.map((option) => {
                          const selected = row.taxType === option.value;
                          return (
                            <Pressable
                              key={option.value}
                              onPress={() => {
                                const next = taxRows.map((item, i) =>
                                  i === idx
                                    ? {
                                        ...item,
                                        taxType: option.value,
                                        customName:
                                          option.value === 'other' ? item.customName : '',
                                      }
                                    : item,
                                );
                                updateTaxRows(next);
                              }}
                              accessibilityRole="button"
                              accessibilityState={{ selected }}
                              style={[
                                styles.taxTypeChip,
                                {
                                  backgroundColor: selected
                                    ? theme.primarySoft
                                    : theme.surface,
                                  borderColor: selected ? theme.primary : theme.border,
                                },
                              ]}>
                              <Text
                                style={[
                                  styles.taxTypeChipText,
                                  { color: selected ? theme.primary : theme.textSecondary },
                                ]}>
                                {option.label}
                              </Text>
                            </Pressable>
                          );
                        })}
                        <Pressable
                          onPress={() => {
                            const next = taxRows.filter((_, i) => i !== idx);
                            updateTaxRows(next);
                            if (next.length === 0) {
                              setTaxDetailsExpanded(false);
                            }
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={`Remove tax row ${idx + 1}`}
                          hitSlop={6}
                          style={styles.taxRemoveBtn}>
                          <Ionicons name="trash-outline" size={16} color={theme.danger} />
                        </Pressable>
                      </View>

                      {row.taxType === 'other' ? (
                        <AppInput
                          label="Custom tax name"
                          value={row.customName}
                          onChangeText={(text) => {
                            const next = taxRows.map((item, i) =>
                              i === idx ? { ...item, customName: text } : item,
                            );
                            updateTaxRows(next);
                          }}
                          placeholder="e.g. Service Tax, VAT, Cess"
                          maxLength={MAX_TAX_CUSTOM_NAME_LENGTH}
                        />
                      ) : null}

                      <AppInput
                        label={`Amount (${currency.code})`}
                        value={row.amountText}
                        onChangeText={(text) => {
                          const next = taxRows.map((item, i) =>
                            i === idx ? { ...item, amountText: text } : item,
                          );
                          updateTaxRows(next);
                        }}
                        placeholder={currency.minorUnits === 0 ? '0' : '0.00'}
                        keyboardType={
                          currency.minorUnits === 0 ? 'number-pad' : 'decimal-pad'
                        }
                        maxLength={14}
                      />
                    </View>
                  ))}

                  <Pressable
                    onPress={handleAddTaxRow}
                    accessibilityRole="button"
                    style={[
                      styles.addTaxRowBtn,
                      { borderColor: theme.border, backgroundColor: theme.surface },
                    ]}>
                    <Ionicons name="add" size={16} color={theme.primary} />
                    <Text style={[styles.addTaxRowBtnText, { color: theme.primary }]}>
                      Add tax component
                    </Text>
                  </Pressable>

                  {parsedStepTwoMinor !== null && parsedStepTwoMinor > 0 ? (
                    <View
                      style={[
                        styles.taxSummaryBox,
                        {
                          backgroundColor: parsedTaxSummary.exceedsTotal
                            ? theme.dangerSoft
                            : theme.surfaceElevated,
                          borderColor: parsedTaxSummary.exceedsTotal
                            ? theme.danger
                            : theme.border,
                        },
                      ]}>
                      <Text
                        style={[
                          styles.taxSummaryText,
                          {
                            color: parsedTaxSummary.exceedsTotal
                              ? theme.danger
                              : theme.textSecondary,
                          },
                        ]}>
                        Base{' '}
                        {formatMoney(parsedTaxSummary.baseAmountMinor, currency.code, {
                          catalog: currencies,
                        })}{' '}
                        · Tax{' '}
                        {formatMoney(parsedTaxSummary.totalTaxMinor, currency.code, {
                          catalog: currencies,
                        })}{' '}
                        · Total{' '}
                        {formatMoney(parsedStepTwoMinor, currency.code, {
                          catalog: currencies,
                        })}
                      </Text>
                      <Text style={[styles.taxSummaryNote, { color: theme.textMuted }]}>
                        Tax is included in the total and is never added again.
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </AppCard>

            {/* Expandable optional details section */}
            <AppCard>
              <Pressable
                onPress={() => setMoreDetailsExpanded((prev) => !prev)}
                accessibilityRole="button"
                accessibilityLabel="More details"
                accessibilityState={{ expanded: isMoreDetailsOpen }}
                style={styles.moreDetailsToggle}>
                <View style={styles.moreDetailsTextWrap}>
                  <Text style={[styles.moreDetailsTitle, { color: theme.text }]}>
                    More details
                  </Text>
                  <Text
                    style={[styles.moreDetailsSubtitle, { color: theme.textMuted }]}
                    numberOfLines={1}>
                    {moreDetailsSummary}
                  </Text>
                </View>
                <Ionicons
                  name={isMoreDetailsOpen ? 'chevron-up' : 'chevron-down'}
                  size={18}
                  color={theme.textMuted}
                />
              </Pressable>

              {isMoreDetailsOpen ? (
                <View style={styles.moreDetailsContent}>
                  <View
                    style={[
                      styles.moreDetailsDivider,
                      { backgroundColor: theme.border },
                    ]}
                  />

                  {/* Compact Tags selector opening TagSelectionModal */}
                  <View style={styles.selectorField}>
                    <Text style={[styles.fieldLabel, { color: theme.text }]}>
                      Tags (Optional)
                    </Text>

                    <Pressable
                      onPress={() => setTagModalVisible(true)}
                      accessibilityRole="button"
                      accessibilityLabel="Select tags"
                      style={[
                        styles.selectorButton,
                        { backgroundColor: theme.surface, borderColor: theme.border },
                      ]}>
                      <View style={styles.inlineTagsWrap}>
                        {selectedTags.map((tag) => (
                          <View
                            key={tag.id}
                            style={[
                              styles.inlineTagPill,
                              {
                                backgroundColor: theme.backgroundSelected,
                                borderColor: theme.border,
                              },
                            ]}>
                            <View
                              style={[
                                styles.tagDot,
                                { backgroundColor: tag.color },
                              ]}
                            />
                            <Text
                              style={[
                                styles.inlineTagText,
                                { color: theme.text },
                              ]}>
                              {tag.name}
                            </Text>
                          </View>
                        ))}
                        <View
                          style={[
                            styles.addTagPill,
                            {
                              backgroundColor: theme.surfaceElevated,
                              borderColor: theme.border,
                            },
                          ]}>
                          <Ionicons name="add" size={14} color={theme.primary} />
                          <Text style={[styles.addTagText, { color: theme.primary }]}>
                            Add
                          </Text>
                        </View>
                      </View>
                      <Ionicons name="chevron-forward" size={18} color={theme.textMuted} />
                    </Pressable>
                  </View>

                  {/* Optional Savings Pot funding selector for non-card expenses (also surfaced on invalid selection) */}
                  {type === 'expense' && (canPayFromPot || Boolean(requestedSavingsPotId)) ? (
                    <View style={styles.selectorField}>
                      <Text style={[styles.fieldLabel, { color: theme.text }]}>
                        Pay from Savings Pot (Optional)
                      </Text>
                      <Pressable
                        onPress={() => setPotModalVisible(true)}
                        disabled={!canPayFromPot || (eligiblePots.length === 0 && !selectedPotItem)}
                        accessibilityRole="button"
                        accessibilityLabel="Select Savings Pot"
                        style={[
                          styles.selectorButton,
                          {
                            backgroundColor: theme.surface,
                            borderColor:
                              invalidPotReason || hasPotBalanceError
                                ? theme.danger
                                : theme.border,
                            opacity:
                              !canPayFromPot || (eligiblePots.length === 0 && !selectedPotItem)
                                ? 0.65
                                : 1,
                          },
                        ]}>
                        {selectedPotItem && effectiveAccount ? (
                          <View style={styles.selectorLeft}>
                            <CategoryIcon
                              icon={selectedPotItem.pot.icon}
                              color={selectedPotItem.pot.color}
                              size={28}
                            />
                            <View style={styles.accountTextWrap}>
                              <Text
                                style={[styles.selectorValue, { color: theme.text }]}
                                numberOfLines={1}>
                                {selectedPotItem.pot.name}
                                {selectedPotItem.pot.isArchived ? ' (Archived)' : ''}
                              </Text>
                              <Text style={[styles.accountTypeSub, { color: theme.textMuted }]}>
                                {formatMoney(
                                  selectedPotItem.availableOnAccountMinor,
                                  currency.code,
                                  { catalog: currencies },
                                )}{' '}
                                available on {effectiveAccount.name}
                              </Text>
                            </View>
                          </View>
                        ) : invalidPotReason && requestedPotRecord ? (
                          <View style={styles.selectorLeft}>
                            <CategoryIcon
                              icon={requestedPotRecord.icon}
                              color={theme.danger}
                              size={28}
                            />
                            <View style={styles.accountTextWrap}>
                              <Text
                                style={[styles.selectorValue, { color: theme.danger }]}
                                numberOfLines={1}>
                                {requestedPotRecord.name} (Invalid for account)
                              </Text>
                              <Text style={[styles.accountTypeSub, { color: theme.danger }]}>
                                Choose another pot or remove pot selection
                              </Text>
                            </View>
                          </View>
                        ) : (
                          <Text
                            style={[styles.selectorPlaceholder, { color: theme.textSecondary }]}>
                            None (Unreserved Balance)
                          </Text>
                        )}
                        <Ionicons name="chevron-down" size={18} color={theme.textMuted} />
                      </Pressable>
                      {invalidPotReason ? (
                        <View
                          style={[
                            styles.invalidPotBox,
                            {
                              backgroundColor: theme.dangerSoft,
                              borderColor: theme.danger,
                            },
                          ]}>
                          <Text style={[styles.invalidPotText, { color: theme.danger }]}>
                            {invalidPotReason}
                          </Text>
                          <View style={styles.invalidPotActions}>
                            {canPayFromPot && eligiblePots.length > 0 ? (
                              <Pressable
                                onPress={() => setPotModalVisible(true)}
                                accessibilityRole="button"
                                style={[
                                  styles.invalidPotBtn,
                                  { backgroundColor: theme.surface, borderColor: theme.border },
                                ]}>
                                <Text style={[styles.invalidPotBtnText, { color: theme.primary }]}>
                                  Choose Another Pot
                                </Text>
                              </Pressable>
                            ) : null}
                            <Pressable
                              onPress={() => {
                                setSavingsPotId(null);
                                syncDraftPatch({ savingsPotId: null });
                                if (stepError) setStepError(null);
                              }}
                              accessibilityRole="button"
                              style={[
                                styles.invalidPotBtn,
                                { backgroundColor: theme.surface, borderColor: theme.danger },
                              ]}>
                              <Text style={[styles.invalidPotBtnText, { color: theme.danger }]}>
                                Remove Pot
                              </Text>
                            </Pressable>
                          </View>
                        </View>
                      ) : eligiblePots.length === 0 && effectiveAccount ? (
                        <Text style={[styles.accountTypeSub, { color: theme.textMuted }]}>
                          No savings pots currently hold funds on {effectiveAccount.name}.
                        </Text>
                      ) : hasPotBalanceError && effectiveAccount ? (
                        <Text style={[styles.accountHelperLink, { color: theme.danger }]}>
                          Amount exceeds reserved pot balance on {effectiveAccount.name}.
                        </Text>
                      ) : null}
                    </View>
                  ) : null}

                  <AppInput
                    label="Note (Optional)"
                    value={note}
                    onChangeText={(text) => {
                      setNote(text);
                      syncDraftPatch({ note: text });
                    }}
                    placeholder="Add any extra details..."
                    multiline
                    maxLength={300}
                  />
                </View>
              ) : null}
            </AppCard>
          </ScrollView>

          {stepError ? (
            <View
              style={[
                styles.footerErrorWrap,
                { backgroundColor: theme.background, borderTopColor: theme.border },
              ]}>
              <Text style={[styles.errorText, { color: theme.danger }]}>
                {stepError}
              </Text>
            </View>
          ) : null}

          <View
            style={[
              styles.footerBar,
              {
                backgroundColor: theme.background,
                borderTopColor: stepError ? 'transparent' : theme.border,
              },
            ]}>
            <View style={styles.footerSmallBtn}>
              <AppButton
                label="Back"
                variant="outline"
                onPress={() => {
                  setStepError(null);
                  setStep(1);
                  syncDraftPatch({ step: 1 });
                }}
                disabled={submitting}
                fullWidth
              />
            </View>
            <View style={styles.footerPrimaryBtn}>
              <AppButton
                label={submitLabel}
                onPress={() => void handleSubmit()}
                loading={submitting}
                disabled={submitting}
                fullWidth
              />
            </View>
          </View>
        </View>
      )}

      <AccountPickerModal
        visible={accountModalVisible}
        type={type}
        currencyCode={currency.code}
        accounts={accounts}
        selectedId={effectiveAccount?.id ?? null}
        allowArchivedAccountId={allowArchivedAccountId}
        onSelect={(acc) => {
          setAccountId(acc.id);
          syncDraftPatch({ accountId: acc.id });
          if (stepError) setStepError(null);
        }}
        onCreateAccountPress={openAccountsPage}
        onClose={() => setAccountModalVisible(false)}
      />

      <PotPickerModal
        visible={potModalVisible}
        accountName={effectiveAccount?.name}
        currencyCode={currency.code}
        eligiblePots={eligiblePots}
        currencies={currencies}
        selectedPotId={effectiveSavingsPotId}
        onSelect={(potId) => {
          setSavingsPotId(potId);
          syncDraftPatch({ savingsPotId: potId });
          if (stepError) setStepError(null);
        }}
        onClose={() => setPotModalVisible(false)}
      />

      <CategoryPickerModal
        visible={categoryModalVisible}
        type={type}
        categories={categories}
        selectedId={effectiveCategory?.id ?? null}
        onSelect={(cat) => {
          setCategoryId(cat.id);
          syncDraftPatch({ categoryId: cat.id });
        }}
        onAddCategory={openCategoriesPage}
        onClose={() => setCategoryModalVisible(false)}
      />

      <CurrencyPickerModal
        visible={currencyModalVisible}
        currencies={currencies}
        selectedCode={effectiveCurrencyCode}
        onSelect={(nextCurrency) => {
          const sameCurrency =
            effectiveCurrencyCode.trim().toUpperCase() ===
            nextCurrency.code.trim().toUpperCase();
          setCurrencyCode(nextCurrency.code);
          if (!sameCurrency) {
            setSavingsPotId(null);
          }
          syncDraftPatch({
            currencyCode: nextCurrency.code,
            savingsPotId: sameCurrency ? requestedSavingsPotId : null,
          });
          if (stepError) setStepError(null);
        }}
        onClose={() => setCurrencyModalVisible(false)}
      />

      <PaymentMethodPickerModal
        visible={paymentMethodModalVisible}
        paymentMethods={paymentMethods}
        selectedId={effectivePaymentMethodId}
        selectedName={effectivePaymentMethodName}
        onSelect={(pm) => {
          setPaymentMethodId(pm.id);
          setPaymentMethodName(pm.name);
          syncDraftPatch({
            paymentMethodId: pm.id,
            paymentMethod: pm.name,
          });
          if (stepError) setStepError(null);
        }}
        onCreateMethod={createPaymentMethod}
        onClose={() => setPaymentMethodModalVisible(false)}
      />

      <TagSelectionModal
        visible={tagModalVisible}
        tags={displayTags}
        selectedTagIds={selectedTagIds}
        onToggleTag={handleToggleTag}
        onCreateTag={onCreateTag}
        onAutoSelectTag={handleAutoSelectTag}
        onClose={() => setTagModalVisible(false)}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  stepOneContainer: {
    flex: 1,
  },
  stepOneTopBar: {
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
    paddingBottom: Spacing.one,
  },
  stepOneScroll: {
    flexGrow: 1,
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.three,
  },
  amountCenter: {
    flex: 1,
    minHeight: 190,
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.three,
    paddingVertical: Spacing.three,
  },
  currencyBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.one + 2,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.one + 3,
    borderRadius: Radius.full,
    borderWidth: 1,
  },
  currencyBadgeText: {
    fontSize: 13,
    fontWeight: '700',
  },
  amountInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.two,
    maxWidth: '92%',
  },
  currencySymbolBig: {
    fontSize: 34,
    fontWeight: '700',
  },
  amountInputBig: {
    fontSize: 44,
    fontWeight: '800',
    minWidth: 120,
    textAlign: 'center',
    paddingVertical: Spacing.one,
  },
  amountHint: {
    fontSize: 13,
    textAlign: 'center',
  },
  stepTwoContainer: {
    flex: 1,
  },
  stepTwoScroll: {
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
    paddingBottom: Spacing.five,
    gap: Spacing.three,
  },
  amountSummaryBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: Spacing.three,
    borderRadius: Radius.lg,
    borderWidth: 1,
  },
  summaryLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  summaryValue: {
    fontSize: 20,
    fontWeight: '700',
  },
  editAmountPill: {
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.one + 2,
    borderRadius: Radius.full,
  },
  editAmountText: {
    fontSize: 13,
    fontWeight: '600',
  },
  selectorField: {
    gap: Spacing.one + 2,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  selectorButton: {
    minHeight: 48,
    borderRadius: Radius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.two,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  selectorLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    flex: 1,
  },
  selectorValue: {
    fontSize: 15,
    fontWeight: '500',
  },
  accountTextWrap: {
    flex: 1,
    gap: 1,
  },
  accountTypeSub: {
    fontSize: 12,
    fontWeight: '500',
  },
  accountHelperLink: {
    fontSize: 12,
    fontWeight: '600',
    paddingTop: 2,
  },
  invalidPotBox: {
    borderRadius: Radius.md,
    borderWidth: 1,
    padding: Spacing.two + 2,
    gap: Spacing.two,
  },
  invalidPotText: {
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  invalidPotActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
  },
  invalidPotBtn: {
    borderRadius: Radius.sm,
    borderWidth: 1,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: Spacing.one + 2,
  },
  invalidPotBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  selectorPlaceholder: {
    fontSize: 15,
    flex: 1,
  },
  inlineTagsWrap: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.one + 2,
    alignItems: 'center',
  },
  inlineTagPill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 5,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 4,
    borderRadius: Radius.full,
    borderWidth: 1,
  },
  inlineTagText: {
    fontSize: 12,
    fontWeight: '600',
  },
  addTagPill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 3,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 4,
    borderRadius: Radius.full,
    borderWidth: 1,
  },
  addTagText: {
    fontSize: 12,
    fontWeight: '600',
  },
  tagDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  moreDetailsToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
    minHeight: 36,
  },
  moreDetailsTextWrap: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  moreDetailsTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  moreDetailsSubtitle: {
    fontSize: 12,
    fontWeight: '500',
  },
  moreDetailsContent: {
    gap: Spacing.three,
  },
  moreDetailsDivider: {
    height: 1,
    width: '100%',
  },
  taxSectionDivider: {
    height: 1,
    width: '100%',
    marginTop: Spacing.one,
  },
  taxToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.two,
    minHeight: 36,
  },
  taxToggleTitle: {
    fontSize: 13,
    fontWeight: '600',
  },
  taxEditorWrap: {
    gap: Spacing.two + 2,
    paddingTop: Spacing.one,
  },
  taxRowCard: {
    borderRadius: Radius.md,
    borderWidth: 1,
    padding: Spacing.two + 2,
    gap: Spacing.two,
  },
  taxTypeChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: Spacing.one + 2,
  },
  taxTypeChip: {
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 5,
    borderRadius: Radius.sm,
    borderWidth: 1,
  },
  taxTypeChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  taxRemoveBtn: {
    marginLeft: 'auto',
    padding: 4,
  },
  addTaxRowBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    minHeight: 40,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  addTaxRowBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  taxSummaryBox: {
    borderRadius: Radius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: Spacing.two,
    gap: 2,
  },
  taxSummaryText: {
    fontSize: 12,
    fontWeight: '600',
  },
  taxSummaryNote: {
    fontSize: 11,
  },
  footerErrorWrap: {
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
    paddingBottom: Spacing.one,
    borderTopWidth: 1,
  },
  errorText: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
  footerBar: {
    flexDirection: 'row',
    gap: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two + 4,
    borderTopWidth: 1,
  },
  footerSmallBtn: {
    flex: 1,
  },
  footerPrimaryBtn: {
    flex: 2,
  },
});
