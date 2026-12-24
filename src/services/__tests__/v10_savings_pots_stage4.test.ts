import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import { MIGRATIONS, runMigrations } from '@/database/migrations';
import { createRepositories } from '@/database/repositories/factory';
import {
  buildReportAnalytics,
  calculateAccountAvailableBalanceMinor,
  calculateAccountReservationSummary,
  calculateAccountReservedInPotsMinor,
  calculateAccountUnreservedBalanceMinor,
  calculateBudgetProgress,
  calculatePeriodSummary,
  calculatePotBalanceOnAccountMinor,
  calculatePotBalanceSummary,
  summarizeCurrencyAccounts,
  summarizeCurrencyPots,
  summarizePotsByCurrency,
} from '@/services/calculations/financialCalculations';
import { ENTITY_PUSH_ORDER } from '@/services/sync/syncEngine';
import type { BackupPayload, SyncOutboxRow } from '@/types/database';
import {
  getEligibleDestinationPotsForMove,
  getEligiblePotBackingAccounts,
  isAccountEligibleForPotBacking,
} from '@/utils/accountSelection';
import { formatMoney, parseMajorToMinor } from '@/utils/money';
import {
  validateBackupPayload,
  validatePotOperationInput,
  validateSavingsPotInput,
} from '@/utils/validation';

type Repositories = ReturnType<typeof createRepositories>;

function createBunSqliteAdapter(): SqlDatabaseAdapter {
  const raw = new Database(':memory:');
  return {
    async execAsync(source: string) {
      raw.exec(source);
    },
    async runAsync(source: string, ...params: SqlBindValue[]) {
      const stmt = raw.prepare(source);
      const res = stmt.run(...params);
      return {
        changes: res.changes,
        lastInsertRowId: Number(res.lastInsertRowid),
      };
    },
    async getFirstAsync<T>(source: string, ...params: SqlBindValue[]) {
      const stmt = raw.prepare(source);
      return (stmt.get(...params) as T | undefined) ?? null;
    },
    async getAllAsync<T>(source: string, ...params: SqlBindValue[]) {
      const stmt = raw.prepare(source);
      return stmt.all(...params) as T[];
    },
    async withTransactionAsync(task: () => Promise<void>) {
      raw.exec('BEGIN');
      try {
        await task();
        raw.exec('COMMIT');
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

async function expectRejects(promise: Promise<unknown>, pattern?: RegExp): Promise<void> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).not.toBeNull();
  if (pattern) {
    const message = caught instanceof Error ? caught.message : String(caught);
    expect(pattern.test(message)).toBe(true);
  }
}

describe('BinRo Stage 4 Virtual Savings Pots (V10)', () => {
  let db: SqlDatabaseAdapter;
  let repos: Repositories;

  beforeEach(async () => {
    db = createBunSqliteAdapter();
    await runMigrations(db);
    repos = createRepositories(async () => db);
  });

  test('runs V10 migration cleanly, preserves V9 data non-destructively, rolls back failed V10 atomically, and enforces SQLite triggers', async () => {
    const version = await runMigrations(db);
    expect(version).toBe(11);

    // Non-destructive V9 -> V10 upgrade
    const v9Db = createBunSqliteAdapter();
    await v9Db.execAsync('PRAGMA foreign_keys = ON;');
    for (const m of MIGRATIONS.filter((item) => item.version <= 9)) {
      await m.up(v9Db);
      await v9Db.execAsync(`PRAGMA user_version = ${m.version};`);
    }
    const v9Repos = createRepositories(async () => v9Db);
    const v9Cash = (await v9Repos.accounts.getDefaultByCurrency('INR'))!;
    await v9Repos.accounts.update(v9Cash.id, { openingBalanceMinor: 100000 });
    const v9Bank = await v9Repos.accounts.create({
      name: 'V9 Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 50000,
    });
    const v9Tx = await v9Repos.transactions.create({
      type: 'expense',
      title: 'V9 Dinner',
      amountMinor: 2500,
      currencyCode: 'INR',
      accountId: v9Bank.id,
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-28',
    });
    const v9Tr = await v9Repos.transfers.create({
      kind: 'transfer',
      fromAccountId: v9Cash.id,
      toAccountId: v9Bank.id,
      amountMinor: 10000,
      currencyCode: 'INR',
      transferDate: '2026-11-28',
    });

    const upgraded = await runMigrations(v9Db);
    expect(upgraded).toBe(11);
    const v10Repos = createRepositories(async () => v9Db);
    expect((await v10Repos.accounts.getById(v9Cash.id))?.openingBalanceMinor).toBe(100000);
    expect((await v10Repos.transactions.getById(v9Tx.id))?.title).toBe('V9 Dinner');
    expect((await v10Repos.transfers.getById(v9Tr.id))?.amountMinor).toBe(10000);
    expect(await v10Repos.savingsPots.getAllPots({ includeArchived: true })).toEqual([]);
    expect(await v10Repos.savingsPots.getAllOperations()).toEqual([]);

    // Failed V10 migration rolls back PRAGMA user_version atomically
    const brokenV9 = createBunSqliteAdapter();
    await brokenV9.execAsync('PRAGMA foreign_keys = ON;');
    for (const m of MIGRATIONS.filter((item) => item.version <= 9)) {
      await m.up(brokenV9);
      await brokenV9.execAsync(`PRAGMA user_version = ${m.version};`);
    }
    await brokenV9.execAsync('CREATE VIEW savings_pots AS SELECT 1 AS id');
    await expectRejects(runMigrations(brokenV9));
    const verRow = await brokenV9.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
    expect(verRow?.user_version).toBe(9);

    // SQLite raw trigger & constraint checks
    const bank = await repos.accounts.create({
      name: 'Trigger Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 50000,
    });
    const usdBank = await repos.accounts.create({
      name: 'USD Bank',
      type: 'bank',
      currencyCode: 'USD',
      openingBalanceMinor: 50000,
    });
    const card = await repos.accounts.create({
      name: 'Credit Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 5000,
    });
    const validPot = await repos.savingsPots.createPot({
      name: 'Valid Pot',
      currencyCode: 'INR',
      linkedAccountId: bank.id,
    });
    const deletedPot = await repos.savingsPots.createPot({
      name: 'Deleted Pot',
      currencyCode: 'INR',
    });
    await repos.savingsPots.deletePot(deletedPot.id);

    const now = '2026-11-29T00:00:00.000Z';
    // Credit card linked_account_id rejected
    await expectRejects(
      db.runAsync(
        `INSERT INTO savings_pots (id, name, icon, color, currency_code, linked_account_id, created_at, updated_at)
         VALUES ('bad-pot-card', 'Bad', 'wallet', '#10B981', 'INR', ?, ?, ?)`,
        card.id,
        now,
        now,
      ),
      /credit card/i,
    );
    // Mismatched linked_account_id currency rejected
    await expectRejects(
      db.runAsync(
        `INSERT INTO savings_pots (id, name, icon, color, currency_code, linked_account_id, created_at, updated_at)
         VALUES ('bad-pot-curr', 'Bad Curr', 'wallet', '#10B981', 'INR', ?, ?, ?)`,
        usdBank.id,
        now,
        now,
      ),
      /currency/i,
    );
    // Invalid operation endpoint shapes rejected by CHECK constraint
    await expectRejects(
      db.runAsync(
        `INSERT INTO savings_pot_operations (id, operation_type, source_pot_id, destination_pot_id, source_account_id, amount_minor, currency_code, operation_date, created_at, updated_at)
         VALUES ('bad-op-alloc', 'allocation', ?, ?, ?, 1000, 'INR', '2026-11-29', ?, ?)`,
        validPot.id,
        validPot.id,
        bank.id,
        now,
        now,
      ),
    );
    await expectRejects(
      db.runAsync(
        `INSERT INTO savings_pot_operations (id, operation_type, source_pot_id, destination_pot_id, source_account_id, amount_minor, currency_code, operation_date, created_at, updated_at)
         VALUES ('bad-op-self', 'pot_transfer', ?, ?, ?, 1000, 'INR', '2026-11-29', ?, ?)`,
        validPot.id,
        validPot.id,
        bank.id,
        now,
        now,
      ),
    );
    // Credit card backing account rejected on operation
    await expectRejects(
      db.runAsync(
        `INSERT INTO savings_pot_operations (id, operation_type, source_pot_id, destination_pot_id, source_account_id, amount_minor, currency_code, operation_date, created_at, updated_at)
         VALUES ('bad-op-card', 'allocation', NULL, ?, ?, 1000, 'INR', '2026-11-29', ?, ?)`,
        validPot.id,
        card.id,
        now,
        now,
      ),
      /credit card/i,
    );
    // Deleted pot rejected on operation
    await expectRejects(
      db.runAsync(
        `INSERT INTO savings_pot_operations (id, operation_type, source_pot_id, destination_pot_id, source_account_id, amount_minor, currency_code, operation_date, created_at, updated_at)
         VALUES ('bad-op-del', 'allocation', NULL, ?, ?, 1000, 'INR', '2026-11-29', ?, ?)`,
        deletedPot.id,
        bank.id,
        now,
        now,
      ),
      /deleted/i,
    );

    // Changing pot currency after an operation exists rejected at both SQLite trigger and repo
    await repos.savingsPots.allocate({
      potId: validPot.id,
      sourceAccountId: bank.id,
      amountMinor: 5000,
      currencyCode: 'INR',
      operationDate: '2026-11-29',
    });
    await expectRejects(
      db.runAsync(`UPDATE savings_pots SET currency_code = 'USD' WHERE id = ?`, validPot.id),
      /currency/i,
    );
    await expectRejects(
      repos.savingsPots.updatePot(validPot.id, { currencyCode: 'USD' }),
      /currency/i,
    );
  });

  test('supports pot CRUD, per-currency uniqueness, archive/restore semantics, delete protection, and account guards', async () => {
    const bank = await repos.accounts.create({
      name: 'Main Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 100000,
    });
    await repos.accounts.create({
      name: 'US Default',
      type: 'bank',
      currencyCode: 'USD',
      openingBalanceMinor: 10000,
    });
    const usdBank = await repos.accounts.create({
      name: 'US Bank',
      type: 'bank',
      currencyCode: 'USD',
      openingBalanceMinor: 50000,
    });
    const card = await repos.accounts.create({
      name: 'Credit Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 1000,
    });
    const archivedWalletInit = await repos.accounts.create({
      name: 'Archived Wallet',
      type: 'wallet',
      currencyCode: 'INR',
    });
    const archivedWallet = await repos.accounts.archive(archivedWalletInit.id);

    expect(
      validateSavingsPotInput({
        name: ' ',
        currencyCode: 'INR',
      }).valid,
    ).toBe(false);
    expect(
      validateSavingsPotInput({
        name: 'Emergency',
        currencyCode: 'INR',
        rawTargetAmount: '0',
      }).valid,
    ).toBe(false);
    expect(
      validateSavingsPotInput({
        name: 'Emergency',
        currencyCode: 'INR',
        rawTargetAmount: '500.50',
        targetDate: '2027-06-01',
      }).valid,
    ).toBe(true);

    const potInr = await repos.savingsPots.createPot({
      name: 'Emergency',
      description: '6-month buffer',
      currencyCode: 'INR',
      targetAmountMinor: 80000,
      targetDate: '2027-01-01',
      linkedAccountId: bank.id,
    });
    // Duplicate name in same currency (case-insensitive) fails
    await expectRejects(
      repos.savingsPots.createPot({
        name: ' emergency ',
        currencyCode: 'INR',
      }),
      /already exists/i,
    );
    // Same name in different currency succeeds
    const potUsd = await repos.savingsPots.createPot({
      name: 'Emergency',
      currencyCode: 'USD',
      linkedAccountId: usdBank.id,
    });
    expect(potUsd.currencyCode).toBe('USD');

    // Credit card / archived / cross-currency linkedAccountId rejected
    await expectRejects(
      repos.savingsPots.createPot({
        name: 'Card Pot',
        currencyCode: 'INR',
        linkedAccountId: card.id,
      }),
      /credit card/i,
    );
    await expectRejects(
      repos.savingsPots.createPot({
        name: 'Archived Link Pot',
        currencyCode: 'INR',
        linkedAccountId: archivedWallet.id,
      }),
      /archived/i,
    );
    await expectRejects(
      repos.savingsPots.createPot({
        name: 'Cross Curr Link',
        currencyCode: 'INR',
        linkedAccountId: usdBank.id,
      }),
      /currency/i,
    );

    const activePotTwo = await repos.savingsPots.createPot({
      name: 'Laptop Fund',
      currencyCode: 'INR',
      targetAmountMinor: 50000,
    });
    const unusedPot = await repos.savingsPots.createPot({
      name: 'Unused Pot',
      currencyCode: 'INR',
    });

    // Backing account eligibility helper checks
    const allAccounts = await repos.accounts.getAll({ includeArchived: true });
    expect(isAccountEligibleForPotBacking(bank, 'INR')).toBe(true);
    expect(isAccountEligibleForPotBacking(card, 'INR')).toBe(false);
    expect(isAccountEligibleForPotBacking(archivedWallet, 'INR')).toBe(false);
    expect(isAccountEligibleForPotBacking(usdBank, 'INR')).toBe(false);
    expect(getEligiblePotBackingAccounts(allAccounts, 'INR').some((a) => a.id === card.id)).toBe(
      false,
    );

    // Account referenced by savings_pots.linked_account_id cannot be deleted or converted to credit_card
    await expectRejects(repos.accounts.delete(usdBank.id), /savings pot/i);
    await expectRejects(
      repos.accounts.update(usdBank.id, { type: 'credit_card' }),
      /credit card/i,
    );

    // Unused pot with 0 ops CAN be deleted
    await repos.savingsPots.deletePot(unusedPot.id);
    expect(await repos.savingsPots.getPotById(unusedPot.id)).toBeNull();

    // Allocate into potInr -> locks deletion & enables archive/release/move-out tests
    await repos.savingsPots.allocate({
      potId: potInr.id,
      sourceAccountId: bank.id,
      amountMinor: 40000,
      currencyCode: 'INR',
      operationDate: '2026-11-28',
    });
    await expectRejects(repos.savingsPots.deletePot(potInr.id), /history/i);
    await expectRejects(repos.accounts.delete(bank.id), /savings pot/i);
    await expectRejects(
      repos.accounts.update(bank.id, { type: 'credit_card' }),
      /credit card/i,
    );

    // Archive potInr: blocks allocate & incoming pot_transfer, allows outgoing move & release!
    await repos.savingsPots.allocate({
      potId: activePotTwo.id,
      sourceAccountId: bank.id,
      amountMinor: 10000,
      currencyCode: 'INR',
      operationDate: '2026-11-28',
    });
    await repos.savingsPots.archivePot(potInr.id);

    await expectRejects(
      repos.savingsPots.allocate({
        potId: potInr.id,
        sourceAccountId: bank.id,
        amountMinor: 5000,
        currencyCode: 'INR',
        operationDate: '2026-11-29',
      }),
      /archived/i,
    );
    await expectRejects(
      repos.savingsPots.transferBetweenPots({
        sourcePotId: activePotTwo.id,
        destinationPotId: potInr.id,
        sourceAccountId: bank.id,
        amountMinor: 5000,
        currencyCode: 'INR',
        operationDate: '2026-11-29',
      }),
      /archived/i,
    );
    expect(
      getEligibleDestinationPotsForMove(
        await repos.savingsPots.getAllPots({ includeArchived: true }),
        activePotTwo,
      ).some((p) => p.id === potInr.id),
    ).toBe(false);

    // Outgoing move from archived potInr -> activePotTwo succeeds
    await repos.savingsPots.transferBetweenPots({
      sourcePotId: potInr.id,
      destinationPotId: activePotTwo.id,
      sourceAccountId: bank.id,
      amountMinor: 15000,
      currencyCode: 'INR',
      operationDate: '2026-11-29',
    });
    // Release remaining funds from archived potInr -> bank succeeds
    await repos.savingsPots.release({
      potId: potInr.id,
      destinationAccountId: bank.id,
      amountMinor: 25000,
      currencyCode: 'INR',
      operationDate: '2026-11-29',
    });

    const ops = await repos.savingsPots.getAllOperations();
    expect(calculatePotBalanceSummary(potInr, ops, allAccounts).currentBalanceMinor).toBe(0);
    expect(calculatePotBalanceSummary(activePotTwo, ops, allAccounts).currentBalanceMinor).toBe(
      25000,
    );

    // Restoring potInr allows allocations again
    const restored = await repos.savingsPots.restorePot(potInr.id);
    expect(restored.isArchived).toBe(false);
    await repos.savingsPots.allocate({
      potId: potInr.id,
      sourceAccountId: bank.id,
      amountMinor: 5000,
      currencyCode: 'INR',
      operationDate: '2026-11-29',
    });
  });

  test('enforces per-backing-account isolation, preserves total net worth/assets/reports/budgets, and blocks transfers & card repayments above unreserved balance', async () => {
    const bankA = await repos.accounts.create({
      name: 'Bank A',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 100000, // 1,000.00
    });
    const walletB = await repos.accounts.create({
      name: 'Wallet B',
      type: 'wallet',
      currencyCode: 'INR',
      openingBalanceMinor: 40000, // 400.00
    });
    const card = await repos.accounts.create({
      name: 'HDFC Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 50000, // 500.00 debt
      creditLimitMinor: 200000,
    });

    await repos.transactions.create({
      type: 'income',
      title: 'Bonus',
      amountMinor: 20000,
      currencyCode: 'INR',
      accountId: bankA.id,
      categoryId: 'cat-inc-salary',
      categoryNameSnapshot: 'Salary',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-10',
    }); // Bank A ledger = 120,000
    await repos.transactions.create({
      type: 'expense',
      title: 'Groceries',
      amountMinor: 10000,
      currencyCode: 'INR',
      accountId: walletB.id,
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'UPI',
      transactionDate: '2026-11-12',
    }); // Wallet B ledger = 30,000
    const budget = await repos.budgets.upsert({
      amountMinor: 50000,
      currencyCode: 'INR',
      period: 'monthly',
      month: 11,
      year: 2026,
      categoryId: null,
    });

    const allAccountsBefore = await repos.accounts.getAll();
    const txs = await repos.transactions.getAll();
    const cats = await repos.categories.getAll();

    const summaryBefore = summarizeCurrencyAccounts(allAccountsBefore, txs, 'INR', []);
    const periodBefore = calculatePeriodSummary({
      transactions: txs,
      categories: cats,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    const analyticsBefore = buildReportAnalytics({
      transactions: txs,
      categories: cats,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      granularity: 'daily',
    });
    const budgetBefore = calculateBudgetProgress({
      budget,
      transactions: txs,
      category: null,
      referenceDate: '2026-11-15',
    });

    const goalOne = await repos.savingsPots.createPot({
      name: 'Car Downpayment',
      currencyCode: 'INR',
      targetAmountMinor: 100000,
      linkedAccountId: bankA.id,
    });
    const goalTwo = await repos.savingsPots.createPot({
      name: 'Bike Fund',
      currencyCode: 'INR',
      targetAmountMinor: 50000,
      linkedAccountId: bankA.id,
    });

    // Allocate 70,000 from Bank A (leaves 50,000 unreserved) and 20,000 from Wallet B (leaves 10,000 unreserved)
    await repos.savingsPots.allocate({
      potId: goalOne.id,
      sourceAccountId: bankA.id,
      amountMinor: 70000,
      currencyCode: 'INR',
      operationDate: '2026-11-20',
    });
    await repos.savingsPots.allocate({
      potId: goalOne.id,
      sourceAccountId: walletB.id,
      amountMinor: 20000,
      currencyCode: 'INR',
      operationDate: '2026-11-21',
    });

    // Exceeding unreserved balance on Bank A (50,000 unreserved) rejected
    await expectRejects(
      repos.savingsPots.allocate({
        potId: goalTwo.id,
        sourceAccountId: bankA.id,
        amountMinor: 50001,
        currencyCode: 'INR',
        operationDate: '2026-11-21',
      }),
      /unreserved/i,
    );
    expect(
      validatePotOperationInput({
        rawAmount: '500.01',
        currencyCode: 'INR',
        operationDate: '2026-11-21',
        maxAvailableMinor: 50000,
      }).valid,
    ).toBe(false);

    // Multi-account backing isolation: total goalOne = 90,000, Wallet B holds 20,000.
    // Releasing or moving 20,001 backed by Wallet B MUST FAIL!
    await expectRejects(
      repos.savingsPots.release({
        potId: goalOne.id,
        destinationAccountId: walletB.id,
        amountMinor: 20001,
        currencyCode: 'INR',
        operationDate: '2026-11-22',
      }),
      /selected backing account/i,
    );
    await expectRejects(
      repos.savingsPots.transferBetweenPots({
        sourcePotId: goalOne.id,
        destinationPotId: goalTwo.id,
        sourceAccountId: walletB.id,
        amountMinor: 20001,
        currencyCode: 'INR',
        operationDate: '2026-11-22',
      }),
      /selected backing account/i,
    );

    // Moving 30,000 on Bank A from goalOne -> goalTwo preserves total Bank A reservation (70,000)
    await repos.savingsPots.transferBetweenPots({
      sourcePotId: goalOne.id,
      destinationPotId: goalTwo.id,
      sourceAccountId: bankA.id,
      amountMinor: 30000,
      currencyCode: 'INR',
      operationDate: '2026-11-23',
    });

    let ops = await repos.savingsPots.getAllOperations();
    const pots = await repos.savingsPots.getAllPots();
    expect(calculatePotBalanceOnAccountMinor(goalOne.id, bankA.id, ops)).toBe(40000);
    expect(calculatePotBalanceOnAccountMinor(goalOne.id, walletB.id, ops)).toBe(20000);
    expect(calculatePotBalanceOnAccountMinor(goalTwo.id, bankA.id, ops)).toBe(30000);
    expect(calculateAccountReservedInPotsMinor(bankA.id, ops)).toBe(70000);
    expect(calculateAccountUnreservedBalanceMinor(bankA, txs, [], ops)).toBe(50000);

    const bankReservation = calculateAccountReservationSummary(bankA, txs, [], ops, pots);
    expect(bankReservation.actualBalanceMinor).toBe(120000);
    expect(bankReservation.reservedInPotsMinor).toBe(70000);
    expect(bankReservation.unreservedAvailableMinor).toBe(50000);
    expect(bankReservation.potBreakdown.length).toBe(2);

    // Ledger, Assets, Net Worth, Reports, and Budgets MUST be 100% invariant
    expect(calculateAccountAvailableBalanceMinor(bankA, txs, [])).toBe(120000);
    expect(summarizeCurrencyAccounts(allAccountsBefore, txs, 'INR', [])).toEqual(summaryBefore);
    expect(
      calculatePeriodSummary({
        transactions: txs,
        categories: cats,
        currencyCode: 'INR',
        startDate: '2026-11-01',
        endDate: '2026-11-30',
      }),
    ).toEqual(periodBefore);
    expect(
      buildReportAnalytics({
        transactions: txs,
        categories: cats,
        currencyCode: 'INR',
        startDate: '2026-11-01',
        endDate: '2026-11-30',
        granularity: 'daily',
      }),
    ).toEqual(analyticsBefore);
    expect(
      calculateBudgetProgress({
        budget,
        transactions: txs,
        category: null,
        referenceDate: '2026-11-15',
      }),
    ).toEqual(budgetBefore);

    // Section 14 Transfer & Repayment Protection:
    // Wallet B has 30,000 ledger balance, 20,000 reserved in goalOne -> only 10,000 unreserved!
    await expectRejects(
      repos.transfers.create({
        kind: 'transfer',
        fromAccountId: walletB.id,
        toAccountId: bankA.id,
        amountMinor: 10001,
        currencyCode: 'INR',
        transferDate: '2026-11-24',
      }),
      /unreserved|pot/i,
    );
    await expectRejects(
      repos.transfers.create({
        kind: 'credit_card_repayment',
        fromAccountId: walletB.id,
        toAccountId: card.id,
        amountMinor: 15000,
        currencyCode: 'INR',
        transferDate: '2026-11-24',
      }),
      /unreserved|pot/i,
    );

    // Transfer within unreserved (10,000) succeeds
    const validTr = await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: walletB.id,
      toAccountId: bankA.id,
      amountMinor: 8000,
      currencyCode: 'INR',
      transferDate: '2026-11-24',
    });
    // Updating transfer above pre-transfer unreserved (10,000) fails cleanly & rolls back
    await expectRejects(
      repos.transfers.update(validTr.id, { amountMinor: 10001 }),
      /unreserved|pot/i,
    );
    expect((await repos.transfers.getById(validTr.id))?.amountMinor).toBe(8000);

    // Releasing 20,000 from Wallet B unlocks Wallet B for full 22,000 card repayment (30,000 - 8,000 transfer)
    await repos.savingsPots.release({
      potId: goalOne.id,
      destinationAccountId: walletB.id,
      amountMinor: 20000,
      currencyCode: 'INR',
      operationDate: '2026-11-25',
    });
    ops = await repos.savingsPots.getAllOperations();
    const trList = await repos.transfers.getAll();
    expect(calculateAccountUnreservedBalanceMinor(walletB, txs, trList, ops)).toBe(22000);

    await repos.transfers.create({
      kind: 'credit_card_repayment',
      fromAccountId: walletB.id,
      toAccountId: card.id,
      amountMinor: 22000,
      currencyCode: 'INR',
      transferDate: '2026-11-26',
    });
  });

  test('supports multi-currency minor units (JPY/BHD/INR), Backup v8 & v7 compat, outbox dependency order, LWW sync, and Stage 4 UI wiring', async () => {
    // Multi-currency 0-decimal (JPY) and 3-decimal (BHD)
    const jpyBank = await repos.accounts.create({
      name: 'MUFG Japan',
      type: 'bank',
      currencyCode: 'JPY',
      openingBalanceMinor: 50000,
    });
    const bhdWallet = await repos.accounts.create({
      name: 'Bahrain Wallet',
      type: 'wallet',
      currencyCode: 'BHD',
      openingBalanceMinor: 150000, // 150.000 BHD
    });
    const jpyPot = await repos.savingsPots.createPot({
      name: 'Tokyo Vacation',
      currencyCode: 'JPY',
      targetAmountMinor: 100000,
      linkedAccountId: jpyBank.id,
    });
    const bhdPot = await repos.savingsPots.createPot({
      name: 'Laptop',
      currencyCode: 'BHD',
      targetAmountMinor: 400000,
      linkedAccountId: bhdWallet.id,
    });

    await repos.sync.updateSyncState({
      linkedUserId: 'user-stage4-repo',
      linkedUserEmail: 's4repo@example.com',
    });

    await repos.savingsPots.allocate({
      potId: jpyPot.id,
      sourceAccountId: jpyBank.id,
      amountMinor: parseMajorToMinor('25000', 'JPY')!,
      currencyCode: 'JPY',
      operationDate: '2026-11-28',
    });
    await repos.savingsPots.allocate({
      potId: bhdPot.id,
      sourceAccountId: bhdWallet.id,
      amountMinor: parseMajorToMinor('45.500', 'BHD')!,
      currencyCode: 'BHD',
      operationDate: '2026-11-28',
    });

    const pots = await repos.savingsPots.getAllPots();
    const ops = await repos.savingsPots.getAllOperations();
    const accs = await repos.accounts.getAll();
    expect(formatMoney(calculatePotBalanceSummary(jpyPot, ops, accs).currentBalanceMinor, 'JPY')).toBe(
      '¥25,000',
    );
    expect(calculatePotBalanceSummary(bhdPot, ops, accs).currentBalanceMinor).toBe(45500);

    const byCurrency = summarizePotsByCurrency({
      pots,
      potOperations: ops,
      accounts: accs,
      transactions: [],
      transfers: [],
      preferredCurrency: 'JPY',
    });
    expect(byCurrency[0].currencyCode).toBe('JPY');
    expect(summarizeCurrencyPots({ pots, potOperations: ops, accounts: accs, transactions: [], currencyCode: 'BHD' }).totalUnreservedAssetsMinor).toBe(
      104500,
    );

    // Outbox push order checks: account < savings_pot < savings_pot_operation
    await db.runAsync('DELETE FROM sync_outbox');
    await repos.sync.enqueueFullWorkspaceForMigration('user-stage4-repo');
    const outbox = await repos.sync.getPendingOutbox('user-stage4-repo', 100);
    const maxAccIdx = Math.max(
      ...outbox.map((o: SyncOutboxRow, idx: number) => (o.entity_type === 'account' ? idx : -1)),
    );
    const minPotIdx = outbox.findIndex((o: SyncOutboxRow) => o.entity_type === 'savings_pot');
    const minOpIdx = outbox.findIndex(
      (o: SyncOutboxRow) => o.entity_type === 'savings_pot_operation',
    );
    expect(minPotIdx).toBeGreaterThan(maxAccIdx);
    expect(minOpIdx).toBeGreaterThan(minPotIdx);
    expect(ENTITY_PUSH_ORDER.indexOf('savings_pot')).toBeGreaterThan(
      ENTITY_PUSH_ORDER.indexOf('account'),
    );
    expect(ENTITY_PUSH_ORDER.indexOf('savings_pot_operation')).toBeGreaterThan(
      ENTITY_PUSH_ORDER.indexOf('savings_pot'),
    );

    // Backup v8 export, tamper rejection, replace restore, merge deduplication, and v7 backward-compat
    const exported = await repos.backup.exportAll('4.0.0');
    expect(exported.schemaVersion).toBe(9);
    expect(exported.savingsPots?.length).toBe(2);
    expect(exported.savingsPotOperations?.length).toBe(2);
    expect(validateBackupPayload(exported).valid).toBe(true);

    // Tampered pot operation referencing mismatched currency fails validation
    const badBackup: BackupPayload = {
      ...exported,
      savingsPotOperations: [
        {
          ...ops[0],
          currencyCode: 'EUR',
        },
      ],
    };
    expect(validateBackupPayload(badBackup).valid).toBe(false);

    await repos.backup.clearAllData();
    expect(await repos.savingsPots.getAllPots()).toEqual([]);

    const replaceRes = await repos.backup.restoreFromBackup(exported, 'replace');
    expect(replaceRes.savingsPotsInserted).toBe(2);
    expect(replaceRes.savingsPotOperationsInserted).toBe(2);
    expect((await repos.savingsPots.getAllPots()).length).toBe(2);

    const mergeRes = await repos.backup.restoreFromBackup(exported, 'merge');
    expect(mergeRes.savingsPotsInserted).toBe(0);
    expect(mergeRes.savingsPotsSkipped).toBe(2);
    expect(mergeRes.savingsPotOperationsInserted).toBe(0);
    expect(mergeRes.savingsPotOperationsSkipped).toBe(2);

    // Legacy v7 backup without savingsPots / savingsPotOperations still validates & restores cleanly
    const legacyV7: BackupPayload = {
      ...exported,
      schemaVersion: 7,
      savingsPots: undefined,
      savingsPotOperations: undefined,
    };
    expect(validateBackupPayload(legacyV7).valid).toBe(true);
    await repos.backup.restoreFromBackup(legacyV7, 'replace');
    expect(await repos.savingsPots.getAllPots()).toEqual([]);

    // LWW remote bundle skips invalid pot operation (deleted account) while applying valid one
    const validRemotePotId = 'remote-pot-jpy';
    const validRemoteOpId = 'remote-op-jpy';
    const invalidRemoteOpId = 'remote-op-bad';
    const stamp = '2026-11-29T12:00:00.000Z';
    await repos.sync.applyRemoteBundle({
      accounts: [
        {
          ...jpyBank,
          updatedAt: stamp,
          deletedAt: null,
        },
      ],
      categories: [],
      paymentMethods: [],
      tags: [],
      budgets: [],
      transactions: [],
      transfers: [],
      savingsPots: [
        {
          id: validRemotePotId,
          name: 'Remote JPY Goal',
          description: null,
          icon: 'airplane',
          color: '#2563EB',
          currencyCode: 'JPY',
          targetAmountMinor: 50000,
          targetDate: null,
          linkedAccountId: jpyBank.id,
          sortOrder: 0,
          isArchived: false,
          createdAt: stamp,
          updatedAt: stamp,
          deletedAt: null,
        },
      ],
      savingsPotOperations: [
        {
          id: validRemoteOpId,
          operationType: 'allocation',
          sourcePotId: null,
          destinationPotId: validRemotePotId,
          sourceAccountId: jpyBank.id,
          amountMinor: 12000,
          currencyCode: 'JPY',
          operationDate: '2026-11-29',
          note: 'Remote alloc',
          createdAt: stamp,
          updatedAt: stamp,
          deletedAt: null,
        },
        {
          id: invalidRemoteOpId,
          operationType: 'allocation',
          sourcePotId: null,
          destinationPotId: validRemotePotId,
          sourceAccountId: 'non-existent-account',
          amountMinor: 1000,
          currencyCode: 'JPY',
          operationDate: '2026-11-29',
          note: 'Bad op',
          createdAt: stamp,
          updatedAt: stamp,
          deletedAt: null,
        },
      ],
      transactionTags: [],
    });
    expect((await repos.savingsPots.getPotById(validRemotePotId))?.name).toBe('Remote JPY Goal');
    expect((await repos.savingsPots.getOperationById(validRemoteOpId))?.amountMinor).toBe(12000);
    expect(await repos.savingsPots.getOperationById(invalidRemoteOpId)).toBeNull();

    // Stage 4 UI & route integration smoke assertions
    const root = process.cwd();
    const potsIndex = fs.readFileSync(path.join(root, 'src/app/pots/index.tsx'), 'utf8');
    const potsNew = fs.readFileSync(path.join(root, 'src/app/pots/new.tsx'), 'utf8');
    const potsDetail = fs.readFileSync(path.join(root, 'src/app/pots/[id].tsx'), 'utf8');
    const potsAllocate = fs.readFileSync(path.join(root, 'src/app/pots/allocate.tsx'), 'utf8');
    const potsRelease = fs.readFileSync(path.join(root, 'src/app/pots/release.tsx'), 'utf8');
    const potsMove = fs.readFileSync(path.join(root, 'src/app/pots/move.tsx'), 'utf8');
    const homeScreen = fs.readFileSync(path.join(root, 'src/app/(tabs)/index.tsx'), 'utf8');
    const settingsScreen = fs.readFileSync(path.join(root, 'src/app/(tabs)/settings.tsx'), 'utf8');
    const accountsIndex = fs.readFileSync(path.join(root, 'src/app/accounts/index.tsx'), 'utf8');
    const accountDetail = fs.readFileSync(path.join(root, 'src/app/accounts/[id].tsx'), 'utf8');
    const transferNew = fs.readFileSync(path.join(root, 'src/app/transfers/new.tsx'), 'utf8');
    const transferRepay = fs.readFileSync(path.join(root, 'src/app/transfers/repay.tsx'), 'utf8');
    const transferDetail = fs.readFileSync(path.join(root, 'src/app/transfers/[id].tsx'), 'utf8');

    expect(potsIndex).toContain('summarizePotsByCurrency');
    expect(potsNew).toContain('savingRef.current');
    expect(potsDetail).toContain('calculatePotBalanceSummary');
    expect(potsAllocate).toContain('calculateAccountUnreservedBalanceMinor');
    expect(potsRelease).toContain('backingAccounts');
    expect(potsMove).toContain('getEligibleDestinationPotsForMove');
    expect(homeScreen).toContain('Savings Pots');
    expect(settingsScreen).toContain("'/pots'");
    expect(accountsIndex).toContain("'/pots'");
    expect(accountDetail).toContain('calculateAccountReservationSummary');
    expect(accountDetail).toContain('Allocate to Pot');
    expect(transferNew).toContain('calculateAccountUnreservedBalanceMinor');
    expect(transferRepay).toContain('calculateAccountUnreservedBalanceMinor');
    expect(transferDetail).toContain('calculateAccountUnreservedBalanceMinor');
  });
});
