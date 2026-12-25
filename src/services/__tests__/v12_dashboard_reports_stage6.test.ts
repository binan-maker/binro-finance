import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import { runMigrations } from '@/database/migrations';
import { createRepositories } from '@/database/repositories/factory';
import {
  buildAccountActivityReport,
  buildActiveBudgetsReport,
  buildDashboardFinancialOverview,
  buildRecentActivityFeed,
  buildReportAnalytics,
  buildSavingsReport,
  calculateBudgetProgress,
  calculatePeriodComparison,
  calculatePeriodSummary,
  calculateReportPeriodComparison,
  getDashboardPeriodRanges,
  getDistinctTransactionCurrencies,
  summarizeCurrencyAccounts,
  summarizeCurrencyPots,
} from '@/services/calculations/financialCalculations';
import { formatMoney } from '@/utils/money';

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

describe('BinRo Stage 6 Dashboard & Reports Integration', () => {
  let db: SqlDatabaseAdapter;
  let repos: Repositories;

  beforeEach(async () => {
    db = createBunSqliteAdapter();
    await runMigrations(db);
    repos = createRepositories(async () => db);
  });

  test('computes complete financial overview: net worth, assets, card debt, pot reservations, unreserved available, excluded accounts, and over-reservation warning', async () => {
    const bank = await repos.accounts.create({
      name: 'Main Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 100000, // 1,000.00
      isDefault: true,
    });
    const cash = await repos.accounts.create({
      name: 'Wallet Cash',
      type: 'cash',
      currencyCode: 'INR',
      openingBalanceMinor: 25000, // 250.00
    });
    const card = await repos.accounts.create({
      name: 'Visa Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 15000, // 150.00 debt
      creditLimitMinor: 100000,
    });
    const excluded = await repos.accounts.create({
      name: 'Business Escrow',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 50000,
      includeInNetWorth: false,
    });

    const categories = await repos.categories.getAll();
    const expenseCat = categories.find((c) => c.type === 'expense')!;
    const incomeCat = categories.find((c) => c.type === 'income')!;

    await repos.transactions.create({
      type: 'income',
      title: 'Freelance Fee',
      amountMinor: 30000,
      currencyCode: 'INR',
      transactionDate: '2026-11-10',
      categoryId: incomeCat.id,
      categoryNameSnapshot: incomeCat.name,
      paymentMethod: 'Bank',
      accountId: bank.id,
    });

    await repos.transactions.create({
      type: 'expense',
      title: 'Card Dinner',
      amountMinor: 5000,
      currencyCode: 'INR',
      transactionDate: '2026-11-11',
      categoryId: expenseCat.id,
      categoryNameSnapshot: expenseCat.name,
      paymentMethod: 'Card',
      accountId: card.id,
    });

    // Reserve 600.00 on Main Bank + 200.00 on Cash = 800.00 total reserved
    const emergencyPot = await repos.savingsPots.createPot({
      name: 'Emergency Fund',
      currencyCode: 'INR',
      targetAmountMinor: 100000,
      linkedAccountId: bank.id,
    });
    await repos.savingsPots.allocate({
      potId: emergencyPot.id,
      sourceAccountId: bank.id,
      amountMinor: 60000,
      currencyCode: 'INR',
      operationDate: '2026-11-12',
    });
    await repos.savingsPots.allocate({
      potId: emergencyPot.id,
      sourceAccountId: cash.id,
      amountMinor: 20000,
      currencyCode: 'INR',
      operationDate: '2026-11-12',
    });

    const accounts = await repos.accounts.getAll({ includeArchived: true });
    const transactions = await repos.transactions.getAll();
    const transfers = await repos.transfers.getAll();
    const pots = await repos.savingsPots.getAllPots({ includeArchived: true });
    const potOperations = await repos.savingsPots.getAllOperations();

    const overview = buildDashboardFinancialOverview({
      accounts,
      transactions,
      transfers,
      pots,
      potOperations,
      currencyCode: 'INR',
    });

    // Assets = 1,300.00 + 250.00 = 155,000 (excluded 50,000 not included)
    // Debt = 150.00 + 50.00 = 20,000
    // Net Worth = 155,000 - 20,000 = 135,000
    expect(overview.totalAssetsMinor).toBe(155000);
    expect(overview.totalDebtMinor).toBe(20000);
    expect(overview.netWorthMinor).toBe(135000);
    expect(overview.totalReservedMinor).toBe(80000);
    expect(overview.totalUnreservedAssetsMinor).toBe(75000);
    expect(overview.isOverReserved).toBe(false);
    expect(overview.excludedFromNetWorthCount).toBe(1);

    const excludedItem = overview.accounts.find((a) => a.account.id === excluded.id)!;
    expect(excludedItem.assetBalanceMinor).toBe(50000);

    // Spend 100.00 from Cash -> leaves 150.00 in Cash while 200.00 is reserved -> 50.00 over-reserved
    await repos.transactions.create({
      type: 'expense',
      title: 'Cash Purchase',
      amountMinor: 10000,
      currencyCode: 'INR',
      transactionDate: '2026-11-13',
      categoryId: expenseCat.id,
      categoryNameSnapshot: expenseCat.name,
      paymentMethod: 'Cash',
      accountId: cash.id,
    });

    const afterOverSpend = buildDashboardFinancialOverview({
      accounts: await repos.accounts.getAll({ includeArchived: true }),
      transactions: await repos.transactions.getAll(),
      transfers: await repos.transfers.getAll(),
      pots: await repos.savingsPots.getAllPots({ includeArchived: true }),
      potOperations: await repos.savingsPots.getAllOperations(),
      currencyCode: 'INR',
    });

    expect(afterOverSpend.isOverReserved).toBe(true);
    expect(afterOverSpend.overReservedAccountCount).toBe(1);
    expect(afterOverSpend.totalOverReservedMinor).toBe(5000);
    const cashRow = afterOverSpend.accounts.find((a) => a.account.id === cash.id)!;
    expect(cashRow.isOverReserved).toBe(true);
    expect(cashRow.overReservedMinor).toBe(5000);
    expect(cashRow.unreservedAvailableMinor).toBe(-5000);
  });

  test('never double-counts pot-funded expenses and keeps transfers & card repayments out of income/expense/category/budget totals', async () => {
    const bank = await repos.accounts.create({
      name: 'Checking',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 200000,
      isDefault: true,
    });
    const savingsAcc = await repos.accounts.create({
      name: 'Vault',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 50000,
    });
    const card = await repos.accounts.create({
      name: 'Platinum Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 30000,
      creditLimitMinor: 150000,
    });

    const categories = await repos.categories.getAll();
    const foodCat = categories.find((c) => c.type === 'expense')!;
    const travelCat = await repos.categories.create({
      name: 'Vacation',
      type: 'expense',
      icon: 'airplane-outline',
      color: '#0EA5E9',
    });

    const tripPot = await repos.savingsPots.createPot({
      name: 'Goa Trip',
      currencyCode: 'INR',
      targetAmountMinor: 80000,
      linkedAccountId: bank.id,
    });
    await repos.savingsPots.allocate({
      potId: tripPot.id,
      sourceAccountId: bank.id,
      amountMinor: 60000,
      currencyCode: 'INR',
      operationDate: '2026-11-05',
    });

    // Pot-funded expense: 25,000 minor (250.00)
    await repos.transactions.create({
      type: 'expense',
      title: 'Hotel Booking',
      amountMinor: 25000,
      currencyCode: 'INR',
      transactionDate: '2026-11-08',
      categoryId: travelCat.id,
      categoryNameSnapshot: travelCat.name,
      paymentMethod: 'Bank',
      accountId: bank.id,
      savingsPotId: tripPot.id,
    });

    // Regular expense: 10,000 minor
    await repos.transactions.create({
      type: 'expense',
      title: 'Groceries',
      amountMinor: 10000,
      currencyCode: 'INR',
      transactionDate: '2026-11-09',
      categoryId: foodCat.id,
      categoryNameSnapshot: foodCat.name,
      paymentMethod: 'Bank',
      accountId: bank.id,
    });

    // Transfer: 40,000 minor from Checking -> Vault
    await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: bank.id,
      toAccountId: savingsAcc.id,
      amountMinor: 40000,
      currencyCode: 'INR',
      transferDate: '2026-11-10',
      note: 'Move to vault',
    });

    // Credit card repayment: 20,000 minor from Checking -> Platinum Card
    await repos.transfers.create({
      kind: 'credit_card_repayment',
      fromAccountId: bank.id,
      toAccountId: card.id,
      amountMinor: 20000,
      currencyCode: 'INR',
      transferDate: '2026-11-11',
      note: 'Monthly bill',
    });

    // Budget for Vacation category: limit 30,000
    await repos.budgets.upsert({
      categoryId: travelCat.id,
      period: 'monthly',
      year: 2026,
      month: 11,
      amountMinor: 30000,
      currencyCode: 'INR',
    });

    const accounts = await repos.accounts.getAll({ includeArchived: true });
    const transactions = await repos.transactions.getAll();
    const transfers = await repos.transfers.getAll();
    const pots = await repos.savingsPots.getAllPots({ includeArchived: true });
    const potOperations = await repos.savingsPots.getAllOperations();
    const budgets = await repos.budgets.getAll();
    const allCats = await repos.categories.getAll({ includeArchived: true });

    const analytics = buildReportAnalytics({
      transactions,
      categories: allCats,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      granularity: 'daily',
    });

    // Total expenses = 25,000 + 10,000 = 35,000 (transfers/repayments/pot alloc NEVER counted as expenses)
    expect(analytics.totalExpensesMinor).toBe(35000);
    expect(analytics.totalIncomeMinor).toBe(0);
    expect(analytics.expenseTransactionCount).toBe(2);

    const savingsReport = buildSavingsReport({
      pots,
      potOperations,
      accounts,
      transactions,
      transfers,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    expect(savingsReport.potsSummary.totalReservedMinor).toBe(35000); // 60,000 - 25,000
    expect(savingsReport.totalAllocatedInPeriodMinor).toBe(60000);
    expect(savingsReport.totalExpenseSpendInPeriodMinor).toBe(25000);

    const acctReport = buildAccountActivityReport({
      accounts,
      transactions,
      transfers,
      potOperations,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    expect(acctReport.totalPeriodTransfersMinor).toBe(40000);
    expect(acctReport.totalPeriodRepaymentsMinor).toBe(20000);
    const bankItem = acctReport.items.find((i) => i.account.id === bank.id)!;
    // 200,000 - 25,000 - 10,000 - 40,000 - 20,000 = 105,000
    expect(bankItem.currentAssetBalanceMinor).toBe(105000);
    expect(bankItem.reservedInPotsMinor).toBe(35000);
    expect(bankItem.unreservedAvailableMinor).toBe(70000);

    const cardItem = acctReport.items.find((i) => i.account.id === card.id)!;
    expect(cardItem.currentDebtMinor).toBe(10000); // 30,000 - 20,000 repaid

    const budgetsReport = buildActiveBudgetsReport({
      budgets,
      transactions,
      categories: allCats,
      currencyCode: 'INR',
      referenceDate: '2026-11-15',
    });
    expect(budgetsReport.activeCount).toBe(1);
    expect(budgetsReport.items[0].spentMinor).toBe(25000);
    expect(budgetsReport.items[0].remainingMinor).toBe(5000);

    const feed = buildRecentActivityFeed({
      transactions,
      transfers,
      currencyCode: 'INR',
      limit: 10,
    });
    expect(feed.length).toBe(4);
    expect(feed[0].kind).toBe('transfer');
    expect(feed[0].date).toBe('2026-11-11');
  });

  test('handles subcategories, partial-month & leap-year period comparisons, all_time null baseline, and soft-deleted exclusions', async () => {
    const bank = await repos.accounts.create({
      name: 'Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 100000,
      isDefault: true,
    });
    const parentCat = await repos.categories.create({
      name: 'Living',
      type: 'expense',
      icon: 'home-outline',
      color: '#10B981',
    });
    const childCat = await repos.categories.create({
      name: 'Electricity',
      type: 'expense',
      icon: 'flash-outline',
      color: '#F59E0B',
      parentId: parentCat.id,
    });

    // Previous month (Oct 1..15 = 12,000; Oct 28 = 90,000 AFTER Nov 15 elapsed window!)
    await repos.transactions.create({
      type: 'expense',
      title: 'Oct Early Bill',
      amountMinor: 12000,
      currencyCode: 'INR',
      transactionDate: '2026-10-10',
      categoryId: childCat.id,
      categoryNameSnapshot: childCat.name,
      paymentMethod: 'Bank',
      accountId: bank.id,
    });
    await repos.transactions.create({
      type: 'expense',
      title: 'Oct Late Rent',
      amountMinor: 90000,
      currencyCode: 'INR',
      transactionDate: '2026-10-28',
      categoryId: parentCat.id,
      categoryNameSnapshot: parentCat.name,
      paymentMethod: 'Bank',
      accountId: bank.id,
    });

    // Current month (Nov 1..15): 18,000 on childCat + 1 soft-deleted expense
    await repos.transactions.create({
      type: 'expense',
      title: 'Nov Bill',
      amountMinor: 18000,
      currencyCode: 'INR',
      transactionDate: '2026-11-12',
      categoryId: childCat.id,
      categoryNameSnapshot: childCat.name,
      paymentMethod: 'Bank',
      accountId: bank.id,
    });
    const deletedTx = await repos.transactions.create({
      type: 'expense',
      title: 'Voided Bill',
      amountMinor: 50000,
      currencyCode: 'INR',
      transactionDate: '2026-11-12',
      categoryId: parentCat.id,
      categoryNameSnapshot: parentCat.name,
      paymentMethod: 'Bank',
      accountId: bank.id,
    });
    await repos.transactions.delete(deletedTx.id);

    const txs = await repos.transactions.getAll();
    const cats = await repos.categories.getAll({ includeArchived: true });

    // Parent category filter MUST include childCat transactions, and partial month Nov 1..15 compares against Oct 1..15 (excluding Oct 28!)
    const comparison = calculateReportPeriodComparison({
      transactions: txs,
      categories: cats,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      categoryId: parentCat.id,
      preset: 'this_month',
      referenceToday: '2026-11-15',
    });
    expect(comparison).not.toBeNull();
    expect(comparison!.currentStartDate).toBe('2026-11-01');
    expect(comparison!.currentEndDate).toBe('2026-11-15');
    expect(comparison!.previousStartDate).toBe('2026-10-01');
    expect(comparison!.previousEndDate).toBe('2026-10-15');
    expect(comparison!.currentExpensesMinor).toBe(18000);
    expect(comparison!.previousExpensesMinor).toBe(12000);
    expect(comparison!.expenseDiffMinor).toBe(6000);
    expect(comparison!.expensePercentageChange).toBe(50);

    // All-time returns null (no fabricated baseline)
    expect(
      calculateReportPeriodComparison({
        transactions: txs,
        categories: cats,
        currencyCode: 'INR',
        startDate: '2026-01-01',
        endDate: '2026-11-15',
        preset: 'all_time',
        referenceToday: '2026-11-15',
      }),
    ).toBeNull();

    // Leap-year date boundary check (2024-02-29 vs 2023-02-28)
    const leapDashRange = getDashboardPeriodRanges('this_year', '2024-02-29', txs);
    expect(leapDashRange.previousStartDate).toBe('2023-01-01');
    expect(leapDashRange.previousEndDate).toBe('2023-02-28');

    const leapMonthRange = getDashboardPeriodRanges('this_month', '2024-03-31', txs);
    expect(leapMonthRange.previousStartDate).toBe('2024-02-01');
    expect(leapMonthRange.previousEndDate).toBe('2024-02-29');

    const dashAllTime = getDashboardPeriodRanges('all_time', '2026-11-15', txs);
    expect(dashAllTime.previousStartDate).toBeNull();
    const dashAllComp = calculatePeriodComparison({
      transactions: txs,
      currencyCode: 'INR',
      startDate: dashAllTime.startDate,
      endDate: dashAllTime.endDate,
      previousStartDate: null,
      previousEndDate: null,
      comparisonLabel: dashAllTime.comparisonLabel,
    });
    expect(dashAllComp.percentageChange).toBeNull();
  });

  test('enforces strict multi-currency isolation across INR, USD, JPY (0-decimal), and KWD (3-decimal) including empty transaction reports', async () => {
    const jpyBank = await repos.accounts.create({
      name: 'Tokyo Bank',
      type: 'bank',
      currencyCode: 'JPY',
      openingBalanceMinor: 150000, // ¥150,000
    });
    const kwdBank = await repos.accounts.create({
      name: 'Kuwait Bank',
      type: 'bank',
      currencyCode: 'KWD',
      openingBalanceMinor: 125500, // KD 125.500
    });
    const usdPot = await repos.savingsPots.createPot({
      name: 'USD Travel',
      currencyCode: 'USD',
      targetAmountMinor: 50000,
    });
    await repos.budgets.upsert({
      categoryId: null,
      period: 'yearly',
      year: 2026,
      month: 1,
      amountMinor: 1000000,
      currencyCode: 'JPY',
    });

    const accounts = await repos.accounts.getAll({ includeArchived: true });
    const transactions = await repos.transactions.getAll();
    const transfers = await repos.transfers.getAll();
    const pots = await repos.savingsPots.getAllPots({ includeArchived: true });
    const potOperations = await repos.savingsPots.getAllOperations();
    const budgets = await repos.budgets.getAll();
    const categories = await repos.categories.getAll({ includeArchived: true });

    const currencies = getDistinctTransactionCurrencies(
      transactions,
      'INR',
      'INR',
      accounts,
      { transfers, pots, budgets },
    );
    expect(currencies).toEqual(['INR', 'JPY', 'KWD', 'USD']);

    const jpyOverview = buildDashboardFinancialOverview({
      accounts,
      transactions,
      transfers,
      pots,
      potOperations,
      currencyCode: 'JPY',
    });
    expect(jpyOverview.netWorthMinor).toBe(150000);
    expect(formatMoney(jpyOverview.netWorthMinor, 'JPY')).toBe('¥150,000');

    const kwdOverview = buildDashboardFinancialOverview({
      accounts,
      transactions,
      transfers,
      pots,
      potOperations,
      currencyCode: 'KWD',
    });
    expect(kwdOverview.netWorthMinor).toBe(125500);
    expect(formatMoney(kwdOverview.netWorthMinor, 'KWD')).toBe('د.ك 125.500');

    // Zero transactions should STILL allow Account Activity, Savings Report, and Budget Report to display real records
    const jpyAcctReport = buildAccountActivityReport({
      accounts,
      transactions,
      transfers,
      potOperations,
      currencyCode: 'JPY',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    expect(jpyAcctReport.items.length).toBe(1);
    expect(jpyAcctReport.items[0].account.id).toBe(jpyBank.id);

    const kwdAcctReport = buildAccountActivityReport({
      accounts,
      transactions,
      transfers,
      potOperations,
      currencyCode: 'KWD',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    expect(kwdAcctReport.items.length).toBe(1);
    expect(kwdAcctReport.items[0].account.id).toBe(kwdBank.id);

    const usdSavingsReport = buildSavingsReport({
      pots,
      potOperations,
      accounts,
      transactions,
      transfers,
      currencyCode: 'USD',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    expect(usdSavingsReport.items.length).toBe(1);
    expect(usdSavingsReport.items[0].summary.pot.id).toBe(usdPot.id);

    const jpyBudgetsReport = buildActiveBudgetsReport({
      budgets,
      transactions,
      categories,
      currencyCode: 'JPY',
      referenceDate: '2026-11-15',
    });
    expect(jpyBudgetsReport.activeCount).toBe(1);
    expect(jpyBudgetsReport.items[0].budget.period).toBe('yearly');
  });

  test('reflects real SQLite mutations immediately offline across dashboard, biweekly budgets, and reports', async () => {
    const bank = await repos.accounts.create({
      name: 'Main',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 100000,
      isDefault: true,
    });
    const categories = await repos.categories.getAll();
    const cat = categories.find((c) => c.type === 'expense')!;

    await repos.budgets.upsert({
      categoryId: cat.id,
      period: 'biweekly',
      year: 2026,
      month: 11,
      startDate: '2026-11-01',
      amountMinor: 20000,
      currencyCode: 'INR',
    });

    // Cycle 2 starts 2026-11-15..2026-11-28
    const tx = await repos.transactions.create({
      type: 'expense',
      title: 'Dinner',
      amountMinor: 24000,
      currencyCode: 'INR',
      transactionDate: '2026-11-18',
      categoryId: cat.id,
      categoryNameSnapshot: cat.name,
      paymentMethod: 'Bank',
      accountId: bank.id,
    });

    const checkState = async () => {
      const accounts = await repos.accounts.getAll({ includeArchived: true });
      const transactions = await repos.transactions.getAll();
      const transfers = await repos.transfers.getAll();
      const pots = await repos.savingsPots.getAllPots({ includeArchived: true });
      const potOperations = await repos.savingsPots.getAllOperations();
      const budgets = await repos.budgets.getAll();
      const cats = await repos.categories.getAll({ includeArchived: true });

      return {
        overview: buildDashboardFinancialOverview({
          accounts,
          transactions,
          transfers,
          pots,
          potOperations,
          currencyCode: 'INR',
        }),
        budgets: buildActiveBudgetsReport({
          budgets,
          transactions,
          categories: cats,
          currencyCode: 'INR',
          referenceDate: '2026-11-20',
        }),
        period: calculatePeriodSummary({
          transactions,
          categories: cats,
          currencyCode: 'INR',
          startDate: '2026-11-01',
          endDate: '2026-11-30',
        }),
      };
    };

    const s1 = await checkState();
    expect(s1.overview.netWorthMinor).toBe(76000);
    expect(s1.budgets.exceededCount).toBe(1);
    expect(s1.budgets.items[0].remainingMinor).toBe(-4000);
    expect(s1.period.totalExpensesMinor).toBe(24000);

    // Update transaction downward to 18,000 -> warning (90%)
    await repos.transactions.update(tx.id, { amountMinor: 18000 });
    const s2 = await checkState();
    expect(s2.overview.netWorthMinor).toBe(82000);
    expect(s2.budgets.exceededCount).toBe(0);
    expect(s2.budgets.warningCount).toBe(1);
    expect(s2.budgets.items[0].percentageUsed).toBe(90);

    // Soft-delete transaction -> returns to 100,000 net worth & 0 spent
    await repos.transactions.delete(tx.id);
    const s3 = await checkState();
    expect(s3.overview.netWorthMinor).toBe(100000);
    expect(s3.budgets.items[0].spentMinor).toBe(0);
    expect(s3.budgets.healthyCount).toBe(1);
    expect(s3.period.totalExpensesMinor).toBe(0);

    // Ensure canonical exports stay cohesive
    const allAccounts = await repos.accounts.getAll({ includeArchived: true });
    const allTransactions = await repos.transactions.getAll();
    const allTransfers = await repos.transfers.getAll();
    const accSum = summarizeCurrencyAccounts(
      allAccounts,
      allTransactions,
      'INR',
      allTransfers,
    );
    const potSum = summarizeCurrencyPots({
      pots: await repos.savingsPots.getAllPots({ includeArchived: true }),
      potOperations: await repos.savingsPots.getAllOperations(),
      accounts: allAccounts,
      transactions: allTransactions,
      transfers: allTransfers,
      currencyCode: 'INR',
    });
    expect(accSum.netPositionMinor).toBe(s3.overview.netWorthMinor);
    expect(potSum.totalReservedMinor).toBe(s3.overview.totalReservedMinor);
  });

  test('verifies Stage 6 Dashboard and Reports UI wiring and preserves stage invariants', () => {
    const root = process.cwd();
    const indexSrc = fs.readFileSync(
      path.join(root, 'src', 'app', '(tabs)', 'index.tsx'),
      'utf8',
    );
    const reportsSrc = fs.readFileSync(
      path.join(root, 'src', 'app', '(tabs)', 'reports.tsx'),
      'utf8',
    );

    // Dashboard contracts & integrations (simplified Home focused on income & expenses)
    expect(indexSrc).toContain('calculatePeriodSummary');
    expect(indexSrc).not.toContain('summarizeTransactions(');
    expect(indexSrc).toContain('buildRecentActivityFeed');
    expect(indexSrc).toContain('potName=');
    expect(indexSrc).toContain('TransferRowItem');
    expect(indexSrc).toContain('Net Cash Flow');
    expect(indexSrc).toContain('Total Income');
    expect(indexSrc).toContain('Total Expense');
    expect(indexSrc).toContain('Expense Overview');
    expect(indexSrc).toContain('hasExpenseData');
    expect(indexSrc).not.toContain('netCashFlowStrip');
    expect(indexSrc).not.toContain('Net Worth');
    expect(indexSrc).not.toContain('Savings Pots');
    expect(indexSrc).not.toContain('Budget Progress');
    expect(indexSrc).toContain('ErrorState');
    expect(indexSrc).toContain('LoadingState');

    // Reports contracts & integrations
    expect(reportsSrc).toContain('calculateReportPeriodComparison');
    expect(reportsSrc).toContain('buildAccountActivityReport');
    expect(reportsSrc).toContain('buildSavingsReport');
    expect(reportsSrc).toContain('buildActiveBudgetsReport');
    expect(reportsSrc).toContain('Account Activity Report');
    expect(reportsSrc).toContain('Savings Report');
    expect(reportsSrc).toContain('Budget Report');
    expect(reportsSrc).toContain('Spending by Category');
    expect(reportsSrc).toContain('Spending Trend');
    expect(reportsSrc).toContain('ErrorState');
    expect(reportsSrc).toContain('LoadingState');

    // Forbidden features check
    for (const src of [indexSrc, reportsSrc]) {
      expect(/smsReader|autoBankSync|upiCollect/i.test(src)).toBe(false);
    }
  });

  test('discovers currencies from opening-balance-only accounts, transfers, active pots, and budgets while keeping currencies strictly isolated', async () => {
    const cadAccount = await repos.accounts.create({
      name: 'Canada Savings',
      type: 'bank',
      currencyCode: 'CAD',
      openingBalanceMinor: 45000, // Opening balance only, zero transactions
    });
    const eurFrom = await repos.accounts.create({
      name: 'Euro Wallet',
      type: 'cash',
      currencyCode: 'EUR',
      openingBalanceMinor: 12000,
    });
    const eurTo = await repos.accounts.create({
      name: 'Euro Vault',
      type: 'bank',
      currencyCode: 'EUR',
      openingBalanceMinor: 0,
    });
    await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: eurFrom.id,
      toAccountId: eurTo.id,
      amountMinor: 12000,
      currencyCode: 'EUR',
      transferDate: '2026-11-10',
      note: 'Transfer-only currency check',
    });

    await repos.savingsPots.createPot({
      name: 'Sydney Pot',
      currencyCode: 'AUD',
      targetAmountMinor: 100000,
    });
    const chfPot = await repos.savingsPots.createPot({
      name: 'Old Swiss Pot',
      currencyCode: 'CHF',
      targetAmountMinor: 50000,
    });
    await repos.savingsPots.archivePot(chfPot.id);

    const nzdDefault = await repos.accounts.create({
      name: 'Active NZD Default',
      type: 'bank',
      currencyCode: 'NZD',
      openingBalanceMinor: 0,
    });
    const nzdSecondary = await repos.accounts.create({
      name: 'Old NZ Secondary',
      type: 'bank',
      currencyCode: 'NZD',
      openingBalanceMinor: 9000,
    });
    await repos.accounts.archive(nzdSecondary.id);
    expect(nzdDefault.currencyCode).toBe('NZD');

    await repos.budgets.upsert({
      categoryId: null,
      period: 'monthly',
      year: 2026,
      month: 11,
      amountMinor: 80000,
      currencyCode: 'GBP',
    });

    const accounts = await repos.accounts.getAll({ includeArchived: true });
    const transactions = await repos.transactions.getAll();
    const transfers = await repos.transfers.getAll();
    const pots = await repos.savingsPots.getAllPots({ includeArchived: true });
    const potOperations = await repos.savingsPots.getAllOperations();
    const budgets = await repos.budgets.getAll();

    expect(transactions.length).toBe(0);

    // Exclude EUR & NZD default from accounts slice so EUR comes strictly from `transfers`
    // and NZD is represented only by the archived secondary account (which must be ignored)
    const scopedAccounts = accounts.filter(
      (a) => a.currencyCode !== 'EUR' && a.id !== nzdDefault.id,
    );

    const discovered = getDistinctTransactionCurrencies(
      transactions,
      'INR',
      'INR',
      scopedAccounts,
      { transfers, pots, budgets },
    );

    // Discovered: preferred INR, AUD (active pot), CAD (opening-balance-only account),
    // EUR (transfer-only), GBP (budget-only). Archived CHF pot & archived NZD account are excluded.
    expect(discovered).toEqual(['INR', 'AUD', 'CAD', 'EUR', 'GBP']);

    const cadOverview = buildDashboardFinancialOverview({
      accounts,
      transactions,
      transfers,
      pots,
      potOperations,
      currencyCode: 'CAD',
    });
    expect(cadOverview.totalAssetsMinor).toBe(45000);
    expect(cadOverview.netWorthMinor).toBe(45000);
    expect(cadOverview.accounts.map((a) => a.account.id)).toEqual([cadAccount.id]);

    // Switching to INR does not mix CAD/EUR/AUD/GBP balances
    const inrOverview = buildDashboardFinancialOverview({
      accounts,
      transactions,
      transfers,
      pots,
      potOperations,
      currencyCode: 'INR',
    });
    expect(inrOverview.totalAssetsMinor).toBe(0);
    expect(inrOverview.netWorthMinor).toBe(0);
  });

  test('verifies calculateBudgetProgress exact-category matching (no subcategory rollup) and identical Dashboard/Reports budget totals', async () => {
    const bank = await repos.accounts.create({
      name: 'Main Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 200000,
      isDefault: true,
    });
    const parentCat = await repos.categories.create({
      name: 'Commuting',
      type: 'expense',
      icon: 'car-outline',
      color: '#3B82F6',
    });
    const childCat = await repos.categories.create({
      name: 'Toll Passes',
      type: 'expense',
      icon: 'flame-outline',
      color: '#EF4444',
      parentId: parentCat.id,
    });

    const parentBudget = await repos.budgets.upsert({
      categoryId: parentCat.id,
      period: 'monthly',
      year: 2026,
      month: 11,
      amountMinor: 20000,
      currencyCode: 'INR',
    });
    const overallBudget = await repos.budgets.upsert({
      categoryId: null,
      period: 'monthly',
      year: 2026,
      month: 11,
      amountMinor: 50000,
      currencyCode: 'INR',
    });

    await repos.transactions.create({
      type: 'expense',
      title: 'Parking Pass',
      amountMinor: 8000,
      currencyCode: 'INR',
      transactionDate: '2026-11-05',
      categoryId: parentCat.id,
      categoryNameSnapshot: parentCat.name,
      paymentMethod: 'Bank',
      accountId: bank.id,
    });
    await repos.transactions.create({
      type: 'expense',
      title: 'Highway Toll',
      amountMinor: 15000,
      currencyCode: 'INR',
      transactionDate: '2026-11-06',
      categoryId: childCat.id,
      categoryNameSnapshot: childCat.name,
      paymentMethod: 'Bank',
      accountId: bank.id,
    });

    const transactions = await repos.transactions.getAll();
    const budgets = await repos.budgets.getAll();
    const categories = await repos.categories.getAll({ includeArchived: true });

    // Direct caller (Budgets screen & store alerts): parent budget matches exact categoryId only
    const directParentProgress = calculateBudgetProgress({
      budget: parentBudget,
      transactions,
      category: parentCat,
      referenceDate: '2026-11-15',
    });
    const directOverallProgress = calculateBudgetProgress({
      budget: overallBudget,
      transactions,
      category: null,
      referenceDate: '2026-11-15',
    });

    expect(directParentProgress.spentMinor).toBe(8000);
    expect(directParentProgress.remainingMinor).toBe(12000);
    expect(directOverallProgress.spentMinor).toBe(23000);
    expect(directOverallProgress.remainingMinor).toBe(27000);

    // Dashboard & Reports shared caller (buildActiveBudgetsReport) must produce identical numbers
    const activeReport = buildActiveBudgetsReport({
      budgets,
      transactions,
      categories,
      currencyCode: 'INR',
      referenceDate: '2026-11-15',
    });
    const reportParentItem = activeReport.items.find((i) => i.budget.id === parentBudget.id)!;
    const reportOverallItem = activeReport.items.find((i) => i.budget.id === overallBudget.id)!;

    expect(reportParentItem.spentMinor).toBe(directParentProgress.spentMinor);
    expect(reportParentItem.remainingMinor).toBe(directParentProgress.remainingMinor);
    expect(reportOverallItem.spentMinor).toBe(directOverallProgress.spentMinor);
    expect(reportOverallItem.remainingMinor).toBe(directOverallProgress.remainingMinor);

    // By contrast, spending analytics category filter intentionally rolls child subcategories into parent
    const parentAnalytics = buildReportAnalytics({
      transactions,
      categories,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      categoryId: parentCat.id,
      granularity: 'daily',
    });
    expect(parentAnalytics.totalExpensesMinor).toBe(23000);
  });
});

