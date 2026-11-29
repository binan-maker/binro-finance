import type { SqlDatabaseAdapter } from '@/database/driver';

import { SQLiteAccountRepository } from './accountRepository';
import { SQLiteBackupRepository } from './backupRepository';
import { SQLiteBudgetRepository } from './budgetRepository';
import { SQLiteCategoryRepository } from './categoryRepository';
import { SQLiteCurrencyRepository } from './currencyRepository';
import { SQLiteNotificationRepository } from './notificationRepository';
import { SQLitePaymentMethodRepository } from './paymentMethodRepository';
import { SQLiteSavingsPotRepository } from './savingsPotRepository';
import { SQLiteSettingsRepository } from './settingsRepository';
import { SQLiteSyncRepository } from './syncRepository';
import { SQLiteTagRepository } from './tagRepository';
import { SQLiteTransactionRepository } from './transactionRepository';
import { SQLiteTransferRepository } from './transferRepository';

export function createRepositories(getDb: () => Promise<SqlDatabaseAdapter>) {
  return {
    accounts: new SQLiteAccountRepository(getDb),
    savingsPots: new SQLiteSavingsPotRepository(getDb),
    transactions: new SQLiteTransactionRepository(getDb),
    transfers: new SQLiteTransferRepository(getDb),
    categories: new SQLiteCategoryRepository(getDb),
    tags: new SQLiteTagRepository(getDb),
    paymentMethods: new SQLitePaymentMethodRepository(getDb),
    currencies: new SQLiteCurrencyRepository(getDb),
    budgets: new SQLiteBudgetRepository(getDb),
    settings: new SQLiteSettingsRepository(getDb),
    notifications: new SQLiteNotificationRepository(getDb),
    backup: new SQLiteBackupRepository(getDb),
    sync: new SQLiteSyncRepository(getDb),
  };
}

export {
  SQLiteAccountRepository,
  SQLiteBackupRepository,
  SQLiteBudgetRepository,
  SQLiteCategoryRepository,
  SQLiteCurrencyRepository,
  SQLiteNotificationRepository,
  SQLitePaymentMethodRepository,
  SQLiteSavingsPotRepository,
  SQLiteSettingsRepository,
  SQLiteSyncRepository,
  SQLiteTagRepository,
  SQLiteTransactionRepository,
  SQLiteTransferRepository,
};
