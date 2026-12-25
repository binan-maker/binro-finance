export type TransactionType = 'income' | 'expense';

export type CategoryType = 'income' | 'expense';

export type PaymentMethod = string;

export type ThemePreference = 'system' | 'light' | 'dark';

export type DateFormatPreference =
  | 'YYYY-MM-DD'
  | 'DD/MM/YYYY'
  | 'MM/DD/YYYY'
  | 'DD MMM YYYY';

export type BudgetPeriod = 'monthly' | 'biweekly' | 'yearly';

export type NotificationType = 'backup' | 'budget_alert' | 'system';

export type GenderOption =
  | 'prefer_not_to_say'
  | 'female'
  | 'male'
  | 'non_binary'
  | 'other';

export type SyncStatus =
  | 'idle'
  | 'syncing'
  | 'offline'
  | 'error'
  | 'pending_link'
  | 'needs_account_switch';

export type SyncEntityType =
  | 'profile'
  | 'settings'
  | 'account'
  | 'savings_pot'
  | 'transfer'
  | 'savings_pot_operation'
  | 'category'
  | 'payment_method'
  | 'tag'
  | 'transaction'
  | 'transaction_tax'
  | 'transaction_tag'
  | 'budget';

export type SyncOperationType = 'upsert' | 'delete';

export type AccountType = 'cash' | 'bank' | 'wallet' | 'credit_card';

export interface Account {
  id: string;
  name: string;
  type: AccountType;
  isSavingsAccount: boolean;
  currencyCode: string;
  openingBalanceMinor: number;
  openingDebtMinor: number;
  creditLimitMinor: number | null;
  icon: string;
  color: string;
  includeInNetWorth: boolean;
  isDefault: boolean;
  isArchived: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export type TransferKind = 'transfer' | 'credit_card_repayment';

export interface Transfer {
  id: string;
  kind: TransferKind;
  fromAccountId: string;
  toAccountId: string;
  amountMinor: number;
  currencyCode: string;
  transferDate: string; // YYYY-MM-DD
  note: string | null;
  createdAt: string; // ISO-8601 UTC timestamp
  updatedAt: string; // ISO-8601 UTC timestamp
}

export type SavingsPotOperationType =
  | 'allocation'
  | 'release'
  | 'pot_transfer'
  | 'expense_spend';

export interface SavingsPot {
  id: string;
  name: string;
  description: string | null;
  icon: string;
  color: string;
  currencyCode: string;
  targetAmountMinor: number | null;
  targetDate: string | null; // YYYY-MM-DD
  linkedAccountId: string | null;
  sortOrder: number;
  isArchived: boolean;
  createdAt: string; // ISO-8601 UTC timestamp
  updatedAt: string; // ISO-8601 UTC timestamp
}

export interface SavingsPotOperation {
  id: string;
  operationType: SavingsPotOperationType;
  sourcePotId: string | null;
  destinationPotId: string | null;
  sourceAccountId: string;
  transactionId?: string | null;
  amountMinor: number;
  currencyCode: string;
  operationDate: string; // YYYY-MM-DD
  note: string | null;
  createdAt: string; // ISO-8601 UTC timestamp
  updatedAt: string; // ISO-8601 UTC timestamp
}

export type EntitlementTier = 'free' | 'pro';

export type EntitlementStatus = 'active' | 'inactive' | 'grace_period' | 'expired';

export interface UserEntitlement {
  userId: string | null;
  tier: EntitlementTier;
  status: EntitlementStatus;
  expiresAt: string | null;
  source: string;
  updatedAt: string | null;
}

export interface Tag {
  id: string;
  name: string;
  color: string;
  isArchived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentMethodRecord {
  id: string;
  name: string;
  icon: string;
  imageUri: string | null;
  isBuiltin: boolean;
  isArchived: boolean;
  createdAt: string;
  updatedAt: string;
}

export type TaxType = 'cgst' | 'sgst' | 'igst' | 'other';

export interface TransactionTaxComponent {
  id: string;
  transactionId: string;
  taxType: TaxType;
  customName: string | null;
  customNameKey: string | null;
  amountMinor: number;
  sortOrder: number;
  createdAt: string; // ISO-8601 UTC timestamp
  updatedAt: string; // ISO-8601 UTC timestamp
}

export interface TransactionTaxInput {
  id?: string;
  taxType: TaxType;
  customName?: string | null;
  amountMinor: number;
  sortOrder?: number;
}

export interface TransactionTaxSyncRecord extends TransactionTaxComponent {
  deletedAt: string | null;
}

export type SyncConflictDirection = 'push_rejected' | 'pull_blocked';

export type SyncConflictReasonCode =
  | 'tax_sum_exceeds_total'
  | 'tax_duplicate_standard'
  | 'tax_duplicate_custom_name'
  | 'tax_parent_inactive_or_invalid_type'
  | 'tax_custom_name_invalid';

export type SyncConflictStatus = 'open' | 'resolved';

export type SyncConflictResolution =
  | 'kept_remote'
  | 'adjusted_and_saved'
  | 'replaced_remote'
  | 'superseded';

export interface TaxConflictSnapshot {
  schemaVersion: 1;
  offendingEntityId: string;
  transaction: {
    id: string;
    type: TransactionType;
    amountMinor: number;
    currencyCode: string;
    updatedAt: string;
    deletedAt: string | null;
  } | null;
  taxComponents: TransactionTaxSyncRecord[];
}

export interface SyncConflictRecord {
  id: string;
  entityType: 'transaction_tax' | 'transaction';
  entityId: string;
  transactionId: string;
  direction: SyncConflictDirection;
  reasonCode: SyncConflictReasonCode;
  message: string;
  localPayload: TaxConflictSnapshot;
  remotePayload: TaxConflictSnapshot | null;
  payloadHash: string;
  status: SyncConflictStatus;
  resolution: SyncConflictResolution | null;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface Transaction {
  id: string;
  type: TransactionType;
  title: string;
  amountMinor: number;
  currencyCode: string; // ISO 4217 code stored per transaction
  accountId?: string | null; // optional on V1 legacy DTOs/tests, populated on DB rows post-V6
  savingsPotId?: string | null; // populated when funded by an active Stage 5 'expense_spend' pot operation
  categoryId: string | null;
  categoryNameSnapshot: string;
  paymentMethodId: string | null;
  paymentMethod: string; // historical payment method name snapshot
  tagIds: string[];
  taxComponents?: TransactionTaxComponent[];
  transactionDate: string; // YYYY-MM-DD
  note: string | null;
  createdAt: string; // ISO-8601 UTC timestamp
  updatedAt: string; // ISO-8601 UTC timestamp
}

export interface Category {
  id: string;
  name: string;
  type: CategoryType;
  parentId: string | null;
  icon: string;
  color: string;
  imageUri: string | null;
  isDefault: boolean;
  isArchived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Budget {
  id: string;
  amountMinor: number;
  currencyCode: string;
  period: BudgetPeriod;
  month: number; // 1-12
  year: number;
  startDate: string | null; // YYYY-MM-DD anchor date for biweekly budgets
  categoryId: string | null; // null = period overall budget
  createdAt: string;
  updatedAt: string;
}

export interface AppSettings {
  id: number;
  currencyCode: string; // default/preferred display currency
  openingBalanceMinor: number;
  openingBalanceCurrencyCode: string;
  theme: ThemePreference;
  dateFormat: DateFormatPreference;
  onboardingCompleted: boolean;
  profileName: string | null;
  profileBio: string | null;
  profileAvatar: string | null;
  currencyInitialized: boolean;
  showHomeBudgetShortcut: boolean;
  gender: GenderOption | null;
  dateOfBirth: string | null; // YYYY-MM-DD
  googleName: string | null;
  googleEmail: string | null;
  googleAvatarUrl: string | null;
  profileCompletedAt: string | null;
  updatedAt: string;
}

export interface AppNotification {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  isRead: boolean;
  metadataJson: string | null;
  createdAt: string;
}

export interface SyncStateSnapshot {
  linkedUserId: string | null;
  linkedUserEmail: string | null;
  migrationCompletedAt: string | null;
  lastSyncedAt: string | null;
  lastError: string | null;
  syncStatus: SyncStatus;
  cursors: Record<string, { serverUpdatedAt: string; id: string }>;
  anonymousInstallId: string;
}
