import { isValidIsoCurrencyCode } from '@/constants/currencies';
import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import {
  calculateAccountAvailableBalanceMinor,
  calculateAccountReservedInPotsMinor,
  calculateCreditCardDebtMinor,
} from '@/services/calculations/financialCalculations';
import type {
  AccountRow,
  CreateTransferInput,
  ITransferRepository,
  SavingsPotOperationRow,
  TransactionRow,
  TransferFilters,
  TransferRow,
  UpdateTransferInput,
} from '@/types/database';
import type { Transfer } from '@/types/models';
import { isValidISODate } from '@/utils/date';
import { generateUUID } from '@/utils/uuid';

import {
  mapAccountRow,
  mapSavingsPotOperationRow,
  mapTransactionRow,
  mapTransferRow,
} from './mappers';
import { enqueueOutboxChangeIfLinked } from './syncRepository';
import { runInSerializedTransaction } from './writeLock';

export class SQLiteTransferRepository implements ITransferRepository {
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

  private async loadAccountActivity(
    db: SqlDatabaseAdapter,
    accountRow: AccountRow,
  ) {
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
    const hasPotOpsTable = await db.getFirstAsync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'savings_pot_operations' LIMIT 1",
    );
    const potOpRows = hasPotOpsTable
      ? await db.getAllAsync<SavingsPotOperationRow>(
          'SELECT * FROM savings_pot_operations WHERE source_account_id = ? AND deleted_at IS NULL',
          accountRow.id,
        )
      : [];

    const transactions = txRows.map((row) => mapTransactionRow(row, account.currencyCode));
    const transfers = trRows.map(mapTransferRow);
    const potOperations = potOpRows.map(mapSavingsPotOperationRow);
    return { account, transactions, transfers, potOperations };
  }

  async getAll(filters?: TransferFilters): Promise<Transfer[]> {
    const db = await this.getDb();
    const conditions: string[] = ['deleted_at IS NULL'];
    const params: SqlBindValue[] = [];

    if (filters?.kind && filters.kind !== 'all') {
      conditions.push('kind = ?');
      params.push(filters.kind);
    }
    if (filters?.accountId) {
      conditions.push('(from_account_id = ? OR to_account_id = ?)');
      params.push(filters.accountId, filters.accountId);
    }
    if (filters?.currencyCode) {
      conditions.push('UPPER(currency_code) = UPPER(?)');
      params.push(filters.currencyCode.trim().toUpperCase());
    }
    if (filters?.startDate) {
      conditions.push('transfer_date >= ?');
      params.push(filters.startDate);
    }
    if (filters?.endDate) {
      conditions.push('transfer_date <= ?');
      params.push(filters.endDate);
    }

    let limitClause = '';
    if (typeof filters?.limit === 'number' && filters.limit > 0) {
      limitClause += ` LIMIT ${Math.floor(filters.limit)}`;
      if (typeof filters.offset === 'number' && filters.offset >= 0) {
        limitClause += ` OFFSET ${Math.floor(filters.offset)}`;
      }
    }

    const rows = await db.getAllAsync<TransferRow>(
      `SELECT * FROM transfers
       WHERE ${conditions.join(' AND ')}
       ORDER BY transfer_date DESC, created_at DESC${limitClause}`,
      ...params,
    );
    return rows.map(mapTransferRow);
  }

  async getById(id: string): Promise<Transfer | null> {
    const db = await this.getDb();
    const row = await db.getFirstAsync<TransferRow>(
      'SELECT * FROM transfers WHERE id = ? AND deleted_at IS NULL LIMIT 1',
      id,
    );
    return row ? mapTransferRow(row) : null;
  }

  async create(input: CreateTransferInput): Promise<Transfer> {
    if (input.kind !== 'transfer' && input.kind !== 'credit_card_repayment') {
      throw new Error('Invalid transfer kind.');
    }
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new Error('Transfer amount must be a positive integer in minor units.');
    }
    const normalizedCurrency = input.currencyCode.trim().toUpperCase();
    if (!isValidIsoCurrencyCode(normalizedCurrency)) {
      throw new Error('Transfer currency code must be a valid 3-letter ISO code.');
    }
    if (!isValidISODate(input.transferDate)) {
      throw new Error('Transfer date must be a valid ISO date.');
    }

    const fromAccountId = input.fromAccountId?.trim();
    const toAccountId = input.toAccountId?.trim();
    if (!fromAccountId || !toAccountId) {
      throw new Error('Both source and destination accounts are required.');
    }
    if (fromAccountId === toAccountId) {
      throw new Error('Source and destination accounts must be different.');
    }

    const db = await this.getDb();
    const id = input.id ?? generateUUID();
    const now = new Date().toISOString();
    const note = input.note?.trim() ? input.note.trim() : null;

    await runInSerializedTransaction(db, async () => {
      await this.assertWorkspaceOwnership(db, input.ownerUserId);

      const fromRow = await db.getFirstAsync<AccountRow>(
        'SELECT * FROM accounts WHERE id = ? LIMIT 1',
        fromAccountId,
      );
      if (!fromRow || fromRow.deleted_at !== null) {
        throw new Error('Source account was not found or has been deleted.');
      }
      if (fromRow.is_archived === 1) {
        throw new Error('Cannot transfer from an archived account.');
      }
      if (fromRow.type === 'credit_card') {
        throw new Error('Credit card accounts cannot be used as the source of a transfer.');
      }
      if (fromRow.currency_code.trim().toUpperCase() !== normalizedCurrency) {
        throw new Error('Transfer currency must match the source account currency.');
      }

      const toRow = await db.getFirstAsync<AccountRow>(
        'SELECT * FROM accounts WHERE id = ? LIMIT 1',
        toAccountId,
      );
      if (!toRow || toRow.deleted_at !== null) {
        throw new Error('Destination account was not found or has been deleted.');
      }
      if (toRow.is_archived === 1) {
        throw new Error(
          input.kind === 'credit_card_repayment'
            ? 'Cannot repay an archived credit card.'
            : 'Cannot transfer to an archived account.',
        );
      }
      if (toRow.currency_code.trim().toUpperCase() !== normalizedCurrency) {
        throw new Error('Source and destination accounts must share the same currency.');
      }

      if (input.kind === 'transfer' && toRow.type === 'credit_card') {
        throw new Error(
          'Internal transfers cannot target a credit card. Use Credit Card Repayment instead.',
        );
      }
      if (input.kind === 'credit_card_repayment' && toRow.type !== 'credit_card') {
        throw new Error('Credit card repayments must target a credit card account.');
      }

      const fromActivity = await this.loadAccountActivity(db, fromRow);
      const availableBalance = calculateAccountAvailableBalanceMinor(
        fromActivity.account,
        fromActivity.transactions,
        fromActivity.transfers,
      );
      const reservedInPots = calculateAccountReservedInPotsMinor(
        fromRow.id,
        fromActivity.potOperations,
        null,
        fromActivity.account.currencyCode,
      );
      const unreservedBalance = availableBalance - reservedInPots;
      if (input.amountMinor > unreservedBalance) {
        if (reservedInPots > 0 && input.amountMinor <= availableBalance) {
          throw new Error(
            'Insufficient unreserved balance in source account. Release funds from a savings pot first.',
          );
        }
        throw new Error('Insufficient balance in source account for this transfer.');
      }

      if (input.kind === 'credit_card_repayment') {
        const toActivity = await this.loadAccountActivity(db, toRow);
        const outstandingDebt = calculateCreditCardDebtMinor(
          toActivity.account,
          toActivity.transactions,
          toActivity.transfers,
        );
        if (outstandingDebt <= 0) {
          throw new Error('This credit card has no outstanding debt to repay.');
        }
        if (input.amountMinor > outstandingDebt) {
          throw new Error('Repayment amount cannot exceed the outstanding credit card debt.');
        }
      }

      await db.runAsync(
        `INSERT INTO transfers (
          id, kind, from_account_id, to_account_id, amount_minor,
          currency_code, transfer_date, note, deleted_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        id,
        input.kind,
        fromAccountId,
        toAccountId,
        input.amountMinor,
        normalizedCurrency,
        input.transferDate,
        note,
        now,
        now,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'transfer',
        entityId: id,
        operation: 'upsert',
        localUpdatedAt: now,
      });
    });

    const created = await this.getById(id);
    if (!created) {
      throw new Error('Failed to load created transfer.');
    }
    return created;
  }

  async update(id: string, input: UpdateTransferInput): Promise<Transfer> {
    const db = await this.getDb();
    const now = new Date().toISOString();

    await runInSerializedTransaction(db, async () => {
      const existing = await db.getFirstAsync<TransferRow>(
        'SELECT * FROM transfers WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        id,
      );
      if (!existing) {
        throw new Error('Transfer not found.');
      }

      await this.assertWorkspaceOwnership(db, input.ownerUserId);

      const nextFromAccountId = (input.fromAccountId ?? existing.from_account_id).trim();
      const nextToAccountId = (input.toAccountId ?? existing.to_account_id).trim();
      const nextAmountMinor = input.amountMinor ?? existing.amount_minor;
      const nextDate = input.transferDate ?? existing.transfer_date;
      const nextNote =
        input.note !== undefined
          ? input.note?.trim()
            ? input.note.trim()
            : null
          : existing.note;
      const currencyCode = existing.currency_code.trim().toUpperCase();

      if (!nextFromAccountId || !nextToAccountId) {
        throw new Error('Both source and destination accounts are required.');
      }
      if (nextFromAccountId === nextToAccountId) {
        throw new Error('Source and destination accounts must be different.');
      }
      if (!Number.isSafeInteger(nextAmountMinor) || nextAmountMinor <= 0) {
        throw new Error('Transfer amount must be a positive integer in minor units.');
      }
      if (!isValidISODate(nextDate)) {
        throw new Error('Transfer date must be a valid ISO date.');
      }

      const fromRow = await db.getFirstAsync<AccountRow>(
        'SELECT * FROM accounts WHERE id = ? LIMIT 1',
        nextFromAccountId,
      );
      if (!fromRow || fromRow.deleted_at !== null) {
        throw new Error('Source account was not found or has been deleted.');
      }
      const preservingArchivedSource = nextFromAccountId === existing.from_account_id;
      if (fromRow.is_archived === 1 && !preservingArchivedSource) {
        throw new Error('Cannot transfer from an archived account.');
      }
      if (fromRow.type === 'credit_card') {
        throw new Error('Credit card accounts cannot be used as the source of a transfer.');
      }
      if (fromRow.currency_code.trim().toUpperCase() !== currencyCode) {
        throw new Error('Transfer currency must match the source account currency.');
      }

      const toRow = await db.getFirstAsync<AccountRow>(
        'SELECT * FROM accounts WHERE id = ? LIMIT 1',
        nextToAccountId,
      );
      if (!toRow || toRow.deleted_at !== null) {
        throw new Error('Destination account was not found or has been deleted.');
      }
      const preservingArchivedDest = nextToAccountId === existing.to_account_id;
      if (toRow.is_archived === 1 && !preservingArchivedDest) {
        throw new Error(
          existing.kind === 'credit_card_repayment'
            ? 'Cannot repay an archived credit card.'
            : 'Cannot transfer to an archived account.',
        );
      }
      if (toRow.currency_code.trim().toUpperCase() !== currencyCode) {
        throw new Error('Source and destination accounts must share the same currency.');
      }

      if (existing.kind === 'transfer' && toRow.type === 'credit_card') {
        throw new Error(
          'Internal transfers cannot target a credit card. Use Credit Card Repayment instead.',
        );
      }
      if (existing.kind === 'credit_card_repayment' && toRow.type !== 'credit_card') {
        throw new Error('Credit card repayments must target a credit card account.');
      }

      const fromActivity = await this.loadAccountActivity(db, fromRow);
      const availableBalance = calculateAccountAvailableBalanceMinor(
        fromActivity.account,
        fromActivity.transactions,
        fromActivity.transfers,
        id,
      );
      const reservedInPots = calculateAccountReservedInPotsMinor(
        fromRow.id,
        fromActivity.potOperations,
        null,
        fromActivity.account.currencyCode,
      );
      const unreservedBalance = availableBalance - reservedInPots;
      if (nextAmountMinor > unreservedBalance) {
        if (reservedInPots > 0 && nextAmountMinor <= availableBalance) {
          throw new Error(
            'Insufficient unreserved balance in source account. Release funds from a savings pot first.',
          );
        }
        throw new Error('Insufficient balance in source account for this transfer.');
      }

      if (existing.kind === 'credit_card_repayment') {
        const toActivity = await this.loadAccountActivity(db, toRow);
        const outstandingDebt = calculateCreditCardDebtMinor(
          toActivity.account,
          toActivity.transactions,
          toActivity.transfers,
          id,
        );
        if (outstandingDebt <= 0) {
          throw new Error('This credit card has no outstanding debt to repay.');
        }
        if (nextAmountMinor > outstandingDebt) {
          throw new Error('Repayment amount cannot exceed the outstanding credit card debt.');
        }
      }

      await db.runAsync(
        `UPDATE transfers
         SET from_account_id = ?,
             to_account_id = ?,
             amount_minor = ?,
             transfer_date = ?,
             note = ?,
             updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
        nextFromAccountId,
        nextToAccountId,
        nextAmountMinor,
        nextDate,
        nextNote,
        now,
        id,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'transfer',
        entityId: id,
        operation: 'upsert',
        localUpdatedAt: now,
      });
    });

    const updated = await this.getById(id);
    if (!updated) {
      throw new Error('Failed to load updated transfer.');
    }
    return updated;
  }

  async delete(id: string): Promise<void> {
    const db = await this.getDb();
    const now = new Date().toISOString();

    await runInSerializedTransaction(db, async () => {
      const existing = await db.getFirstAsync<Pick<TransferRow, 'id' | 'deleted_at'>>(
        'SELECT id, deleted_at FROM transfers WHERE id = ? LIMIT 1',
        id,
      );
      if (!existing) {
        throw new Error('Transfer not found.');
      }
      if (existing.deleted_at !== null) {
        return;
      }

      await db.runAsync(
        'UPDATE transfers SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
        now,
        now,
        id,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'transfer',
        entityId: id,
        operation: 'delete',
        localUpdatedAt: now,
      });
    });
  }
}
