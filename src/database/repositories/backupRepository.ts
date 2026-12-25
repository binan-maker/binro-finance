import { DEFAULT_CURRENCY_CODE, isValidIsoCurrencyCode } from '@/constants/currencies';
import type { SqlDatabaseAdapter } from '@/database/driver';
import { seedDefaultSettings } from '@/database/migrations/001_initial';
import {
  seedDefaultCurrencies,
  seedDefaultPaymentMethods,
  seedV2DefaultCategoriesSafely,
} from '@/database/migrations/002_v2_redesign';
import { ensureDefaultCashAccountRow } from '@/database/migrations/006_v6_accounts';
import { isLocalRelativeImagePath } from '@/services/images/mediaPathUtils';
import type {
  AccountRow,
  BackupPayload,
  BudgetRow,
  CategoryRow,
  IBackupRepository,
  NotificationRow,
  PaymentMethodRow,
  RestoreResult,
  SavingsPotOperationRow,
  SavingsPotRow,
  SyncStateRow,
  TagRow,
  TransactionRow,
  TransactionTagRow,
  TransactionTaxRow,
  TransferRow,
} from '@/types/database';
import {
  buildTaxCustomNameKey,
  normalizeTaxCustomName,
  RESERVED_TAX_TYPE_KEYS,
  MAX_TAX_CUSTOM_NAME_KEY_LENGTH,
  MAX_TAX_CUSTOM_NAME_LENGTH,
} from '@/utils/tax';

import {
  mapAccountRow,
  mapBudgetRow,
  mapCategoryRow,
  mapNotificationRow,
  mapPaymentMethodRow,
  mapSavingsPotOperationRow,
  mapSavingsPotRow,
  mapTagRow,
  mapTransactionRow,
  mapTransactionTaxRow,
  mapTransferRow,
} from './mappers';
import { hasColumn, hasTable } from './schemaHelpers';
import { SQLiteSettingsRepository } from './settingsRepository';
import { SQLiteSyncRepository, trackLocalMediaPendingUpload } from './syncRepository';
import { runInSerializedTransaction } from './writeLock';

export class SQLiteBackupRepository implements IBackupRepository {
  private readonly settingsRepo: SQLiteSettingsRepository;
  private readonly syncRepo: SQLiteSyncRepository;

  constructor(private readonly getDb: () => Promise<SqlDatabaseAdapter>) {
    this.settingsRepo = new SQLiteSettingsRepository(getDb);
    this.syncRepo = new SQLiteSyncRepository(getDb);
  }

  async exportAll(appVersion: string): Promise<BackupPayload> {
    const db = await this.getDb();
    const settings = await this.settingsRepo.get();
    const accountRows = await db.getAllAsync<AccountRow>(
      'SELECT * FROM accounts WHERE deleted_at IS NULL ORDER BY is_archived ASC, is_default DESC, sort_order ASC, created_at ASC',
    );
    const categoryRows = await db.getAllAsync<CategoryRow>(
      'SELECT * FROM categories WHERE deleted_at IS NULL',
    );
    const tagRows = await db.getAllAsync<TagRow>(
      'SELECT * FROM tags WHERE deleted_at IS NULL ORDER BY name ASC',
    );
    const pmRows = await db.getAllAsync<PaymentMethodRow>(
      'SELECT * FROM payment_methods WHERE deleted_at IS NULL',
    );
    const budgetRows = await db.getAllAsync<BudgetRow>(
      'SELECT * FROM budgets WHERE deleted_at IS NULL',
    );
    const transactionRows = await db.getAllAsync<TransactionRow>(
      'SELECT * FROM transactions WHERE deleted_at IS NULL ORDER BY transaction_date DESC, created_at DESC',
    );
    const transferRows = await db.getAllAsync<TransferRow>(
      'SELECT * FROM transfers WHERE deleted_at IS NULL ORDER BY transfer_date DESC, created_at DESC',
    );
    const hasPotsTable = await hasTable(db, 'savings_pots');
    const hasPotOpsTable = await hasTable(db, 'savings_pot_operations');
    const potRows = hasPotsTable
      ? await db.getAllAsync<SavingsPotRow>(
          'SELECT * FROM savings_pots WHERE deleted_at IS NULL ORDER BY is_archived ASC, sort_order ASC, created_at ASC',
        )
      : [];
    const potOperationRows = hasPotOpsTable
      ? await db.getAllAsync<SavingsPotOperationRow>(
          'SELECT * FROM savings_pot_operations WHERE deleted_at IS NULL ORDER BY operation_date DESC, created_at DESC',
        )
      : [];
    const hasTaxTable = await hasTable(db, 'transaction_taxes');
    const txTaxRows = hasTaxTable
      ? await db.getAllAsync<TransactionTaxRow>(
          `SELECT * FROM transaction_taxes
           WHERE deleted_at IS NULL
           ORDER BY transaction_id ASC, sort_order ASC, created_at ASC, id ASC`,
        )
      : [];
    const txTagRows = await db.getAllAsync<TransactionTagRow>(
      'SELECT transaction_id, tag_id FROM transaction_tags WHERE deleted_at IS NULL',
    );
    const notificationRows = await db.getAllAsync<NotificationRow>(
      'SELECT * FROM notifications ORDER BY created_at DESC',
    );

    const tagsByTx = new Map<string, string[]>();
    for (const row of txTagRows) {
      const existing = tagsByTx.get(row.transaction_id) ?? [];
      existing.push(row.tag_id);
      tagsByTx.set(row.transaction_id, existing);
    }

    const spendPotByTx = new Map<string, string>();
    for (const row of potOperationRows) {
      if (row.operation_type === 'expense_spend' && row.transaction_id && row.source_pot_id) {
        spendPotByTx.set(row.transaction_id, row.source_pot_id);
      }
    }

    const mappedTaxes = txTaxRows.map(mapTransactionTaxRow);

    return {
      schemaVersion: 10,
      exportedAt: new Date().toISOString(),
      appVersion,
      settings,
      accounts: accountRows.map(mapAccountRow),
      savingsPots: potRows.map(mapSavingsPotRow),
      categories: categoryRows.map(mapCategoryRow),
      tags: tagRows.map(mapTagRow),
      paymentMethods: pmRows.map(mapPaymentMethodRow),
      budgets: budgetRows.map((row) => mapBudgetRow(row, settings.currencyCode)),
      transactions: transactionRows.map((row) =>
        mapTransactionRow(
          row,
          settings.currencyCode,
          tagsByTx.get(row.id) ?? [],
          spendPotByTx.get(row.id) ?? null,
        ),
      ),
      transactionTaxes: mappedTaxes,
      transfers: transferRows.map(mapTransferRow),
      savingsPotOperations: potOperationRows.map(mapSavingsPotOperationRow),
      notifications: notificationRows.map(mapNotificationRow),
    };
  }

  async restoreFromBackup(
    payload: BackupPayload,
    mode: 'merge' | 'replace',
  ): Promise<RestoreResult> {
    const db = await this.getDb();
    const result: RestoreResult = {
      accountsInserted: 0,
      accountsSkipped: 0,
      savingsPotsInserted: 0,
      savingsPotsSkipped: 0,
      transfersInserted: 0,
      transfersSkipped: 0,
      savingsPotOperationsInserted: 0,
      savingsPotOperationsSkipped: 0,
      categoriesInserted: 0,
      categoriesSkipped: 0,
      tagsInserted: 0,
      tagsSkipped: 0,
      paymentMethodsInserted: 0,
      paymentMethodsSkipped: 0,
      budgetsInserted: 0,
      budgetsSkipped: 0,
      transactionsInserted: 0,
      transactionsSkipped: 0,
      transactionTaxesInserted: 0,
      transactionTaxesSkipped: 0,
    };

    const backupDefaultCurrency = payload.settings.currencyCode.trim().toUpperCase();
    const backupOpeningCurrency = (
      payload.settings.openingBalanceCurrencyCode ?? backupDefaultCurrency
    )
      .trim()
      .toUpperCase();
    const now = new Date().toISOString();

    const hasPotsTable = await hasTable(db, 'savings_pots');
    const hasPotOpsTable = await hasTable(db, 'savings_pot_operations');
    const hasPotSpendTxCol = await hasColumn(
      db,
      'savings_pot_operations',
      'transaction_id',
    );
    const hasTaxTable = await hasTable(db, 'transaction_taxes');
    const hasConflictsTable = await hasTable(db, 'sync_conflicts');

    await runInSerializedTransaction(db, async () => {
      if (mode === 'replace') {
        await db.runAsync('DELETE FROM media_sync_map');
        await db.runAsync('DELETE FROM sync_outbox');
        if (hasConflictsTable) {
          await db.runAsync('DELETE FROM sync_conflicts');
        }
        if (await hasTable(db, 'transaction_tax_remote_active')) {
          await db.runAsync('DELETE FROM transaction_tax_remote_active');
        }
        if (hasTaxTable) {
          await db.runAsync('DELETE FROM transaction_taxes');
        }
        if (hasPotOpsTable) {
          await db.runAsync('DELETE FROM savings_pot_operations');
        }
        if (hasPotsTable) {
          await db.runAsync('DELETE FROM savings_pots');
        }
        await db.runAsync('DELETE FROM transaction_tags');
        await db.runAsync('DELETE FROM transfers');
        await db.runAsync('DELETE FROM transactions');
        await db.runAsync('DELETE FROM budgets');
        await db.runAsync('DELETE FROM tags');
        await db.runAsync('DELETE FROM payment_methods');
        await db.runAsync('DELETE FROM categories');
        await db.runAsync('DELETE FROM accounts');
        await db.runAsync('DELETE FROM notifications');
        await db.runAsync('DELETE FROM app_settings');

        await db.runAsync(
          `INSERT INTO app_settings (
            id, currency_code, opening_balance_minor, opening_balance_currency_code,
            theme, date_format, onboarding_completed, profile_name, profile_bio,
            profile_avatar, currency_initialized, show_home_budget_shortcut,
            gender, date_of_birth, google_name, google_email, google_avatar_url,
            profile_completed_at, updated_at
          ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          backupDefaultCurrency,
          payload.settings.openingBalanceMinor,
          backupOpeningCurrency,
          payload.settings.theme,
          payload.settings.dateFormat,
          payload.settings.onboardingCompleted ? 1 : 0,
          payload.settings.profileName ?? null,
          payload.settings.profileBio ?? null,
          payload.settings.profileAvatar ?? null,
          1,
          payload.settings.showHomeBudgetShortcut ? 1 : 0,
          payload.settings.gender ?? null,
          payload.settings.dateOfBirth ?? null,
          payload.settings.googleName ?? null,
          payload.settings.googleEmail ?? null,
          payload.settings.googleAvatarUrl ?? null,
          payload.settings.profileCompletedAt ?? null,
          payload.settings.updatedAt ?? now,
        );

        if (payload.settings.profileAvatar && isLocalRelativeImagePath(payload.settings.profileAvatar)) {
          await trackLocalMediaPendingUpload(db, {
            localPath: payload.settings.profileAvatar,
            entityType: 'profile',
            entityId: 'self',
          });
        }
      }

      // 1. Categories (root categories first, then subcategories)
      const existingRows = await db.getAllAsync<Pick<CategoryRow, 'id' | 'name' | 'type'>>(
        'SELECT id, name, type FROM categories WHERE deleted_at IS NULL',
      );
      const existingCategoryIds = new Set<string>();
      const byNameType = new Map<string, string>();
      for (const row of existingRows) {
        existingCategoryIds.add(row.id);
        byNameType.set(`${row.type}:${row.name.trim().toLowerCase()}`, row.id);
      }

      const categoryIdMap = new Map<string, string>();
      const orderedCategories = [...payload.categories].sort((a, b) => {
        if (!a.parentId && b.parentId) return -1;
        if (a.parentId && !b.parentId) return 1;
        return 0;
      });

      for (const cat of orderedCategories) {
        const trimmedName = cat.name.trim();
        const nameKey = `${cat.type}:${trimmedName.toLowerCase()}`;

        if (existingCategoryIds.has(cat.id)) {
          categoryIdMap.set(cat.id, cat.id);
          result.categoriesSkipped += 1;
          continue;
        }

        const matchedByName = byNameType.get(nameKey);
        if (matchedByName) {
          categoryIdMap.set(cat.id, matchedByName);
          result.categoriesSkipped += 1;
          continue;
        }

        let resolvedParentId: string | null = null;
        if (cat.parentId) {
          const mappedParent = categoryIdMap.get(cat.parentId);
          if (mappedParent && existingCategoryIds.has(mappedParent)) {
            resolvedParentId = mappedParent;
          } else if (existingCategoryIds.has(cat.parentId)) {
            resolvedParentId = cat.parentId;
          }
        }

        const res = await db.runAsync(
          `INSERT INTO categories (
            id, name, type, parent_id, icon, color, image_uri, is_default, is_archived, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            type = excluded.type,
            parent_id = excluded.parent_id,
            icon = excluded.icon,
            color = excluded.color,
            image_uri = excluded.image_uri,
            is_default = excluded.is_default,
            is_archived = excluded.is_archived,
            deleted_at = NULL,
            updated_at = excluded.updated_at
          WHERE categories.deleted_at IS NOT NULL`,
          cat.id,
          trimmedName,
          cat.type,
          resolvedParentId,
          cat.icon,
          cat.color,
          cat.imageUri ?? null,
          cat.isDefault ? 1 : 0,
          cat.isArchived ? 1 : 0,
          cat.createdAt,
          cat.updatedAt,
        );
        if (res.changes > 0) {
          existingCategoryIds.add(cat.id);
          byNameType.set(nameKey, cat.id);
          categoryIdMap.set(cat.id, cat.id);
          result.categoriesInserted += 1;
          if (cat.imageUri && isLocalRelativeImagePath(cat.imageUri)) {
            await trackLocalMediaPendingUpload(db, {
              localPath: cat.imageUri,
              entityType: 'category',
              entityId: cat.id,
            });
          }
        } else {
          result.categoriesSkipped += 1;
        }
      }

      // 2. Tags
      const existingTagRows = await db.getAllAsync<Pick<TagRow, 'id' | 'name'>>(
        'SELECT id, name FROM tags WHERE deleted_at IS NULL',
      );
      const existingTagIds = new Set<string>();
      const tagByName = new Map<string, string>();
      for (const row of existingTagRows) {
        existingTagIds.add(row.id);
        tagByName.set(row.name.trim().toLowerCase(), row.id);
      }

      const tagIdMap = new Map<string, string>();
      for (const tag of payload.tags ?? []) {
        const trimmedName = tag.name.trim();
        const nameKey = trimmedName.toLowerCase();
        if (existingTagIds.has(tag.id)) {
          tagIdMap.set(tag.id, tag.id);
          result.tagsSkipped += 1;
          continue;
        }
        const matched = tagByName.get(nameKey);
        if (matched) {
          tagIdMap.set(tag.id, matched);
          result.tagsSkipped += 1;
          continue;
        }

        const res = await db.runAsync(
          `INSERT INTO tags (id, name, color, is_archived, deleted_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             color = excluded.color,
             is_archived = excluded.is_archived,
             deleted_at = NULL,
             updated_at = excluded.updated_at
           WHERE tags.deleted_at IS NOT NULL`,
          tag.id,
          trimmedName,
          tag.color,
          tag.isArchived ? 1 : 0,
          tag.createdAt,
          tag.updatedAt,
        );
        if (res.changes > 0) {
          existingTagIds.add(tag.id);
          tagByName.set(nameKey, tag.id);
          tagIdMap.set(tag.id, tag.id);
          result.tagsInserted += 1;
        } else {
          result.tagsSkipped += 1;
        }
      }

      // 3. Payment methods
      const existingPmRows = await db.getAllAsync<Pick<PaymentMethodRow, 'id' | 'name'>>(
        'SELECT id, name FROM payment_methods WHERE deleted_at IS NULL',
      );
      const existingPmIds = new Set<string>();
      const pmByName = new Map<string, string>();
      for (const row of existingPmRows) {
        existingPmIds.add(row.id);
        pmByName.set(row.name.trim().toLowerCase(), row.id);
      }

      const pmIdMap = new Map<string, string>();
      for (const pm of payload.paymentMethods ?? []) {
        const trimmedName = pm.name.trim();
        const nameKey = trimmedName.toLowerCase();
        if (existingPmIds.has(pm.id)) {
          pmIdMap.set(pm.id, pm.id);
          result.paymentMethodsSkipped += 1;
          continue;
        }
        const matched = pmByName.get(nameKey);
        if (matched) {
          pmIdMap.set(pm.id, matched);
          result.paymentMethodsSkipped += 1;
          continue;
        }

        const res = await db.runAsync(
          `INSERT INTO payment_methods (
            id, name, icon, image_uri, is_builtin, is_archived, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            icon = excluded.icon,
            image_uri = excluded.image_uri,
            is_builtin = excluded.is_builtin,
            is_archived = excluded.is_archived,
            deleted_at = NULL,
            updated_at = excluded.updated_at
          WHERE payment_methods.deleted_at IS NOT NULL`,
          pm.id,
          trimmedName,
          pm.icon,
          pm.imageUri ?? null,
          pm.isBuiltin ? 1 : 0,
          pm.isArchived ? 1 : 0,
          pm.createdAt,
          pm.updatedAt,
        );
        if (res.changes > 0) {
          existingPmIds.add(pm.id);
          pmByName.set(nameKey, pm.id);
          pmIdMap.set(pm.id, pm.id);
          result.paymentMethodsInserted += 1;
          if (pm.imageUri && isLocalRelativeImagePath(pm.imageUri)) {
            await trackLocalMediaPendingUpload(db, {
              localPath: pm.imageUri,
              entityType: 'payment_method',
              entityId: pm.id,
            });
          }
        } else {
          result.paymentMethodsSkipped += 1;
        }
      }

      // Guarantee baseline seeds exist before inserting budgets and transactions
      await seedDefaultSettings(db);
      await seedDefaultPaymentMethods(db);
      await seedDefaultCurrencies(db);
      await seedV2DefaultCategoriesSafely(db);

      const postSeedCategories = await db.getAllAsync<Pick<CategoryRow, 'id' | 'name' | 'type'>>(
        'SELECT id, name, type FROM categories WHERE deleted_at IS NULL',
      );
      for (const row of postSeedCategories) {
        existingCategoryIds.add(row.id);
        const key = `${row.type}:${row.name.trim().toLowerCase()}`;
        if (!byNameType.has(key)) {
          byNameType.set(key, row.id);
        }
      }

      const postSeedPms = await db.getAllAsync<Pick<PaymentMethodRow, 'id' | 'name'>>(
        'SELECT id, name FROM payment_methods WHERE deleted_at IS NULL',
      );
      for (const row of postSeedPms) {
        existingPmIds.add(row.id);
        const key = row.name.trim().toLowerCase();
        if (!pmByName.has(key)) {
          pmByName.set(key, row.id);
        }
      }

      // 3b. Accounts (V6 payloads) + Legacy V1..V5 default Cash reconstruction
      const existingAccRows = await db.getAllAsync<
        Pick<AccountRow, 'id' | 'name' | 'type' | 'currency_code' | 'is_default'>
      >('SELECT id, name, type, currency_code, is_default FROM accounts WHERE deleted_at IS NULL');
      const existingAccountIds = new Set<string>();
      const existingAccountCurrency = new Map<string, string>();
      const existingAccountType = new Map<string, AccountRow['type']>();
      const accountByNameCurrency = new Map<string, string>();
      const defaultCurrencySet = new Set<string>();

      for (const row of existingAccRows) {
        const cur = row.currency_code.trim().toUpperCase();
        existingAccountIds.add(row.id);
        existingAccountCurrency.set(row.id, cur);
        existingAccountType.set(row.id, row.type);
        accountByNameCurrency.set(`${cur}:${row.name.trim().toLowerCase()}`, row.id);
        if (row.is_default === 1) {
          defaultCurrencySet.add(cur);
        }
      }

      const accountIdMap = new Map<string, string>();
      const orderedAccounts = [...(payload.accounts ?? [])].sort((a, b) => {
        if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
        return a.sortOrder - b.sortOrder;
      });

      for (const acc of orderedAccounts) {
        const accCurrency = acc.currencyCode.trim().toUpperCase();
        const trimmedName = acc.name.trim();
        const nameKey = `${accCurrency}:${trimmedName.toLowerCase()}`;

        if (existingAccountIds.has(acc.id)) {
          accountIdMap.set(acc.id, acc.id);
          result.accountsSkipped = (result.accountsSkipped ?? 0) + 1;
          continue;
        }
        const matched = accountByNameCurrency.get(nameKey);
        if (matched) {
          accountIdMap.set(acc.id, matched);
          result.accountsSkipped = (result.accountsSkipped ?? 0) + 1;
          continue;
        }

        const safeSavings = acc.type === 'credit_card' ? false : Boolean(acc.isSavingsAccount);
        const safeOpeningBalance = acc.type === 'credit_card' ? 0 : acc.openingBalanceMinor;
        const safeOpeningDebt = acc.type === 'credit_card' ? acc.openingDebtMinor : 0;
        const safeCreditLimit = acc.type === 'credit_card' ? acc.creditLimitMinor : null;
        const eligibleForDefault = acc.type !== 'credit_card' && !acc.isArchived;
        const shouldBeDefault =
          eligibleForDefault &&
          !defaultCurrencySet.has(accCurrency) &&
          (acc.isDefault ||
            orderedAccounts.every(
              (other) =>
                other.currencyCode.trim().toUpperCase() !== accCurrency ||
                other.type === 'credit_card' ||
                other.isArchived ||
                !other.isDefault,
            ));

        const res = await db.runAsync(
          `INSERT INTO accounts (
            id, name, type, is_savings_account, currency_code,
            opening_balance_minor, opening_debt_minor, credit_limit_minor,
            icon, color, include_in_net_worth, is_default, is_archived, sort_order,
            deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            type = excluded.type,
            is_savings_account = excluded.is_savings_account,
            currency_code = excluded.currency_code,
            opening_balance_minor = excluded.opening_balance_minor,
            opening_debt_minor = excluded.opening_debt_minor,
            credit_limit_minor = excluded.credit_limit_minor,
            icon = excluded.icon,
            color = excluded.color,
            include_in_net_worth = excluded.include_in_net_worth,
            is_default = excluded.is_default,
            is_archived = excluded.is_archived,
            sort_order = excluded.sort_order,
            deleted_at = NULL,
            updated_at = excluded.updated_at
          WHERE accounts.deleted_at IS NOT NULL`,
          acc.id,
          trimmedName,
          acc.type,
          safeSavings ? 1 : 0,
          accCurrency,
          safeOpeningBalance,
          safeOpeningDebt,
          safeCreditLimit,
          acc.icon,
          acc.color,
          acc.includeInNetWorth ? 1 : 0,
          shouldBeDefault ? 1 : 0,
          acc.isArchived ? 1 : 0,
          acc.sortOrder ?? 0,
          acc.createdAt,
          acc.updatedAt,
        );
        if (res.changes > 0) {
          existingAccountIds.add(acc.id);
          existingAccountCurrency.set(acc.id, accCurrency);
          existingAccountType.set(acc.id, acc.type);
          accountByNameCurrency.set(nameKey, acc.id);
          accountIdMap.set(acc.id, acc.id);
          if (shouldBeDefault) {
            defaultCurrencySet.add(accCurrency);
          }
          result.accountsInserted = (result.accountsInserted ?? 0) + 1;
        } else {
          result.accountsSkipped = (result.accountsSkipped ?? 0) + 1;
        }
      }

      // Ensure default Cash accounts exist for all backup currencies (and convert legacy V1-V5 opening balance)
      const isLegacyBackup = !payload.accounts || payload.accounts.length === 0;
      const legacyOpeningMinor =
        isLegacyBackup &&
        Number.isSafeInteger(payload.settings.openingBalanceMinor) &&
        payload.settings.openingBalanceMinor > 0
          ? payload.settings.openingBalanceMinor
          : 0;

      const currenciesNeedingDefault = new Set<string>([
        backupDefaultCurrency,
        backupOpeningCurrency,
      ]);
      for (const tx of payload.transactions) {
        const cur = (tx.currencyCode ?? backupDefaultCurrency).trim().toUpperCase();
        if (isValidIsoCurrencyCode(cur)) {
          currenciesNeedingDefault.add(cur);
        }
      }

      for (const cur of currenciesNeedingDefault) {
        if (!defaultCurrencySet.has(cur)) {
          const createdId = await ensureDefaultCashAccountRow(db, {
            currencyCode: cur,
            primaryCurrencyCode: backupDefaultCurrency,
            openingBalanceMinor: cur === backupOpeningCurrency ? legacyOpeningMinor : 0,
            now,
          });
          existingAccountIds.add(createdId);
          existingAccountCurrency.set(createdId, cur);
          existingAccountType.set(createdId, 'cash');
          defaultCurrencySet.add(cur);
        }
      }

      // In merge mode, apply legacy V1-V5 opening balance once if the existing default
      // liquid account in that currency currently has 0 opening balance (prevents loss AND double-counting).
      if (mode === 'merge' && isLegacyBackup && legacyOpeningMinor > 0) {
        const existingDefaultForOpening = await db.getFirstAsync<
          Pick<AccountRow, 'id' | 'opening_balance_minor'>
        >(
          `SELECT id, opening_balance_minor FROM accounts
           WHERE UPPER(currency_code) = UPPER(?)
             AND type != 'credit_card'
             AND is_default = 1
             AND is_archived = 0
             AND deleted_at IS NULL
           LIMIT 1`,
          backupOpeningCurrency,
        );
        if (existingDefaultForOpening && existingDefaultForOpening.opening_balance_minor === 0) {
          await db.runAsync(
            'UPDATE accounts SET opening_balance_minor = ?, updated_at = ? WHERE id = ?',
            legacyOpeningMinor,
            now,
            existingDefaultForOpening.id,
          );
        }
      }

      if (mode === 'replace' && legacyOpeningMinor > 0) {
        await db.runAsync(
          'UPDATE app_settings SET opening_balance_minor = 0, updated_at = ? WHERE id = 1',
          now,
        );
      }

      // 3c. Virtual Savings Pots
      const existingPotIds = new Set<string>();
      const existingPotCurrency = new Map<string, string>();
      const potByNameCurrency = new Map<string, string>();
      const potIdMap = new Map<string, string>();

      if (!hasPotsTable) {
        result.savingsPotsSkipped =
          (result.savingsPotsSkipped ?? 0) + (payload.savingsPots?.length ?? 0);
      } else {
        const existingPotRows = await db.getAllAsync<
          Pick<SavingsPotRow, 'id' | 'name' | 'currency_code'>
        >('SELECT id, name, currency_code FROM savings_pots WHERE deleted_at IS NULL');

        for (const row of existingPotRows) {
          const cur = row.currency_code.trim().toUpperCase();
          existingPotIds.add(row.id);
          existingPotCurrency.set(row.id, cur);
          potByNameCurrency.set(`${cur}:${row.name.trim().toLowerCase()}`, row.id);
        }

        for (const pot of payload.savingsPots ?? []) {
          const potCurrency = pot.currencyCode.trim().toUpperCase();
          const trimmedName = pot.name.trim();
          const nameKey = `${potCurrency}:${trimmedName.toLowerCase()}`;

          if (existingPotIds.has(pot.id)) {
            potIdMap.set(pot.id, pot.id);
            result.savingsPotsSkipped = (result.savingsPotsSkipped ?? 0) + 1;
            continue;
          }
          const matched = potByNameCurrency.get(nameKey);
          if (matched) {
            potIdMap.set(pot.id, matched);
            result.savingsPotsSkipped = (result.savingsPotsSkipped ?? 0) + 1;
            continue;
          }

          let resolvedLinkedAccountId: string | null = null;
          if (pot.linkedAccountId) {
            const mappedAcc = accountIdMap.get(pot.linkedAccountId) ?? pot.linkedAccountId;
            const mappedType = existingAccountType.get(mappedAcc);
            if (
              existingAccountIds.has(mappedAcc) &&
              mappedType !== 'credit_card' &&
              existingAccountCurrency.get(mappedAcc) === potCurrency
            ) {
              resolvedLinkedAccountId = mappedAcc;
            }
          }

          const safeTargetAmount =
            pot.targetAmountMinor !== null &&
            pot.targetAmountMinor !== undefined &&
            Number.isSafeInteger(pot.targetAmountMinor) &&
            pot.targetAmountMinor > 0
              ? pot.targetAmountMinor
              : null;

          const res = await db.runAsync(
            `INSERT INTO savings_pots (
              id, name, description, icon, color, currency_code,
              target_amount_minor, target_date, linked_account_id,
              sort_order, is_archived, deleted_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name,
              description = excluded.description,
              icon = excluded.icon,
              color = excluded.color,
              currency_code = excluded.currency_code,
              target_amount_minor = excluded.target_amount_minor,
              target_date = excluded.target_date,
              linked_account_id = excluded.linked_account_id,
              sort_order = excluded.sort_order,
              is_archived = excluded.is_archived,
              deleted_at = NULL,
              updated_at = excluded.updated_at
            WHERE savings_pots.deleted_at IS NOT NULL`,
            pot.id,
            trimmedName,
            pot.description ?? null,
            pot.icon || 'wallet',
            pot.color || '#10B981',
            potCurrency,
            safeTargetAmount,
            pot.targetDate ?? null,
            resolvedLinkedAccountId,
            pot.sortOrder ?? 0,
            pot.isArchived ? 1 : 0,
            pot.createdAt,
            pot.updatedAt,
          );
          if (res.changes > 0) {
            existingPotIds.add(pot.id);
            existingPotCurrency.set(pot.id, potCurrency);
            potByNameCurrency.set(nameKey, pot.id);
            potIdMap.set(pot.id, pot.id);
            result.savingsPotsInserted = (result.savingsPotsInserted ?? 0) + 1;
          } else {
            result.savingsPotsSkipped = (result.savingsPotsSkipped ?? 0) + 1;
          }
        }
      }

      // 4. Budgets
      for (const b of payload.budgets) {
        let resolvedCategoryId: string | null = null;
        if (b.categoryId !== null) {
          const mapped = categoryIdMap.get(b.categoryId);
          if (mapped && existingCategoryIds.has(mapped)) {
            resolvedCategoryId = mapped;
          } else if (existingCategoryIds.has(b.categoryId)) {
            resolvedCategoryId = b.categoryId;
          } else {
            result.budgetsSkipped += 1;
            continue;
          }
        }

        const budgetCurrency = (b.currencyCode ?? backupDefaultCurrency).trim().toUpperCase();
        const existingScope =
          resolvedCategoryId === null
            ? await db.getFirstAsync<{ id: string }>(
                `SELECT id FROM budgets
                 WHERE period = ? AND year = ? AND month = ?
                   AND COALESCE(start_date, '') = COALESCE(?, '')
                   AND UPPER(COALESCE(currency_code, ?)) = UPPER(?)
                   AND category_id IS NULL
                   AND deleted_at IS NULL
                 LIMIT 1`,
                b.period,
                b.year,
                b.month,
                b.startDate ?? '',
                backupDefaultCurrency,
                budgetCurrency,
              )
            : await db.getFirstAsync<{ id: string }>(
                `SELECT id FROM budgets
                 WHERE period = ? AND year = ? AND month = ?
                   AND COALESCE(start_date, '') = COALESCE(?, '')
                   AND UPPER(COALESCE(currency_code, ?)) = UPPER(?)
                   AND category_id = ?
                   AND deleted_at IS NULL
                 LIMIT 1`,
                b.period,
                b.year,
                b.month,
                b.startDate ?? '',
                backupDefaultCurrency,
                budgetCurrency,
                resolvedCategoryId,
              );
        if (existingScope) {
          result.budgetsSkipped += 1;
          continue;
        }

        const res = await db.runAsync(
          `INSERT INTO budgets (
            id, amount_minor, currency_code, period, month, year, start_date, category_id, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            amount_minor = excluded.amount_minor,
            currency_code = excluded.currency_code,
            period = excluded.period,
            month = excluded.month,
            year = excluded.year,
            start_date = excluded.start_date,
            category_id = excluded.category_id,
            deleted_at = NULL,
            updated_at = excluded.updated_at
          WHERE budgets.deleted_at IS NOT NULL`,
          b.id,
          b.amountMinor,
          budgetCurrency,
          b.period,
          b.month,
          b.year,
          b.startDate ?? null,
          resolvedCategoryId,
          b.createdAt,
          b.updatedAt,
        );
        if (res.changes > 0) {
          result.budgetsInserted += 1;
        } else {
          result.budgetsSkipped += 1;
        }
      }

      // 5. Transactions + transaction_tags
      for (const tx of payload.transactions) {
        let resolvedCategoryId: string | null = null;
        if (tx.categoryId !== null) {
          const mapped = categoryIdMap.get(tx.categoryId);
          if (mapped && existingCategoryIds.has(mapped)) {
            resolvedCategoryId = mapped;
          } else if (existingCategoryIds.has(tx.categoryId)) {
            resolvedCategoryId = tx.categoryId;
          } else {
            resolvedCategoryId = null;
          }
        }

        let resolvedPmId: string | null = null;
        if (tx.paymentMethodId) {
          const mappedPm = pmIdMap.get(tx.paymentMethodId);
          if (mappedPm && existingPmIds.has(mappedPm)) {
            resolvedPmId = mappedPm;
          } else if (existingPmIds.has(tx.paymentMethodId)) {
            resolvedPmId = tx.paymentMethodId;
          }
        } else if (tx.paymentMethod) {
          resolvedPmId = pmByName.get(tx.paymentMethod.trim().toLowerCase()) ?? null;
        }

        const txCurrency = (tx.currencyCode ?? backupDefaultCurrency).trim().toUpperCase();

        let resolvedAccountId: string | null = null;
        if (tx.accountId) {
          const mappedAcc = accountIdMap.get(tx.accountId) ?? tx.accountId;
          const mappedType = existingAccountType.get(mappedAcc);
          const violatesCreditIncome = tx.type === 'income' && mappedType === 'credit_card';
          if (
            existingAccountIds.has(mappedAcc) &&
            existingAccountCurrency.get(mappedAcc) === txCurrency &&
            !violatesCreditIncome
          ) {
            resolvedAccountId = mappedAcc;
          }
        }
        if (!resolvedAccountId) {
          resolvedAccountId = await ensureDefaultCashAccountRow(db, {
            currencyCode: txCurrency,
            primaryCurrencyCode: backupDefaultCurrency,
            now,
          });
          existingAccountIds.add(resolvedAccountId);
          existingAccountCurrency.set(resolvedAccountId, txCurrency);
          existingAccountType.set(resolvedAccountId, 'cash');
          defaultCurrencySet.add(txCurrency);
        }

        const res = await db.runAsync(
          `INSERT INTO transactions (
            id, type, title, amount_minor, currency_code, account_id, category_id, category_name_snapshot,
            payment_method_id, payment_method, transaction_date, note, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            type = excluded.type,
            title = excluded.title,
            amount_minor = excluded.amount_minor,
            currency_code = excluded.currency_code,
            account_id = excluded.account_id,
            category_id = excluded.category_id,
            category_name_snapshot = excluded.category_name_snapshot,
            payment_method_id = excluded.payment_method_id,
            payment_method = excluded.payment_method,
            transaction_date = excluded.transaction_date,
            note = excluded.note,
            deleted_at = NULL,
            updated_at = excluded.updated_at
          WHERE transactions.deleted_at IS NOT NULL`,
          tx.id,
          tx.type,
          tx.title.trim(),
          tx.amountMinor,
          txCurrency,
          resolvedAccountId,
          resolvedCategoryId,
          tx.categoryNameSnapshot,
          resolvedPmId,
          tx.paymentMethod,
          tx.transactionDate,
          tx.note ?? null,
          tx.createdAt,
          tx.updatedAt,
        );
        if (res.changes > 0) {
          result.transactionsInserted += 1;
          for (const rawTagId of tx.tagIds ?? []) {
            const resolvedTagId = tagIdMap.get(rawTagId) ?? rawTagId;
            if (existingTagIds.has(resolvedTagId)) {
              await db.runAsync(
                `INSERT INTO transaction_tags (transaction_id, tag_id, deleted_at, updated_at)
                 VALUES (?, ?, NULL, ?)
                 ON CONFLICT(transaction_id, tag_id) DO UPDATE SET
                   deleted_at = NULL,
                   updated_at = excluded.updated_at`,
                tx.id,
                resolvedTagId,
                tx.updatedAt || now,
              );
            }
          }
        } else {
          result.transactionsSkipped += 1;
        }
      }

      // 5a. Transaction tax components (v10 backups)
      // Always recompute custom_name and custom_name_key — never trust incoming backup keys.
      if (!hasTaxTable) {
        result.transactionTaxesSkipped =
          (result.transactionTaxesSkipped ?? 0) + (payload.transactionTaxes?.length ?? 0);
      } else if (payload.transactionTaxes && payload.transactionTaxes.length > 0) {
        for (const tax of payload.transactionTaxes) {
          const txRow = await db.getFirstAsync<
            Pick<TransactionRow, 'id' | 'type' | 'amount_minor' | 'deleted_at'>
          >(
            'SELECT id, type, amount_minor, deleted_at FROM transactions WHERE id = ? LIMIT 1',
            tax.transactionId,
          );
          if (
            !txRow ||
            txRow.deleted_at !== null ||
            (txRow.type !== 'income' && txRow.type !== 'expense') ||
            !Number.isSafeInteger(tax.amountMinor) ||
            tax.amountMinor < 0
          ) {
            result.transactionTaxesSkipped = (result.transactionTaxesSkipped ?? 0) + 1;
            continue;
          }

          let customName: string | null = null;
          let customNameKey: string | null = null;
          if (tax.taxType === 'other') {
            customName = normalizeTaxCustomName(tax.customName ?? '');
            customNameKey = buildTaxCustomNameKey(customName);
            if (
              !customName ||
              customName.length > MAX_TAX_CUSTOM_NAME_LENGTH ||
              !customNameKey ||
              customNameKey.length > MAX_TAX_CUSTOM_NAME_KEY_LENGTH ||
              RESERVED_TAX_TYPE_KEYS.has(customNameKey)
            ) {
              result.transactionTaxesSkipped = (result.transactionTaxesSkipped ?? 0) + 1;
              continue;
            }
          } else if (tax.taxType !== 'cgst' && tax.taxType !== 'sgst' && tax.taxType !== 'igst') {
            result.transactionTaxesSkipped = (result.transactionTaxesSkipped ?? 0) + 1;
            continue;
          }

          // In merge mode, never resurrect a previously deleted tax row or duplicate an existing row
          const existingById = await db.getFirstAsync<
            Pick<TransactionTaxRow, 'id' | 'deleted_at'>
          >('SELECT id, deleted_at FROM transaction_taxes WHERE id = ? LIMIT 1', tax.id);
          if (existingById) {
            result.transactionTaxesSkipped = (result.transactionTaxesSkipped ?? 0) + 1;
            continue;
          }

          const slotDuplicate =
            tax.taxType === 'other'
              ? await db.getFirstAsync<{ id: string }>(
                  `SELECT id FROM transaction_taxes
                   WHERE transaction_id = ? AND tax_type = 'other' AND custom_name_key = ? AND deleted_at IS NULL
                   LIMIT 1`,
                  tax.transactionId,
                  customNameKey,
                )
              : await db.getFirstAsync<{ id: string }>(
                  `SELECT id FROM transaction_taxes
                   WHERE transaction_id = ? AND tax_type = ? AND deleted_at IS NULL
                   LIMIT 1`,
                  tax.transactionId,
                  tax.taxType,
                );
          if (slotDuplicate) {
            result.transactionTaxesSkipped = (result.transactionTaxesSkipped ?? 0) + 1;
            continue;
          }

          const activeSumRow = await db.getFirstAsync<{ total: number }>(
            'SELECT COALESCE(SUM(amount_minor), 0) AS total FROM transaction_taxes WHERE transaction_id = ? AND deleted_at IS NULL',
            tax.transactionId,
          );
          if ((activeSumRow?.total ?? 0) + tax.amountMinor > txRow.amount_minor) {
            result.transactionTaxesSkipped = (result.transactionTaxesSkipped ?? 0) + 1;
            continue;
          }

          const sortOrder =
            Number.isInteger(tax.sortOrder) && tax.sortOrder >= 0 ? tax.sortOrder : 0;

          await db.runAsync(
            `INSERT INTO transaction_taxes (
              id, transaction_id, tax_type, custom_name, custom_name_key,
              amount_minor, sort_order, deleted_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
            tax.id,
            tax.transactionId,
            tax.taxType,
            customName,
            customNameKey,
            tax.amountMinor,
            sortOrder,
            tax.createdAt,
            tax.updatedAt,
          );
          result.transactionTaxesInserted = (result.transactionTaxesInserted ?? 0) + 1;
        }
      }

      // 5b. Transfers & Credit-Card Repayments
      for (const tr of payload.transfers ?? []) {
        const mappedFromId = accountIdMap.get(tr.fromAccountId) ?? tr.fromAccountId;
        const mappedToId = accountIdMap.get(tr.toAccountId) ?? tr.toAccountId;
        const trCurrency = tr.currencyCode.trim().toUpperCase();
        const fromType = existingAccountType.get(mappedFromId);
        const toType = existingAccountType.get(mappedToId);

        const accountsExist =
          existingAccountIds.has(mappedFromId) &&
          existingAccountIds.has(mappedToId) &&
          mappedFromId !== mappedToId;
        const currenciesMatch =
          existingAccountCurrency.get(mappedFromId) === trCurrency &&
          existingAccountCurrency.get(mappedToId) === trCurrency;
        const validTypes =
          fromType !== 'credit_card' &&
          (tr.kind === 'transfer' ? toType !== 'credit_card' : toType === 'credit_card');

        if (
          !accountsExist ||
          !currenciesMatch ||
          !validTypes ||
          !Number.isSafeInteger(tr.amountMinor) ||
          tr.amountMinor <= 0
        ) {
          result.transfersSkipped = (result.transfersSkipped ?? 0) + 1;
          continue;
        }

        const res = await db.runAsync(
          `INSERT INTO transfers (
            id, kind, from_account_id, to_account_id, amount_minor,
            currency_code, transfer_date, note, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            from_account_id = excluded.from_account_id,
            to_account_id = excluded.to_account_id,
            amount_minor = excluded.amount_minor,
            currency_code = excluded.currency_code,
            transfer_date = excluded.transfer_date,
            note = excluded.note,
            deleted_at = NULL,
            updated_at = excluded.updated_at
          WHERE transfers.deleted_at IS NOT NULL`,
          tr.id,
          tr.kind,
          mappedFromId,
          mappedToId,
          tr.amountMinor,
          trCurrency,
          tr.transferDate,
          tr.note ?? null,
          tr.createdAt,
          tr.updatedAt,
        );
        if (res.changes > 0) {
          result.transfersInserted = (result.transfersInserted ?? 0) + 1;
        } else {
          result.transfersSkipped = (result.transfersSkipped ?? 0) + 1;
        }
      }

      // 5c. Savings Pot Operations
      if (!hasPotOpsTable) {
        result.savingsPotOperationsSkipped =
          (result.savingsPotOperationsSkipped ?? 0) +
          (payload.savingsPotOperations?.length ?? 0);
      } else {
        for (const op of payload.savingsPotOperations ?? []) {
          if (op.operationType === 'expense_spend' && !hasPotSpendTxCol) {
            result.savingsPotOperationsSkipped =
              (result.savingsPotOperationsSkipped ?? 0) + 1;
            continue;
          }

          const mappedAccountId = accountIdMap.get(op.sourceAccountId) ?? op.sourceAccountId;
          const mappedSourcePotId = op.sourcePotId
            ? (potIdMap.get(op.sourcePotId) ?? op.sourcePotId)
            : null;
          const mappedDestPotId = op.destinationPotId
            ? (potIdMap.get(op.destinationPotId) ?? op.destinationPotId)
            : null;
          const opCurrency = op.currencyCode.trim().toUpperCase();
          const opTxId = op.transactionId ? op.transactionId.trim() : null;

          const validShape =
            (op.operationType === 'allocation' &&
              mappedSourcePotId === null &&
              mappedDestPotId !== null &&
              opTxId === null) ||
            (op.operationType === 'release' &&
              mappedSourcePotId !== null &&
              mappedDestPotId === null &&
              opTxId === null) ||
            (op.operationType === 'pot_transfer' &&
              mappedSourcePotId !== null &&
              mappedDestPotId !== null &&
              mappedSourcePotId !== mappedDestPotId &&
              opTxId === null) ||
            (op.operationType === 'expense_spend' &&
              mappedSourcePotId !== null &&
              mappedDestPotId === null &&
              opTxId !== null &&
              opTxId.length > 0);

          const accountValid =
            existingAccountIds.has(mappedAccountId) &&
            existingAccountType.get(mappedAccountId) !== 'credit_card' &&
            existingAccountCurrency.get(mappedAccountId) === opCurrency;

          const srcPotValid =
            mappedSourcePotId === null ||
            (existingPotIds.has(mappedSourcePotId) &&
              existingPotCurrency.get(mappedSourcePotId) === opCurrency);

          const dstPotValid =
            mappedDestPotId === null ||
            (existingPotIds.has(mappedDestPotId) &&
              existingPotCurrency.get(mappedDestPotId) === opCurrency);

          if (
            !validShape ||
            !accountValid ||
            !srcPotValid ||
            !dstPotValid ||
            !Number.isSafeInteger(op.amountMinor) ||
            op.amountMinor <= 0
          ) {
            result.savingsPotOperationsSkipped = (result.savingsPotOperationsSkipped ?? 0) + 1;
            continue;
          }

          if (hasPotSpendTxCol && op.operationType === 'expense_spend' && opTxId) {
            const linkedTx = await db.getFirstAsync<
              Pick<
                TransactionRow,
                'id' | 'type' | 'account_id' | 'amount_minor' | 'currency_code' | 'deleted_at'
              >
            >(
              'SELECT id, type, account_id, amount_minor, currency_code, deleted_at FROM transactions WHERE id = ? LIMIT 1',
              opTxId,
            );
            if (
              !linkedTx ||
              linkedTx.deleted_at !== null ||
              linkedTx.type !== 'expense' ||
              linkedTx.account_id !== mappedAccountId ||
              linkedTx.amount_minor !== op.amountMinor ||
              (linkedTx.currency_code ?? '').trim().toUpperCase() !== opCurrency
            ) {
              result.savingsPotOperationsSkipped = (result.savingsPotOperationsSkipped ?? 0) + 1;
              continue;
            }
            const existingActiveForTx = await db.getFirstAsync<{ id: string }>(
              'SELECT id FROM savings_pot_operations WHERE transaction_id = ? AND deleted_at IS NULL AND id != ? LIMIT 1',
              opTxId,
              op.id,
            );
            if (existingActiveForTx) {
              result.savingsPotOperationsSkipped = (result.savingsPotOperationsSkipped ?? 0) + 1;
              continue;
            }
          }

          const res = hasPotSpendTxCol
            ? await db.runAsync(
                `INSERT INTO savings_pot_operations (
                  id, operation_type, source_pot_id, destination_pot_id, source_account_id,
                  transaction_id, amount_minor, currency_code, operation_date, note, deleted_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  operation_type = excluded.operation_type,
                  source_pot_id = excluded.source_pot_id,
                  destination_pot_id = excluded.destination_pot_id,
                  source_account_id = excluded.source_account_id,
                  transaction_id = excluded.transaction_id,
                  amount_minor = excluded.amount_minor,
                  currency_code = excluded.currency_code,
                  operation_date = excluded.operation_date,
                  note = excluded.note,
                  deleted_at = NULL,
                  updated_at = excluded.updated_at
                WHERE savings_pot_operations.deleted_at IS NOT NULL`,
                op.id,
                op.operationType,
                mappedSourcePotId,
                mappedDestPotId,
                mappedAccountId,
                op.operationType === 'expense_spend' ? opTxId : null,
                op.amountMinor,
                opCurrency,
                op.operationDate,
                op.note ?? null,
                op.createdAt,
                op.updatedAt,
              )
            : await db.runAsync(
                `INSERT INTO savings_pot_operations (
                  id, operation_type, source_pot_id, destination_pot_id, source_account_id,
                  amount_minor, currency_code, operation_date, note, deleted_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  operation_type = excluded.operation_type,
                  source_pot_id = excluded.source_pot_id,
                  destination_pot_id = excluded.destination_pot_id,
                  source_account_id = excluded.source_account_id,
                  amount_minor = excluded.amount_minor,
                  currency_code = excluded.currency_code,
                  operation_date = excluded.operation_date,
                  note = excluded.note,
                  deleted_at = NULL,
                  updated_at = excluded.updated_at
                WHERE savings_pot_operations.deleted_at IS NOT NULL`,
                op.id,
                op.operationType,
                mappedSourcePotId,
                mappedDestPotId,
                mappedAccountId,
                op.amountMinor,
                opCurrency,
                op.operationDate,
                op.note ?? null,
                op.createdAt,
                op.updatedAt,
              );
          if (res.changes > 0) {
            result.savingsPotOperationsInserted =
              (result.savingsPotOperationsInserted ?? 0) + 1;
          } else {
            result.savingsPotOperationsSkipped =
              (result.savingsPotOperationsSkipped ?? 0) + 1;
          }
        }
      }

      // 6. Notifications (optional)
      for (const n of payload.notifications ?? []) {
        await db.runAsync(
          `INSERT OR IGNORE INTO notifications (
            id, type, title, body, is_read, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          n.id,
          n.type,
          n.title,
          n.body,
          n.isRead ? 1 : 0,
          n.metadataJson ?? null,
          n.createdAt,
        );
      }
    });

    // If linked to a cloud account, queue full workspace sync so restored data uploads safely
    const syncRow = await db.getFirstAsync<Pick<SyncStateRow, 'linked_user_id'>>(
      'SELECT linked_user_id FROM sync_state WHERE id = 1 LIMIT 1',
    );
    if (syncRow?.linked_user_id) {
      await this.syncRepo.enqueueFullWorkspaceForMigration(syncRow.linked_user_id);
    }

    return result;
  }

  async clearAllData(): Promise<void> {
    const db = await this.getDb();
    const hasPotOpsTable = await hasTable(db, 'savings_pot_operations');
    const hasPotsTable = await hasTable(db, 'savings_pots');
    const hasTaxTable = await hasTable(db, 'transaction_taxes');
    const hasConflictsTable = await hasTable(db, 'sync_conflicts');
    await runInSerializedTransaction(db, async () => {
      await db.runAsync('DELETE FROM media_sync_map');
      await db.runAsync('DELETE FROM sync_outbox');
      if (hasConflictsTable) {
        await db.runAsync('DELETE FROM sync_conflicts');
      }
      if (await hasTable(db, 'transaction_tax_remote_active')) {
        await db.runAsync('DELETE FROM transaction_tax_remote_active');
      }
      if (hasTaxTable) {
        await db.runAsync('DELETE FROM transaction_taxes');
      }
      if (hasPotOpsTable) {
        await db.runAsync('DELETE FROM savings_pot_operations');
      }
      if (hasPotsTable) {
        await db.runAsync('DELETE FROM savings_pots');
      }
      await db.runAsync('DELETE FROM transaction_tags');
      await db.runAsync('DELETE FROM transfers');
      await db.runAsync('DELETE FROM transactions');
      await db.runAsync('DELETE FROM budgets');
      await db.runAsync('DELETE FROM tags');
      await db.runAsync('DELETE FROM payment_methods');
      await db.runAsync('DELETE FROM categories');
      await db.runAsync('DELETE FROM accounts');
      await db.runAsync('DELETE FROM notifications');
      await db.runAsync('DELETE FROM app_settings');
      await db.runAsync(
        `UPDATE sync_state
         SET migration_completed_at = NULL,
             last_synced_at = NULL,
             last_error = NULL,
             sync_status = 'idle',
             cursors_json = '{}'
         WHERE id = 1`,
      );
      await seedDefaultSettings(db);
      await seedDefaultPaymentMethods(db);
      await seedDefaultCurrencies(db);
      await seedV2DefaultCategoriesSafely(db);
      await ensureDefaultCashAccountRow(db, {
        currencyCode: DEFAULT_CURRENCY_CODE,
        primaryCurrencyCode: DEFAULT_CURRENCY_CODE,
      });
    });
  }
}
