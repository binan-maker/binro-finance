import { getDatabase } from '@/database';

import { createRepositories } from './factory';

export const repositories = createRepositories(getDatabase);

export {
  createRepositories,
  SQLiteAccountRepository,
  SQLiteBackupRepository,
  SQLiteBudgetRepository,
  SQLiteCategoryRepository,
  SQLiteCurrencyRepository,
  SQLiteNotificationRepository,
  SQLitePaymentMethodRepository,
  SQLiteSettingsRepository,
  SQLiteTagRepository,
  SQLiteTransactionRepository,
  SQLiteTransferRepository,
} from './factory';
