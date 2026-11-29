import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import { MIGRATIONS, runMigrations } from '@/database/migrations';
import { createRepositories } from '@/database/repositories/factory';
import {
  buildReportAnalytics,
  calculateAccountBalanceSummary,
  calculateAccountReservationSummary,
  calculateAccountReservedInPotsMinor,
  calculateAccountUnreservedBalanceMinor,
  calculateBudgetProgress,
  calculatePeriodSummary,
  calculatePotBalanceOnAccountMinor,
  calculatePotBalanceSummary,
  calculatePotExpenseSpendTotalMinor,
  getExpenseSpendOperationForTransaction,
  summarizeCurrencyAccounts,
  summarizeCurrencyPots,
} from '@/services/calculations/financialCalculations';
import type { BackupPayload } from '@/types/database';
import { getEligiblePotsForExpense } from '@/utils/accountSelection';
import { parseMajorToMinor } from '@/utils/money';
import { validateBackupPayload } from '@/utils/validation';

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

describe('BinRo Stage 5 Savings Allocation & Expense-Spending Integration (V11)', () => {
  let db: SqlDatabaseAdapter;
  let repos: Repositories;

  beforeEach(async () => {
    db = createBunSqliteAdapter();
    await runMigrations(db);
    repos = createRepositories(async () => db);
  });

  test('upgrades V10 -> V11 non-destructively, rolls back failed V11 atomically, and enforces Stage 5 SQLite triggers & unique index', async () => {
    const version = await runMigrations(db);
    expect(version).toBe(11);

    // 1. Non-destructive V10 -> V11 upgrade preserves pots, ops, transactions & transfers
    const v10Db = createBunSqliteAdapter();
    await v10Db.execAsync('PRAGMA foreign_keys = ON;');
    for (const m of MIGRATIONS.filter((item) => item.version <= 10)) {
      await m.up(v10Db);
      await v10Db.execAsync(`PRAGMA user_version = ${m.version};`);
    }
    const v10Repos = createRepositories(async () => v10Db);
    const v10Bank = await v10Repos.accounts.create({
      name: 'V10 Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 80000,
    });
    const v10Pot = await v10Repos.savingsPots.createPot({
      name: 'V10 Emergency',
      currencyCode: 'INR',
      linkedAccountId: v10Bank.id,
    });
    await v10Repos.savingsPots.allocate({
      potId: v10Pot.id,
      sourceAccountId: v10Bank.id,
      amountMinor: 25000,
      currencyCode: 'INR',
      operationDate: '2026-11-20',
    });
    const v10Tx = await v10Repos.transactions.create({
      type: 'expense',
      title: 'V10 Expense',
      amountMinor: 1200,
      currencyCode: 'INR',
      accountId: v10Bank.id,
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-21',
    });

    const upgraded = await runMigrations(v10Db);
    expect(upgraded).toBe(11);
    const v11Repos = createRepositories(async () => v10Db);
    expect((await v11Repos.savingsPots.getPotById(v10Pot.id))?.name).toBe('V10 Emergency');
    expect((await v11Repos.savingsPots.getAllOperations()).length).toBe(1);
    const upgradedTx = await v11Repos.transactions.getById(v10Tx.id);
    expect(upgradedTx?.title).toBe('V10 Expense');
    expect(upgradedTx?.savingsPotId).toBeNull();

    // 2. Atomic rollback on V11 migration failure leaves user_version = 10
    const brokenV10 = createBunSqliteAdapter();
    await brokenV10.execAsync('PRAGMA foreign_keys = ON;');
    for (const m of MIGRATIONS.filter((item) => item.version <= 10)) {
      await m.up(brokenV10);
      await brokenV10.execAsync(`PRAGMA user_version = ${m.version};`);
    }
    await brokenV10.execAsync('CREATE TABLE savings_pot_operations_new (id TEXT PRIMARY KEY)');
    await expectRejects(runMigrations(brokenV10));
    const verRow = await brokenV10.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
    expect(verRow?.user_version).toBe(10);

    // 3. Raw SQLite trigger & constraint enforcement
    const bank = await repos.accounts.create({
      name: 'Trigger Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 50000,
    });
    const otherBank = await repos.accounts.create({
      name: 'Other Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 50000,
    });
    const card = await repos.accounts.create({
      name: 'Trigger Card',
      type: 'credit_card',
      currencyCode: 'INR',
    });
    const pot = await repos.savingsPots.createPot({
      name: 'Gadget Pot',
      currencyCode: 'INR',
      linkedAccountId: bank.id,
    });
    await repos.savingsPots.allocate({
      potId: pot.id,
      sourceAccountId: bank.id,
      amountMinor: 20000,
      currencyCode: 'INR',
      operationDate: '2026-11-25',
    });
    const expTx = await repos.transactions.create({
      type: 'expense',
      title: 'Monitor',
      amountMinor: 5000,
      currencyCode: 'INR',
      accountId: bank.id,
      savingsPotId: pot.id,
      categoryId: 'cat-exp-shopping',
      categoryNameSnapshot: 'Shopping',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-26',
    });
    const incTx = await repos.transactions.create({
      type: 'income',
      title: 'Salary',
      amountMinor: 5000,
      currencyCode: 'INR',
      accountId: bank.id,
      categoryId: 'cat-inc-salary',
      categoryNameSnapshot: 'Salary',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-26',
    });

    const now = '2026-11-29T00:00:00.000Z';
    // Non-expense_spend row carrying transaction_id rejected by CHECK constraint
    await expectRejects(
      db.runAsync(
        `INSERT INTO savings_pot_operations (id, operation_type, source_pot_id, destination_pot_id, source_account_id, transaction_id, amount_minor, currency_code, operation_date, created_at, updated_at)
         VALUES ('bad-alloc-tx', 'allocation', NULL, ?, ?, ?, 1000, 'INR', '2026-11-29', ?, ?)`,
        pot.id,
        bank.id,
        expTx.id,
        now,
        now,
      ),
    );
    // expense_spend targeting income transaction rejected by trigger
    await expectRejects(
      db.runAsync(
        `INSERT INTO savings_pot_operations (id, operation_type, source_pot_id, destination_pot_id, source_account_id, transaction_id, amount_minor, currency_code, operation_date, created_at, updated_at)
         VALUES ('bad-inc-spend', 'expense_spend', ?, NULL, ?, ?, 5000, 'INR', '2026-11-29', ?, ?)`,
        pot.id,
        bank.id,
        incTx.id,
        now,
        now,
      ),
      /expense transaction/i,
    );
    // Second active expense_spend pointing to same expTx rejected by partial unique index
    await expectRejects(
      db.runAsync(
        `INSERT INTO savings_pot_operations (id, operation_type, source_pot_id, destination_pot_id, source_account_id, transaction_id, amount_minor, currency_code, operation_date, created_at, updated_at)
         VALUES ('dup-active-spend', 'expense_spend', ?, NULL, ?, ?, 5000, 'INR', '2026-11-29', ?, ?)`,
        pot.id,
        bank.id,
        expTx.id,
        now,
        now,
      ),
    );
    // Mismatched amount or account rejected by trigger
    const unlinkedExp = await repos.transactions.create({
      type: 'expense',
      title: 'Unlinked',
      amountMinor: 3000,
      currencyCode: 'INR',
      accountId: bank.id,
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-26',
    });
    await expectRejects(
      db.runAsync(
        `INSERT INTO savings_pot_operations (id, operation_type, source_pot_id, destination_pot_id, source_account_id, transaction_id, amount_minor, currency_code, operation_date, created_at, updated_at)
         VALUES ('bad-amt', 'expense_spend', ?, NULL, ?, ?, 2999, 'INR', '2026-11-29', ?, ?)`,
        pot.id,
        bank.id,
        unlinkedExp.id,
        now,
        now,
      ),
      /matching active expense transaction/i,
    );
    await expectRejects(
      db.runAsync(
        `INSERT INTO savings_pot_operations (id, operation_type, source_pot_id, destination_pot_id, source_account_id, transaction_id, amount_minor, currency_code, operation_date, created_at, updated_at)
         VALUES ('bad-acc', 'expense_spend', ?, NULL, ?, ?, 3000, 'INR', '2026-11-29', ?, ?)`,
        pot.id,
        otherBank.id,
        unlinkedExp.id,
        now,
        now,
      ),
      /matching active expense transaction/i,
    );

    // trg_tx_guard_active_pot_spend blocks direct raw SQL soft-delete / income conversion / card move while spend op is active
    await expectRejects(
      db.runAsync(`UPDATE transactions SET deleted_at = ? WHERE id = ?`, now, expTx.id),
      /active pot spend/i,
    );
    await expectRejects(
      db.runAsync(`UPDATE transactions SET type = 'income' WHERE id = ?`, expTx.id),
      /remain expenses/i,
    );
    await expectRejects(
      db.runAsync(`UPDATE transactions SET currency_code = 'USD' WHERE id = ?`, expTx.id),
      /currency/i,
    );
    await expectRejects(
      db.runAsync(`UPDATE transactions SET account_id = ? WHERE id = ?`, card.id, expTx.id),
      /credit card/i,
    );
  });

  test('enforces exact accounting math (no double-counting) across account, pot, expenses, net worth, budgets, and reports', async () => {
    const bank = await repos.accounts.create({
      name: 'Bank Account',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 50000, // 500.00 -> Scenario: Bank 50,000
    });
    const laptopPot = await repos.savingsPots.createPot({
      name: 'Laptop',
      currencyCode: 'INR',
      targetAmountMinor: 30000,
      linkedAccountId: bank.id,
    });
    await repos.savingsPots.allocate({
      potId: laptopPot.id,
      sourceAccountId: bank.id,
      amountMinor: 20000, // Reserve 20,000 on Bank -> 30,000 unreserved
      currencyCode: 'INR',
      operationDate: '2026-11-10',
    });

    const shoppingBudget = await repos.budgets.upsert({
      amountMinor: 15000,
      currencyCode: 'INR',
      period: 'monthly',
      month: 11,
      year: 2026,
      categoryId: 'cat-exp-shopping',
    });

    const accounts = await repos.accounts.getAll();
    const cats = await repos.categories.getAll();

    // Verify pre-spend baseline: Bank 50,000 actual, 20,000 reserved, 30,000 unreserved
    const opsBefore = await repos.savingsPots.getAllOperations();
    expect(calculateAccountBalanceSummary(bank, [], []).assetBalanceMinor).toBe(50000);
    expect(calculateAccountReservedInPotsMinor(bank.id, opsBefore)).toBe(20000);
    expect(calculateAccountUnreservedBalanceMinor(bank, [], [], opsBefore)).toBe(30000);

    // Spend 5,000 from Laptop pot on Bank
    const spendTx = await repos.transactions.create({
      type: 'expense',
      title: 'SSD Upgrade',
      amountMinor: 5000,
      currencyCode: 'INR',
      accountId: bank.id,
      savingsPotId: laptopPot.id,
      categoryId: 'cat-exp-shopping',
      categoryNameSnapshot: 'Shopping',
      paymentMethodId: 'pm-bank',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-15',
    });
    expect(spendTx.savingsPotId).toBe(laptopPot.id);

    const txs = await repos.transactions.getAll();
    const ops = await repos.savingsPots.getAllOperations();

    // Exactly 1 transaction row + 1 linked 'expense_spend' op row
    expect(txs.length).toBe(1);
    expect(ops.length).toBe(2);
    const spendOp = getExpenseSpendOperationForTransaction(spendTx.id, ops);
    expect(spendOp?.operationType).toBe('expense_spend');
    expect(spendOp?.sourcePotId).toBe(laptopPot.id);
    expect(spendOp?.sourceAccountId).toBe(bank.id);
    expect(spendOp?.amountMinor).toBe(5000);

    // Exact Stage 5 invariants:
    // - Bank actual: 45,000
    // - Laptop pot reserved: 15,000
    // - Bank unreserved: 30,000 (unchanged!)
    // - Net Worth: 45,000 (drops once by 5,000)
    // - Expenses: 5,000 (counted once)
    const bankReservation = calculateAccountReservationSummary(bank, txs, [], ops, [laptopPot]);
    expect(bankReservation.actualBalanceMinor).toBe(45000);
    expect(bankReservation.reservedInPotsMinor).toBe(15000);
    expect(bankReservation.unreservedAvailableMinor).toBe(30000);

    const potSummary = calculatePotBalanceSummary(laptopPot, ops, accounts);
    expect(potSummary.currentBalanceMinor).toBe(15000);
    expect(calculatePotBalanceOnAccountMinor(laptopPot.id, bank.id, ops)).toBe(15000);
    expect(calculatePotExpenseSpendTotalMinor(laptopPot.id, ops)).toBe(5000);

    const currencyAccounts = summarizeCurrencyAccounts(accounts, txs, 'INR', []);
    expect(currencyAccounts.totalAssetsMinor).toBe(45000);
    expect(currencyAccounts.netPositionMinor).toBe(45000);

    const currencyPots = summarizeCurrencyPots({
      pots: [laptopPot],
      potOperations: ops,
      accounts,
      transactions: txs,
      currencyCode: 'INR',
    });
    expect(currencyPots.totalReservedMinor).toBe(15000);
    expect(currencyPots.totalUnreservedAssetsMinor).toBe(30000);

    const period = calculatePeriodSummary({
      transactions: txs,
      categories: cats,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    expect(period.totalExpensesMinor).toBe(5000);
    expect(period.totalIncomeMinor).toBe(0);

    const analytics = buildReportAnalytics({
      transactions: txs,
      categories: cats,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      granularity: 'daily',
    });
    expect(analytics.totalExpensesMinor).toBe(5000);

    const shoppingCat = cats.find((c) => c.id === 'cat-exp-shopping') ?? null;
    const budgetProgress = calculateBudgetProgress({
      budget: shoppingBudget,
      transactions: txs,
      category: shoppingCat,
      referenceDate: '2026-11-15',
    });
    expect(budgetProgress.spentMinor).toBe(5000);
    expect(budgetProgress.remainingMinor).toBe(10000);
  });

  test('rejects disallowed pot spends (income, credit card, cross-account, overdraft, archived pot, currency mismatch)', async () => {
    const bank = await repos.accounts.create({
      name: 'Main Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 100000,
    });
    const wallet = await repos.accounts.create({
      name: 'Wallet',
      type: 'wallet',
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
      creditLimitMinor: 100000,
    });

    const activePot = await repos.savingsPots.createPot({
      name: 'Laptop',
      currencyCode: 'INR',
      linkedAccountId: bank.id,
    });
    const archivedPot = await repos.savingsPots.createPot({
      name: 'Old Goal',
      currencyCode: 'INR',
      linkedAccountId: bank.id,
    });
    const usdPot = await repos.savingsPots.createPot({
      name: 'US Goal',
      currencyCode: 'USD',
      linkedAccountId: usdBank.id,
    });

    await repos.savingsPots.allocate({
      potId: activePot.id,
      sourceAccountId: bank.id,
      amountMinor: 10000,
      currencyCode: 'INR',
      operationDate: '2026-11-20',
    });
    await repos.savingsPots.allocate({
      potId: archivedPot.id,
      sourceAccountId: bank.id,
      amountMinor: 10000,
      currencyCode: 'INR',
      operationDate: '2026-11-20',
    });
    await repos.savingsPots.archivePot(archivedPot.id);

    const allPots = await repos.savingsPots.getAllPots({ includeArchived: true });
    const allOps = await repos.savingsPots.getAllOperations();
    const eligibleForBank = getEligiblePotsForExpense({
      pots: allPots,
      potOperations: allOps,
      account: bank,
      currencyCode: 'INR',
      type: 'expense',
    });
    expect(eligibleForBank.map((p) => p.pot.id)).toEqual([activePot.id]);
    expect(
      getEligiblePotsForExpense({
        pots: allPots,
        potOperations: allOps,
        account: card,
        currencyCode: 'INR',
        type: 'expense',
      }),
    ).toEqual([]);
    expect(
      getEligiblePotsForExpense({
        pots: allPots,
        potOperations: allOps,
        account: wallet,
        currencyCode: 'INR',
        type: 'expense',
      }),
    ).toEqual([]);

    // 1. Income transaction cannot draw from pot
    await expectRejects(
      repos.transactions.create({
        type: 'income',
        title: 'Income',
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: bank.id,
        savingsPotId: activePot.id,
        categoryId: 'cat-inc-salary',
        categoryNameSnapshot: 'Salary',
        paymentMethod: 'Bank Transfer',
        transactionDate: '2026-11-25',
      }),
      /expense/i,
    );

    // 2. Credit card account cannot draw from pot
    await expectRejects(
      repos.transactions.create({
        type: 'expense',
        title: 'Card Spend',
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: card.id,
        savingsPotId: activePot.id,
        categoryId: 'cat-exp-shopping',
        categoryNameSnapshot: 'Shopping',
        paymentMethod: 'Card',
        transactionDate: '2026-11-25',
      }),
      /credit card/i,
    );

    // 3. Cross-account (wallet has 0 reserved for activePot even though bank has 10,000) rejected
    await expectRejects(
      repos.transactions.create({
        type: 'expense',
        title: 'Cross Account',
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: wallet.id,
        savingsPotId: activePot.id,
        categoryId: 'cat-exp-shopping',
        categoryNameSnapshot: 'Shopping',
        paymentMethod: 'UPI',
        transactionDate: '2026-11-25',
      }),
      /reserved balance/i,
    );

    // 4. Overdraft > pot balance on backing account rejected
    await expectRejects(
      repos.transactions.create({
        type: 'expense',
        title: 'Too Expensive',
        amountMinor: 10001,
        currencyCode: 'INR',
        accountId: bank.id,
        savingsPotId: activePot.id,
        categoryId: 'cat-exp-shopping',
        categoryNameSnapshot: 'Shopping',
        paymentMethod: 'Bank Transfer',
        transactionDate: '2026-11-25',
      }),
      /reserved balance/i,
    );

    // 5. Archived pot rejected for new expense spend
    await expectRejects(
      repos.transactions.create({
        type: 'expense',
        title: 'Archived Goal Spend',
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: bank.id,
        savingsPotId: archivedPot.id,
        categoryId: 'cat-exp-shopping',
        categoryNameSnapshot: 'Shopping',
        paymentMethod: 'Bank Transfer',
        transactionDate: '2026-11-25',
      }),
      /archived/i,
    );

    // 6. Currency mismatch rejected
    await expectRejects(
      repos.transactions.create({
        type: 'expense',
        title: 'USD Pot in INR Bank',
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: bank.id,
        savingsPotId: usdPot.id,
        categoryId: 'cat-exp-shopping',
        categoryNameSnapshot: 'Shopping',
        paymentMethod: 'Bank Transfer',
        transactionDate: '2026-11-25',
      }),
      /currency/i,
    );
  });

  test('reconciles all edit transitions cleanly (ordinary<->pot, potA<->potB, amount delta, archived pot rules, account/card switch, income switch) and rolls back failures', async () => {
    const bankA = await repos.accounts.create({
      name: 'Bank A',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 100000,
    });
    const bankB = await repos.accounts.create({
      name: 'Bank B',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 100000,
    });
    const card = await repos.accounts.create({
      name: 'Regalia Card',
      type: 'credit_card',
      currencyCode: 'INR',
      creditLimitMinor: 100000,
    });

    const potA = await repos.savingsPots.createPot({
      name: 'Pot A',
      currencyCode: 'INR',
      linkedAccountId: bankA.id,
    });
    const potB = await repos.savingsPots.createPot({
      name: 'Pot B',
      currencyCode: 'INR',
      linkedAccountId: bankA.id,
    });
    await repos.savingsPots.allocate({
      potId: potA.id,
      sourceAccountId: bankA.id,
      amountMinor: 20000,
      currencyCode: 'INR',
      operationDate: '2026-11-10',
    });
    await repos.savingsPots.allocate({
      potId: potA.id,
      sourceAccountId: bankB.id,
      amountMinor: 15000,
      currencyCode: 'INR',
      operationDate: '2026-11-10',
    });
    await repos.savingsPots.allocate({
      potId: potB.id,
      sourceAccountId: bankA.id,
      amountMinor: 12000,
      currencyCode: 'INR',
      operationDate: '2026-11-10',
    });

    // 1. Ordinary -> Pot A (12,000 on Bank A)
    let tx = await repos.transactions.create({
      type: 'expense',
      title: 'Monitor',
      amountMinor: 12000,
      currencyCode: 'INR',
      accountId: bankA.id,
      categoryId: 'cat-exp-shopping',
      categoryNameSnapshot: 'Shopping',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-15',
    });
    expect(tx.savingsPotId).toBeNull();

    tx = await repos.transactions.update(tx.id, { savingsPotId: potA.id });
    expect(tx.savingsPotId).toBe(potA.id);
    expect(
      calculatePotBalanceOnAccountMinor(
        potA.id,
        bankA.id,
        await repos.savingsPots.getAllOperations(),
      ),
    ).toBe(8000);

    // 2. Increase amount 12,000 -> 18,000 uses pre-edit Bank A pot balance (20,000 >= 18,000) -> succeeds!
    tx = await repos.transactions.update(tx.id, { amountMinor: 18000 });
    expect(tx.amountMinor).toBe(18000);
    expect(
      calculatePotBalanceOnAccountMinor(
        potA.id,
        bankA.id,
        await repos.savingsPots.getAllOperations(),
      ),
    ).toBe(2000);

    // 3. Archive Pot A while tx is funded by Pot A:
    // Decreasing amount 18,000 -> 10,000 allowed on historical archived pot; increasing 10,000 -> 15,000 rejected!
    await repos.savingsPots.archivePot(potA.id);
    tx = await repos.transactions.update(tx.id, { amountMinor: 10000 });
    expect(tx.amountMinor).toBe(10000);
    await expectRejects(repos.transactions.update(tx.id, { amountMinor: 15000 }), /archived/i);
    // Atomic rollback preserved 10,000 amount and active op
    expect((await repos.transactions.getById(tx.id))?.amountMinor).toBe(10000);
    expect(
      calculatePotBalanceOnAccountMinor(
        potA.id,
        bankA.id,
        await repos.savingsPots.getAllOperations(),
      ),
    ).toBe(10000);

    // 4. Pot A -> Pot B (10,000 moves spend to Pot B, restoring Pot A on Bank A to 20,000)
    tx = await repos.transactions.update(tx.id, { savingsPotId: potB.id });
    expect(tx.savingsPotId).toBe(potB.id);
    let ops = await repos.savingsPots.getAllOperations();
    expect(calculatePotBalanceOnAccountMinor(potA.id, bankA.id, ops)).toBe(20000);
    expect(calculatePotBalanceOnAccountMinor(potB.id, bankA.id, ops)).toBe(2000);

    // 5. Moving to Bank B while still referencing Pot B fails atomically (Pot B has 0 reserved on Bank B)
    await expectRejects(
      repos.transactions.update(tx.id, { accountId: bankB.id }),
      /reserved balance/i,
    );
    expect((await repos.transactions.getById(tx.id))?.accountId).toBe(bankA.id);

    // Moving to Bank B WITH Pot A (unarchived, reserved 15,000 on Bank B) succeeds!
    await repos.savingsPots.restorePot(potA.id);
    tx = await repos.transactions.update(tx.id, {
      accountId: bankB.id,
      savingsPotId: potA.id,
    });
    ops = await repos.savingsPots.getAllOperations();
    expect(calculatePotBalanceOnAccountMinor(potB.id, bankA.id, ops)).toBe(12000);
    expect(calculatePotBalanceOnAccountMinor(potA.id, bankB.id, ops)).toBe(5000);

    // 6. Pot-funded -> Ordinary (savingsPotId: null) releases Pot A Bank B back to 15,000
    tx = await repos.transactions.update(tx.id, { savingsPotId: null });
    expect(tx.savingsPotId).toBeNull();
    ops = await repos.savingsPots.getAllOperations();
    expect(calculatePotBalanceOnAccountMinor(potA.id, bankB.id, ops)).toBe(15000);

    // 7. Re-attach to Pot A then move accountId to Credit Card -> auto-clears pot spend & releases reservation!
    tx = await repos.transactions.update(tx.id, { savingsPotId: potA.id });
    tx = await repos.transactions.update(tx.id, { accountId: card.id });
    expect(tx.accountId).toBe(card.id);
    expect(tx.savingsPotId).toBeNull();
    expect(
      calculatePotBalanceOnAccountMinor(
        potA.id,
        bankB.id,
        await repos.savingsPots.getAllOperations(),
      ),
    ).toBe(15000);

    // 8. Re-attach to Bank B + Pot A then convert type -> 'income' -> auto-clears pot spend & releases reservation!
    tx = await repos.transactions.update(tx.id, {
      accountId: bankB.id,
      savingsPotId: potA.id,
    });
    tx = await repos.transactions.update(tx.id, {
      type: 'income',
      categoryId: 'cat-inc-other',
      categoryNameSnapshot: 'Other Income',
    });
    expect(tx.type).toBe('income');
    expect(tx.savingsPotId).toBeNull();
    expect(
      calculatePotBalanceOnAccountMinor(
        potA.id,
        bankB.id,
        await repos.savingsPots.getAllOperations(),
      ),
    ).toBe(15000);
  });

  test('supports idempotent soft-delete, multi-currency minor units, pot delete guard on spend history, and concurrency safety', async () => {
    // 1. Multi-currency (JPY 0dp, BHD 3dp) + idempotent soft-delete
    const jpyBank = await repos.accounts.create({
      name: 'MUFG',
      type: 'bank',
      currencyCode: 'JPY',
      openingBalanceMinor: 50000,
    });
    const bhdWallet = await repos.accounts.create({
      name: 'BHD Wallet',
      type: 'wallet',
      currencyCode: 'BHD',
      openingBalanceMinor: 100000, // 100.000 BHD
    });
    const jpyPot = await repos.savingsPots.createPot({
      name: 'Kyoto',
      currencyCode: 'JPY',
      linkedAccountId: jpyBank.id,
    });
    const bhdPot = await repos.savingsPots.createPot({
      name: 'Watch',
      currencyCode: 'BHD',
      linkedAccountId: bhdWallet.id,
    });

    await repos.savingsPots.allocate({
      potId: jpyPot.id,
      sourceAccountId: jpyBank.id,
      amountMinor: parseMajorToMinor('20000', 'JPY')!,
      currencyCode: 'JPY',
      operationDate: '2026-11-20',
    });
    await repos.savingsPots.allocate({
      potId: bhdPot.id,
      sourceAccountId: bhdWallet.id,
      amountMinor: parseMajorToMinor('50.500', 'BHD')!,
      currencyCode: 'BHD',
      operationDate: '2026-11-20',
    });

    await repos.sync.updateSyncState({
      linkedUserId: 'user-stage5-concurrency',
      linkedUserEmail: 'c@example.com',
    });

    const bhdTx = await repos.transactions.create({
      type: 'expense',
      title: 'Strap',
      amountMinor: parseMajorToMinor('10.250', 'BHD')!,
      currencyCode: 'BHD',
      accountId: bhdWallet.id,
      savingsPotId: bhdPot.id,
      categoryId: 'cat-exp-shopping',
      categoryNameSnapshot: 'Shopping',
      paymentMethod: 'UPI',
      transactionDate: '2026-11-22',
    });
    expect(
      calculatePotBalanceOnAccountMinor(
        bhdPot.id,
        bhdWallet.id,
        await repos.savingsPots.getAllOperations(),
      ),
    ).toBe(40250);

    // Idempotent soft-delete: calling delete(bhdTx.id) twice cleanly tombstones both tx and op once
    await repos.transactions.delete(bhdTx.id);
    await repos.transactions.delete(bhdTx.id);
    expect(await repos.transactions.getById(bhdTx.id)).toBeNull();
    expect(
      calculatePotBalanceOnAccountMinor(
        bhdPot.id,
        bhdWallet.id,
        await repos.savingsPots.getAllOperations(),
      ),
    ).toBe(50500);

    const outbox = await repos.sync.getPendingOutbox('user-stage5-concurrency', 50);
    expect(
      outbox.some(
        (o) => o.entity_type === 'transaction' && o.entity_id === bhdTx.id && o.operation === 'delete',
      ),
    ).toBe(true);
    expect(
      outbox.some(
        (o) => o.entity_type === 'savings_pot_operation' && o.operation === 'delete',
      ),
    ).toBe(true);

    // Even with soft-deleted expense_spend history, pot deletion remains blocked
    await expectRejects(repos.savingsPots.deletePot(bhdPot.id), /history/i);

    // 2. Concurrent pot spends serialized via SQLite write lock:
    // JPY pot has 20,000 reserved; two parallel spends of 12,000 -> exactly one succeeds, one rejects!
    const results = await Promise.allSettled([
      repos.transactions.create({
        type: 'expense',
        title: 'Hotel 1',
        amountMinor: 12000,
        currencyCode: 'JPY',
        accountId: jpyBank.id,
        savingsPotId: jpyPot.id,
        categoryId: 'cat-exp-travel',
        categoryNameSnapshot: 'Travel',
        paymentMethod: 'Bank Transfer',
        transactionDate: '2026-11-24',
      }),
      repos.transactions.create({
        type: 'expense',
        title: 'Hotel 2',
        amountMinor: 12000,
        currencyCode: 'JPY',
        accountId: jpyBank.id,
        savingsPotId: jpyPot.id,
        categoryId: 'cat-exp-travel',
        categoryNameSnapshot: 'Travel',
        paymentMethod: 'Bank Transfer',
        transactionDate: '2026-11-24',
      }),
    ]);

    const fulfilledCount = results.filter((r) => r.status === 'fulfilled').length;
    const rejectedCount = results.filter((r) => r.status === 'rejected').length;
    expect(fulfilledCount).toBe(1);
    expect(rejectedCount).toBe(1);
    expect(
      calculatePotBalanceOnAccountMinor(
        jpyPot.id,
        jpyBank.id,
        await repos.savingsPots.getAllOperations(),
      ),
    ).toBe(8000);
  });

  test('supports Backup v9 roundtrip with expense_spend, legacy v8 compat, validation errors, and Stage 5 UI/SQL wiring', async () => {
    const bank = await repos.accounts.create({
      name: 'Backup Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 50000,
    });
    const pot = await repos.savingsPots.createPot({
      name: 'Emergency',
      currencyCode: 'INR',
      linkedAccountId: bank.id,
    });
    await repos.savingsPots.allocate({
      potId: pot.id,
      sourceAccountId: bank.id,
      amountMinor: 20000,
      currencyCode: 'INR',
      operationDate: '2026-11-20',
    });
    const tx = await repos.transactions.create({
      type: 'expense',
      title: 'Medicine',
      amountMinor: 3500,
      currencyCode: 'INR',
      accountId: bank.id,
      savingsPotId: pot.id,
      categoryId: 'cat-exp-health',
      categoryNameSnapshot: 'Health',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-22',
    });

    const exported = await repos.backup.exportAll('5.0.0');
    expect(exported.schemaVersion).toBe(9);
    expect(exported.transactions[0]?.savingsPotId).toBe(pot.id);
    expect(
      exported.savingsPotOperations?.some(
        (op) => op.operationType === 'expense_spend' && op.transactionId === tx.id,
      ),
    ).toBe(true);
    expect(validateBackupPayload(exported).valid).toBe(true);

    // Invalid expense_spend shapes fail backup validation cleanly
    const ops = exported.savingsPotOperations ?? [];
    const spendOp = ops.find((op) => op.operationType === 'expense_spend')!;
    const missingTxSpend: BackupPayload = {
      ...exported,
      savingsPotOperations: [
        ...ops.filter((op) => op.id !== spendOp.id),
        { ...spendOp, transactionId: 'non-existent-tx' },
      ],
    };
    expect(validateBackupPayload(missingTxSpend).valid).toBe(false);

    const dupActiveTxSpend: BackupPayload = {
      ...exported,
      savingsPotOperations: [
        ...ops,
        { ...spendOp, id: 'dup-op-id' },
      ],
    };
    expect(validateBackupPayload(dupActiveTxSpend).valid).toBe(false);

    const wrongAmountSpend: BackupPayload = {
      ...exported,
      savingsPotOperations: [
        ...ops.filter((op) => op.id !== spendOp.id),
        { ...spendOp, amountMinor: 9999 },
      ],
    };
    expect(validateBackupPayload(wrongAmountSpend).valid).toBe(false);

    // Replace restore recovers pot, transactions.savingsPotId, and expense_spend op identically
    await repos.backup.clearAllData();
    const replaceRes = await repos.backup.restoreFromBackup(exported, 'replace');
    expect(replaceRes.transactionsInserted).toBe(1);
    expect(replaceRes.savingsPotOperationsInserted).toBe(2);

    const restoredTx = await repos.transactions.getById(tx.id);
    expect(restoredTx?.savingsPotId).toBe(pot.id);
    expect(
      calculatePotBalanceOnAccountMinor(
        pot.id,
        bank.id,
        await repos.savingsPots.getAllOperations(),
      ),
    ).toBe(16500);

    // Merge deduplicates cleanly without double-counting
    const mergeRes = await repos.backup.restoreFromBackup(exported, 'merge');
    expect(mergeRes.transactionsInserted).toBe(0);
    expect(mergeRes.savingsPotOperationsInserted).toBe(0);
    expect(mergeRes.savingsPotOperationsSkipped).toBe(2);

    // Legacy v8 backup (no expense_spend operations) still validates & restores cleanly
    const legacyV8: BackupPayload = {
      ...exported,
      schemaVersion: 8,
      transactions: [{ ...tx, savingsPotId: null }],
      savingsPotOperations: ops.filter((op) => op.operationType !== 'expense_spend'),
    };
    expect(validateBackupPayload(legacyV8).valid).toBe(true);
    await repos.backup.restoreFromBackup(legacyV8, 'replace');
    expect((await repos.transactions.getById(tx.id))?.savingsPotId).toBeNull();

    // Static Stage 5 Supabase SQL & UI wiring checks
    const repoRoot = path.resolve(process.cwd());
    const sql010 = fs.readFileSync(
      path.join(repoRoot, 'supabase', 'migrations', '010_v2_stage5_pot_spending.sql'),
      'utf8',
    );
    const verifySql = fs.readFileSync(
      path.join(repoRoot, 'supabase', 'verification', 'rls_and_security_checks.sql'),
      'utf8',
    );
    expect(sql010).toContain("IN ('allocation', 'release', 'pot_transfer', 'expense_spend')");
    expect(sql010).toContain('fk_pot_ops_tx_same_user');
    expect(sql010).toContain('idx_savings_pot_ops_user_unique_active_tx');
    expect(sql010).toContain('trg_transactions_pot_spend_guard');
    expect(verifySql).toContain('fk_pot_ops_tx_same_user');
    expect(verifySql).toContain('trg_transactions_pot_spend_guard');

    const potPicker = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'forms', 'PotPickerModal.tsx'),
      'utf8',
    );
    expect(potPicker).toContain('None (Unreserved Balance)');

    const txForm = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'forms', 'TransactionForm.tsx'),
      'utf8',
    );
    expect(txForm).toContain('Pay from Savings Pot (Optional)');
    expect(txForm).toContain('PotPickerModal');
    expect(txForm).toContain('getEligiblePotsForExpense');

    const txDetail = fs.readFileSync(
      path.join(repoRoot, 'src', 'app', 'transactions', '[id].tsx'),
      'utf8',
    );
    expect(txDetail).toContain('Paid from Pot');
    expect(txDetail).toContain('/pots/');

    const txRow = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'transactions', 'TransactionRowItem.tsx'),
      'utf8',
    );
    expect(txRow).toContain('potName');
    expect(txRow).toContain('Pot:');

    const potDetail = fs.readFileSync(
      path.join(repoRoot, 'src', 'app', 'pots', '[id].tsx'),
      'utf8',
    );
    expect(potDetail).toContain("op.operationType === 'expense_spend'");
    expect(potDetail).toContain('/transactions/');

    const currencyScreen = fs.readFileSync(
      path.join(repoRoot, 'src', 'app', 'currency', 'index.tsx'),
      'utf8',
    );
    expect(currencyScreen).toContain('savingsPotId');
  });
});
