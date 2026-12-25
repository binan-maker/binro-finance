import { DEFAULT_CURRENCY_CODE, isValidIsoCurrencyCode } from '@/constants/currencies';
import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import { ensureDefaultCashAccountRow } from '@/database/migrations/006_v6_accounts';
import { calculatePotBalanceOnAccountMinor } from '@/services/calculations/financialCalculations';
import type {
  AccountRow,
  CreateTransactionInput,
  ITransactionRepository,
  SavingsPotOperationRow,
  SavingsPotRow,
  TransactionFilters,
  TransactionRow,
  TransactionTagRow,
  TransactionTaxRow,
  UpdateTransactionInput,
} from '@/types/database';
import type {
  Transaction,
  TransactionTaxComponent,
  TransactionType,
} from '@/types/models';
import {
  buildTaxCustomNameKey,
  normalizeTaxCustomName,
  validateTaxComponents,
  type NormalizedTaxComponentInput,
} from '@/utils/tax';
import { generateUUID } from '@/utils/uuid';

import {
  mapSavingsPotOperationRow,
  mapTransactionRow,
  mapTransactionTaxRow,
} from './mappers';
import { hasColumn, hasTable } from './schemaHelpers';
import { enqueueOutboxChangeIfLinked } from './syncRepository';
import { runInSerializedTransaction } from './writeLock';

export class SQLiteTransactionRepository implements ITransactionRepository {
  constructor(private readonly getDb: () => Promise<SqlDatabaseAdapter>) {}

  private async getFallbackCurrency(db: SqlDatabaseAdapter): Promise<string> {
    const row = await db.getFirstAsync<{ currency_code: string }>(
      'SELECT currency_code FROM app_settings WHERE id = 1 LIMIT 1',
    );
    return row?.currency_code?.trim().toUpperCase() || DEFAULT_CURRENCY_CODE;
  }

  private async resolveTransactionAccountId(
    db: SqlDatabaseAdapter,
    params: {
      currencyCode: string;
      transactionType: TransactionType;
      requestedAccountId?: string | null;
      existingAccountId?: string | null;
      isUpdate?: boolean;
      requireExplicitAccount?: boolean;
      ownerUserId?: string | null;
      fallbackCurrency: string;
      now: string;
    },
  ): Promise<string> {
    if (params.ownerUserId) {
      const syncStateRow = await db.getFirstAsync<{ linked_user_id: string | null }>(
        'SELECT linked_user_id FROM sync_state WHERE id = 1 LIMIT 1',
      );
      if (
        syncStateRow?.linked_user_id &&
        syncStateRow.linked_user_id !== params.ownerUserId
      ) {
        throw new Error('Selected account belongs to another user.');
      }
    }

    const explicitMissing =
      params.requestedAccountId === null ||
      (typeof params.requestedAccountId === 'string' &&
        params.requestedAccountId.trim().length === 0) ||
      (Boolean(params.requireExplicitAccount) && params.requestedAccountId === undefined);

    if (explicitMissing) {
      throw new Error('Please select an eligible account for this transaction.');
    }

    if (typeof params.requestedAccountId === 'string') {
      const trimmedAccountId = params.requestedAccountId.trim();
      const acc = await db.getFirstAsync<
        Pick<AccountRow, 'id' | 'type' | 'currency_code' | 'is_archived' | 'deleted_at'>
      >(
        'SELECT id, type, currency_code, is_archived, deleted_at FROM accounts WHERE id = ? LIMIT 1',
        trimmedAccountId,
      );
      if (!acc || acc.deleted_at !== null) {
        throw new Error('Selected account was not found or has been deleted.');
      }
      const preservingExistingArchivedAccount =
        Boolean(params.isUpdate) &&
        Boolean(params.existingAccountId) &&
        acc.id === params.existingAccountId;

      if (acc.is_archived === 1 && !preservingExistingArchivedAccount) {
        throw new Error('Cannot assign a transaction to an archived account.');
      }
      if (acc.currency_code.trim().toUpperCase() !== params.currencyCode) {
        throw new Error('Transaction currency must match the selected account currency.');
      }
      if (params.transactionType === 'income' && acc.type === 'credit_card') {
        throw new Error('Credit card accounts cannot be used for income transactions.');
      }
      return acc.id;
    }

    // Legacy V1 DTO compatibility when accountId is omitted (undefined):
    // always resolve to an eligible non-credit, non-archived, non-deleted account in the same currency.
    const defaultAcc = await db.getFirstAsync<Pick<AccountRow, 'id'>>(
      `SELECT id FROM accounts
       WHERE UPPER(currency_code) = UPPER(?)
         AND type != 'credit_card'
         AND is_default = 1
         AND is_archived = 0
         AND deleted_at IS NULL
       LIMIT 1`,
      params.currencyCode,
    );
    if (defaultAcc) {
      return defaultAcc.id;
    }

    const activeAcc = await db.getFirstAsync<Pick<AccountRow, 'id'>>(
      `SELECT id FROM accounts
       WHERE UPPER(currency_code) = UPPER(?)
         AND type != 'credit_card'
         AND is_archived = 0
         AND deleted_at IS NULL
       ORDER BY is_savings_account ASC, sort_order ASC, created_at ASC
       LIMIT 1`,
      params.currencyCode,
    );
    if (activeAcc) {
      return activeAcc.id;
    }

    const createdId = await ensureDefaultCashAccountRow(db, {
      currencyCode: params.currencyCode,
      primaryCurrencyCode: params.fallbackCurrency,
      openingBalanceMinor: 0,
      now: params.now,
    });
    await enqueueOutboxChangeIfLinked(db, {
      entityType: 'account',
      entityId: createdId,
      operation: 'upsert',
      localUpdatedAt: params.now,
    });
    return createdId;
  }

  private async hasPotSpendSchema(db: SqlDatabaseAdapter): Promise<boolean> {
    return hasColumn(db, 'savings_pot_operations', 'transaction_id');
  }

  private async hasTaxSchema(db: SqlDatabaseAdapter): Promise<boolean> {
    return hasTable(db, 'transaction_taxes');
  }

  private async attachTags(
    db: SqlDatabaseAdapter,
    rows: TransactionRow[],
    fallbackCurrency: string,
  ): Promise<Transaction[]> {
    if (rows.length === 0) return [];

    const placeholders = rows.map(() => '?').join(', ');
    const txIds = rows.map((r) => r.id);
    const [potSpendSupported, taxSupported] = await Promise.all([
      this.hasPotSpendSchema(db),
      this.hasTaxSchema(db),
    ]);

    const [tagRows, potSpendRows, taxRows] = await Promise.all([
      db.getAllAsync<TransactionTagRow>(
        `SELECT tt.transaction_id, tt.tag_id
         FROM transaction_tags tt
         INNER JOIN tags tg ON tg.id = tt.tag_id
         WHERE tt.transaction_id IN (${placeholders})
           AND tt.deleted_at IS NULL
           AND tg.deleted_at IS NULL`,
        ...txIds,
      ),
      potSpendSupported
        ? db.getAllAsync<{ transaction_id: string; source_pot_id: string }>(
            `SELECT op.transaction_id, op.source_pot_id
             FROM savings_pot_operations op
             WHERE op.transaction_id IN (${placeholders})
               AND op.operation_type = 'expense_spend'
               AND op.deleted_at IS NULL
               AND op.source_pot_id IS NOT NULL`,
            ...txIds,
          )
        : Promise.resolve([]),
      taxSupported
        ? db.getAllAsync<TransactionTaxRow>(
            `SELECT * FROM transaction_taxes
             WHERE transaction_id IN (${placeholders})
               AND deleted_at IS NULL
             ORDER BY sort_order ASC, created_at ASC, id ASC`,
            ...txIds,
          )
        : Promise.resolve([]),
    ]);

    const tagsByTx = new Map<string, string[]>();
    for (const row of tagRows) {
      const existing = tagsByTx.get(row.transaction_id) ?? [];
      existing.push(row.tag_id);
      tagsByTx.set(row.transaction_id, existing);
    }

    const potByTx = new Map<string, string>();
    for (const row of potSpendRows) {
      potByTx.set(row.transaction_id, row.source_pot_id);
    }

    const taxesByTx = new Map<string, TransactionTaxComponent[]>();
    for (const row of taxRows) {
      const existing = taxesByTx.get(row.transaction_id) ?? [];
      existing.push(mapTransactionTaxRow(row));
      taxesByTx.set(row.transaction_id, existing);
    }

    return rows.map((row) =>
      mapTransactionRow(
        row,
        fallbackCurrency,
        tagsByTx.get(row.id) ?? [],
        potByTx.get(row.id) ?? null,
        taxesByTx.get(row.id) ?? [],
      ),
    );
  }

  /**
   * Plans phased tax mutations so parent amount shrinks and unique slot swaps
   * never trip SQLite triggers or partial unique indexes.
   * Always recomputes custom_name & custom_name_key via shared helpers.
   */
  private async prepareTaxMutationPlan(
    db: SqlDatabaseAdapter,
    params: {
      transactionId: string;
      desired: readonly NormalizedTaxComponentInput[];
    },
  ): Promise<{
    toDelete: TransactionTaxRow[];
    toReduceBeforeParent: { existing: TransactionTaxRow; next: NormalizedTaxComponentInput; id: string }[];
    toApplyAfterParent: {
      existing: TransactionTaxRow | null;
      next: NormalizedTaxComponentInput;
      id: string;
    }[];
  }> {
    const existingActive = await db.getAllAsync<TransactionTaxRow>(
      'SELECT * FROM transaction_taxes WHERE transaction_id = ? AND deleted_at IS NULL',
      params.transactionId,
    );

    const existingById = new Map(existingActive.map((r) => [r.id, r]));
    const matchedExistingIds = new Set<string>();
    const desiredMatched: { existing: TransactionTaxRow | null; next: NormalizedTaxComponentInput; id: string }[] = [];

    for (const item of params.desired) {
      // Always recompute canonical custom_name & custom_name_key before persistence
      const normalizedCustomName =
        item.taxType === 'other' && item.customName
          ? normalizeTaxCustomName(item.customName)
          : null;
      const normalizedCustomKey =
        item.taxType === 'other' && normalizedCustomName
          ? buildTaxCustomNameKey(normalizedCustomName)
          : null;

      const canonicalNext: NormalizedTaxComponentInput = {
        ...item,
        customName: normalizedCustomName,
        customNameKey: normalizedCustomKey,
      };

      let match: TransactionTaxRow | null = null;
      if (canonicalNext.id && existingById.has(canonicalNext.id) && !matchedExistingIds.has(canonicalNext.id)) {
        match = existingById.get(canonicalNext.id)!;
      } else {
        // Preserve unchanged row IDs when callers omit id for an existing tax slot
        const slotMatch = existingActive.find((row) => {
          if (matchedExistingIds.has(row.id)) return false;
          if (canonicalNext.taxType !== 'other') {
            return row.tax_type === canonicalNext.taxType;
          }
          return row.tax_type === 'other' && row.custom_name_key === normalizedCustomKey;
        });
        if (slotMatch) {
          match = slotMatch;
        }
      }

      if (match) {
        matchedExistingIds.add(match.id);
        desiredMatched.push({ existing: match, next: canonicalNext, id: match.id });
      } else {
        const nextId =
          canonicalNext.id && !existingById.has(canonicalNext.id)
            ? canonicalNext.id
            : generateUUID();
        desiredMatched.push({ existing: null, next: canonicalNext, id: nextId });
      }
    }

    const toDelete: TransactionTaxRow[] = existingActive.filter(
      (row) => !matchedExistingIds.has(row.id),
    );
    const toReduceBeforeParent: {
      existing: TransactionTaxRow;
      next: NormalizedTaxComponentInput;
      id: string;
    }[] = [];
    const toApplyAfterParent: {
      existing: TransactionTaxRow | null;
      next: NormalizedTaxComponentInput;
      id: string;
    }[] = [];

    for (const entry of desiredMatched) {
      if (!entry.existing) {
        toApplyAfterParent.push(entry);
        continue;
      }
      const slotChanged =
        entry.existing.tax_type !== entry.next.taxType ||
        (entry.existing.custom_name_key ?? null) !== (entry.next.customNameKey ?? null);

      if (slotChanged) {
        // Release old unique index slot first, then recreate on a fresh row ID
        // so partial unique indexes and immutable semantics never collide.
        toDelete.push(entry.existing);
        toApplyAfterParent.push({
          existing: null,
          next: entry.next,
          id: generateUUID(),
        });
        continue;
      }

      const amountChanged = entry.existing.amount_minor !== entry.next.amountMinor;
      const nameChanged = (entry.existing.custom_name ?? null) !== (entry.next.customName ?? null);
      const sortChanged = (entry.existing.sort_order ?? 0) !== entry.next.sortOrder;

      if (!amountChanged && !nameChanged && !sortChanged) {
        continue;
      }

      if (entry.next.amountMinor < entry.existing.amount_minor) {
        toReduceBeforeParent.push({
          existing: entry.existing,
          next: entry.next,
          id: entry.id,
        });
      } else {
        toApplyAfterParent.push(entry);
      }
    }

    return { toDelete, toReduceBeforeParent, toApplyAfterParent };
  }

  private async upsertTaxRow(
    db: SqlDatabaseAdapter,
    params: {
      id: string;
      transactionId: string;
      component: NormalizedTaxComponentInput;
      exists: boolean;
      now: string;
    },
  ): Promise<void> {
    const customName =
      params.component.taxType === 'other' && params.component.customName
        ? normalizeTaxCustomName(params.component.customName)
        : null;
    const customNameKey =
      params.component.taxType === 'other' && customName
        ? buildTaxCustomNameKey(customName)
        : null;

    if (params.exists) {
      await db.runAsync(
        `UPDATE transaction_taxes
         SET tax_type = ?,
             custom_name = ?,
             custom_name_key = ?,
             amount_minor = ?,
             sort_order = ?,
             deleted_at = NULL,
             updated_at = ?
         WHERE id = ? AND transaction_id = ?`,
        params.component.taxType,
        customName,
        customNameKey,
        params.component.amountMinor,
        params.component.sortOrder,
        params.now,
        params.id,
        params.transactionId,
      );
    } else {
      await db.runAsync(
        `INSERT INTO transaction_taxes (
          id, transaction_id, tax_type, custom_name, custom_name_key,
          amount_minor, sort_order, deleted_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          tax_type = excluded.tax_type,
          custom_name = excluded.custom_name,
          custom_name_key = excluded.custom_name_key,
          amount_minor = excluded.amount_minor,
          sort_order = excluded.sort_order,
          deleted_at = NULL,
          updated_at = excluded.updated_at`,
        params.id,
        params.transactionId,
        params.component.taxType,
        customName,
        customNameKey,
        params.component.amountMinor,
        params.component.sortOrder,
        params.now,
        params.now,
      );
    }

    await enqueueOutboxChangeIfLinked(db, {
      entityType: 'transaction_tax',
      entityId: params.id,
      operation: 'upsert',
      localUpdatedAt: params.now,
    });
  }

  private async replaceTransactionTags(
    db: SqlDatabaseAdapter,
    transactionId: string,
    tagIds: readonly string[],
    now: string,
  ): Promise<void> {
    const nextSet = new Set(tagIds.filter((id) => Boolean(id)));
    const existingRows = await db.getAllAsync<Pick<TransactionTagRow, 'tag_id' | 'deleted_at'>>(
      'SELECT tag_id, deleted_at FROM transaction_tags WHERE transaction_id = ?',
      transactionId,
    );

    for (const row of existingRows) {
      if (!nextSet.has(row.tag_id) && row.deleted_at === null) {
        await db.runAsync(
          'UPDATE transaction_tags SET deleted_at = ?, updated_at = ? WHERE transaction_id = ? AND tag_id = ?',
          now,
          now,
          transactionId,
          row.tag_id,
        );
        await enqueueOutboxChangeIfLinked(db, {
          entityType: 'transaction_tag',
          entityId: `${transactionId}:${row.tag_id}`,
          operation: 'delete',
          localUpdatedAt: now,
        });
      }
    }

    for (const tagId of nextSet) {
      await db.runAsync(
        `INSERT INTO transaction_tags (transaction_id, tag_id, deleted_at, updated_at)
         VALUES (?, ?, NULL, ?)
         ON CONFLICT(transaction_id, tag_id) DO UPDATE SET
           deleted_at = NULL,
           updated_at = excluded.updated_at`,
        transactionId,
        tagId,
        now,
      );
      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'transaction_tag',
        entityId: `${transactionId}:${tagId}`,
        operation: 'upsert',
        localUpdatedAt: now,
      });
    }
  }

  private async assertPotCanFundExpense(
    db: SqlDatabaseAdapter,
    params: {
      potId: string;
      accountId: string;
      transactionType: TransactionType;
      currencyCode: string;
      amountMinor: number;
      existingOp?: SavingsPotOperationRow | null;
      isUpdate?: boolean;
    },
  ): Promise<void> {
    if (params.transactionType !== 'expense') {
      throw new Error('Only expense transactions can be paid from a savings pot.');
    }

    const accRow = await db.getFirstAsync<
      Pick<AccountRow, 'id' | 'type' | 'currency_code' | 'is_archived' | 'deleted_at'>
    >(
      'SELECT id, type, currency_code, is_archived, deleted_at FROM accounts WHERE id = ? LIMIT 1',
      params.accountId,
    );
    if (!accRow || accRow.deleted_at !== null) {
      throw new Error('Selected backing account was not found or has been deleted.');
    }
    if (accRow.type === 'credit_card') {
      throw new Error('Credit card expenses cannot be paid from a savings pot.');
    }
    if (accRow.currency_code.trim().toUpperCase() !== params.currencyCode) {
      throw new Error('Savings pot backing account currency must match transaction currency.');
    }

    const potRow = await db.getFirstAsync<
      Pick<SavingsPotRow, 'id' | 'currency_code' | 'is_archived' | 'deleted_at'>
    >(
      'SELECT id, currency_code, is_archived, deleted_at FROM savings_pots WHERE id = ? LIMIT 1',
      params.potId,
    );
    if (!potRow || potRow.deleted_at !== null) {
      throw new Error('Selected savings pot was not found or has been deleted.');
    }

    const preservingExistingPot =
      Boolean(params.isUpdate) &&
      Boolean(params.existingOp) &&
      params.existingOp!.source_pot_id === params.potId;

    if (potRow.is_archived === 1) {
      if (!preservingExistingPot) {
        throw new Error('Cannot pay a new expense from an archived savings pot.');
      }
      if (
        params.accountId !== params.existingOp!.source_account_id ||
        params.amountMinor > params.existingOp!.amount_minor
      ) {
        throw new Error(
          'Cannot increase the amount or switch accounts on an expense funded by an archived savings pot.',
        );
      }
    }

    if (potRow.currency_code.trim().toUpperCase() !== params.currencyCode) {
      throw new Error('Savings pot currency must match the expense currency.');
    }

    const opRows = await db.getAllAsync<SavingsPotOperationRow>(
      'SELECT * FROM savings_pot_operations WHERE source_account_id = ? AND deleted_at IS NULL',
      params.accountId,
    );
    const availableOnAccount = calculatePotBalanceOnAccountMinor(
      params.potId,
      params.accountId,
      opRows.map(mapSavingsPotOperationRow),
      params.existingOp?.id ?? null,
      params.currencyCode,
    );

    if (availableOnAccount <= 0) {
      throw new Error(
        'Selected savings pot has no reserved balance in the chosen backing account.',
      );
    }
    if (params.amountMinor > availableOnAccount) {
      throw new Error(
        'Expense amount exceeds the reserved balance in the selected savings pot for this account.',
      );
    }
  }

  async getAll(filters?: TransactionFilters): Promise<Transaction[]> {
    const db = await this.getDb();
    const fallbackCurrency = await this.getFallbackCurrency(db);
    const conditions: string[] = ['deleted_at IS NULL'];
    const params: SqlBindValue[] = [];

    if (filters?.type && filters.type !== 'all') {
      conditions.push('type = ?');
      params.push(filters.type);
    }

    if (filters?.accountId) {
      conditions.push('account_id = ?');
      params.push(filters.accountId);
    }

    if (filters?.categoryId) {
      conditions.push('category_id = ?');
      params.push(filters.categoryId);
    }

    if (filters?.tagId) {
      conditions.push(
        `EXISTS (
          SELECT 1 FROM transaction_tags tt
          WHERE tt.transaction_id = transactions.id
            AND tt.tag_id = ?
            AND tt.deleted_at IS NULL
        )`,
      );
      params.push(filters.tagId);
    }

    if (filters?.tagIds && filters.tagIds.length > 0) {
      const placeholders = filters.tagIds.map(() => '?').join(', ');
      conditions.push(
        `EXISTS (
          SELECT 1 FROM transaction_tags tt
          WHERE tt.transaction_id = transactions.id
            AND tt.tag_id IN (${placeholders})
            AND tt.deleted_at IS NULL
        )`,
      );
      params.push(...filters.tagIds);
    }

    if (filters?.currencyCode) {
      conditions.push('UPPER(COALESCE(currency_code, ?)) = UPPER(?)');
      params.push(fallbackCurrency, filters.currencyCode);
    }

    if (filters?.paymentMethodId) {
      conditions.push('payment_method_id = ?');
      params.push(filters.paymentMethodId);
    } else if (filters?.paymentMethod && filters.paymentMethod !== 'all') {
      conditions.push("LOWER(COALESCE(payment_method, '')) = LOWER(?)");
      params.push(filters.paymentMethod);
    }

    if (filters?.startDate) {
      conditions.push('transaction_date >= ?');
      params.push(filters.startDate);
    }

    if (filters?.endDate) {
      conditions.push('transaction_date <= ?');
      params.push(filters.endDate);
    }

    if (filters?.search && filters.search.trim().length > 0) {
      const term = `%${filters.search.trim().toLowerCase()}%`;
      conditions.push(
        `(LOWER(title) LIKE ?
          OR LOWER(COALESCE(note, '')) LIKE ?
          OR LOWER(COALESCE(category_name_snapshot, '')) LIKE ?
          OR LOWER(COALESCE(payment_method, '')) LIKE ?
          OR LOWER(COALESCE(currency_code, '')) LIKE ?
          OR EXISTS (
            SELECT 1 FROM transaction_tags tt
            INNER JOIN tags tg ON tg.id = tt.tag_id
            WHERE tt.transaction_id = transactions.id
              AND tt.deleted_at IS NULL
              AND tg.deleted_at IS NULL
              AND LOWER(tg.name) LIKE ?
          ))`,
      );
      params.push(term, term, term, term, term, term);
    }

    let sql = 'SELECT * FROM transactions';
    if (conditions.length > 0) {
      sql += ` WHERE ${conditions.join(' AND ')}`;
    }
    sql += ' ORDER BY transaction_date DESC, created_at DESC';

    if (typeof filters?.limit === 'number' && filters.limit > 0) {
      sql += ' LIMIT ?';
      params.push(filters.limit);
      if (typeof filters.offset === 'number' && filters.offset >= 0) {
        sql += ' OFFSET ?';
        params.push(filters.offset);
      }
    }

    const rows = await db.getAllAsync<TransactionRow>(sql, ...params);
    return this.attachTags(db, rows, fallbackCurrency);
  }

  async getById(id: string): Promise<Transaction | null> {
    const db = await this.getDb();
    const row = await db.getFirstAsync<TransactionRow>(
      'SELECT * FROM transactions WHERE id = ? AND deleted_at IS NULL LIMIT 1',
      id,
    );
    if (!row) return null;
    const fallbackCurrency = await this.getFallbackCurrency(db);
    const [tx] = await this.attachTags(db, [row], fallbackCurrency);
    return tx ?? null;
  }

  async getByDate(date: string): Promise<Transaction[]> {
    return this.getAll({ startDate: date, endDate: date });
  }

  async getByDateRange(startDate: string, endDate: string): Promise<Transaction[]> {
    return this.getAll({ startDate, endDate });
  }

  async create(input: CreateTransactionInput): Promise<Transaction> {
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new Error('Transaction amount must be a positive integer in minor units.');
    }
    const trimmedTitle = input.title.trim();
    if (!trimmedTitle) {
      throw new Error('Transaction title is required.');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.transactionDate)) {
      throw new Error('Transaction date must be in YYYY-MM-DD format.');
    }
    const normalizedCurrency = input.currencyCode.trim().toUpperCase();
    if (!isValidIsoCurrencyCode(normalizedCurrency)) {
      throw new Error('Transaction currency code must be a valid 3-letter ISO code.');
    }
    const requestedPotId = input.savingsPotId?.trim() ? input.savingsPotId.trim() : null;
    if (requestedPotId && input.type !== 'expense') {
      throw new Error('Only expense transactions can be paid from a savings pot.');
    }

    let normalizedTaxes: NormalizedTaxComponentInput[] = [];
    if (input.taxComponents && input.taxComponents.length > 0) {
      const taxCheck = validateTaxComponents({
        transactionType: input.type,
        totalMinor: input.amountMinor,
        components: input.taxComponents,
      });
      if (!taxCheck.valid) {
        throw new Error(taxCheck.error?.message ?? 'Invalid tax details.');
      }
      normalizedTaxes = taxCheck.components;
    }

    const db = await this.getDb();
    const id = input.id ?? generateUUID();
    const now = new Date().toISOString();
    const fallbackCurrency = await this.getFallbackCurrency(db);
    const trimmedNote = input.note?.trim() || null;

    await runInSerializedTransaction(db, async () => {
      const resolvedAccountId = await this.resolveTransactionAccountId(db, {
        currencyCode: normalizedCurrency,
        transactionType: input.type,
        requestedAccountId: input.accountId,
        isUpdate: false,
        requireExplicitAccount: input.requireExplicitAccount,
        ownerUserId: input.ownerUserId,
        fallbackCurrency,
        now,
      });

      if (requestedPotId) {
        if (!(await this.hasPotSpendSchema(db))) {
          throw new Error('Savings pot expense spending requires database schema V11.');
        }
        await this.assertPotCanFundExpense(db, {
          potId: requestedPotId,
          accountId: resolvedAccountId,
          transactionType: input.type,
          currencyCode: normalizedCurrency,
          amountMinor: input.amountMinor,
          isUpdate: false,
        });
      }

      await db.runAsync(
        `INSERT INTO transactions (
          id, type, title, amount_minor, currency_code, account_id, category_id, category_name_snapshot,
          payment_method_id, payment_method, transaction_date, note, deleted_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        id,
        input.type,
        trimmedTitle,
        input.amountMinor,
        normalizedCurrency,
        resolvedAccountId,
        input.categoryId,
        input.categoryNameSnapshot,
        input.paymentMethodId ?? null,
        input.paymentMethod.trim() || 'Cash',
        input.transactionDate,
        trimmedNote,
        now,
        now,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'transaction',
        entityId: id,
        operation: 'upsert',
        localUpdatedAt: now,
      });

      if (input.tagIds && input.tagIds.length > 0) {
        await this.replaceTransactionTags(db, id, input.tagIds, now);
      }

      if (requestedPotId) {
        const potOpId = generateUUID();
        await db.runAsync(
          `INSERT INTO savings_pot_operations (
            id, operation_type, source_pot_id, destination_pot_id, source_account_id, transaction_id,
            amount_minor, currency_code, operation_date, note, deleted_at, created_at, updated_at
          ) VALUES (?, 'expense_spend', ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          potOpId,
          requestedPotId,
          resolvedAccountId,
          id,
          input.amountMinor,
          normalizedCurrency,
          input.transactionDate,
          trimmedNote,
          now,
          now,
        );

        await enqueueOutboxChangeIfLinked(db, {
          entityType: 'savings_pot_operation',
          entityId: potOpId,
          operation: 'upsert',
          localUpdatedAt: now,
        });
      }
      if (normalizedTaxes.length > 0) {
        if (!(await this.hasTaxSchema(db))) {
          throw new Error('Tax details require database schema V12.');
        }
        for (const comp of normalizedTaxes) {
          const taxId = comp.id?.trim() ? comp.id.trim() : generateUUID();
          await this.upsertTaxRow(db, {
            id: taxId,
            transactionId: id,
            component: comp,
            exists: false,
            now,
          });
        }
      }
    });

    const created = await this.getById(id);
    if (!created) {
      throw new Error('Failed to load newly created transaction.');
    }
    return created;
  }

  async update(id: string, input: UpdateTransactionInput): Promise<Transaction> {
    const db = await this.getDb();
    const now = new Date().toISOString();
    const fallbackCurrency = await this.getFallbackCurrency(db);

    await runInSerializedTransaction(db, async () => {
      const existingRow = await db.getFirstAsync<TransactionRow>(
        'SELECT * FROM transactions WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        id,
      );
      if (!existingRow) {
        throw new Error('Transaction not found.');
      }
      const existing = mapTransactionRow(existingRow, fallbackCurrency);

      const nextAmount = input.amountMinor ?? existing.amountMinor;
      if (!Number.isSafeInteger(nextAmount) || nextAmount <= 0) {
        throw new Error('Transaction amount must be a positive integer in minor units.');
      }
      const nextTitle = (input.title ?? existing.title).trim();
      if (!nextTitle) {
        throw new Error('Transaction title cannot be empty.');
      }
      const nextDate = input.transactionDate ?? existing.transactionDate;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
        throw new Error('Transaction date must be in YYYY-MM-DD format.');
      }
      const nextCurrency = (input.currencyCode ?? existing.currencyCode).trim().toUpperCase();
      if (!isValidIsoCurrencyCode(nextCurrency)) {
        throw new Error('Transaction currency code must be a valid 3-letter ISO code.');
      }

      const nextType = input.type ?? existing.type;
      let nextAccountId: string | null = existing.accountId ?? null;

      if (input.accountId !== undefined) {
        nextAccountId = await this.resolveTransactionAccountId(db, {
          currencyCode: nextCurrency,
          transactionType: nextType,
          requestedAccountId: input.accountId,
          existingAccountId: existing.accountId ?? null,
          isUpdate: true,
          ownerUserId: input.ownerUserId,
          fallbackCurrency,
          now,
        });
      } else if (nextAccountId) {
        nextAccountId = await this.resolveTransactionAccountId(db, {
          currencyCode: nextCurrency,
          transactionType: nextType,
          requestedAccountId: nextAccountId,
          existingAccountId: existing.accountId ?? null,
          isUpdate: true,
          ownerUserId: input.ownerUserId,
          fallbackCurrency,
          now,
        });
      } else {
        nextAccountId = await this.resolveTransactionAccountId(db, {
          currencyCode: nextCurrency,
          transactionType: nextType,
          requestedAccountId: undefined,
          existingAccountId: null,
          isUpdate: true,
          ownerUserId: input.ownerUserId,
          fallbackCurrency,
          now,
        });
      }

      const nextAccountRow = await db.getFirstAsync<Pick<AccountRow, 'id' | 'type'>>(
        'SELECT id, type FROM accounts WHERE id = ? LIMIT 1',
        nextAccountId,
      );

      const potSpendSupported = await this.hasPotSpendSchema(db);
      const existingOp = potSpendSupported
        ? await db.getFirstAsync<SavingsPotOperationRow>(
            `SELECT * FROM savings_pot_operations
             WHERE transaction_id = ?
               AND operation_type = 'expense_spend'
               AND deleted_at IS NULL
             LIMIT 1`,
            id,
          )
        : null;

      let nextPotId: string | null = null;
      if (input.savingsPotId === undefined) {
        if (existingOp) {
          if (nextType !== 'expense' || nextAccountRow?.type === 'credit_card') {
            nextPotId = null;
          } else {
            nextPotId = existingOp.source_pot_id ?? null;
          }
        }
      } else if (input.savingsPotId !== null && input.savingsPotId.trim().length > 0) {
        if (!potSpendSupported) {
          throw new Error('Savings pot expense spending requires database schema V11.');
        }
        nextPotId = input.savingsPotId.trim();
      } else {
        nextPotId = null;
      }

      if (nextPotId) {
        await this.assertPotCanFundExpense(db, {
          potId: nextPotId,
          accountId: nextAccountId,
          transactionType: nextType,
          currencyCode: nextCurrency,
          amountMinor: nextAmount,
          existingOp,
          isUpdate: true,
        });
      }

      const nextNote =
        input.note !== undefined ? input.note?.trim() || null : existing.note;

      // Soft-delete existing active pot spend FIRST when clearing pot link or switching to income / credit card
      // so trg_tx_guard_active_pot_spend permits converting type / account / currency cleanly.
      if (existingOp && !nextPotId) {
        await db.runAsync(
          'UPDATE savings_pot_operations SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
          now,
          now,
          existingOp.id,
        );
        await enqueueOutboxChangeIfLinked(db, {
          entityType: 'savings_pot_operation',
          entityId: existingOp.id,
          operation: 'delete',
          localUpdatedAt: now,
        });
      }

      const taxSupported = await this.hasTaxSchema(db);
      let taxPlan: Awaited<ReturnType<typeof this.prepareTaxMutationPlan>> | null = null;
      if (input.taxComponents !== undefined) {
        if (input.taxComponents.length > 0 && !taxSupported) {
          throw new Error('Tax details require database schema V12.');
        }
        const taxCheck = validateTaxComponents({
          transactionType: nextType,
          totalMinor: nextAmount,
          components: input.taxComponents,
        });
        if (!taxCheck.valid) {
          throw new Error(taxCheck.error?.message ?? 'Invalid tax details.');
        }
        if (taxSupported) {
          taxPlan = await this.prepareTaxMutationPlan(db, {
            transactionId: id,
            desired: taxCheck.components,
          });
        }
      } else if (taxSupported) {
        const currentTaxSumRow = await db.getFirstAsync<{ total: number }>(
          'SELECT COALESCE(SUM(amount_minor), 0) AS total FROM transaction_taxes WHERE transaction_id = ? AND deleted_at IS NULL',
          id,
        );
        const currentTaxSum = currentTaxSumRow?.total ?? 0;
        if (currentTaxSum > nextAmount) {
          throw new Error('Cannot reduce transaction total below combined tax amount.');
        }
      }

      // Phase 1 & 2 (before parent UPDATE):
      // soft-delete removed tax rows and reduce lowered tax rows so shrinking
      // `transactions.amount_minor` never trips trg_tx_guard_active_taxes.
      if (taxPlan) {
        for (const row of taxPlan.toDelete) {
          await db.runAsync(
            'UPDATE transaction_taxes SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
            now,
            now,
            row.id,
          );
          await enqueueOutboxChangeIfLinked(db, {
            entityType: 'transaction_tax',
            entityId: row.id,
            operation: 'delete',
            localUpdatedAt: now,
          });
        }
        for (const entry of taxPlan.toReduceBeforeParent) {
          await this.upsertTaxRow(db, {
            id: entry.id,
            transactionId: id,
            component: entry.next,
            exists: true,
            now,
          });
        }
      }

      await db.runAsync(
        `UPDATE transactions
         SET type = ?,
             title = ?,
             amount_minor = ?,
             currency_code = ?,
             account_id = ?,
             category_id = ?,
             category_name_snapshot = ?,
             payment_method_id = ?,
             payment_method = ?,
             transaction_date = ?,
             note = ?,
             updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
        nextType,
        nextTitle,
        nextAmount,
        nextCurrency,
        nextAccountId,
        input.categoryId !== undefined ? input.categoryId : existing.categoryId,
        input.categoryNameSnapshot ?? existing.categoryNameSnapshot,
        input.paymentMethodId !== undefined ? input.paymentMethodId : existing.paymentMethodId,
        (input.paymentMethod ?? existing.paymentMethod).trim() || 'Cash',
        nextDate,
        nextNote,
        now,
        id,
      );

      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'transaction',
        entityId: id,
        operation: 'upsert',
        localUpdatedAt: now,
      });

      // Phase 3 (after parent UPDATE): insert new rows and apply increases / metadata edits.
      if (taxPlan) {
        for (const entry of taxPlan.toApplyAfterParent) {
          await this.upsertTaxRow(db, {
            id: entry.id,
            transactionId: id,
            component: entry.next,
            exists: Boolean(entry.existing),
            now,
          });
        }
      }

      if (input.tagIds !== undefined) {
        await this.replaceTransactionTags(db, id, input.tagIds, now);
      }

      if (nextPotId) {
        if (existingOp) {
          await db.runAsync(
            `UPDATE savings_pot_operations
             SET source_pot_id = ?,
                 source_account_id = ?,
                 amount_minor = ?,
                 currency_code = ?,
                 operation_date = ?,
                 note = ?,
                 updated_at = ?
             WHERE id = ? AND deleted_at IS NULL`,
            nextPotId,
            nextAccountId,
            nextAmount,
            nextCurrency,
            nextDate,
            nextNote,
            now,
            existingOp.id,
          );
          await enqueueOutboxChangeIfLinked(db, {
            entityType: 'savings_pot_operation',
            entityId: existingOp.id,
            operation: 'upsert',
            localUpdatedAt: now,
          });
        } else {
          const potOpId = generateUUID();
          await db.runAsync(
            `INSERT INTO savings_pot_operations (
              id, operation_type, source_pot_id, destination_pot_id, source_account_id, transaction_id,
              amount_minor, currency_code, operation_date, note, deleted_at, created_at, updated_at
            ) VALUES (?, 'expense_spend', ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
            potOpId,
            nextPotId,
            nextAccountId,
            id,
            nextAmount,
            nextCurrency,
            nextDate,
            nextNote,
            now,
            now,
          );
          await enqueueOutboxChangeIfLinked(db, {
            entityType: 'savings_pot_operation',
            entityId: potOpId,
            operation: 'upsert',
            localUpdatedAt: now,
          });
        }
      }
    });

    const updated = await this.getById(id);
    if (!updated) {
      throw new Error('Failed to load updated transaction.');
    }
    return updated;
  }

  async delete(id: string): Promise<void> {
    const db = await this.getDb();
    const now = new Date().toISOString();

    await runInSerializedTransaction(db, async () => {
      const existingTx = await db.getFirstAsync<Pick<TransactionRow, 'id' | 'deleted_at'>>(
        'SELECT id, deleted_at FROM transactions WHERE id = ? LIMIT 1',
        id,
      );
      if (!existingTx || existingTx.deleted_at !== null) {
        return;
      }

      const potSpendSupported = await this.hasPotSpendSchema(db);
      if (potSpendSupported) {
        const activePotOps = await db.getAllAsync<Pick<SavingsPotOperationRow, 'id'>>(
          `SELECT id FROM savings_pot_operations
           WHERE transaction_id = ? AND deleted_at IS NULL`,
          id,
        );
        if (activePotOps.length > 0) {
          await db.runAsync(
            `UPDATE savings_pot_operations
             SET deleted_at = ?, updated_at = ?
             WHERE transaction_id = ? AND deleted_at IS NULL`,
            now,
            now,
            id,
          );
          for (const op of activePotOps) {
            await enqueueOutboxChangeIfLinked(db, {
              entityType: 'savings_pot_operation',
              entityId: op.id,
              operation: 'delete',
              localUpdatedAt: now,
            });
          }
        }
      }

      const taxSupported = await this.hasTaxSchema(db);
      if (taxSupported) {
        const activeTaxes = await db.getAllAsync<Pick<TransactionTaxRow, 'id'>>(
          'SELECT id FROM transaction_taxes WHERE transaction_id = ? AND deleted_at IS NULL',
          id,
        );
        if (activeTaxes.length > 0) {
          await db.runAsync(
            'UPDATE transaction_taxes SET deleted_at = ?, updated_at = ? WHERE transaction_id = ? AND deleted_at IS NULL',
            now,
            now,
            id,
          );
          for (const taxRow of activeTaxes) {
            await enqueueOutboxChangeIfLinked(db, {
              entityType: 'transaction_tax',
              entityId: taxRow.id,
              operation: 'delete',
              localUpdatedAt: now,
            });
          }
        }
      }

      const existingLinks = await db.getAllAsync<Pick<TransactionTagRow, 'tag_id'>>(
        'SELECT tag_id FROM transaction_tags WHERE transaction_id = ? AND deleted_at IS NULL',
        id,
      );
      await db.runAsync(
        'UPDATE transaction_tags SET deleted_at = ?, updated_at = ? WHERE transaction_id = ? AND deleted_at IS NULL',
        now,
        now,
        id,
      );
      for (const link of existingLinks) {
        await enqueueOutboxChangeIfLinked(db, {
          entityType: 'transaction_tag',
          entityId: `${id}:${link.tag_id}`,
          operation: 'delete',
          localUpdatedAt: now,
        });
      }

      await db.runAsync(
        'UPDATE transactions SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
        now,
        now,
        id,
      );
      await enqueueOutboxChangeIfLinked(db, {
        entityType: 'transaction',
        entityId: id,
        operation: 'delete',
        localUpdatedAt: now,
      });
    });
  }
}

