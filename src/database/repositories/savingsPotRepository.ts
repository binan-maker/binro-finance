import { isValidIsoCurrencyCode } from '@/constants/currencies';
import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import {
  calculateAccountUnreservedBalanceMinor,
  calculatePotBalanceOnAccountMinor,
} from '@/services/calculations/financialCalculations';
import type {
  AccountRow,
  AllocateToPotInput,
  CreateSavingsPotInput,
  ISavingsPotRepository,
  ReleaseFromPotInput,
  SavingsPotOperationFilters,
  SavingsPotOperationRow,
  SavingsPotRow,
  TransactionRow,
  TransferBetweenPotsInput,
  TransferRow,
  UpdateSavingsPotInput,
} from '@/types/database';
import type { SavingsPot, SavingsPotOperation } from '@/types/models';
import { isValidISODate } from '@/utils/date';
import { generateUUID } from '@/utils/uuid';

import {
  mapAccountRow,
  mapSavingsPotOperationRow,
  mapSavingsPotRow,
  mapTransactionRow,
  mapTransferRow,
} from './mappers';
import { enqueueOutboxChangeIfLinked } from './syncRepository';
import { runInSerializedTransaction } from './writeLock';

function validatePotNameValue(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('Savings pot name is required.');
  }
  if (trimmed.length > 40) {
    throw new Error('Savings pot name must be 40 characters or fewer.');
  }
  return trimmed;
}

export class SQLiteSavingsPotRepository implements ISavingsPotRepository {
  constructor(private readonly getDb: () => Promise<SqlDatabaseAdapter>) {}

  private async assertWorkspaceOwnership(
    db: SqlDatabaseAdapter,
    ownerUserId?: string | null,
  ): Promise<void> {
    if (!ownerUserId) return;
    const syncStateRow = await db.getFirstAsync<{ linked_user_id: string | null }>(
      'SELECT linked_user_id FROM sync_state WHERE id = 1 LIMIT 1',
    );
    if (
      syncStateRow?.linked_user_id &&
      syncStateRow.linked_user_id !== ownerUserId
    ) {
      throw new Error('Selected account belongs to another user.');
    }
  }

  private async loadAccountUnreservedBalanceInTx(
    db: SqlDatabaseAdapter,
    accountRow: AccountRow,
  ): Promise<number> {
    const account = mapAccountRow(accountRow);
    const txRows = await db.getAllAsync<TransactionRow>(
      'SELECT * FROM transactions WHERE account_id = ? AND deleted_at IS NULL',
      accountRow.id,
    );
    const trRows = await db.getAllAsync<TransferRow>(
      'SELECT * FROM transfers WHERE (from_account_id = ? OR to_account_id = ?) AND deleted_at IS NULL',
      accountRow.id,
      accountRow.id,
    );
    const potOpRows = await db.getAllAsync<SavingsPotOperationRow>(
      'SELECT * FROM savings_pot_operations WHERE source_account_id = ? AND deleted_at IS NULL',
      accountRow.id,
    );
    return calculateAccountUnreservedBalanceMinor(
      account,
      txRows.map((row) => mapTransactionRow(row, account.currencyCode)),
      trRows.map(mapTransferRow),
      potOpRows.map(mapSavingsPotOperationRow),
    );
  }

  async getAllPots(options?: {
    includeArchived?: boolean;
    currencyCode?: string;
  }): Promise<SavingsPot[]> {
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

    const rows = await db.getAllAsync<SavingsPotRow>(
      `SELECT * FROM savings_pots
       WHERE ${conditions.join(' AND ')}
       ORDER BY is_archived ASC, sort_order ASC, created_at ASC`,
      ...params,
    );
    return rows.map(mapSavingsPotRow);
  }

  async getPotById(id: string): Promise<SavingsPot | null> {
    const db = await this.getDb();
    const row = await db.getFirstAsync<SavingsPotRow>(
      'SELECT * FROM savings_pots WHERE id = ? AND deleted_at IS NULL LIMIT 1',
      id,
    );
    return row ? mapSavingsPotRow(row) : null;
  }

  async getAllOperations(
    filters?: SavingsPotOperationFilters,
  ): Promise<SavingsPotOperation[]> {
    const db = await this.getDb();
    const conditions: string[] = ['deleted_at IS NULL'];
    const params: SqlBindValue[] = [];

    if (filters?.potId) {
      conditions.push('(source_pot_id = ? OR destination_pot_id = ?)');
      params.push(filters.potId, filters.potId);
    }
    if (filters?.accountId) {
      conditions.push('source_account_id = ?');
      params.push(filters.accountId);
    }
    if (filters?.transactionId) {
      conditions.push('transaction_id = ?');
      params.push(filters.transactionId);
    }
    if (filters?.operationType && filters.operationType !== 'all') {
      conditions.push('operation_type = ?');
      params.push(filters.operationType);
    }
    if (filters?.currencyCode) {
      conditions.push('UPPER(currency_code) = UPPER(?)');
      params.push(filters.currencyCode.trim().toUpperCase());
    }
    if (filters?.startDate) {
      conditions.push('operation_date >= ?');
      params.push(filters.startDate);
    }
    if (filters?.endDate) {
      conditions.push('operation_date <= ?');
      params.push(filters.endDate);
    }

    let limitClause = '';
    if (typeof filters?.limit === 'number' && filters.limit > 0) {
      limitClause += ` LIMIT ${Math.floor(filters.limit)}`;
      if (typeof filters.offset === 'number' && filters.offset >= 0) {
        limitClause += ` OFFSET ${Math.floor(filters.offset)}`;
      }
    }

    const rows = await db.getAllAsync<SavingsPotOperationRow>(
      `SELECT * FROM savings_pot_operations
       WHERE ${conditions.join(' AND ')}
       ORDER BY operation_date DESC, created_at DESC${limitClause}`,
      ...params,
    );
    return rows.map(mapSavingsPotOperationRow);
  }

  async getOperationById(id: string): Promise<SavingsPotOperation | null> {
    const db = await this.getDb();
    const row = await db.getFirstAsync<SavingsPotOperationRow>(
      'SELECT * FROM savings_pot_operations WHERE id = ? AND deleted_at IS NULL LIMIT 1',
      id,
    );
    return row ? mapSavingsPotOperationRow(row) : null;
  }

  async createPot(input: CreateSavingsPotInput): Promise<SavingsPot> {
    const trimmedName = validatePotNameValue(input.name);
    const currencyCode = input.currencyCode.trim().toUpperCase();
    if (!isValidIsoCurrencyCode(currencyCode)) {
      throw new Error('Savings pot currency code must be a valid 3-letter ISO code.');
    }

    const targetAmountMinor = input.targetAmountMinor ?? null;
    if (
      targetAmountMinor !== null &&
      (!Number.isSafeInteger(targetAmountMinor) || targetAmountMinor <= 0)
    ) {
      throw new Error('Target amount must be greater than zero.');
    }

    const targetDate = input.targetDate?.trim() ? input.targetDate.trim() : null;
    if (targetDate && !isValidISODate(targetDate)) {
      throw new Error('Target date must be a valid ISO date.');
    }

    const description = input.description?.trim() ? input.description.trim() : null;
    const linkedAccountId = input.linkedAccountId?.trim() ? input.linkedAccountId.trim() : null;
    const icon = input.icon?.trim() || 'wallet';
    const color = input.color?.trim() || '#10B981';

    const db = await this.getDb();
    const id = input.id ?? generateUUID();
    const now = new Date().toISOString();

    await runInSerializedTransaction(db, async () => {
      const duplicate = await db.getFirstAsync<Pick<SavingsPotRow, 'id'>>(
        `SELECT id FROM savings_pots
         WHERE LOWER(name) = LOWER(?)
           AND UPPER(currency_code) = UPPER(?)
           AND deleted_at IS NULL
         LIMIT 1`,
        trimmedName,
        currencyCode,
      );
      if (duplicate) {
        throw new Error(
          `A savings pot named "${trimmedName}" already exists in ${currencyCode}.`,
        );
      }

      if (linkedAccountId) {
        const acc = await db.getFirstAsync<AccountRow>(
          'SELECT * FROM accounts WHERE id = ? LIMIT 1',
          linkedAccountId,
        );
        if (!acc || acc.deleted_at !== null) {
          throw new Error('Linked account was not found or has been deleted.');
        }
        if (acc.is_archived === 1) {
          throw new Error('Cannot link an archived account to a savings pot.');
        }
        if (acc.type === 'credit_card') {
          throw new Error('Credit card accounts cannot back savings pots.');
        }
        if (acc.currency_code.trim().toUpperCase() !== currencyCode) {
          throw new Error('Linked account currency must match the savings pot currency.');
        }
      }

      let nextSortOrder = input.sortOrder;
      if (nextSortOrder === undefined) {
        const maxSort = await db.getFirstAsync<{ max_sort: number | null }>(
          'SELECT MAX(sort_order) AS max_sort FROM savings_pots WHERE UPPER(currency_code) = UPPER(?) AND deleted_at IS NULL',
          currencyCode,
        );
        nextSortOrder = (maxSort?.max_sort ?? -1) + 1;
      }

      await db.runAsync(
        `INSERT INTO savings_pots (
          id, name, description, icon, color, currency_code,
          target_amount_minor, target_date, linked_account_id,
          sort_order, is_archived, deleted_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
        id,
        trimmedName,
        description,
        icon,
        color,
        currencyCode,
        targetAmountMinor,
        targetDate,
        linkedAccountId,
        nextSortOrder,
        now,
        now,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'savings_pot',
        entityId: id,
        operation: 'upsert',
        localUpdatedAt: now,
      });
    });

    const created = await this.getPotById(id);
    if (!created) {
      throw new Error('Failed to load newly created savings pot.');
    }
    return created;
  }

  async updatePot(id: string, input: UpdateSavingsPotInput): Promise<SavingsPot> {
    const db = await this.getDb();
    const now = new Date().toISOString();

    await runInSerializedTransaction(db, async () => {
      const existingRow = await db.getFirstAsync<SavingsPotRow>(
        'SELECT * FROM savings_pots WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        id,
      );
      if (!existingRow) {
        throw new Error('Savings pot not found.');
      }

      const currentCurrency = existingRow.currency_code.trim().toUpperCase();
      const nextCurrency =
        input.currencyCode !== undefined
          ? input.currencyCode.trim().toUpperCase()
          : currentCurrency;
      if (!isValidIsoCurrencyCode(nextCurrency)) {
        throw new Error('Savings pot currency code must be a valid 3-letter ISO code.');
      }

      if (nextCurrency !== currentCurrency) {
        const opCountRow = await db.getFirstAsync<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM savings_pot_operations WHERE source_pot_id = ? OR destination_pot_id = ?',
          id,
          id,
        );
        if ((opCountRow?.cnt ?? 0) > 0) {
          throw new Error(
            'Savings pot currency cannot be changed once operations exist.',
          );
        }
      }

      const nextName =
        input.name !== undefined ? validatePotNameValue(input.name) : existingRow.name;
      const nextDescription =
        input.description !== undefined
          ? input.description?.trim()
            ? input.description.trim()
            : null
          : existingRow.description;
      const nextTargetAmount =
        input.targetAmountMinor !== undefined
          ? input.targetAmountMinor
          : existingRow.target_amount_minor;
      if (
        nextTargetAmount !== null &&
        nextTargetAmount !== undefined &&
        (!Number.isSafeInteger(nextTargetAmount) || nextTargetAmount <= 0)
      ) {
        throw new Error('Target amount must be greater than zero.');
      }

      const nextTargetDate =
        input.targetDate !== undefined
          ? input.targetDate?.trim()
            ? input.targetDate.trim()
            : null
          : existingRow.target_date;
      if (nextTargetDate && !isValidISODate(nextTargetDate)) {
        throw new Error('Target date must be a valid ISO date.');
      }

      const nextLinkedAccountId =
        input.linkedAccountId !== undefined
          ? input.linkedAccountId?.trim()
            ? input.linkedAccountId.trim()
            : null
          : existingRow.linked_account_id;

      if (nextLinkedAccountId) {
        const acc = await db.getFirstAsync<AccountRow>(
          'SELECT * FROM accounts WHERE id = ? LIMIT 1',
          nextLinkedAccountId,
        );
        if (!acc || acc.deleted_at !== null) {
          throw new Error('Linked account was not found or has been deleted.');
        }
        const preservingExistingLink =
          nextLinkedAccountId === existingRow.linked_account_id;
        if (acc.is_archived === 1 && !preservingExistingLink) {
          throw new Error('Cannot link an archived account to a savings pot.');
        }
        if (acc.type === 'credit_card') {
          throw new Error('Credit card accounts cannot back savings pots.');
        }
        if (acc.currency_code.trim().toUpperCase() !== nextCurrency) {
          throw new Error('Linked account currency must match the savings pot currency.');
        }
      }

      if (
        nextName.toLowerCase() !== existingRow.name.toLowerCase() ||
        nextCurrency !== currentCurrency
      ) {
        const duplicate = await db.getFirstAsync<Pick<SavingsPotRow, 'id'>>(
          `SELECT id FROM savings_pots
           WHERE LOWER(name) = LOWER(?)
             AND UPPER(currency_code) = UPPER(?)
             AND id != ?
             AND deleted_at IS NULL
           LIMIT 1`,
          nextName,
          nextCurrency,
          id,
        );
        if (duplicate) {
          throw new Error(
            `A savings pot named "${nextName}" already exists in ${nextCurrency}.`,
          );
        }
      }

      const nextIcon = input.icon?.trim() || existingRow.icon || 'wallet';
      const nextColor = input.color?.trim() || existingRow.color || '#10B981';
      const nextSortOrder = input.sortOrder ?? existingRow.sort_order ?? 0;
      const nextArchived =
        input.isArchived !== undefined
          ? input.isArchived
            ? 1
            : 0
          : existingRow.is_archived ?? 0;

      await db.runAsync(
        `UPDATE savings_pots
         SET name = ?,
             description = ?,
             icon = ?,
             color = ?,
             currency_code = ?,
             target_amount_minor = ?,
             target_date = ?,
             linked_account_id = ?,
             sort_order = ?,
             is_archived = ?,
             updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
        nextName,
        nextDescription,
        nextIcon,
        nextColor,
        nextCurrency,
        nextTargetAmount ?? null,
        nextTargetDate,
        nextLinkedAccountId,
        nextSortOrder,
        nextArchived,
        now,
        id,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'savings_pot',
        entityId: id,
        operation: 'upsert',
        localUpdatedAt: now,
      });
    });

    const updated = await this.getPotById(id);
    if (!updated) {
      throw new Error('Failed to load updated savings pot.');
    }
    return updated;
  }

  async archivePot(id: string): Promise<SavingsPot> {
    const existing = await this.getPotById(id);
    if (!existing) {
      throw new Error('Savings pot not found.');
    }
    if (existing.isArchived) return existing;
    return this.updatePot(id, { isArchived: true });
  }

  async restorePot(id: string): Promise<SavingsPot> {
    const existing = await this.getPotById(id);
    if (!existing) {
      throw new Error('Savings pot not found.');
    }
    if (!existing.isArchived) return existing;
    return this.updatePot(id, { isArchived: false });
  }

  async deletePot(id: string): Promise<void> {
    const db = await this.getDb();
    const now = new Date().toISOString();

    await runInSerializedTransaction(db, async () => {
      const existing = await db.getFirstAsync<Pick<SavingsPotRow, 'id' | 'deleted_at'>>(
        'SELECT id, deleted_at FROM savings_pots WHERE id = ? LIMIT 1',
        id,
      );
      if (!existing || existing.deleted_at !== null) {
        throw new Error('Savings pot not found.');
      }

      const opRef = await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM savings_pot_operations WHERE source_pot_id = ? OR destination_pot_id = ?',
        id,
        id,
      );
      if ((opRef?.cnt ?? 0) > 0) {
        throw new Error(
          'Savings pots with allocation, release, move, or expense history cannot be deleted. Archive this pot instead.',
        );
      }

      await db.runAsync(
        'UPDATE savings_pots SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
        now,
        now,
        id,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'savings_pot',
        entityId: id,
        operation: 'delete',
        localUpdatedAt: now,
      });
    });
  }

  async allocate(input: AllocateToPotInput): Promise<SavingsPotOperation> {
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new Error('Allocation amount must be a positive integer in minor units.');
    }
    const normalizedCurrency = input.currencyCode.trim().toUpperCase();
    if (!isValidIsoCurrencyCode(normalizedCurrency)) {
      throw new Error('Allocation currency code must be a valid 3-letter ISO code.');
    }
    if (!isValidISODate(input.operationDate)) {
      throw new Error('Operation date must be a valid ISO date.');
    }
    const potId = input.potId?.trim();
    const sourceAccountId = input.sourceAccountId?.trim();
    if (!potId || !sourceAccountId) {
      throw new Error('Both a savings pot and a backing account are required.');
    }

    const db = await this.getDb();
    const id = input.id ?? generateUUID();
    const now = new Date().toISOString();
    const note = input.note?.trim() ? input.note.trim() : null;

    await runInSerializedTransaction(db, async () => {
      await this.assertWorkspaceOwnership(db, input.ownerUserId);

      const potRow = await db.getFirstAsync<SavingsPotRow>(
        'SELECT * FROM savings_pots WHERE id = ? LIMIT 1',
        potId,
      );
      if (!potRow || potRow.deleted_at !== null) {
        throw new Error('Savings pot was not found or has been deleted.');
      }
      if (potRow.is_archived === 1) {
        throw new Error('Cannot allocate funds into an archived savings pot.');
      }
      if (potRow.currency_code.trim().toUpperCase() !== normalizedCurrency) {
        throw new Error('Allocation currency must match the savings pot currency.');
      }

      const accRow = await db.getFirstAsync<AccountRow>(
        'SELECT * FROM accounts WHERE id = ? LIMIT 1',
        sourceAccountId,
      );
      if (!accRow || accRow.deleted_at !== null) {
        throw new Error('Backing account was not found or has been deleted.');
      }
      if (accRow.is_archived === 1) {
        throw new Error('Cannot allocate funds from an archived account.');
      }
      if (accRow.type === 'credit_card') {
        throw new Error('Credit card accounts cannot back savings pots.');
      }
      if (accRow.currency_code.trim().toUpperCase() !== normalizedCurrency) {
        throw new Error('Backing account currency must match the savings pot currency.');
      }

      const unreservedBalance = await this.loadAccountUnreservedBalanceInTx(db, accRow);
      if (input.amountMinor > unreservedBalance) {
        throw new Error('Insufficient unreserved balance in the selected account.');
      }

      await db.runAsync(
        `INSERT INTO savings_pot_operations (
          id, operation_type, source_pot_id, destination_pot_id, source_account_id,
          amount_minor, currency_code, operation_date, note, deleted_at, created_at, updated_at
        ) VALUES (?, 'allocation', NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        id,
        potId,
        sourceAccountId,
        input.amountMinor,
        normalizedCurrency,
        input.operationDate,
        note,
        now,
        now,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'savings_pot_operation',
        entityId: id,
        operation: 'upsert',
        localUpdatedAt: now,
      });
    });

    const created = await this.getOperationById(id);
    if (!created) {
      throw new Error('Failed to load created allocation operation.');
    }
    return created;
  }

  async release(input: ReleaseFromPotInput): Promise<SavingsPotOperation> {
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new Error('Release amount must be a positive integer in minor units.');
    }
    const normalizedCurrency = input.currencyCode.trim().toUpperCase();
    if (!isValidIsoCurrencyCode(normalizedCurrency)) {
      throw new Error('Release currency code must be a valid 3-letter ISO code.');
    }
    if (!isValidISODate(input.operationDate)) {
      throw new Error('Operation date must be a valid ISO date.');
    }
    const potId = input.potId?.trim();
    const destinationAccountId = input.destinationAccountId?.trim();
    if (!potId || !destinationAccountId) {
      throw new Error('Both a savings pot and a backing account are required.');
    }

    const db = await this.getDb();
    const id = input.id ?? generateUUID();
    const now = new Date().toISOString();
    const note = input.note?.trim() ? input.note.trim() : null;

    await runInSerializedTransaction(db, async () => {
      await this.assertWorkspaceOwnership(db, input.ownerUserId);

      const potRow = await db.getFirstAsync<SavingsPotRow>(
        'SELECT * FROM savings_pots WHERE id = ? LIMIT 1',
        potId,
      );
      if (!potRow || potRow.deleted_at !== null) {
        throw new Error('Savings pot was not found or has been deleted.');
      }
      if (potRow.currency_code.trim().toUpperCase() !== normalizedCurrency) {
        throw new Error('Release currency must match the savings pot currency.');
      }

      const accRow = await db.getFirstAsync<AccountRow>(
        'SELECT * FROM accounts WHERE id = ? LIMIT 1',
        destinationAccountId,
      );
      if (!accRow || accRow.deleted_at !== null) {
        throw new Error('Backing account was not found or has been deleted.');
      }
      if (accRow.type === 'credit_card') {
        throw new Error('Credit card accounts cannot back savings pots.');
      }
      if (accRow.currency_code.trim().toUpperCase() !== normalizedCurrency) {
        throw new Error('Backing account currency must match the savings pot currency.');
      }

      const opRows = await db.getAllAsync<SavingsPotOperationRow>(
        'SELECT * FROM savings_pot_operations WHERE source_account_id = ? AND deleted_at IS NULL',
        destinationAccountId,
      );
      const reservedOnAccount = calculatePotBalanceOnAccountMinor(
        potId,
        destinationAccountId,
        opRows.map(mapSavingsPotOperationRow),
        null,
        normalizedCurrency,
      );
      if (reservedOnAccount <= 0) {
        throw new Error(
          'This savings pot holds no reserved funds in the selected backing account.',
        );
      }
      if (input.amountMinor > reservedOnAccount) {
        throw new Error(
          'Release amount cannot exceed the pot balance reserved on the selected backing account.',
        );
      }

      await db.runAsync(
        `INSERT INTO savings_pot_operations (
          id, operation_type, source_pot_id, destination_pot_id, source_account_id,
          amount_minor, currency_code, operation_date, note, deleted_at, created_at, updated_at
        ) VALUES (?, 'release', ?, NULL, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        id,
        potId,
        destinationAccountId,
        input.amountMinor,
        normalizedCurrency,
        input.operationDate,
        note,
        now,
        now,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'savings_pot_operation',
        entityId: id,
        operation: 'upsert',
        localUpdatedAt: now,
      });
    });

    const created = await this.getOperationById(id);
    if (!created) {
      throw new Error('Failed to load created release operation.');
    }
    return created;
  }

  async transferBetweenPots(
    input: TransferBetweenPotsInput,
  ): Promise<SavingsPotOperation> {
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new Error('Move amount must be a positive integer in minor units.');
    }
    const normalizedCurrency = input.currencyCode.trim().toUpperCase();
    if (!isValidIsoCurrencyCode(normalizedCurrency)) {
      throw new Error('Move currency code must be a valid 3-letter ISO code.');
    }
    if (!isValidISODate(input.operationDate)) {
      throw new Error('Operation date must be a valid ISO date.');
    }

    const sourcePotId = input.sourcePotId?.trim();
    const destinationPotId = input.destinationPotId?.trim();
    const sourceAccountId = input.sourceAccountId?.trim();
    if (!sourcePotId || !destinationPotId || !sourceAccountId) {
      throw new Error(
        'Source pot, destination pot, and backing account are all required.',
      );
    }
    if (sourcePotId === destinationPotId) {
      throw new Error('Source and destination savings pots must be different.');
    }

    const db = await this.getDb();
    const id = input.id ?? generateUUID();
    const now = new Date().toISOString();
    const note = input.note?.trim() ? input.note.trim() : null;

    await runInSerializedTransaction(db, async () => {
      await this.assertWorkspaceOwnership(db, input.ownerUserId);

      const srcPotRow = await db.getFirstAsync<SavingsPotRow>(
        'SELECT * FROM savings_pots WHERE id = ? LIMIT 1',
        sourcePotId,
      );
      if (!srcPotRow || srcPotRow.deleted_at !== null) {
        throw new Error('Source savings pot was not found or has been deleted.');
      }
      if (srcPotRow.currency_code.trim().toUpperCase() !== normalizedCurrency) {
        throw new Error('Move currency must match the source savings pot currency.');
      }

      const dstPotRow = await db.getFirstAsync<SavingsPotRow>(
        'SELECT * FROM savings_pots WHERE id = ? LIMIT 1',
        destinationPotId,
      );
      if (!dstPotRow || dstPotRow.deleted_at !== null) {
        throw new Error('Destination savings pot was not found or has been deleted.');
      }
      if (dstPotRow.is_archived === 1) {
        throw new Error('Cannot move funds into an archived savings pot.');
      }
      if (dstPotRow.currency_code.trim().toUpperCase() !== normalizedCurrency) {
        throw new Error('Source and destination savings pots must share the same currency.');
      }

      const accRow = await db.getFirstAsync<AccountRow>(
        'SELECT * FROM accounts WHERE id = ? LIMIT 1',
        sourceAccountId,
      );
      if (!accRow || accRow.deleted_at !== null) {
        throw new Error('Backing account was not found or has been deleted.');
      }
      if (accRow.type === 'credit_card') {
        throw new Error('Credit card accounts cannot back savings pots.');
      }
      if (accRow.currency_code.trim().toUpperCase() !== normalizedCurrency) {
        throw new Error('Backing account currency must match the savings pot currency.');
      }

      const opRows = await db.getAllAsync<SavingsPotOperationRow>(
        'SELECT * FROM savings_pot_operations WHERE source_account_id = ? AND deleted_at IS NULL',
        sourceAccountId,
      );
      const reservedOnAccount = calculatePotBalanceOnAccountMinor(
        sourcePotId,
        sourceAccountId,
        opRows.map(mapSavingsPotOperationRow),
        null,
        normalizedCurrency,
      );
      if (reservedOnAccount <= 0) {
        throw new Error(
          'Source savings pot holds no reserved funds in the selected backing account.',
        );
      }
      if (input.amountMinor > reservedOnAccount) {
        throw new Error(
          'Move amount cannot exceed the source pot balance reserved on the selected backing account.',
        );
      }

      await db.runAsync(
        `INSERT INTO savings_pot_operations (
          id, operation_type, source_pot_id, destination_pot_id, source_account_id,
          amount_minor, currency_code, operation_date, note, deleted_at, created_at, updated_at
        ) VALUES (?, 'pot_transfer', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        id,
        sourcePotId,
        destinationPotId,
        sourceAccountId,
        input.amountMinor,
        normalizedCurrency,
        input.operationDate,
        note,
        now,
        now,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'savings_pot_operation',
        entityId: id,
        operation: 'upsert',
        localUpdatedAt: now,
      });
    });

    const created = await this.getOperationById(id);
    if (!created) {
      throw new Error('Failed to load created pot move operation.');
    }
    return created;
  }
}
