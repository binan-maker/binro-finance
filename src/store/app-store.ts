import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

import {
  DEFAULT_CURRENCY_CODE,
  FALLBACK_CURRENCIES,
  type CurrencyConfig,
} from '@/constants/currencies';
import { initializeDatabase } from '@/database';
import { repositories } from '@/database/repositories';
import { trackAnalyticsEvent } from '@/services/analytics/analyticsService';
import { deleteRemoteUserAccount } from '@/services/auth/accountDeletionService';
import {
  type AuthSessionSource,
  buildWelcomeDedupeKey,
  decideAccountSignInNotification,
} from '@/services/auth/accountNotificationPolicy';
import {
  buildGoogleFallbackProfilePatch,
  type GoogleAuthUserProfile,
  type GoogleSignInFlowResult,
  signInWithGoogleAccount,
  signOutGoogleAndSupabase,
} from '@/services/auth/googleAuthService';
import { materializeBackupMediaAssets } from '@/services/backup/backupService';
import { calculateBudgetProgress } from '@/services/calculations/financialCalculations';
import {
  mergeCurrencyCatalog,
  syncCurrencyCatalog,
} from '@/services/currency/currencyCatalogService';
import { detectDeviceCurrencyCode } from '@/services/currency/localizationCurrency';
import {
  DEFAULT_FREE_ENTITLEMENT,
  loadCachedEntitlement,
  refreshUserEntitlement,
} from '@/services/entitlements/entitlementService';
import {
  clearAllStoredImages,
  deleteStoredImage,
} from '@/services/images/localImageStorage';
import {
  checkRemoteAccountExists,
  fetchRemoteProfileRow,
  inspectAccountLinkState,
  linkLocalWorkspaceToUser,
  runSyncCycle,
  type SyncRunResult,
  switchWorkspaceAccountAndSync,
  waitForInFlightSync,
} from '@/services/sync/syncEngine';
import type {
  AllocateToPotInput,
  BackupPayload,
  CreateAccountInput,
  CreateCategoryInput,
  CreateNotificationInput,
  CreatePaymentMethodInput,
  CreateSavingsPotInput,
  CreateTagInput,
  CreateTransactionInput,
  CreateTransferInput,
  ReleaseFromPotInput,
  RestoreResult,
  TransferBetweenPotsInput,
  UpdateAccountInput,
  UpdateCategoryInput,
  UpdatePaymentMethodInput,
  UpdateSavingsPotInput,
  UpdateSettingsInput,
  UpdateTagInput,
  UpdateTransactionInput,
  UpdateTransferInput,
  UpsertBudgetInput,
} from '@/types/database';
import type {
  Account,
  AppNotification,
  AppSettings,
  Budget,
  Category,
  PaymentMethodRecord,
  SavingsPot,
  SavingsPotOperation,
  SyncConflictRecord,
  SyncConflictResolution,
  SyncStateSnapshot,
  Tag,
  Transaction,
  TransactionType,
  Transfer,
  UserEntitlement,
} from '@/types/models';
import type { TaxFormDraftRow } from '@/utils/tax';
import type { TransactionFilterState } from '@/types/reports';
import {
  buildAccountPreferenceKey,
  parseLastUsedAccountMap,
} from '@/utils/accountSelection';
import { addDaysToISODate, getTodayISODate, parseISODateParts } from '@/utils/date';
import { formatMoney } from '@/utils/money';
import { reconcileLocalAndRemoteProfile } from '@/utils/profile';
import {
  buildAccountDefaultKey,
  clearSmartDefaults,
  createEmptySmartDefaultsState,
  loadSmartDefaults,
  recordTransactionSmartDefaults,
  recordTransferSmartDefaults,
  saveSmartDefaults,
  serializeSmartDefaultsState,
  type SmartDefaultsState,
} from '@/utils/smartDefaults';

const HOME_SIGNIN_REMINDER_DISMISSED_KEY = 'binro_home_signin_reminder_dismissed';
const TRANSACTIONS_SIGNIN_REMINDER_DISMISSED_KEY =
  'binro_transactions_signin_reminder_dismissed';
const LAST_USED_ACCOUNT_BY_TYPE_CURRENCY_KEY =
  'binro_last_used_account_by_type_currency';

export interface TransactionDraft {
  mode: 'create' | 'edit';
  transactionId?: string;
  step: 1 | 2;
  type: TransactionType;
  amountText: string;
  currencyCode: string;
  accountId: string | null;
  savingsPotId: string | null;
  title: string;
  categoryId: string | null;
  tagIds: string[];
  transactionDate: string;
  paymentMethodId: string | null;
  paymentMethod: string;
  taxComponents?: TaxFormDraftRow[];
  note: string;
}

export interface OpeningBalanceDraft {
  currencyCode: string;
  amountText: string;
  reopenOnFocus: boolean;
}

export interface AccountSwitchConflict {
  newProfile: GoogleAuthUserProfile;
  previousUserId: string;
  previousUserEmail: string | null;
  hasLocalData: boolean;
  pendingOutboxCount: number;
  source?: AuthSessionSource;
  remoteAccountExisted?: boolean | null;
}

export function createDefaultTransactionFilters(): TransactionFilterState {
  const today = getTodayISODate();
  return {
    datePreset: 'all_time',
    customStartDate: addDaysToISODate(today, -29),
    customEndDate: today,
    selectedYears: [],
    categoryIds: [],
    paymentMethodIds: [],
    tagIds: [],
    currencyCode: 'all',
    sortBy: 'newest',
  };
}

const DEFAULT_SETTINGS: AppSettings = {
  id: 1,
  currencyCode: DEFAULT_CURRENCY_CODE,
  openingBalanceMinor: 0,
  openingBalanceCurrencyCode: DEFAULT_CURRENCY_CODE,
  theme: 'system',
  dateFormat: 'DD MMM YYYY',
  onboardingCompleted: false,
  profileName: null,
  profileBio: null,
  profileAvatar: null,
  currencyInitialized: false,
  showHomeBudgetShortcut: false,
  gender: null,
  dateOfBirth: null,
  googleName: null,
  googleEmail: null,
  googleAvatarUrl: null,
  profileCompletedAt: null,
  updatedAt: '',
};

const DEFAULT_SYNC_STATE: SyncStateSnapshot = {
  linkedUserId: null,
  linkedUserEmail: null,
  migrationCompletedAt: null,
  lastSyncedAt: null,
  lastError: null,
  syncStatus: 'idle',
  cursors: {},
  anonymousInstallId: '',
};

interface AppStoreState {
  isInitialized: boolean;
  isLoading: boolean;
  error: string | null;
  settings: AppSettings;
  accounts: Account[];
  savingsPots: SavingsPot[];
  savingsPotOperations: SavingsPotOperation[];
  categories: Category[];
  tags: Tag[];
  paymentMethods: PaymentMethodRecord[];
  currencies: CurrencyConfig[];
  transactions: Transaction[];
  transfers: Transfer[];
  budgets: Budget[];
  notifications: AppNotification[];
  transactionFilters: TransactionFilterState;
  transactionDraft: TransactionDraft | null;
  onboardingCurrencyCode: string | null;
  accountDraftCurrency: string | null;
  openingBalanceDraft: OpeningBalanceDraft | null;

  authUser: GoogleAuthUserProfile | null;
  authBusy: boolean;
  syncState: SyncStateSnapshot;
  pendingOutboxCount: number;
  openSyncConflicts: SyncConflictRecord[];
  entitlement: UserEntitlement;
  accountSwitchConflict: AccountSwitchConflict | null;
  homeSignInReminderDismissed: boolean;
  transactionsSignInReminderDismissed: boolean;
  lastUsedAccountByTypeCurrency: Record<string, string>;
  smartDefaults: SmartDefaultsState;

  initializeApp: () => Promise<void>;
  refreshData: () => Promise<void>;
  refreshCurrencyCatalog: () => Promise<void>;
  refreshSyncMetadata: () => Promise<void>;
  dismissHomeSignInReminder: () => Promise<void>;
  dismissTransactionsSignInReminder: () => Promise<void>;
  setTransactionFilters: (next: TransactionFilterState) => void;
  resetTransactionFilters: () => void;
  setTransactionDraft: (draft: TransactionDraft | null) => void;
  patchTransactionDraft: (patch: Partial<TransactionDraft>) => void;
  clearTransactionDraft: () => void;
  setOnboardingCurrencyCode: (code: string | null) => void;
  setAccountDraftCurrency: (code: string | null) => void;
  setOpeningBalanceDraft: (draft: OpeningBalanceDraft | null) => void;
  completeOnboarding: (params: {
    currencyCode: string;
    openingBalanceMinor?: number;
  }) => Promise<void>;
  updateSettings: (input: UpdateSettingsInput) => Promise<void>;

  createAccount: (input: CreateAccountInput) => Promise<Account>;
  updateAccount: (id: string, input: UpdateAccountInput) => Promise<Account>;
  setDefaultAccount: (id: string) => Promise<Account>;
  archiveAccount: (id: string, replacementDefaultAccountId?: string) => Promise<Account>;
  restoreAccount: (id: string) => Promise<Account>;
  deleteAccount: (id: string) => Promise<void>;

  createTransaction: (input: CreateTransactionInput) => Promise<Transaction>;
  updateTransaction: (id: string, input: UpdateTransactionInput) => Promise<Transaction>;
  deleteTransaction: (id: string) => Promise<void>;

  createTransfer: (input: CreateTransferInput) => Promise<Transfer>;
  updateTransfer: (id: string, input: UpdateTransferInput) => Promise<Transfer>;
  deleteTransfer: (id: string) => Promise<void>;

  createSavingsPot: (input: CreateSavingsPotInput) => Promise<SavingsPot>;
  updateSavingsPot: (id: string, input: UpdateSavingsPotInput) => Promise<SavingsPot>;
  archiveSavingsPot: (id: string) => Promise<SavingsPot>;
  restoreSavingsPot: (id: string) => Promise<SavingsPot>;
  deleteSavingsPot: (id: string) => Promise<void>;
  allocateToPot: (input: AllocateToPotInput) => Promise<SavingsPotOperation>;
  releaseFromPot: (input: ReleaseFromPotInput) => Promise<SavingsPotOperation>;
  transferBetweenPots: (input: TransferBetweenPotsInput) => Promise<SavingsPotOperation>;

  createCategory: (input: CreateCategoryInput) => Promise<Category>;
  updateCategory: (id: string, input: UpdateCategoryInput) => Promise<Category>;

  createTag: (input: CreateTagInput) => Promise<Tag>;
  updateTag: (id: string, input: UpdateTagInput) => Promise<Tag>;
  deleteTag: (id: string) => Promise<void>;

  createPaymentMethod: (input: CreatePaymentMethodInput) => Promise<PaymentMethodRecord>;
  updatePaymentMethod: (
    id: string,
    input: UpdatePaymentMethodInput,
  ) => Promise<PaymentMethodRecord>;
  deletePaymentMethod: (id: string) => Promise<void>;

  upsertBudget: (input: UpsertBudgetInput) => Promise<Budget>;
  deleteBudget: (id: string) => Promise<void>;

  addNotification: (input: CreateNotificationInput) => Promise<AppNotification>;
  markNotificationRead: (id: string) => Promise<void>;
  markNotificationUnread: (id: string) => Promise<void>;
  markAllNotificationsRead: () => Promise<void>;
  deleteNotification: (id: string) => Promise<void>;

  restoreBackup: (
    payload: BackupPayload,
    mode: 'merge' | 'replace',
  ) => Promise<RestoreResult>;
  clearAllLocalData: () => Promise<void>;

  applySignedInSession: (
    profile: GoogleAuthUserProfile,
    options?: { source?: AuthSessionSource },
  ) => Promise<void>;
  signInWithGoogle: () => Promise<GoogleSignInFlowResult>;
  confirmAccountSwitchReplace: () => Promise<void>;
  cancelAccountSwitch: () => Promise<void>;
  syncNow: () => Promise<SyncRunResult>;
  resolveSyncConflict: (params: {
    conflictId: string;
    resolution: SyncConflictResolution;
  }) => Promise<SyncConflictRecord>;
  signOutCloud: () => Promise<void>;
  deleteAccountAndData: () => Promise<void>;
}

async function loadSnapshot() {
  const [
    settings,
    accounts,
    savingsPots,
    savingsPotOperations,
    categories,
    tags,
    paymentMethods,
    cachedCurrencies,
    transactions,
    transfers,
    budgets,
    notifications,
    syncState,
    pendingOutboxCount,
    openSyncConflicts,
    entitlement,
  ] = await Promise.all([
    repositories.settings.get(),
    repositories.accounts.getAll({ includeArchived: true }),
    repositories.savingsPots.getAllPots({ includeArchived: true }),
    repositories.savingsPots.getAllOperations(),
    repositories.categories.getAll({ includeArchived: true }),
    repositories.tags.getAll({ includeArchived: true }),
    repositories.paymentMethods.getAll({ includeArchived: true }),
    repositories.currencies.getAll(),
    repositories.transactions.getAll(),
    repositories.transfers.getAll(),
    repositories.budgets.getAll(),
    repositories.notifications.getAll(),
    repositories.sync.getSyncState(),
    repositories.sync.getPendingOutboxCount(),
    repositories.sync.getOpenSyncConflicts ? repositories.sync.getOpenSyncConflicts() : Promise.resolve([]),
    loadCachedEntitlement(),
  ]);

  const currencies = mergeCurrencyCatalog(
    cachedCurrencies.length > 0 ? cachedCurrencies : FALLBACK_CURRENCIES,
  );

  return {
    settings,
    accounts,
    savingsPots,
    savingsPotOperations,
    categories,
    tags,
    paymentMethods,
    currencies,
    transactions,
    transfers,
    budgets,
    notifications,
    syncState,
    pendingOutboxCount,
    openSyncConflicts,
    entitlement,
  };
}

export const useAppStore = create<AppStoreState>((set, get) => {
  const scheduleBackgroundSync = () => {
    const { authUser, authBusy, syncState, accountSwitchConflict, isInitialized } = get();
    if (!isInitialized || !authUser || authBusy || accountSwitchConflict) return;
    if (syncState.linkedUserId && syncState.linkedUserId !== authUser.userId) return;
    void get().syncNow();
  };

  return {
    isInitialized: false,
    isLoading: false,
    error: null,
    settings: DEFAULT_SETTINGS,
    accounts: [],
    savingsPots: [],
    savingsPotOperations: [],
    categories: [],
    tags: [],
    paymentMethods: [],
    currencies: [...FALLBACK_CURRENCIES],
    transactions: [],
    transfers: [],
    budgets: [],
    notifications: [],
    transactionFilters: createDefaultTransactionFilters(),
    transactionDraft: null,
    onboardingCurrencyCode: null,
    accountDraftCurrency: null,
    openingBalanceDraft: null,

    authUser: null,
    authBusy: false,
    syncState: DEFAULT_SYNC_STATE,
    pendingOutboxCount: 0,
    openSyncConflicts: [],
    entitlement: DEFAULT_FREE_ENTITLEMENT,
    accountSwitchConflict: null,
    homeSignInReminderDismissed: false,
    transactionsSignInReminderDismissed: false,
    lastUsedAccountByTypeCurrency: {},
    smartDefaults: createEmptySmartDefaultsState(),

    initializeApp: async () => {
      if (get().isLoading) return;
      set({ isLoading: true, error: null });

      try {
        await initializeDatabase();
        let snapshot = await loadSnapshot();

        let homeDismissed = false;
        let txDismissed = false;
        let lastUsedAccountByTypeCurrency: Record<string, string> = {};
        let smartDefaults: SmartDefaultsState = createEmptySmartDefaultsState();
        try {
          const [rawHome, rawTx, rawLastUsedAccounts, loadedSmartDefaults] = await Promise.all([
            AsyncStorage.getItem(HOME_SIGNIN_REMINDER_DISMISSED_KEY),
            AsyncStorage.getItem(TRANSACTIONS_SIGNIN_REMINDER_DISMISSED_KEY),
            AsyncStorage.getItem(LAST_USED_ACCOUNT_BY_TYPE_CURRENCY_KEY),
            loadSmartDefaults(),
          ]);
          homeDismissed = rawHome === 'true';
          txDismissed = rawTx === 'true';
          lastUsedAccountByTypeCurrency = parseLastUsedAccountMap(rawLastUsedAccounts);
          smartDefaults = loadedSmartDefaults;
        } catch {
          // Default to visible / empty when local preference storage is unavailable
        }

        // Only detect device currency on first launch when no saved preference exists
        if (!snapshot.settings.onboardingCompleted && !snapshot.settings.currencyInitialized) {
          const detectedCurrency = detectDeviceCurrencyCode(snapshot.currencies);
          const updatedSettings = await repositories.settings.update({
            currencyCode: detectedCurrency,
            openingBalanceCurrencyCode: detectedCurrency,
            currencyInitialized: true,
          });
          await repositories.accounts.setupOnboardingAccount({
            currencyCode: detectedCurrency,
          });
          const refreshedAccounts = await repositories.accounts.getAll({
            includeArchived: true,
          });
          snapshot = { ...snapshot, settings: updatedSettings, accounts: refreshedAccounts };
        }

        set({
          isInitialized: true,
          isLoading: false,
          homeSignInReminderDismissed: homeDismissed,
          transactionsSignInReminderDismissed: txDismissed,
          lastUsedAccountByTypeCurrency,
          smartDefaults,
          ...snapshot,
        });

        // Refresh currency catalog asynchronously if online without blocking startup
        void get().refreshCurrencyCatalog();
      } catch {
        set({
          isLoading: false,
          error: 'Unable to initialize local database. Please restart the app.',
        });
      }
    },

    refreshData: async () => {
      try {
        const snapshot = await loadSnapshot();
        set({ ...snapshot, error: null });
      } catch {
        set({ error: 'Unable to refresh local records.' });
      }
    },

    refreshCurrencyCatalog: async () => {
      try {
        const currencies = await syncCurrencyCatalog(repositories.currencies);
        set({ currencies });
      } catch {
        // Keep cached/fallback currencies silently when offline
      }
    },

    refreshSyncMetadata: async () => {
      try {
        const [syncState, pendingOutboxCount, openSyncConflicts, entitlement] = await Promise.all([
          repositories.sync.getSyncState(),
          repositories.sync.getPendingOutboxCount(),
          repositories.sync.getOpenSyncConflicts
            ? repositories.sync.getOpenSyncConflicts()
            : Promise.resolve([]),
          loadCachedEntitlement(),
        ]);
        set({ syncState, pendingOutboxCount, openSyncConflicts, entitlement });
      } catch {
        // Non-fatal
      }
    },

    dismissHomeSignInReminder: async () => {
      set({ homeSignInReminderDismissed: true });
      try {
        await AsyncStorage.setItem(HOME_SIGNIN_REMINDER_DISMISSED_KEY, 'true');
      } catch {
        // Non-fatal UI preference persistence failure
      }
    },

    dismissTransactionsSignInReminder: async () => {
      set({ transactionsSignInReminderDismissed: true });
      try {
        await AsyncStorage.setItem(TRANSACTIONS_SIGNIN_REMINDER_DISMISSED_KEY, 'true');
      } catch {
        // Non-fatal UI preference persistence failure
      }
    },

    setTransactionFilters: (next) => {
      set({ transactionFilters: next });
    },

    resetTransactionFilters: () => {
      set({ transactionFilters: createDefaultTransactionFilters() });
    },

    setTransactionDraft: (draft) => {
      set({ transactionDraft: draft });
    },

    patchTransactionDraft: (patch) => {
      set((state) => {
        if (!state.transactionDraft) return state;
        return {
          transactionDraft: {
            ...state.transactionDraft,
            ...patch,
          },
        };
      });
    },

    clearTransactionDraft: () => {
      set({ transactionDraft: null });
    },

    setOnboardingCurrencyCode: (code) => {
      set({ onboardingCurrencyCode: code });
    },

    setAccountDraftCurrency: (code) => {
      set({ accountDraftCurrency: code });
    },

    setOpeningBalanceDraft: (draft) => {
      set({ openingBalanceDraft: draft });
    },

    completeOnboarding: async ({ currencyCode, openingBalanceMinor }) => {
      set({ isLoading: true, error: null });
      try {
        const normalizedCurrency = currencyCode.trim().toUpperCase();
        await repositories.accounts.setupOnboardingAccount({
          currencyCode: normalizedCurrency,
          openingBalanceMinor,
        });

        const updated = await repositories.settings.update({
          currencyCode: normalizedCurrency,
          openingBalanceMinor: 0,
          openingBalanceCurrencyCode: normalizedCurrency,
          onboardingCompleted: true,
          currencyInitialized: true,
        });
        const [accounts, pendingOutboxCount] = await Promise.all([
          repositories.accounts.getAll({ includeArchived: true }),
          repositories.sync.getPendingOutboxCount(),
        ]);
        set({
          settings: updated,
          accounts,
          pendingOutboxCount,
          onboardingCurrencyCode: null,
          isLoading: false,
        });
        void trackAnalyticsEvent('onboarding_completed', { currency_code: normalizedCurrency });
        scheduleBackgroundSync();
      } catch (error) {
        set({
          isLoading: false,
          error: error instanceof Error ? error.message : 'Unable to save setup preferences.',
        });
        throw error;
      }
    },

    updateSettings: async (input) => {
      set({ error: null });
      try {
        const updated = await repositories.settings.update(input);
        const pendingOutboxCount = await repositories.sync.getPendingOutboxCount();
        set({ settings: updated, pendingOutboxCount });
        scheduleBackgroundSync();
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Unable to update settings.';
        set({ error: message });
        throw error;
      }
    },

    createAccount: async (input) => {
      const created = await repositories.accounts.create(input);
      const [accounts, pendingOutboxCount] = await Promise.all([
        repositories.accounts.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ accounts, pendingOutboxCount });
      scheduleBackgroundSync();
      return created;
    },

    updateAccount: async (id, input) => {
      const updated = await repositories.accounts.update(id, input);
      const [accounts, pendingOutboxCount] = await Promise.all([
        repositories.accounts.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ accounts, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    setDefaultAccount: async (id) => {
      const updated = await repositories.accounts.setDefault(id);
      const [accounts, pendingOutboxCount] = await Promise.all([
        repositories.accounts.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ accounts, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    archiveAccount: async (id, replacementDefaultAccountId) => {
      const updated = await repositories.accounts.archive(id, replacementDefaultAccountId);
      const [accounts, pendingOutboxCount] = await Promise.all([
        repositories.accounts.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ accounts, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    restoreAccount: async (id) => {
      const updated = await repositories.accounts.restore(id);
      const [accounts, pendingOutboxCount] = await Promise.all([
        repositories.accounts.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ accounts, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    deleteAccount: async (id) => {
      await repositories.accounts.delete(id);
      const [accounts, pendingOutboxCount] = await Promise.all([
        repositories.accounts.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ accounts, pendingOutboxCount });
      scheduleBackgroundSync();
    },

    createTransaction: async (input) => {
      const created = await repositories.transactions.create(input);
      const [transactions, accounts, savingsPotOperations, savingsPots, pendingOutboxCount] =
        await Promise.all([
          repositories.transactions.getAll(),
          repositories.accounts.getAll({ includeArchived: true }),
          repositories.savingsPots.getAllOperations(),
          repositories.savingsPots.getAllPots({ includeArchived: true }),
          repositories.sync.getPendingOutboxCount(),
        ]);

      const prevLastUsedMap = get().lastUsedAccountByTypeCurrency;
      const prevSmartDefaults = get().smartDefaults;
      const { categories, paymentMethods, currencies } = get();

      const nextSmartDefaults = recordTransactionSmartDefaults(
        prevSmartDefaults,
        {
          type: created.type,
          currencyCode: created.currencyCode,
          categoryId: created.categoryId,
          accountId: created.accountId,
          paymentMethodId: created.paymentMethodId,
        },
        {
          accounts,
          categories,
          paymentMethods,
          validCurrencyCodes: currencies.map((c) => c.code),
        },
        {
          legacyLastUsedAccountMap: prevLastUsedMap,
        },
      );

      if (
        serializeSmartDefaultsState(prevSmartDefaults) !==
        serializeSmartDefaultsState(nextSmartDefaults)
      ) {
        try {
          await saveSmartDefaults(nextSmartDefaults);
        } catch {
          // Non-fatal preference persistence failure
        }
      }

      // Keep legacy account preference key synchronized with the authoritative smart default
      // so a single non-promoted selection never overrides the two-consecutive-selection rule.
      let nextLastUsedMap = prevLastUsedMap;
      if (created.accountId) {
        const smartAccountKey = buildAccountDefaultKey(created.type, created.currencyCode);
        const authoritativeAccountId =
          nextSmartDefaults.slots[smartAccountKey]?.activeDefaultId ?? null;
        if (authoritativeAccountId) {
          const prefKey = buildAccountPreferenceKey(created.type, created.currencyCode);
          if (nextLastUsedMap[prefKey] !== authoritativeAccountId) {
            nextLastUsedMap = {
              ...nextLastUsedMap,
              [prefKey]: authoritativeAccountId,
            };
            try {
              await AsyncStorage.setItem(
                LAST_USED_ACCOUNT_BY_TYPE_CURRENCY_KEY,
                JSON.stringify(nextLastUsedMap),
              );
            } catch {
              // Non-fatal preference persistence failure
            }
          }
        }
      }

      set({
        transactions,
        accounts,
        savingsPotOperations,
        savingsPots,
        pendingOutboxCount,
        lastUsedAccountByTypeCurrency: nextLastUsedMap,
        smartDefaults: nextSmartDefaults,
      });

      void trackAnalyticsEvent('transaction_created', {
        tx_type: created.type,
        currency_code: created.currencyCode,
        has_tags: created.tagIds.length > 0,
      });

      if (created.type === 'expense') {
        const { budgets, categories, currencies, notifications } = get();
        const { year, month } = parseISODateParts(created.transactionDate);
        const matchingBudgets = budgets.filter((b) => {
          if (b.currencyCode.toUpperCase() !== created.currencyCode.toUpperCase()) return false;
          if (b.categoryId !== null && b.categoryId !== created.categoryId) return false;
          if (b.period === 'yearly') return b.year === year;
          if (b.period === 'biweekly') return true;
          return b.year === year && b.month === month;
        });

        for (const budget of matchingBudgets) {
          const category = budget.categoryId
            ? categories.find((c) => c.id === budget.categoryId) ?? null
            : null;
          const progress = calculateBudgetProgress({
            budget,
            transactions,
            category,
            referenceDate: created.transactionDate,
          });
          if (
            created.transactionDate >= progress.periodStartDate &&
            created.transactionDate <= progress.periodEndDate &&
            progress.isExceeded
          ) {
            const dedupeKey = `budget_exceeded:${budget.id}:${progress.periodStartDate}`;
            const alreadyNotified = notifications.some((n) => n.metadataJson === dedupeKey);
            if (!alreadyNotified) {
              const periodLabel =
                budget.period === 'biweekly'
                  ? 'Paycheck budget'
                  : budget.period === 'yearly'
                    ? 'Annual budget'
                    : 'Monthly budget';
              const label = category ? `${category.name} budget` : periodLabel;
              await get().addNotification({
                type: 'budget_alert',
                title: `${label} exceeded`,
                body: `Spending reached ${formatMoney(progress.spentMinor, budget.currencyCode, { catalog: currencies })} against ${formatMoney(budget.amountMinor, budget.currencyCode, { catalog: currencies })}.`,
                metadataJson: dedupeKey,
              });
            }
          }
        }
      }

      scheduleBackgroundSync();
      return created;
    },

    updateTransaction: async (id, input) => {
      const updated = await repositories.transactions.update(id, input);
      const [transactions, accounts, savingsPotOperations, savingsPots, pendingOutboxCount] =
        await Promise.all([
          repositories.transactions.getAll(),
          repositories.accounts.getAll({ includeArchived: true }),
          repositories.savingsPots.getAllOperations(),
          repositories.savingsPots.getAllPots({ includeArchived: true }),
          repositories.sync.getPendingOutboxCount(),
        ]);
      set({ transactions, accounts, savingsPotOperations, savingsPots, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    deleteTransaction: async (id) => {
      await repositories.transactions.delete(id);
      const [transactions, accounts, savingsPotOperations, savingsPots, pendingOutboxCount] =
        await Promise.all([
          repositories.transactions.getAll(),
          repositories.accounts.getAll({ includeArchived: true }),
          repositories.savingsPots.getAllOperations(),
          repositories.savingsPots.getAllPots({ includeArchived: true }),
          repositories.sync.getPendingOutboxCount(),
        ]);
      set({ transactions, accounts, savingsPotOperations, savingsPots, pendingOutboxCount });
      scheduleBackgroundSync();
    },

    createTransfer: async (input) => {
      const created = await repositories.transfers.create(input);
      const [transfers, accounts, pendingOutboxCount] = await Promise.all([
        repositories.transfers.getAll(),
        repositories.accounts.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);

      const prevSmartDefaults = get().smartDefaults;
      const nextSmartDefaults = recordTransferSmartDefaults(
        prevSmartDefaults,
        {
          kind: created.kind,
          fromAccountId: created.fromAccountId,
          toAccountId: created.toAccountId,
          currencyCode: created.currencyCode,
        },
        accounts,
      );
      if (
        serializeSmartDefaultsState(prevSmartDefaults) !==
        serializeSmartDefaultsState(nextSmartDefaults)
      ) {
        try {
          await saveSmartDefaults(nextSmartDefaults);
        } catch {
          // Non-fatal preference persistence failure
        }
      }

      set({
        transfers,
        accounts,
        pendingOutboxCount,
        smartDefaults: nextSmartDefaults,
      });
      scheduleBackgroundSync();
      return created;
    },

    updateTransfer: async (id, input) => {
      const updated = await repositories.transfers.update(id, input);
      const [transfers, accounts, pendingOutboxCount] = await Promise.all([
        repositories.transfers.getAll(),
        repositories.accounts.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ transfers, accounts, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    deleteTransfer: async (id) => {
      await repositories.transfers.delete(id);
      const [transfers, accounts, pendingOutboxCount] = await Promise.all([
        repositories.transfers.getAll(),
        repositories.accounts.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ transfers, accounts, pendingOutboxCount });
      scheduleBackgroundSync();
    },

    createSavingsPot: async (input) => {
      const created = await repositories.savingsPots.createPot(input);
      const [savingsPots, pendingOutboxCount] = await Promise.all([
        repositories.savingsPots.getAllPots({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ savingsPots, pendingOutboxCount });
      scheduleBackgroundSync();
      return created;
    },

    updateSavingsPot: async (id, input) => {
      const updated = await repositories.savingsPots.updatePot(id, input);
      const [savingsPots, pendingOutboxCount] = await Promise.all([
        repositories.savingsPots.getAllPots({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ savingsPots, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    archiveSavingsPot: async (id) => {
      const updated = await repositories.savingsPots.archivePot(id);
      const [savingsPots, pendingOutboxCount] = await Promise.all([
        repositories.savingsPots.getAllPots({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ savingsPots, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    restoreSavingsPot: async (id) => {
      const updated = await repositories.savingsPots.restorePot(id);
      const [savingsPots, pendingOutboxCount] = await Promise.all([
        repositories.savingsPots.getAllPots({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ savingsPots, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    deleteSavingsPot: async (id) => {
      await repositories.savingsPots.deletePot(id);
      const [savingsPots, pendingOutboxCount] = await Promise.all([
        repositories.savingsPots.getAllPots({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ savingsPots, pendingOutboxCount });
      scheduleBackgroundSync();
    },

    allocateToPot: async (input) => {
      const created = await repositories.savingsPots.allocate(input);
      const [savingsPotOperations, savingsPots, pendingOutboxCount] = await Promise.all([
        repositories.savingsPots.getAllOperations(),
        repositories.savingsPots.getAllPots({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ savingsPotOperations, savingsPots, pendingOutboxCount });
      scheduleBackgroundSync();
      return created;
    },

    releaseFromPot: async (input) => {
      const created = await repositories.savingsPots.release(input);
      const [savingsPotOperations, savingsPots, pendingOutboxCount] = await Promise.all([
        repositories.savingsPots.getAllOperations(),
        repositories.savingsPots.getAllPots({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ savingsPotOperations, savingsPots, pendingOutboxCount });
      scheduleBackgroundSync();
      return created;
    },

    transferBetweenPots: async (input) => {
      const created = await repositories.savingsPots.transferBetweenPots(input);
      const [savingsPotOperations, savingsPots, pendingOutboxCount] = await Promise.all([
        repositories.savingsPots.getAllOperations(),
        repositories.savingsPots.getAllPots({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ savingsPotOperations, savingsPots, pendingOutboxCount });
      scheduleBackgroundSync();
      return created;
    },

    createCategory: async (input) => {
      const created = await repositories.categories.create(input);
      const [categories, pendingOutboxCount] = await Promise.all([
        repositories.categories.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ categories, pendingOutboxCount });
      scheduleBackgroundSync();
      return created;
    },

    updateCategory: async (id, input) => {
      const updated = await repositories.categories.update(id, input);
      const [categories, transactions, pendingOutboxCount] = await Promise.all([
        repositories.categories.getAll({ includeArchived: true }),
        repositories.transactions.getAll(),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ categories, transactions, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    createTag: async (input) => {
      const created = await repositories.tags.create(input);
      const [tags, pendingOutboxCount] = await Promise.all([
        repositories.tags.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ tags, pendingOutboxCount });
      scheduleBackgroundSync();
      return created;
    },

    updateTag: async (id, input) => {
      const updated = await repositories.tags.update(id, input);
      const [tags, pendingOutboxCount] = await Promise.all([
        repositories.tags.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ tags, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    deleteTag: async (id) => {
      await repositories.tags.delete(id);
      const [tags, transactions, pendingOutboxCount] = await Promise.all([
        repositories.tags.getAll({ includeArchived: true }),
        repositories.transactions.getAll(),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ tags, transactions, pendingOutboxCount });
      scheduleBackgroundSync();
    },

    createPaymentMethod: async (input) => {
      const created = await repositories.paymentMethods.create(input);
      const [paymentMethods, pendingOutboxCount] = await Promise.all([
        repositories.paymentMethods.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ paymentMethods, pendingOutboxCount });
      scheduleBackgroundSync();
      return created;
    },

    updatePaymentMethod: async (id, input) => {
      const updated = await repositories.paymentMethods.update(id, input);
      const [paymentMethods, pendingOutboxCount] = await Promise.all([
        repositories.paymentMethods.getAll({ includeArchived: true }),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ paymentMethods, pendingOutboxCount });
      scheduleBackgroundSync();
      return updated;
    },

    deletePaymentMethod: async (id) => {
      await repositories.paymentMethods.delete(id);
      const [paymentMethods, transactions, pendingOutboxCount] = await Promise.all([
        repositories.paymentMethods.getAll({ includeArchived: true }),
        repositories.transactions.getAll(),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ paymentMethods, transactions, pendingOutboxCount });
      scheduleBackgroundSync();
    },

    upsertBudget: async (input) => {
      const saved = await repositories.budgets.upsert(input);
      const [budgets, pendingOutboxCount] = await Promise.all([
        repositories.budgets.getAll(),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ budgets, pendingOutboxCount });
      scheduleBackgroundSync();
      return saved;
    },

    deleteBudget: async (id) => {
      await repositories.budgets.delete(id);
      const [budgets, pendingOutboxCount] = await Promise.all([
        repositories.budgets.getAll(),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ budgets, pendingOutboxCount });
      scheduleBackgroundSync();
    },

    addNotification: async (input) => {
      const created = await repositories.notifications.create(input);
      const notifications = await repositories.notifications.getAll();
      set({ notifications });
      return created;
    },

    markNotificationRead: async (id) => {
      await repositories.notifications.markAsRead(id);
      const notifications = await repositories.notifications.getAll();
      set({ notifications });
    },

    markNotificationUnread: async (id) => {
      await repositories.notifications.markAsUnread(id);
      const notifications = await repositories.notifications.getAll();
      set({ notifications });
    },

    markAllNotificationsRead: async () => {
      await repositories.notifications.markAllAsRead();
      const notifications = await repositories.notifications.getAll();
      set({ notifications });
    },

    deleteNotification: async (id) => {
      await repositories.notifications.delete(id);
      const notifications = await repositories.notifications.getAll();
      set({ notifications });
    },

    restoreBackup: async (payload, mode) => {
      const prevState = get();
      const previousImagePaths =
        mode === 'replace'
          ? [
              prevState.settings.profileAvatar,
              ...prevState.categories.map((c) => c.imageUri),
              ...prevState.paymentMethods.map((pm) => pm.imageUri),
            ].filter((p): p is string => Boolean(p))
          : [];
      const materialized = materializeBackupMediaAssets(payload);
      const result = await repositories.backup.restoreFromBackup(materialized, mode);
      if (mode === 'replace' && previousImagePaths.length > 0) {
        const nextImagePaths = new Set<string>(
          [
            materialized.settings.profileAvatar,
            ...materialized.categories.map((c) => c.imageUri),
            ...(materialized.paymentMethods ?? []).map((pm) => pm.imageUri),
          ].filter((p): p is string => Boolean(p)),
        );
        for (const oldPath of previousImagePaths) {
          if (!nextImagePaths.has(oldPath)) {
            deleteStoredImage(oldPath);
          }
        }
      }
      await repositories.notifications.create({
        type: 'backup',
        title: 'Backup restored',
        body: `Restored ${result.transactionsInserted} transaction(s) in ${mode} mode.`,
      });
      const snapshot = await loadSnapshot();
      set({ ...snapshot, error: null });
      void trackAnalyticsEvent('backup_completed', { mode });
      scheduleBackgroundSync();
      return result;
    },

    clearAllLocalData: async () => {
      set({ isLoading: true, error: null });
      try {
        await repositories.backup.clearAllData();
        clearAllStoredImages();
        try {
          await Promise.all([
            AsyncStorage.removeItem(HOME_SIGNIN_REMINDER_DISMISSED_KEY),
            AsyncStorage.removeItem(TRANSACTIONS_SIGNIN_REMINDER_DISMISSED_KEY),
            AsyncStorage.removeItem(LAST_USED_ACCOUNT_BY_TYPE_CURRENCY_KEY),
            clearSmartDefaults(),
          ]);
        } catch {
          // Non-fatal
        }
        let snapshot = await loadSnapshot();
        const detectedCurrency = detectDeviceCurrencyCode(snapshot.currencies);
        const updatedSettings = await repositories.settings.update({
          currencyCode: detectedCurrency,
          openingBalanceCurrencyCode: detectedCurrency,
          currencyInitialized: true,
        });
        await repositories.accounts.setupOnboardingAccount({
          currencyCode: detectedCurrency,
        });
        const refreshedAccounts = await repositories.accounts.getAll({
          includeArchived: true,
        });
        snapshot = { ...snapshot, settings: updatedSettings, accounts: refreshedAccounts };

        set({
          ...snapshot,
          transactionDraft: null,
          onboardingCurrencyCode: null,
          accountDraftCurrency: null,
          openingBalanceDraft: null,
          transactionFilters: createDefaultTransactionFilters(),
          homeSignInReminderDismissed: false,
          transactionsSignInReminderDismissed: false,
          lastUsedAccountByTypeCurrency: {},
          smartDefaults: createEmptySmartDefaultsState(),
          isLoading: false,
        });
      } catch {
        set({
          isLoading: false,
          error: 'Unable to clear local data.',
        });
        throw new Error('Unable to clear local data.');
      }
    },

    applySignedInSession: async (profile, options) => {
      if (!get().isInitialized) {
        await get().initializeApp();
      }
      const source: AuthSessionSource = options?.source ?? 'session_restore';
      const [syncStateBefore, notificationsBefore, linkCheck] = await Promise.all([
        repositories.sync.getSyncState(),
        repositories.notifications.getAll(),
        inspectAccountLinkState(profile.userId),
      ]);

      const remoteAccountExisted =
        source === 'explicit_sign_in'
          ? await checkRemoteAccountExists(profile.userId)
          : null;

      if (linkCheck.status === 'account_mismatch') {
        await repositories.sync.updateSyncState({
          syncStatus: 'needs_account_switch',
        });
        const syncState = await repositories.sync.getSyncState();
        set({
          authUser: profile,
          syncState,
          accountSwitchConflict: {
            newProfile: profile,
            previousUserId: linkCheck.previousUserId,
            previousUserEmail: linkCheck.previousUserEmail,
            hasLocalData: linkCheck.hasLocalData,
            pendingOutboxCount: linkCheck.pendingOutboxCount,
            source,
            remoteAccountExisted,
          },
        });
        return;
      }

      const remoteProfile = await fetchRemoteProfileRow(profile.userId);
      const localSettings = await repositories.settings.get();
      const reconciledPatch = reconcileLocalAndRemoteProfile({
        localSettings,
        remoteProfile,
        authProfile: profile,
      });
      if (Object.keys(reconciledPatch).length > 0) {
        const updatedSettings = await repositories.settings.update(reconciledPatch);
        set({ settings: updatedSettings });
      }

      set({ authUser: profile, accountSwitchConflict: null });

      try {
        if (linkCheck.status === 'needs_link') {
          await linkLocalWorkspaceToUser({
            userId: profile.userId,
            email: profile.email,
          });
        } else {
          await runSyncCycle(profile.userId);
        }
      } catch (syncError) {
        if (typeof __DEV__ !== 'undefined' && __DEV__) {
          const msg = syncError instanceof Error ? syncError.message : 'sync_error';
          console.warn(`[GoogleAuth] Post-sign-in sync skipped: ${msg}`);
        }
      }

      const notifDecision = decideAccountSignInNotification({
        source,
        userId: profile.userId,
        previousLinkedUserId: syncStateBefore.linkedUserId,
        alreadyWelcomedLocally: notificationsBefore.some(
          (n) => n.metadataJson === buildWelcomeDedupeKey(profile.userId),
        ),
        remoteAccountExisted,
        createdAt: profile.createdAt,
        lastSignInAt: profile.lastSignInAt,
      });
      if (notifDecision) {
        await repositories.notifications.create(notifDecision);
      }

      const [snapshot, entitlement] = await Promise.all([
        loadSnapshot(),
        refreshUserEntitlement(profile.userId),
      ]);
      await repositories.sync.saveEntitlementCache(entitlement);
      set({ ...snapshot, entitlement, authUser: profile });
    },

    signInWithGoogle: async () => {
      if (get().authBusy) {
        return { status: 'error', message: 'Sign-in is already in progress.' };
      }
      set({ authBusy: true });
      try {
        const result = await signInWithGoogleAccount();
        if (result.status === 'success') {
          await get().applySignedInSession(result.profile, { source: 'explicit_sign_in' });
          void trackAnalyticsEvent('google_sign_in_completed');
        }
        return result;
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim()
            ? err.message
            : 'Unable to complete Google sign-in. Please try again.';
        if (typeof __DEV__ !== 'undefined' && __DEV__) {
          console.warn(`[GoogleAuth] signInWithGoogle store error: ${message}`);
        }
        return { status: 'error', message };
      } finally {
        set({ authBusy: false });
      }
    },

    confirmAccountSwitchReplace: async () => {
      const conflict = get().accountSwitchConflict;
      if (!conflict) return;

      set({ authBusy: true });
      try {
        await switchWorkspaceAccountAndSync({
          userId: conflict.newProfile.userId,
          email: conflict.newProfile.email,
        });
        const currentSettings = await repositories.settings.get();
        const fallbackPatch = buildGoogleFallbackProfilePatch(
          currentSettings,
          conflict.newProfile,
        );
        await repositories.settings.update({
          ...fallbackPatch,
          onboardingCompleted: true,
        });

        const notifDecision = decideAccountSignInNotification({
          source: conflict.source ?? 'session_restore',
          userId: conflict.newProfile.userId,
          previousLinkedUserId: null,
          alreadyWelcomedLocally: false,
          remoteAccountExisted: conflict.remoteAccountExisted ?? null,
          createdAt: conflict.newProfile.createdAt,
          lastSignInAt: conflict.newProfile.lastSignInAt,
        });
        if (notifDecision) {
          await repositories.notifications.create(notifDecision);
        }

        try {
          await Promise.all([
            AsyncStorage.removeItem(LAST_USED_ACCOUNT_BY_TYPE_CURRENCY_KEY),
            clearSmartDefaults(),
          ]);
        } catch {
          // Non-fatal
        }
        const [snapshot, entitlement] = await Promise.all([
          loadSnapshot(),
          refreshUserEntitlement(conflict.newProfile.userId),
        ]);
        set({
          ...snapshot,
          entitlement,
          authUser: conflict.newProfile,
          accountSwitchConflict: null,
          lastUsedAccountByTypeCurrency: {},
          smartDefaults: createEmptySmartDefaultsState(),
        });
      } finally {
        set({ authBusy: false });
      }
    },

    cancelAccountSwitch: async () => {
      set({ authBusy: true });
      try {
        await signOutGoogleAndSupabase();
        const [syncState, pendingOutboxCount] = await Promise.all([
          repositories.sync.updateSyncState({
            syncStatus: 'idle',
            lastError: null,
          }),
          repositories.sync.getPendingOutboxCount(),
        ]);
        set({
          authUser: null,
          accountSwitchConflict: null,
          syncState,
          pendingOutboxCount,
        });
      } finally {
        set({ authBusy: false });
      }
    },

    syncNow: async () => {
      const { authUser, accountSwitchConflict, syncState } = get();
      if (!authUser || accountSwitchConflict) {
        return { status: 'skipped', pushedCount: 0, pulledCount: 0 };
      }
      if (syncState.linkedUserId && syncState.linkedUserId !== authUser.userId) {
        return { status: 'skipped', pushedCount: 0, pulledCount: 0 };
      }

      set((state) => ({
        syncState: { ...state.syncState, syncStatus: 'syncing', lastError: null },
      }));
      void trackAnalyticsEvent('sync_started');

      const result = await runSyncCycle(authUser.userId);
      const snapshot = await loadSnapshot();
      set({ ...snapshot });

      if (result.status === 'synced') {
        void trackAnalyticsEvent('sync_completed', {
          pushed_count: result.pushedCount,
          pulled_count: result.pulledCount,
        });
      } else if (result.status === 'error') {
        void trackAnalyticsEvent('sync_failed');
      }

      return result;
    },

    resolveSyncConflict: async ({ conflictId, resolution }) => {
      if (!repositories.sync.resolveSyncConflict) {
        throw new Error('Conflict resolution is unavailable.');
      }
      const resolved = await repositories.sync.resolveSyncConflict({
        conflictId,
        resolution,
      });
      const [transactions, openSyncConflicts, pendingOutboxCount] = await Promise.all([
        repositories.transactions.getAll(),
        repositories.sync.getOpenSyncConflicts
          ? repositories.sync.getOpenSyncConflicts()
          : Promise.resolve([]),
        repositories.sync.getPendingOutboxCount(),
      ]);
      set({ transactions, openSyncConflicts, pendingOutboxCount });
      scheduleBackgroundSync();
      return resolved;
    },

    signOutCloud: async () => {
      set({ authBusy: true });
      try {
        await signOutGoogleAndSupabase();
        const entitlement = await refreshUserEntitlement(null);
        const syncState = await repositories.sync.updateSyncState({
          syncStatus: 'idle',
          lastError: null,
        });
        set({
          authUser: null,
          accountSwitchConflict: null,
          entitlement,
          syncState,
        });
      } finally {
        set({ authBusy: false });
      }
    },

    deleteAccountAndData: async () => {
      if (get().authBusy) return;
      set({ authBusy: true, error: null });
      try {
        await waitForInFlightSync();
        const currentAuthUser = get().authUser;
        if (currentAuthUser) {
          await deleteRemoteUserAccount(currentAuthUser.userId);
        }

        await signOutGoogleAndSupabase();
        await repositories.backup.clearAllData();
        clearAllStoredImages();

        await repositories.sync.updateSyncState({
          linkedUserId: null,
          linkedUserEmail: null,
          migrationCompletedAt: null,
          lastSyncedAt: null,
          lastError: null,
          syncStatus: 'idle',
          cursors: {},
        });
        await repositories.sync.saveEntitlementCache(DEFAULT_FREE_ENTITLEMENT);
        try {
          await Promise.all([
            AsyncStorage.removeItem(HOME_SIGNIN_REMINDER_DISMISSED_KEY),
            AsyncStorage.removeItem(TRANSACTIONS_SIGNIN_REMINDER_DISMISSED_KEY),
            AsyncStorage.removeItem(LAST_USED_ACCOUNT_BY_TYPE_CURRENCY_KEY),
            clearSmartDefaults(),
          ]);
        } catch {
          // Non-fatal
        }

        let snapshot = await loadSnapshot();
        const detectedCurrency = detectDeviceCurrencyCode(snapshot.currencies);
        const updatedSettings = await repositories.settings.update({
          currencyCode: detectedCurrency,
          openingBalanceCurrencyCode: detectedCurrency,
          currencyInitialized: true,
        });
        await repositories.accounts.setupOnboardingAccount({
          currencyCode: detectedCurrency,
        });
        const refreshedAccounts = await repositories.accounts.getAll({
          includeArchived: true,
        });
        snapshot = { ...snapshot, settings: updatedSettings, accounts: refreshedAccounts };

        set({
          ...snapshot,
          authUser: null,
          accountSwitchConflict: null,
          entitlement: DEFAULT_FREE_ENTITLEMENT,
          transactionDraft: null,
          onboardingCurrencyCode: null,
          accountDraftCurrency: null,
          openingBalanceDraft: null,
          transactionFilters: createDefaultTransactionFilters(),
          homeSignInReminderDismissed: false,
          transactionsSignInReminderDismissed: false,
          lastUsedAccountByTypeCurrency: {},
          smartDefaults: createEmptySmartDefaultsState(),
        });
      } finally {
        set({ authBusy: false });
      }
    },
  };
});
