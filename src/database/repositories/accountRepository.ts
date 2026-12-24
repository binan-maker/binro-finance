import { DEFAULT_CURRENCY_CODE, isValidIsoCurrencyCode } from '@/constants/currencies';
import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import {
  deterministicDefaultAccountId,
  ensureDefaultCashAccountRow,
} from '@/database/migrations/006_v6_accounts';
import type {
  AccountRow,
  CreateAccountInput,
  IAccountRepository,
  UpdateAccountInput,
} from '@/types/database';
import type { Account, AccountType } from '@/types/models';
import { generateUUID } from '@/utils/uuid';

import { mapAccountRow } from './mappers';
import { hasTable } from './schemaHelpers';
import { enqueueOutboxChangeIfLinked } from './syncRepository';
import { runInSerializedTransaction } from './writeLock';

const VALID_ACCOUNT_TYPES: readonly AccountType[] = [
  'cash',
  'bank',
  'wallet',
  'credit_card',
];

export const DEFAULT_ACCOUNT_ICON_BY_TYPE: Record<AccountType, string> = {
  cash: 'cash',
  bank: 'bank',
  wallet: 'wallet',
  credit_card: 'card',
};

export const DEFAULT_ACCOUNT_COLOR_BY_TYPE: Record<AccountType, string> = {
  cash: '#10B981',
  bank: '#2563EB',
  wallet: '#7C3AED',
  credit_card: '#DC2626',
};

function assertAccountInvariants(params: {
  name: string;
  type: AccountType;
  isSavingsAccount: boolean;
  currencyCode: string;
  openingBalanceMinor: number;
  openingDebtMinor: number;
  creditLimitMinor: number | null;
}) {
  if (!params.name.trim()) {
    throw new Error('Account name is required.');
  }
  if (params.name.trim().length > 40) {
    throw new Error('Account name must be 40 characters or fewer.');
  }
  if (!VALID_ACCOUNT_TYPES.includes(params.type)) {
    throw new Error('Invalid account type.');
  }
  if (!isValidIsoCurrencyCode(params.currencyCode)) {
    throw new Error('Account currency code must be a valid 3-letter ISO code.');
  }
  if (!Number.isSafeInteger(params.openingBalanceMinor) || params.openingBalanceMinor < 0) {
    throw new Error('Opening balance must be a non-negative integer in minor units.');
  }
  if (!Number.isSafeInteger(params.openingDebtMinor) || params.openingDebtMinor < 0) {
    throw new Error('Starting amount owed must be a non-negative integer in minor units.');
  }
  if (
    params.creditLimitMinor !== null &&
    (!Number.isSafeInteger(params.creditLimitMinor) || params.creditLimitMinor <= 0)
  ) {
    throw new Error('Credit limit must be a positive integer in minor units.');
  }

  if (params.type === 'credit_card') {
    if (params.isSavingsAccount) {
      throw new Error('Credit card accounts cannot be marked as savings accounts.');
    }
    if (params.openingBalanceMinor !== 0) {
      throw new Error('Credit card accounts must use starting amount owed rather than opening balance.');
    }
  } else {
    if (params.openingDebtMinor !== 0) {
      throw new Error('Only credit card accounts can have a starting debt balance.');
    }
    if (params.creditLimitMinor !== null) {
      throw new Error('Credit limit is only supported for credit card accounts.');
    }
  }
}

export class SQLiteAccountRepository implements IAccountRepository {
  constructor(private readonly getDb: () => Promise<SqlDatabaseAdapter>) {}

  async getAll(options?: {
    includeArchived?: boolean;
    currencyCode?: string;
  }): Promise<Account[]> {
    const db = await this.getDb();
    const conditions: string[] = ['deleted_at IS NULL'];
    const params: SqlBindValue[] = [];

    if (!options?.includeArchived) {
      conditions.push('is_archived = 0');
    }
    if (options?.currencyCode) {
      conditions.push('UPPER(currency_code) = UPPER(?)');
      params.push(options.currencyCode.trim().toUpperCase());
    }

    const rows = await db.getAllAsync<AccountRow>(
      `SELECT * FROM accounts
       WHERE ${conditions.join(' AND ')}
       ORDER BY is_archived ASC, is_default DESC, sort_order ASC, created_at ASC`,
      ...params,
    );
    return rows.map(mapAccountRow);
  }

  async getById(id: string): Promise<Account | null> {
    const db = await this.getDb();
    const row = await db.getFirstAsync<AccountRow>(
      'SELECT * FROM accounts WHERE id = ? AND deleted_at IS NULL LIMIT 1',
      id,
    );
    return row ? mapAccountRow(row) : null;
  }

  async getDefaultByCurrency(currencyCode: string): Promise<Account | null> {
    const db = await this.getDb();
    const normalized = currencyCode.trim().toUpperCase();
    const row = await db.getFirstAsync<AccountRow>(
      `SELECT * FROM accounts
       WHERE UPPER(currency_code) = UPPER(?)
         AND type != 'credit_card'
         AND is_default = 1
         AND is_archived = 0
         AND deleted_at IS NULL
       LIMIT 1`,
      normalized,
    );
    if (row) return mapAccountRow(row);

    const fallbackActive = await db.getFirstAsync<AccountRow>(
      `SELECT * FROM accounts
       WHERE UPPER(currency_code) = UPPER(?)
         AND type != 'credit_card'
         AND is_archived = 0
         AND deleted_at IS NULL
       ORDER BY sort_order ASC, created_at ASC
       LIMIT 1`,
      normalized,
    );
    return fallbackActive ? mapAccountRow(fallbackActive) : null;
  }

  async ensureDefaultForCurrency(
    currencyCode: string,
    options?: { initialBalanceMinor?: number; name?: string },
  ): Promise<Account> {
    const normalized = currencyCode.trim().toUpperCase() || DEFAULT_CURRENCY_CODE;
    if (!isValidIsoCurrencyCode(normalized)) {
      throw new Error('Currency code must be a valid 3-letter ISO code.');
    }

    const db = await this.getDb();
    const now = new Date().toISOString();

    const settingsRow = await db.getFirstAsync<{ currency_code: string | null }>(
      'SELECT currency_code FROM app_settings WHERE id = 1 LIMIT 1',
    );
    const primaryCurrency = settingsRow?.currency_code?.trim().toUpperCase() || normalized;

    let accountId = deterministicDefaultAccountId(normalized);
    let createdOrUpdated = false;

    await runInSerializedTransaction(db, async () => {
      const existingDefault = await db.getFirstAsync<AccountRow>(
        `SELECT * FROM accounts
         WHERE UPPER(currency_code) = UPPER(?)
           AND type != 'credit_card'
           AND is_default = 1
           AND is_archived = 0
           AND deleted_at IS NULL
         LIMIT 1`,
        normalized,
      );

      if (existingDefault) {
        accountId = existingDefault.id;
        if (options?.initialBalanceMinor !== undefined) {
          if (
            !Number.isSafeInteger(options.initialBalanceMinor) ||
            options.initialBalanceMinor < 0
          ) {
            throw new Error('Opening balance must be a non-negative integer.');
          }
          await db.runAsync(
            'UPDATE accounts SET opening_balance_minor = ?, updated_at = ? WHERE id = ?',
            options.initialBalanceMinor,
            now,
            existingDefault.id,
          );
          createdOrUpdated = true;
        }
      } else {
        const activeAny = await db.getFirstAsync<AccountRow>(
          `SELECT * FROM accounts
           WHERE UPPER(currency_code) = UPPER(?)
             AND type != 'credit_card'
             AND is_archived = 0
             AND deleted_at IS NULL
           ORDER BY is_savings_account ASC, sort_order ASC, created_at ASC
           LIMIT 1`,
          normalized,
        );

        if (activeAny) {
          accountId = activeAny.id;
          await db.runAsync(
            `UPDATE accounts
             SET is_default = 1,
                 opening_balance_minor = COALESCE(?, opening_balance_minor),
                 updated_at = ?
             WHERE id = ?`,
            options?.initialBalanceMinor !== undefined && activeAny.type !== 'credit_card'
              ? options.initialBalanceMinor
              : null,
            now,
            activeAny.id,
          );
          createdOrUpdated = true;
        } else {
          accountId = await ensureDefaultCashAccountRow(db, {
            currencyCode: normalized,
            primaryCurrencyCode: primaryCurrency,
            openingBalanceMinor: options?.initialBalanceMinor ?? 0,
            now,
          });
          if (options?.name && options.name.trim()) {
            await db.runAsync(
              'UPDATE accounts SET name = ?, updated_at = ? WHERE id = ?',
              options.name.trim(),
              now,
              accountId,
            );
          }
          createdOrUpdated = true;
        }
      }

      if (createdOrUpdated) {
        await enqueueOutboxChangeIfLinked(db, {
          entityType: 'account',
          entityId: accountId,
          operation: 'upsert',
          localUpdatedAt: now,
        });
      }
    });

    const loaded = await this.getById(accountId);
    if (!loaded) {
      throw new Error('Failed to load default account.');
    }
    return loaded;
  }

  async setupOnboardingAccount(params: {
    currencyCode: string;
    openingBalanceMinor?: number;
  }): Promise<Account> {
    const normalized = params.currencyCode.trim().toUpperCase() || DEFAULT_CURRENCY_CODE;
    if (!isValidIsoCurrencyCode(normalized)) {
      throw new Error('Currency code must be a valid 3-letter ISO code.');
    }
    if (
      params.openingBalanceMinor !== undefined &&
      (!Number.isSafeInteger(params.openingBalanceMinor) || params.openingBalanceMinor < 0)
    ) {
      throw new Error('Opening balance must be a non-negative integer.');
    }

    const db = await this.getDb();
    const now = new Date().toISOString();

    await runInSerializedTransaction(db, async () => {
      const txCountRow = await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM transactions',
      );
      if ((txCountRow?.cnt ?? 0) === 0) {
        const hasPotsTable = await hasTable(db, 'savings_pots');
        const hasPotOpsTable = await hasTable(db, 'savings_pot_operations');
        const untouchedPlaceholders = await db.getAllAsync<Pick<AccountRow, 'id' | 'currency_code'>>(
          `SELECT id, currency_code FROM accounts
           WHERE deleted_at IS NULL
             AND id LIKE 'acc-default-%'
             AND type = 'cash'
             AND opening_balance_minor = 0
             AND opening_debt_minor = 0
             AND UPPER(currency_code) != UPPER(?)`,
          normalized,
        );
        for (const row of untouchedPlaceholders) {
          const potLinkRef = hasPotsTable
            ? await db.getFirstAsync<{ cnt: number }>(
                'SELECT COUNT(*) AS cnt FROM savings_pots WHERE linked_account_id = ?',
                row.id,
              )
            : null;
          const potOpRef = hasPotOpsTable
            ? await db.getFirstAsync<{ cnt: number }>(
                'SELECT COUNT(*) AS cnt FROM savings_pot_operations WHERE source_account_id = ?',
                row.id,
              )
            : null;
          if ((potLinkRef?.cnt ?? 0) === 0 && (potOpRef?.cnt ?? 0) === 0) {
            await db.runAsync('DELETE FROM accounts WHERE id = ?', row.id);
          }
        }
      }
    });

    const target = await this.ensureDefaultForCurrency(normalized, {
      initialBalanceMinor: params.openingBalanceMinor,
      name: 'Cash',
    });
    if (target.name !== 'Cash' && target.id === deterministicDefaultAccountId(normalized)) {
      await runInSerializedTransaction(db, async () => {
        const conflict = await db.getFirstAsync<{ id: string }>(
          `SELECT id FROM accounts
           WHERE LOWER(name) = 'cash' AND UPPER(currency_code) = UPPER(?)
             AND id != ? AND deleted_at IS NULL
           LIMIT 1`,
          normalized,
          target.id,
        );
        if (!conflict) {
          await db.runAsync(
            'UPDATE accounts SET name = ?, updated_at = ? WHERE id = ?',
            'Cash',
            now,
            target.id,
          );
          await enqueueOutboxChangeIfLinked(db, {
            entityType: 'account',
            entityId: target.id,
            operation: 'upsert',
            localUpdatedAt: now,
          });
        }
      });
    }

    return (await this.getById(target.id)) ?? target;
  }

  async create(input: CreateAccountInput): Promise<Account> {
    const trimmedName = input.name.trim();
    const currencyCode = input.currencyCode.trim().toUpperCase();
    const isSavingsAccount = Boolean(input.isSavingsAccount);
    const openingBalanceMinor = input.openingBalanceMinor ?? 0;
    const openingDebtMinor = input.openingDebtMinor ?? 0;
    const creditLimitMinor = input.creditLimitMinor ?? null;

    assertAccountInvariants({
      name: trimmedName,
      type: input.type,
      isSavingsAccount,
      currencyCode,
      openingBalanceMinor,
      openingDebtMinor,
      creditLimitMinor,
    });

    if (input.type === 'credit_card' && input.isDefault === true) {
      throw new Error('Credit card accounts cannot be set as the default account.');
    }

    const db = await this.getDb();
    const duplicate = await db.getFirstAsync<Pick<AccountRow, 'id'>>(
      `SELECT id FROM accounts
       WHERE LOWER(name) = LOWER(?)
         AND UPPER(currency_code) = UPPER(?)
         AND deleted_at IS NULL
       LIMIT 1`,
      trimmedName,
      currencyCode,
    );
    if (duplicate) {
      throw new Error(`An account named "${trimmedName}" already exists in ${currencyCode}.`);
    }

    const id = input.id ?? generateUUID();
    const now = new Date().toISOString();
    const icon = input.icon?.trim() || DEFAULT_ACCOUNT_ICON_BY_TYPE[input.type];
    const color = input.color?.trim() || DEFAULT_ACCOUNT_COLOR_BY_TYPE[input.type];
    const includeInNetWorth = input.includeInNetWorth !== undefined ? input.includeInNetWorth : true;

    await runInSerializedTransaction(db, async () => {
      const existingDefault = await db.getFirstAsync<Pick<AccountRow, 'id'>>(
        `SELECT id FROM accounts
         WHERE UPPER(currency_code) = UPPER(?)
           AND is_default = 1
           AND deleted_at IS NULL
         LIMIT 1`,
        currencyCode,
      );

      // Every currency with an eligible liquid account gets a default account automatically if none exists yet.
      // Credit cards can never be default accounts.
      const shouldBeDefault =
        input.type !== 'credit_card' && (input.isDefault === true || !existingDefault);

      if (shouldBeDefault && existingDefault) {
        await db.runAsync(
          `UPDATE accounts
           SET is_default = 0, updated_at = ?
           WHERE UPPER(currency_code) = UPPER(?)
             AND is_default = 1
             AND deleted_at IS NULL`,
          now,
          currencyCode,
        );
        await enqueueOutboxChangeIfLinked(db, {
          entityType: 'account',
          entityId: existingDefault.id,
          operation: 'upsert',
          localUpdatedAt: now,
        });
      }

      let nextSortOrder = input.sortOrder;
      if (nextSortOrder === undefined) {
        const maxSort = await db.getFirstAsync<{ max_sort: number | null }>(
          'SELECT MAX(sort_order) AS max_sort FROM accounts WHERE UPPER(currency_code) = UPPER(?) AND deleted_at IS NULL',
          currencyCode,
        );
        nextSortOrder = (maxSort?.max_sort ?? -1) + 1;
      }

      await db.runAsync(
        `INSERT INTO accounts (
          id, name, type, is_savings_account, currency_code,
          opening_balance_minor, opening_debt_minor, credit_limit_minor,
          icon, color, include_in_net_worth, is_default, is_archived, sort_order,
          deleted_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)`,
        id,
        trimmedName,
        input.type,
        isSavingsAccount ? 1 : 0,
        currencyCode,
        openingBalanceMinor,
        openingDebtMinor,
        creditLimitMinor,
        icon,
        color,
        includeInNetWorth ? 1 : 0,
        shouldBeDefault ? 1 : 0,
        nextSortOrder,
        now,
        now,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'account',
        entityId: id,
        operation: 'upsert',
        localUpdatedAt: now,
      });
    });

    const created = await this.getById(id);
    if (!created) {
      throw new Error('Failed to load newly created account.');
    }
    return created;
  }

  async update(id: string, input: UpdateAccountInput): Promise<Account> {
    const existing = await this.getById(id);
    if (!existing) {
      throw new Error('Account not found.');
    }

    if (
      input.currencyCode !== undefined &&
      input.currencyCode.trim().toUpperCase() !== existing.currencyCode
    ) {
      throw new Error('Account currency cannot be changed after creation.');
    }

    const nextType = input.type ?? existing.type;
    if (
      nextType !== existing.type &&
      (existing.type === 'credit_card' || nextType === 'credit_card')
    ) {
      const db = await this.getDb();
      const txRef = await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM transactions WHERE account_id = ?',
        id,
      );
      const transferRef = await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM transfers WHERE from_account_id = ? OR to_account_id = ?',
        id,
        id,
      );
      const hasPotsTable = await hasTable(db, 'savings_pots');
      const hasPotOpsTable = await hasTable(db, 'savings_pot_operations');
      const potLinkRef = hasPotsTable
        ? await db.getFirstAsync<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM savings_pots WHERE linked_account_id = ?',
            id,
          )
        : null;
      const potOpRef = hasPotOpsTable
        ? await db.getFirstAsync<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM savings_pot_operations WHERE source_account_id = ?',
            id,
          )
        : null;
      if (
        (txRef?.cnt ?? 0) > 0 ||
        (transferRef?.cnt ?? 0) > 0 ||
        (potLinkRef?.cnt ?? 0) > 0 ||
        (potOpRef?.cnt ?? 0) > 0
      ) {
        throw new Error(
          'Cannot switch between credit card and asset account types once transactions, transfers, or savings pots reference this account.',
        );
      }
    }

    const nextName = (input.name ?? existing.name).trim();
    const nextIsSavings =
      nextType === 'credit_card'
        ? false
        : input.isSavingsAccount !== undefined
          ? input.isSavingsAccount
          : existing.isSavingsAccount;

    const nextOpeningBalance =
      nextType === 'credit_card'
        ? 0
        : input.openingBalanceMinor !== undefined
          ? input.openingBalanceMinor
          : existing.openingBalanceMinor;

    const nextOpeningDebt =
      nextType === 'credit_card'
        ? input.openingDebtMinor !== undefined
          ? input.openingDebtMinor
          : existing.openingDebtMinor
        : 0;

    const nextCreditLimit =
      nextType === 'credit_card'
        ? input.creditLimitMinor !== undefined
          ? input.creditLimitMinor
          : existing.creditLimitMinor
        : null;

    assertAccountInvariants({
      name: nextName,
      type: nextType,
      isSavingsAccount: nextIsSavings,
      currencyCode: existing.currencyCode,
      openingBalanceMinor: nextOpeningBalance,
      openingDebtMinor: nextOpeningDebt,
      creditLimitMinor: nextCreditLimit,
    });

    if (input.type === 'credit_card' && input.isSavingsAccount === true) {
      throw new Error('Credit card accounts cannot be marked as savings accounts.');
    }
    if (input.type === 'credit_card' && input.openingBalanceMinor && input.openingBalanceMinor > 0) {
      throw new Error('Credit card accounts must use starting amount owed rather than opening balance.');
    }
    if (
      nextType !== 'credit_card' &&
      input.openingDebtMinor !== undefined &&
      input.openingDebtMinor > 0
    ) {
      throw new Error('Only credit card accounts can have a starting debt balance.');
    }

    const nextIsArchived =
      input.isArchived !== undefined ? input.isArchived : existing.isArchived;

    if (nextIsArchived && input.isDefault === true) {
      throw new Error('Archived accounts cannot be set as the default account.');
    }
    if (nextType === 'credit_card' && input.isDefault === true) {
      throw new Error('Credit card accounts cannot be set as the default account.');
    }
    if (nextType === 'credit_card' && existing.isDefault && input.isDefault !== false) {
      throw new Error(
        'Default accounts cannot be converted to credit cards. Set another account as default first.',
      );
    }

    const db = await this.getDb();
    if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
      const duplicate = await db.getFirstAsync<Pick<AccountRow, 'id'>>(
        `SELECT id FROM accounts
         WHERE LOWER(name) = LOWER(?)
           AND UPPER(currency_code) = UPPER(?)
           AND id != ?
           AND deleted_at IS NULL
         LIMIT 1`,
        nextName,
        existing.currencyCode,
        id,
      );
      if (duplicate) {
        throw new Error(
          `An account named "${nextName}" already exists in ${existing.currencyCode}.`,
        );
      }
    }

    const now = new Date().toISOString();
    await runInSerializedTransaction(db, async () => {
      let nextIsDefault =
        input.isDefault !== undefined ? input.isDefault : existing.isDefault;
      if (nextType === 'credit_card') {
        nextIsDefault = false;
      }

      if (nextIsArchived && nextIsDefault) {
        // Must promote another active liquid account in the same currency before archiving default
        const replacement = await db.getFirstAsync<AccountRow>(
          `SELECT * FROM accounts
           WHERE UPPER(currency_code) = UPPER(?)
             AND id != ?
             AND type != 'credit_card'
             AND is_archived = 0
             AND deleted_at IS NULL
           ORDER BY is_savings_account ASC, sort_order ASC, created_at ASC
           LIMIT 1`,
          existing.currencyCode,
          id,
        );
        if (!replacement) {
          throw new Error(
            'You must keep at least one active non-credit account for this currency before archiving the default account.',
          );
        }

        await db.runAsync(
          'UPDATE accounts SET is_default = 0, is_archived = 1, updated_at = ? WHERE id = ?',
          now,
          id,
        );
        await db.runAsync(
          'UPDATE accounts SET is_default = 1, updated_at = ? WHERE id = ?',
          now,
          replacement.id,
        );
        await enqueueOutboxChangeIfLinked(db, {
          entityType: 'account',
          entityId: replacement.id,
          operation: 'upsert',
          localUpdatedAt: now,
        });
        nextIsDefault = false;
      } else if (nextIsDefault && !existing.isDefault) {
        if (nextIsArchived) {
          throw new Error('Archived accounts cannot be set as the default account.');
        }
        if (nextType === 'credit_card') {
          throw new Error('Credit card accounts cannot be set as the default account.');
        }
        const prevDefaults = await db.getAllAsync<Pick<AccountRow, 'id'>>(
          `SELECT id FROM accounts
           WHERE UPPER(currency_code) = UPPER(?)
             AND id != ?
             AND is_default = 1
             AND deleted_at IS NULL`,
          existing.currencyCode,
          id,
        );
        if (prevDefaults.length > 0) {
          await db.runAsync(
            `UPDATE accounts
             SET is_default = 0, updated_at = ?
             WHERE UPPER(currency_code) = UPPER(?)
               AND id != ?
               AND is_default = 1
               AND deleted_at IS NULL`,
            now,
            existing.currencyCode,
            id,
          );
          for (const prev of prevDefaults) {
            await enqueueOutboxChangeIfLinked(db, {
              entityType: 'account',
              entityId: prev.id,
              operation: 'upsert',
              localUpdatedAt: now,
            });
          }
        }
      } else if (!nextIsArchived && existing.isArchived && !nextIsDefault && nextType !== 'credit_card') {
        const currentDefault = await db.getFirstAsync<Pick<AccountRow, 'id'>>(
          `SELECT id FROM accounts
           WHERE UPPER(currency_code) = UPPER(?)
             AND is_default = 1
             AND deleted_at IS NULL
           LIMIT 1`,
          existing.currencyCode,
        );
        if (!currentDefault) {
          nextIsDefault = true;
        }
      }

      await db.runAsync(
        `UPDATE accounts
         SET name = ?,
             type = ?,
             is_savings_account = ?,
             opening_balance_minor = ?,
             opening_debt_minor = ?,
             credit_limit_minor = ?,
             icon = ?,
             color = ?,
             include_in_net_worth = ?,
             is_default = ?,
             is_archived = ?,
             sort_order = ?,
             updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
        nextName,
        nextType,
        nextIsSavings ? 1 : 0,
        nextOpeningBalance,
        nextOpeningDebt,
        nextCreditLimit,
        input.icon?.trim() || existing.icon,
        input.color?.trim() || existing.color,
        (input.includeInNetWorth ?? existing.includeInNetWorth) ? 1 : 0,
        nextIsDefault ? 1 : 0,
        nextIsArchived ? 1 : 0,
        input.sortOrder ?? existing.sortOrder,
        now,
        id,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'account',
        entityId: id,
        operation: 'upsert',
        localUpdatedAt: now,
      });
    });

    const updated = await this.getById(id);
    if (!updated) {
      throw new Error('Failed to load updated account.');
    }
    return updated;
  }

  async setDefault(id: string): Promise<Account> {
    const existing = await this.getById(id);
    if (!existing) {
      throw new Error('Account not found.');
    }
    if (existing.isArchived) {
      throw new Error('Archived accounts cannot be set as the default account.');
    }
    if (existing.type === 'credit_card') {
      throw new Error('Credit card accounts cannot be set as the default account.');
    }
    if (existing.isDefault) {
      return existing;
    }
    return this.update(id, { isDefault: true });
  }

  async archive(id: string, replacementDefaultAccountId?: string): Promise<Account> {
    const existing = await this.getById(id);
    if (!existing) {
      throw new Error('Account not found.');
    }
    if (existing.isArchived) {
      return existing;
    }

    if (replacementDefaultAccountId && existing.isDefault) {
      if (replacementDefaultAccountId === id) {
        throw new Error('Replacement default account must be a different account.');
      }
      const replacement = await this.getById(replacementDefaultAccountId);
      if (!replacement || replacement.isArchived) {
        throw new Error('Replacement default account must be an active account.');
      }
      if (replacement.type === 'credit_card') {
        throw new Error('Credit card accounts cannot be set as the default account.');
      }
      if (replacement.currencyCode !== existing.currencyCode) {
        throw new Error('Replacement default account must use the same currency.');
      }
      await this.setDefault(replacement.id);
    }

    return this.update(id, { isArchived: true });
  }

  async restore(id: string): Promise<Account> {
    return this.update(id, { isArchived: false });
  }

  async delete(id: string): Promise<void> {
    const existing = await this.getById(id);
    if (!existing) {
      throw new Error('Account not found.');
    }
    if (existing.isDefault) {
      throw new Error(
        'Default accounts cannot be deleted. Set another account as default first.',
      );
    }

    const db = await this.getDb();
    const now = new Date().toISOString();
    await runInSerializedTransaction(db, async () => {
      const current = await db.getFirstAsync<AccountRow>(
        'SELECT * FROM accounts WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        id,
      );
      if (!current) {
        return;
      }
      if (current.is_default === 1) {
        throw new Error(
          'Default accounts cannot be deleted. Set another account as default first.',
        );
      }
      const txRef = await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM transactions WHERE account_id = ?',
        id,
      );
      const transferRef = await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM transfers WHERE from_account_id = ? OR to_account_id = ?',
        id,
        id,
      );
      const hasPotsTable = await hasTable(db, 'savings_pots');
      const hasPotOpsTable = await hasTable(db, 'savings_pot_operations');
      const potLinkRef = hasPotsTable
        ? await db.getFirstAsync<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM savings_pots WHERE linked_account_id = ?',
            id,
          )
        : null;
      const potOpRef = hasPotOpsTable
        ? await db.getFirstAsync<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM savings_pot_operations WHERE source_account_id = ?',
            id,
          )
        : null;
      if (
        (txRef?.cnt ?? 0) > 0 ||
        (transferRef?.cnt ?? 0) > 0 ||
        (potLinkRef?.cnt ?? 0) > 0 ||
        (potOpRef?.cnt ?? 0) > 0
      ) {
        throw new Error(
          'Accounts with transactions, transfers, or savings pot activity cannot be deleted. Archive this account instead.',
        );
      }

      await db.runAsync(
        'UPDATE accounts SET deleted_at = ?, is_default = 0, updated_at = ? WHERE id = ?',
        now,
        now,
        id,
      );
      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'account',
        entityId: id,
        operation: 'delete',
        localUpdatedAt: now,
      });
    });
  }
}
