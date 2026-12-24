import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  PRIVACY_POLICY_INTRO,
  PRIVACY_POLICY_SECTIONS,
} from '@/constants/privacyPolicy';
import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import { MIGRATIONS, runMigrations } from '@/database/migrations';
import { createRepositories } from '@/database/repositories/factory';
import { parseAndValidateBackupJson } from '@/services/backup/backupPayload';
import {
  buildDashboardFinancialOverview,
  buildReportAnalytics,
  calculateBudgetProgress,
  calculatePeriodSummary,
} from '@/services/calculations/financialCalculations';
import { buildTransactionsCsv } from '@/services/export/csvExport';
import type { BackupPayload } from '@/types/database';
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

async function runMigrationsUpTo(
  db: SqlDatabaseAdapter,
  maxVersion: number,
): Promise<void> {
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  for (const m of MIGRATIONS) {
    if (m.version > maxVersion) continue;
    const existing = await db.getFirstAsync<{ version: number }>(
      'SELECT version FROM schema_migrations WHERE version = ? LIMIT 1',
      m.version,
    );
    if (existing) continue;
    await db.withTransactionAsync(async () => {
      await m.up(db);
      await db.runAsync(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        m.version,
        m.name,
        new Date().toISOString(),
      );
    });
  }
}

describe('BinRo Stage 7 Final Hardening, Security & Integrity Regression Suite', () => {
  let db: SqlDatabaseAdapter;
  let repos: Repositories;

  beforeEach(async () => {
    db = createBunSqliteAdapter();
    await runMigrations(db);
    repos = createRepositories(async () => db);
  });

  test('upgrades V1 and V5 SQLite databases cleanly to V11 preserving user data and prevents partial failed migrations', async () => {
    // 1. V1 -> V11 upgrade path
    const v1Db = createBunSqliteAdapter();
    await runMigrationsUpTo(v1Db, 1);
    const now = '2026-01-10T09:00:00.000Z';

    await v1Db.runAsync(
      `UPDATE app_settings
       SET currency_code = 'INR', opening_balance_minor = 150000, onboarding_completed = 1
       WHERE id = 1`,
    );
    await v1Db.runAsync(
      `INSERT INTO categories (id, name, type, icon, color, is_default, is_archived, created_at, updated_at)
       VALUES ('v1-food', 'Food', 'expense', 'fast-food', '#10B981', 0, 0, ?, ?)`,
      now,
      now,
    );
    await v1Db.runAsync(
      `INSERT INTO transactions (id, type, title, amount_minor, category_id, category_name_snapshot, payment_method, transaction_date, note, created_at, updated_at)
       VALUES ('v1-tx-1', 'expense', 'Lunch', 25000, 'v1-food', 'Food', 'Cash', '2026-01-11', 'Team lunch', ?, ?)`,
      now,
      now,
    );
    await v1Db.runAsync(
      `INSERT INTO budgets (id, amount_minor, period, month, year, category_id, created_at, updated_at)
       VALUES ('v1-budget-1', 100000, 'monthly', 1, 2026, 'v1-food', ?, ?)`,
      now,
      now,
    );

    await runMigrations(v1Db);
    const v1Repos = createRepositories(async () => v1Db);

    const migratedSettings = await v1Repos.settings.get();
    const migratedAccounts = await v1Repos.accounts.getAll({ includeArchived: true });
    const migratedTxs = await v1Repos.transactions.getAll();
    const migratedBudgets = await v1Repos.budgets.getAll();

    expect(migratedSettings.openingBalanceMinor).toBe(0);
    const inrDefault = migratedAccounts.find((a) => a.currencyCode === 'INR' && a.isDefault);
    expect(inrDefault).toBeDefined();
    expect(inrDefault?.openingBalanceMinor).toBe(150000);
    expect(migratedTxs.length).toBe(1);
    expect(migratedTxs[0].accountId).toBe(inrDefault?.id ?? null);
    expect(migratedTxs[0].currencyCode).toBe('INR');
    expect(migratedBudgets.length).toBe(1);
    expect(migratedBudgets[0].amountMinor).toBe(100000);

    // 2. V5 -> V11 upgrade path + rollback test on simulated V11 error
    const v5Db = createBunSqliteAdapter();
    await runMigrationsUpTo(v5Db, 5);
    await v5Db.runAsync(
      `UPDATE app_settings
       SET currency_code = 'USD', opening_balance_minor = 50000, opening_balance_currency_code = 'USD',
           onboarding_completed = 1, google_email = 'v5@example.com', gender = 'female', date_of_birth = '1994-05-12',
           updated_at = ?
       WHERE id = 1`,
      now,
    );
    await v5Db.runAsync(
      `INSERT INTO transactions (id, type, title, amount_minor, currency_code, category_id, category_name_snapshot, payment_method, transaction_date, note, deleted_at, created_at, updated_at)
       VALUES ('v5-tx-1', 'income', 'Salary', 300000, 'USD', NULL, 'Salary', 'Bank', '2026-01-05', NULL, NULL, ?, ?)`,
      now,
      now,
    );

    await runMigrationsUpTo(v5Db, 10);
    await expectRejects(
      v5Db.withTransactionAsync(async () => {
        await v5Db.runAsync(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          11,
          'broken_v11',
          now,
        );
        throw new Error('simulated_migration_failure');
      }),
      /simulated_migration_failure/,
    );

    const latestBeforeRetry = await v5Db.getFirstAsync<{ max_ver: number }>(
      'SELECT MAX(version) AS max_ver FROM schema_migrations',
    );
    expect(latestBeforeRetry?.max_ver).toBe(10);

    await runMigrations(v5Db);
    const v5Repos = createRepositories(async () => v5Db);
    const v5Settings = await v5Repos.settings.get();
    expect(v5Settings.googleEmail).toBe('v5@example.com');
    expect(v5Settings.gender).toBe('female');
    expect(v5Settings.dateOfBirth).toBe('1994-05-12');
    const v5Txs = await v5Repos.transactions.getAll();
    expect(v5Txs.length).toBe(1);
    expect(v5Txs[0].amountMinor).toBe(300000);
  });

  test('orders >100 pending outbox rows strictly parent-before-child across batch boundaries (even when child created_at is older)', async () => {
    const userId = 'user-outbox-order';
    await repos.sync.updateSyncState({
      linkedUserId: userId,
      linkedUserEmail: 'outbox@example.com',
    });

    const cat = await repos.categories.create({
      name: 'Transport Parent',
      type: 'expense',
      icon: 'car',
      color: '#2563EB',
    });
    const subCat = await repos.categories.create({
      name: 'Metro Sub',
      type: 'expense',
      parentId: cat.id,
      icon: 'train',
      color: '#3B82F6',
    });
    const bankAcc = await repos.accounts.create({
      name: 'Checking Vault',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 500000,
    });
    const pot = await repos.savingsPots.createPot({
      name: 'Travel Reserve',
      currencyCode: 'INR',
      targetAmountMinor: 200000,
    });
    await repos.savingsPots.allocate({
      potId: pot.id,
      sourceAccountId: bankAcc.id,
      amountMinor: 100000,
      currencyCode: 'INR',
      operationDate: '2026-04-01',
    });

    // Queue 115 older transactions whose created_at predates the new parent entities
    for (let i = 0; i < 115; i += 1) {
      const tx = await repos.transactions.create({
        type: 'expense',
        title: `Commute ${i}`,
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: bankAcc.id,
        categoryId: subCat.id,
        categoryNameSnapshot: 'Metro Sub',
        paymentMethod: 'Cash',
        transactionDate: '2026-04-02',
      });
      // Force older created_at in sync_outbox on children to simulate editing old records referencing new parents
      await db.runAsync(
        `UPDATE sync_outbox SET created_at = ? WHERE entity_type = 'transaction' AND entity_id = ?`,
        `2025-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        tx.id,
      );
    }

    // Also make child category created_at older than parent category
    await db.runAsync(
      `UPDATE sync_outbox SET created_at = '2024-01-01T00:00:00.000Z' WHERE entity_type = 'category' AND entity_id = ?`,
      subCat.id,
    );
    // Push parent account & pot created_at far into the future compared to transactions
    await db.runAsync(
      `UPDATE sync_outbox SET created_at = '2026-12-31T23:59:59.000Z' WHERE entity_type = 'account' AND entity_id = ?`,
      bankAcc.id,
    );
    await db.runAsync(
      `UPDATE sync_outbox SET created_at = '2026-12-31T23:59:59.000Z' WHERE entity_type = 'savings_pot' AND entity_id = ?`,
      pot.id,
    );

    const batch1 = await repos.sync.getPendingOutbox(userId, 100);
    expect(batch1.length).toBe(100);

    // Every parent type (account, savings_pot, root category) must be inside Batch 1 ahead of transactions
    const batch1AccountIdx = batch1.findIndex(
      (r) => r.entity_type === 'account' && r.entity_id === bankAcc.id,
    );
    const batch1PotIdx = batch1.findIndex(
      (r) => r.entity_type === 'savings_pot' && r.entity_id === pot.id,
    );
    const batch1ParentCatIdx = batch1.findIndex(
      (r) => r.entity_type === 'category' && r.entity_id === cat.id,
    );
    const batch1SubCatIdx = batch1.findIndex(
      (r) => r.entity_type === 'category' && r.entity_id === subCat.id,
    );
    const firstTxIdx = batch1.findIndex((r) => r.entity_type === 'transaction');

    expect(batch1AccountIdx).toBeGreaterThan(-1);
    expect(batch1PotIdx).toBeGreaterThan(-1);
    expect(batch1ParentCatIdx).toBeGreaterThan(-1);
    expect(batch1SubCatIdx).toBeGreaterThan(batch1ParentCatIdx);
    expect(firstTxIdx).toBeGreaterThan(batch1SubCatIdx);
    // No savings_pot_operation should come before transactions or pot
    expect(
      batch1.some((r) => r.entity_type === 'savings_pot_operation'),
    ).toBe(false);

    // Remove batch1 and pull batch2
    await repos.sync.removeOutboxItems(batch1.map((r) => r.id));
    const batch2 = await repos.sync.getPendingOutbox(userId, 100);
    expect(batch2.length).toBeGreaterThan(0);
    const lastTxInB2 = Math.max(
      ...batch2
        .map((r, idx) => (r.entity_type === 'transaction' ? idx : -1))
        .filter((i) => i >= 0),
    );
    const firstPotOpInB2 = batch2.findIndex(
      (r) => r.entity_type === 'savings_pot_operation',
    );
    expect(firstPotOpInB2).toBeGreaterThan(lastTxInB2);
  });

  test('validates corrupted JSON, future schema versions, self-parent categories, and preserves atomicity on mid-restore failure', async () => {
    const corrupt = parseAndValidateBackupJson('{not valid json');
    expect(corrupt.valid).toBe(false);

    const futureVersion = validateBackupPayload({
      schemaVersion: 99,
      settings: {
        currencyCode: 'USD',
        openingBalanceMinor: 0,
        openingBalanceCurrencyCode: 'USD',
        theme: 'system',
        dateFormat: 'YYYY-MM-DD',
        onboardingCompleted: true,
      },
      categories: [],
      budgets: [],
      transactions: [],
    });
    expect(futureVersion.valid).toBe(false);

    const exported = await repos.backup.exportAll('1.0.0');
    const selfParentPayload: BackupPayload = {
      ...exported,
      categories: [
        {
          id: 'cat-self',
          name: 'Looping',
          type: 'expense',
          parentId: 'cat-self',
          icon: 'tag',
          color: '#EF4444',
          imageUri: null,
          isDefault: false,
          isArchived: false,
          createdAt: '2026-04-01T00:00:00.000Z',
          updatedAt: '2026-04-01T00:00:00.000Z',
        },
      ],
    };
    const selfParentCheck = validateBackupPayload(selfParentPayload);
    expect(selfParentCheck.valid).toBe(false);

    // Seed an account & transaction that must survive if a broken replace-restore rolls back
    const cashAcc = (await repos.accounts.getAll())[0];
    await repos.transactions.create({
      type: 'expense',
      title: 'Existing Keep',
      amountMinor: 4200,
      currencyCode: cashAcc.currencyCode,
      accountId: cashAcc.id,
      categoryId: null,
      categoryNameSnapshot: 'Other',
      paymentMethod: 'Cash',
      transactionDate: '2026-04-10',
    });

    const malformedInsertPayload: BackupPayload = {
      ...exported,
      transactions: [
        {
          id: 'bad-tx',
          type: 'expense',
          title: null as unknown as string, // Violates SQL NOT NULL mid-transaction
          amountMinor: 1000,
          currencyCode: cashAcc.currencyCode,
          accountId: cashAcc.id,
          categoryId: null,
          categoryNameSnapshot: 'Other',
          paymentMethodId: null,
          paymentMethod: 'Cash',
          tagIds: [],
          transactionDate: '2026-04-11',
          note: null,
          createdAt: '2026-04-11T00:00:00.000Z',
          updatedAt: '2026-04-11T00:00:00.000Z',
        },
      ],
    };

    await expectRejects(
      repos.backup.restoreFromBackup(malformedInsertPayload, 'replace'),
    );

    const remainingTxs = await repos.transactions.getAll();
    expect(remainingTxs.length).toBe(1);
    expect(remainingTxs[0].title).toBe('Existing Keep');
  });

  test('enforces cross-cutting V2 financial invariants across accounts, cards, transfers, pot spends, budgets, and 0/3-decimal currencies', async () => {
    await repos.settings.update({
      currencyCode: 'INR',
      openingBalanceCurrencyCode: 'INR',
      openingBalanceMinor: 0,
      onboardingCompleted: true,
    });

    const inrCash = (await repos.accounts.getAll()).find((a) => a.currencyCode === 'INR')!;
    await repos.accounts.update(inrCash.id, { openingBalanceMinor: 100000 });

    const inrBank = await repos.accounts.create({
      name: 'Main Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 400000,
      includeInNetWorth: true,
    });
    const inrExcluded = await repos.accounts.create({
      name: 'Petty Cash Excluded',
      type: 'cash',
      currencyCode: 'INR',
      openingBalanceMinor: 50000,
      includeInNetWorth: false,
    });
    const inrCard = await repos.accounts.create({
      name: 'Rewards Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 25000,
      creditLimitMinor: 200000,
    });
    const jpyCash = await repos.accounts.create({
      name: 'Tokyo Cash',
      type: 'cash',
      currencyCode: 'JPY',
      openingBalanceMinor: 12000, // 0 decimals: 12,000 JPY
    });
    const kwdBank = await repos.accounts.create({
      name: 'Kuwait Bank',
      type: 'bank',
      currencyCode: 'KWD',
      openingBalanceMinor: 500000, // 3 decimals: 500.000 KWD
    });

    const catFood = await repos.categories.create({
      name: 'Groceries',
      type: 'expense',
      icon: 'cart',
      color: '#10B981',
    });

    // Normal card expense (increases debt) + repayment settling debt to zero
    await repos.transactions.create({
      type: 'expense',
      title: 'Card Groceries',
      amountMinor: 15000,
      currencyCode: 'INR',
      accountId: inrCard.id,
      categoryId: catFood.id,
      categoryNameSnapshot: catFood.name,
      paymentMethod: 'Card',
      transactionDate: '2026-05-02',
    });
    await repos.transfers.create({
      kind: 'credit_card_repayment',
      fromAccountId: inrBank.id,
      toAccountId: inrCard.id,
      amountMinor: 40000, // debt was 25,000 + 15,000 = 40,000 -> debt = 0
      currencyCode: 'INR',
      transferDate: '2026-05-03',
    });
    // Internal transfer (excluded from expenses/income/budgets)
    await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: inrBank.id,
      toAccountId: inrCash.id,
      amountMinor: 30000,
      currencyCode: 'INR',
      transferDate: '2026-05-04',
    });

    // Reserve in Savings Pot and spend directly from pot
    const emergencyPot = await repos.savingsPots.createPot({
      name: 'Medical',
      currencyCode: 'INR',
      targetAmountMinor: 100000,
    });
    await repos.savingsPots.allocate({
      potId: emergencyPot.id,
      sourceAccountId: inrBank.id,
      amountMinor: 80000,
      currencyCode: 'INR',
      operationDate: '2026-05-05',
    });
    await repos.transactions.create({
      type: 'expense',
      title: 'Clinic Visit',
      amountMinor: 20000,
      currencyCode: 'INR',
      accountId: inrBank.id,
      savingsPotId: emergencyPot.id,
      categoryId: catFood.id,
      categoryNameSnapshot: catFood.name,
      paymentMethod: 'UPI',
      transactionDate: '2026-05-06',
    });

    // Foreign currency transactions must never bleed into INR
    await repos.transactions.create({
      type: 'expense',
      title: 'Ramen',
      amountMinor: 1500,
      currencyCode: 'JPY',
      accountId: jpyCash.id,
      categoryId: catFood.id,
      categoryNameSnapshot: catFood.name,
      paymentMethod: 'Cash',
      transactionDate: '2026-05-06',
    });
    await repos.transactions.create({
      type: 'income',
      title: 'Consulting',
      amountMinor: 125000,
      currencyCode: 'KWD',
      accountId: kwdBank.id,
      categoryId: null,
      categoryNameSnapshot: 'Consulting',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-05-06',
    });

    const monthlyFoodBudget = await repos.budgets.upsert({
      amountMinor: 50000,
      currencyCode: 'INR',
      period: 'monthly',
      month: 5,
      year: 2026,
      categoryId: catFood.id,
    });

    const [accounts, transactions, transfers, pots, potOperations] = await Promise.all([
      repos.accounts.getAll({ includeArchived: true }),
      repos.transactions.getAll(),
      repos.transfers.getAll(),
      repos.savingsPots.getAllPots({ includeArchived: true }),
      repos.savingsPots.getAllOperations(),
    ]);

    const overviewInr = buildDashboardFinancialOverview({
      accounts,
      transactions,
      transfers,
      pots,
      potOperations,
      currencyCode: 'INR',
    });
    const periodInr = calculatePeriodSummary({
      transactions,
      categories: [catFood],
      currencyCode: 'INR',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
    });
    const reportInr = buildReportAnalytics({
      transactions,
      categories: [catFood],
      currencyCode: 'INR',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
      granularity: 'daily',
    });
    const budgetProgress = calculateBudgetProgress({
      budget: monthlyFoodBudget,
      transactions,
      category: catFood,
      referenceDate: '2026-05-10',
    });

    // INR balances:
    // Cash: 100,000 + 30,000 = 130,000
    // Bank: 400,000 - 40,000 (card repay) - 30,000 (transfer) - 20,000 (pot-funded expense) = 310,000
    // Excluded: 50,000 (not in totalAssets/netWorth)
    // Credit card debt: 25,000 + 15,000 - 40,000 = 0
    // Reserved in pot: 80,000 - 20,000 = 60,000
    expect(overviewInr.totalAssetsMinor).toBe(440000);
    expect(overviewInr.totalDebtMinor).toBe(0);
    expect(overviewInr.netWorthMinor).toBe(440000);
    expect(overviewInr.totalReservedMinor).toBe(60000);
    expect(overviewInr.totalUnreservedAssetsMinor).toBe(380000);
    expect(overviewInr.excludedFromNetWorthCount).toBe(1);

    // Expenses: ONLY 15,000 + 20,000 = 35,000 (NO transfer 30k, NO card repayment 40k, NO pot alloc 80k double count, NO JPY/KWD)
    expect(periodInr.totalExpensesMinor).toBe(35000);
    expect(reportInr.totalExpensesMinor).toBe(35000);
    expect(budgetProgress.spentMinor).toBe(35000);
    expect(inrExcluded.id).toBeTruthy();

    const overviewJpy = buildDashboardFinancialOverview({
      accounts,
      transactions,
      transfers,
      pots,
      potOperations,
      currencyCode: 'JPY',
    });
    expect(overviewJpy.totalAssetsMinor).toBe(10500);

    const overviewKwd = buildDashboardFinancialOverview({
      accounts,
      transactions,
      transfers,
      pots,
      potOperations,
      currencyCode: 'KWD',
    });
    expect(overviewKwd.totalAssetsMinor).toBe(625000);
  });

  test('enforces CSV formula injection neutralization, complete V2 privacy policy copy, and clean security verification SQL', () => {
    const csv = buildTransactionsCsv(
      [
        {
          id: 'tx-csv-1',
          type: 'expense',
          title: '=SUM(A1:A2)',
          amountMinor: 1234,
          currencyCode: 'USD',
          accountId: 'acc-1',
          categoryId: null,
          categoryNameSnapshot: '+Dangerous',
          paymentMethodId: null,
          paymentMethod: '@Cash',
          tagIds: [],
          transactionDate: '2026-05-10',
          note: '-cmd|calc',
          createdAt: '2026-05-10T00:00:00.000Z',
          updatedAt: '2026-05-10T00:00:00.000Z',
        },
      ],
      'USD',
    );
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(csv).toContain("'+Dangerous");
    expect(csv).toContain("'@Cash");
    expect(csv).toContain("'-cmd|calc");

    const allPolicyText = [
      PRIVACY_POLICY_INTRO,
      ...PRIVACY_POLICY_SECTIONS.flatMap((s) => [...s.paragraphs, ...(s.bullets ?? [])]),
    ]
      .join(' ')
      .toLowerCase();
    expect(allPolicyText).toContain('accounts');
    expect(allPolicyText).toContain('credit card');
    expect(allPolicyText).toContain('transfers');
    expect(allPolicyText).toContain('savings pots');

    const verificationSql = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/verification/rls_and_security_checks.sql'),
      'utf8',
    );
    expect(verificationSql).toContain('delete_own_account');
    expect(verificationSql).toContain('proconfig');
    expect(verificationSql).toContain('role_table_grants');
    expect(verificationSql).toContain('m005_v2_accounts');
    expect(verificationSql).toContain('m010_v2_pot_spending');
    expect(verificationSql).not.toContain('FROM supabase_migrations.schema_migrations');
  });
});
