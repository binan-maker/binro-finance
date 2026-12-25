import type { CurrencyConfig } from '@/constants/currencies';

import type {
  Account,
  AccountType,
  AppNotification,
  AppSettings,
  Budget,
  BudgetPeriod,
  Category,
  CategoryType,
  DateFormatPreference,
  EntitlementStatus,
  EntitlementTier,
  GenderOption,
  NotificationType,
  PaymentMethodRecord,
  SavingsPot,
  SavingsPotOperation,
  SavingsPotOperationType,
  SyncConflictDirection,
  SyncConflictReasonCode,
  SyncConflictRecord,
  SyncConflictResolution,
  SyncConflictStatus,
  SyncEntityType,
  SyncOperationType,
  SyncStateSnapshot,
  SyncStatus,
  Tag,
  TaxType,
  ThemePreference,
  Transaction,
  TransactionTaxComponent,
  TransactionTaxInput,
  TransactionTaxSyncRecord,
  TransactionType,
  Transfer,
  TransferKind,
  UserEntitlement,
} from './models';

export interface AccountRow {
  id: string;
  name: string;
  type: AccountType;
  is_savings_account: number | null;
  currency_code: string;
  opening_balance_minor: number;
  opening_debt_minor: number;
  credit_limit_minor: number | null;
  icon: string | null;
  color: string | null;
  include_in_net_worth: number | null;
  is_default: number | null;
  is_archived: number | null;
  sort_order: number | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface TransactionRow {
  id: string;
  type: TransactionType;
  title: string;
  amount_minor: number;
  currency_code: string | null;
  account_id?: string | null;
  category_id: string | null;
  category_name_snapshot: string | null;
  payment_method_id: string | null;
  payment_method: string | null;
  transaction_date: string;
  note: string | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface TransferRow {
  id: string;
  kind: TransferKind;
  from_account_id: string;
  to_account_id: string;
  amount_minor: number;
  currency_code: string;
  transfer_date: string;
  note: string | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface SavingsPotRow {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  color: string | null;
  currency_code: string;
  target_amount_minor: number | null;
  target_date: string | null;
  linked_account_id: string | null;
  sort_order: number | null;
  is_archived: number | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface SavingsPotOperationRow {
  id: string;
  operation_type: SavingsPotOperationType;
  source_pot_id: string | null;
  destination_pot_id: string | null;
  source_account_id: string;
  transaction_id?: string | null;
  amount_minor: number;
  currency_code: string;
  operation_date: string;
  note: string | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CategoryRow {
  id: string;
  name: string;
  type: CategoryType;
  parent_id: string | null;
  icon: string | null;
  color: string | null;
  image_uri?: string | null;
  is_default: number | null;
  is_archived: number | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface TagRow {
  id: string;
  name: string;
  color: string | null;
  is_archived?: number | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface TransactionTagRow {
  transaction_id: string;
  tag_id: string;
  deleted_at?: string | null;
  updated_at?: string | null;
}

export interface TransactionTaxRow {
  id: string;
  transaction_id: string;
  tax_type: TaxType;
  custom_name: string | null;
  custom_name_key: string | null;
  amount_minor: number;
  sort_order: number;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface SyncConflictRow {
  id: string;
  entity_type: 'transaction_tax' | 'transaction';
  entity_id: string;
  transaction_id: string;
  direction: SyncConflictDirection;
  reason_code: SyncConflictReasonCode;
  message: string;
  local_payload_json: string;
  remote_payload_json: string | null;
  payload_hash: string;
  status: SyncConflictStatus;
  resolution: SyncConflictResolution | null;
  attempt_count: number;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

export interface PaymentMethodRow {
  id: string;
  name: string;
  icon: string | null;
  image_uri?: string | null;
  is_builtin: number | null;
  is_archived: number | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CurrencyCatalogRow {
  code: string;
  name: string;
  symbol: string;
  minor_units: number;
  updated_at: string;
}

export interface BudgetRow {
  id: string;
  amount_minor: number;
  currency_code: string | null;
  period: BudgetPeriod;
  month: number;
  year: number;
  start_date?: string | null;
  category_id: string | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface AppSettingsRow {
  id: number;
  currency_code: string;
  opening_balance_minor: number;
  opening_balance_currency_code: string | null;
  theme: ThemePreference;
  date_format: DateFormatPreference;
  onboarding_completed: number;
  profile_name?: string | null;
  profile_bio?: string | null;
  profile_avatar?: string | null;
  currency_initialized?: number | null;
  show_home_budget_shortcut?: number | null;
  gender?: GenderOption | null;
  date_of_birth?: string | null;
  google_name?: string | null;
  google_email?: string | null;
  google_avatar_url?: string | null;
  profile_completed_at?: string | null;
  updated_at?: string | null;
}

export interface NotificationRow {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  is_read: number;
  metadata_json: string | null;
  created_at: string;
}

export interface SyncStateRow {
  id: number;
  linked_user_id: string | null;
  linked_user_email: string | null;
  migration_completed_at: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  sync_status: SyncStatus;
  cursors_json: string | null;
  anonymous_install_id: string | null;
}

export interface SyncOutboxRow {
  id: string;
  workspace_user_id: string | null;
  entity_type: SyncEntityType;
  entity_id: string;
  operation: SyncOperationType;
  payload_json: string | null;
  local_updated_at: string;
  retry_count: number;
  next_retry_at: string | null;
  last_error: string | null;
  status: 'pending' | 'processing' | 'failed';
  created_at: string;
}

export interface MediaSyncMapRow {
  local_path: string;
  entity_type: 'profile' | 'category' | 'payment_method';
  entity_id: string;
  remote_path: string | null;
  user_id: string | null;
  content_hash: string | null;
  sync_state: 'pending_upload' | 'synced' | 'pending_delete';
  updated_at: string;
}

export interface EntitlementCacheRow {
  id: number;
  user_id: string | null;
  tier: EntitlementTier;
  status: EntitlementStatus;
  expires_at: string | null;
  source: string;
  updated_at: string | null;
}

export interface CreateAccountInput {
  id?: string;
  name: string;
  type: AccountType;
  isSavingsAccount?: boolean;
  currencyCode: string;
  openingBalanceMinor?: number;
  openingDebtMinor?: number;
  creditLimitMinor?: number | null;
  icon?: string;
  color?: string;
  includeInNetWorth?: boolean;
  isDefault?: boolean;
  sortOrder?: number;
}

export interface UpdateAccountInput {
  name?: string;
  type?: AccountType;
  isSavingsAccount?: boolean;
  currencyCode?: string; // validated immutable in repository
  openingBalanceMinor?: number;
  openingDebtMinor?: number;
  creditLimitMinor?: number | null;
  icon?: string;
  color?: string;
  includeInNetWorth?: boolean;
  isDefault?: boolean;
  isArchived?: boolean;
  sortOrder?: number;
}

export interface CreateTransactionInput {
  id?: string;
  type: TransactionType;
  title: string;
  amountMinor: number;
  currencyCode: string;
  accountId?: string | null;
  savingsPotId?: string | null;
  requireExplicitAccount?: boolean;
  ownerUserId?: string | null;
  categoryId: string | null;
  categoryNameSnapshot: string;
  paymentMethodId?: string | null;
  paymentMethod: string;
  tagIds?: string[];
  taxComponents?: TransactionTaxInput[];
  transactionDate: string;
  note?: string | null;
}

export interface UpdateTransactionInput {
  type?: TransactionType;
  title?: string;
  amountMinor?: number;
  currencyCode?: string;
  accountId?: string | null;
  savingsPotId?: string | null;
  ownerUserId?: string | null;
  categoryId?: string | null;
  categoryNameSnapshot?: string;
  paymentMethodId?: string | null;
  paymentMethod?: string;
  tagIds?: string[];
  taxComponents?: TransactionTaxInput[];
  transactionDate?: string;
  note?: string | null;
}

export interface TransactionFilters {
  type?: TransactionType | 'all';
  search?: string;
  startDate?: string;
  endDate?: string;
  accountId?: string;
  categoryId?: string;
  tagId?: string;
  tagIds?: string[];
  currencyCode?: string;
  paymentMethodId?: string;
  paymentMethod?: string | 'all';
  limit?: number;
  offset?: number;
}

export interface CreateTransferInput {
  id?: string;
  kind: TransferKind;
  fromAccountId: string;
  toAccountId: string;
  amountMinor: number;
  currencyCode: string;
  transferDate: string;
  note?: string | null;
  ownerUserId?: string | null;
}

export interface UpdateTransferInput {
  fromAccountId?: string;
  toAccountId?: string;
  amountMinor?: number;
  transferDate?: string;
  note?: string | null;
  ownerUserId?: string | null;
}

export interface TransferFilters {
  kind?: TransferKind | 'all';
  accountId?: string;
  currencyCode?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
  offset?: number;
}

export interface CreateSavingsPotInput {
  id?: string;
  name: string;
  description?: string | null;
  icon?: string;
  color?: string;
  currencyCode: string;
  targetAmountMinor?: number | null;
  targetDate?: string | null;
  linkedAccountId?: string | null;
  sortOrder?: number;
}

export interface UpdateSavingsPotInput {
  name?: string;
  description?: string | null;
  icon?: string;
  color?: string;
  currencyCode?: string; // validated immutable once operations exist
  targetAmountMinor?: number | null;
  targetDate?: string | null;
  linkedAccountId?: string | null;
  isArchived?: boolean;
  sortOrder?: number;
}

export interface AllocateToPotInput {
  id?: string;
  potId: string;
  sourceAccountId: string;
  amountMinor: number;
  currencyCode: string;
  operationDate: string;
  note?: string | null;
  ownerUserId?: string | null;
}

export interface ReleaseFromPotInput {
  id?: string;
  potId: string;
  destinationAccountId: string;
  amountMinor: number;
  currencyCode: string;
  operationDate: string;
  note?: string | null;
  ownerUserId?: string | null;
}

export interface TransferBetweenPotsInput {
  id?: string;
  sourcePotId: string;
  destinationPotId: string;
  sourceAccountId: string;
  amountMinor: number;
  currencyCode: string;
  operationDate: string;
  note?: string | null;
  ownerUserId?: string | null;
}

export interface SavingsPotOperationFilters {
  potId?: string;
  accountId?: string;
  transactionId?: string;
  operationType?: SavingsPotOperationType | 'all';
  currencyCode?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
  offset?: number;
}

export interface CreateCategoryInput {
  id?: string;
  name: string;
  type: CategoryType;
  parentId?: string | null;
  icon: string;
  color: string;
  imageUri?: string | null;
  isDefault?: boolean;
}

export interface UpdateCategoryInput {
  name?: string;
  parentId?: string | null;
  icon?: string;
  color?: string;
  imageUri?: string | null;
  isArchived?: boolean;
}

export interface CreateTagInput {
  id?: string;
  name: string;
  color: string;
}

export interface UpdateTagInput {
  name?: string;
  color?: string;
  isArchived?: boolean;
}

export interface CreatePaymentMethodInput {
  id?: string;
  name: string;
  icon?: string;
  imageUri?: string | null;
  isBuiltin?: boolean;
}

export interface UpdatePaymentMethodInput {
  name?: string;
  icon?: string;
  imageUri?: string | null;
  isArchived?: boolean;
}

export interface UpsertBudgetInput {
  id?: string;
  amountMinor: number;
  currencyCode?: string;
  period?: BudgetPeriod;
  month: number;
  year: number;
  startDate?: string | null;
  categoryId: string | null;
}

export interface UpdateSettingsInput {
  currencyCode?: string;
  openingBalanceMinor?: number;
  openingBalanceCurrencyCode?: string;
  theme?: ThemePreference;
  dateFormat?: DateFormatPreference;
  onboardingCompleted?: boolean;
  profileName?: string | null;
  profileBio?: string | null;
  profileAvatar?: string | null;
  currencyInitialized?: boolean;
  showHomeBudgetShortcut?: boolean;
  gender?: GenderOption | null;
  dateOfBirth?: string | null;
  googleName?: string | null;
  googleEmail?: string | null;
  googleAvatarUrl?: string | null;
  profileCompletedAt?: string | null;
}

export interface CreateNotificationInput {
  id?: string;
  type: NotificationType;
  title: string;
  body: string;
  metadataJson?: string | null;
}

export interface BackupMediaAsset {
  mimeType: string;
  base64: string;
}

export interface BackupPayload {
  schemaVersion: number;
  exportedAt: string;
  appVersion: string;
  settings: AppSettings;
  accounts?: Account[];
  savingsPots?: SavingsPot[];
  categories: Category[];
  tags?: Tag[];
  paymentMethods?: PaymentMethodRecord[];
  budgets: Budget[];
  transactions: Transaction[];
  transactionTaxes?: TransactionTaxComponent[];
  transfers?: Transfer[];
  savingsPotOperations?: SavingsPotOperation[];
  notifications?: AppNotification[];
  mediaAssets?: Record<string, BackupMediaAsset>;
}

export interface RestoreResult {
  accountsInserted?: number;
  accountsSkipped?: number;
  savingsPotsInserted?: number;
  savingsPotsSkipped?: number;
  transfersInserted?: number;
  transfersSkipped?: number;
  savingsPotOperationsInserted?: number;
  savingsPotOperationsSkipped?: number;
  categoriesInserted: number;
  categoriesSkipped: number;
  tagsInserted: number;
  tagsSkipped: number;
  paymentMethodsInserted: number;
  paymentMethodsSkipped: number;
  budgetsInserted: number;
  budgetsSkipped: number;
  transactionsInserted: number;
  transactionsSkipped: number;
  transactionTaxesInserted?: number;
  transactionTaxesSkipped?: number;
}

export interface IAccountRepository {
  getAll(options?: { includeArchived?: boolean; currencyCode?: string }): Promise<Account[]>;
  getById(id: string): Promise<Account | null>;
  getDefaultByCurrency(currencyCode: string): Promise<Account | null>;
  ensureDefaultForCurrency(
    currencyCode: string,
    options?: { initialBalanceMinor?: number; name?: string },
  ): Promise<Account>;
  setupOnboardingAccount(params: {
    currencyCode: string;
    openingBalanceMinor?: number;
  }): Promise<Account>;
  create(input: CreateAccountInput): Promise<Account>;
  update(id: string, input: UpdateAccountInput): Promise<Account>;
  setDefault(id: string): Promise<Account>;
  archive(id: string, replacementDefaultAccountId?: string): Promise<Account>;
  restore(id: string): Promise<Account>;
  delete(id: string): Promise<void>;
}

export interface ITransactionRepository {
  getAll(filters?: TransactionFilters): Promise<Transaction[]>;
  getById(id: string): Promise<Transaction | null>;
  getByDate(date: string): Promise<Transaction[]>;
  getByDateRange(startDate: string, endDate: string): Promise<Transaction[]>;
  create(input: CreateTransactionInput): Promise<Transaction>;
  update(id: string, input: UpdateTransactionInput): Promise<Transaction>;
  delete(id: string): Promise<void>;
}

export interface ITransferRepository {
  getAll(filters?: TransferFilters): Promise<Transfer[]>;
  getById(id: string): Promise<Transfer | null>;
  create(input: CreateTransferInput): Promise<Transfer>;
  update(id: string, input: UpdateTransferInput): Promise<Transfer>;
  delete(id: string): Promise<void>;
}

export interface ISavingsPotRepository {
  getAllPots(options?: { includeArchived?: boolean; currencyCode?: string }): Promise<SavingsPot[]>;
  getPotById(id: string): Promise<SavingsPot | null>;
  getAllOperations(filters?: SavingsPotOperationFilters): Promise<SavingsPotOperation[]>;
  getOperationById(id: string): Promise<SavingsPotOperation | null>;
  createPot(input: CreateSavingsPotInput): Promise<SavingsPot>;
  updatePot(id: string, input: UpdateSavingsPotInput): Promise<SavingsPot>;
  archivePot(id: string): Promise<SavingsPot>;
  restorePot(id: string): Promise<SavingsPot>;
  deletePot(id: string): Promise<void>;
  allocate(input: AllocateToPotInput): Promise<SavingsPotOperation>;
  release(input: ReleaseFromPotInput): Promise<SavingsPotOperation>;
  transferBetweenPots(input: TransferBetweenPotsInput): Promise<SavingsPotOperation>;
}

export interface ICategoryRepository {
  getAll(options?: { type?: CategoryType; includeArchived?: boolean }): Promise<Category[]>;
  getById(id: string): Promise<Category | null>;
  create(input: CreateCategoryInput): Promise<Category>;
  update(id: string, input: UpdateCategoryInput): Promise<Category>;
}

export interface ITagRepository {
  getAll(options?: { includeArchived?: boolean }): Promise<Tag[]>;
  getById(id: string): Promise<Tag | null>;
  create(input: CreateTagInput): Promise<Tag>;
  update(id: string, input: UpdateTagInput): Promise<Tag>;
  delete(id: string): Promise<void>;
}

export interface IPaymentMethodRepository {
  getAll(options?: { includeArchived?: boolean }): Promise<PaymentMethodRecord[]>;
  getById(id: string): Promise<PaymentMethodRecord | null>;
  create(input: CreatePaymentMethodInput): Promise<PaymentMethodRecord>;
  update(id: string, input: UpdatePaymentMethodInput): Promise<PaymentMethodRecord>;
  delete(id: string): Promise<void>;
}

export interface ICurrencyRepository {
  getAll(): Promise<CurrencyConfig[]>;
  upsertMany(currencies: readonly CurrencyConfig[]): Promise<void>;
}

export interface IBudgetRepository {
  getByMonthYear(month: number, year: number): Promise<Budget[]>;
  getAll(): Promise<Budget[]>;
  upsert(input: UpsertBudgetInput): Promise<Budget>;
  delete(id: string): Promise<void>;
}

export interface ISettingsRepository {
  get(): Promise<AppSettings>;
  update(input: UpdateSettingsInput): Promise<AppSettings>;
}

export interface INotificationRepository {
  getAll(): Promise<AppNotification[]>;
  create(input: CreateNotificationInput): Promise<AppNotification>;
  markAsRead(id: string): Promise<void>;
  markAsUnread(id: string): Promise<void>;
  markAllAsRead(): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface IBackupRepository {
  exportAll(appVersion: string): Promise<BackupPayload>;
  restoreFromBackup(payload: BackupPayload, mode: 'merge' | 'replace'): Promise<RestoreResult>;
  clearAllData(): Promise<void>;
}

export interface ISyncRepository {
  getSyncState(): Promise<SyncStateSnapshot>;
  updateSyncState(patch: Partial<SyncStateSnapshot>): Promise<SyncStateSnapshot>;
  getPendingOutbox(userId: string, limit?: number): Promise<SyncOutboxRow[]>;
  getPendingOutboxCount(userId?: string | null): Promise<number>;
  markOutboxFailed(id: string, error: string, nextRetryAt: string): Promise<void>;
  removeOutboxItems(ids: readonly string[]): Promise<void>;
  clearOutboxForOtherUser(activeUserId: string): Promise<void>;
  getEntitlementCache(): Promise<UserEntitlement>;
  saveEntitlementCache(entitlement: UserEntitlement): Promise<void>;
  hasUserFinancialData(): Promise<boolean>;
  getPendingTombstonedPotSpendOpsForTransactions?(
    userId: string,
    transactionIds: readonly string[],
  ): Promise<(SavingsPotOperation & { deletedAt: string | null })[]>;
  getPendingTombstonedTaxesForTransactions?(
    userId: string,
    transactionIds: readonly string[],
  ): Promise<TransactionTaxSyncRecord[]>;
  getAllTaxRecordsForTransactions?(
    transactionIds: readonly string[],
  ): Promise<TransactionTaxSyncRecord[]>;
  getPendingTaxOutboxForTransactions?(
    userId: string,
    transactionIds: readonly string[],
  ): Promise<{ outboxItems: SyncOutboxRow[]; taxes: TransactionTaxSyncRecord[] }>;
  getRemoteActiveTaxIds?(transactionIds: readonly string[]): Promise<Map<string, string[]>>;
  replaceRemoteActiveTaxIds?(transactionId: string, activeIds: readonly string[]): Promise<void>;
  upsertRemoteActiveTaxId?(transactionId: string, taxId: string, isActive: boolean): Promise<void>;
  deferOutboxItems?(ids: readonly string[], nextRetryAt: string): Promise<void>;
  resetStaleProcessingOutbox?(): Promise<void>;
  getOpenSyncConflicts?(): Promise<SyncConflictRecord[]>;
  getOpenSyncConflictsForTransaction?(transactionId: string): Promise<SyncConflictRecord[]>;
  recordSyncConflict?(input: {
    entityType: 'transaction_tax' | 'transaction';
    entityId: string;
    transactionId: string;
    direction: SyncConflictDirection;
    reasonCode: SyncConflictReasonCode;
    message: string;
    localPayload: import('./models').TaxConflictSnapshot;
    remotePayload: import('./models').TaxConflictSnapshot | null;
    timestamp?: string;
  }): Promise<SyncConflictRecord | null>;
  applyPushTaxRejectionAtomic?(params: {
    outboxIds: readonly string[];
    conflict: {
      entityType: 'transaction_tax' | 'transaction';
      entityId: string;
      transactionId: string;
      direction: SyncConflictDirection;
      reasonCode: SyncConflictReasonCode;
      message: string;
      localPayload: import('./models').TaxConflictSnapshot;
      remotePayload: import('./models').TaxConflictSnapshot | null;
      timestamp?: string;
    };
    authoritativeRemoteTransaction?: Omit<Transaction, 'tagIds'> & { deletedAt: string | null } | null;
    authoritativeRemoteTaxes?: TransactionTaxSyncRecord[];
  }): Promise<SyncConflictRecord | null>;
  resolveSyncConflict?(params: {
    conflictId: string;
    resolution: SyncConflictResolution;
    updatedAt?: string;
  }): Promise<SyncConflictRecord>;
  pruneResolvedSyncConflicts?(olderThanDays?: number): Promise<number>;
}
