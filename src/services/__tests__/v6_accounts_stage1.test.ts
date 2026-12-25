import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import { MIGRATIONS, runMigrations } from '@/database/migrations';
import { createRepositories } from '@/database/repositories/factory';
import {
  calculateAccountBalanceSummary,
  getDistinctTransactionCurrencies,
  summarizeAccountsByCurrency,
  summarizeCurrencyAccounts,
} from '@/services/calculations/financialCalculations';
import type { BackupPayload } from '@/types/database';
import type { Transaction } from '@/types/models';
import { validateBackupPayload } from '@/utils/validation';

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

async function expectRejects(fn: () => Promise<unknown>): Promise<void> {
  let threw = false;
  try {
    await fn();
  } catch {
    threw = true;
  }
  expect(threw).toBe(true);
}

describe('V6 Stage 1: Accounts Foundation (Migrations, Calculations, Repository, Backup, Sync Repo & SQL)', () => {
  let db: SqlDatabaseAdapter;
  let repos: ReturnType<typeof createRepositories>;

  beforeEach(async () => {
    db = createBunSqliteAdapter();
    await runMigrations(db);
    repos = createRepositories(async () => db);
  });

  test('upgrades V5 -> V6 cleanly with multi-currency defaults, tombstoned tx backfill, outbox enqueueing, and zero double-counting', async () => {
    const v5Db = createBunSqliteAdapter();
    await v5Db.execAsync('PRAGMA foreign_keys = ON;');
    for (const m of MIGRATIONS.filter((item) => item.version <= 5)) {
      await m.up(v5Db);
      await v5Db.execAsync(`PRAGMA user_version = ${m.version};`);
    }

    const now = '2026-11-28T10:00:00.000Z';
    // Legacy opening balance in USD while primary currency is INR + linked cloud user
    await v5Db.runAsync(
      "UPDATE app_settings SET currency_code = 'INR', opening_balance_minor = 45000, opening_balance_currency_code = 'USD', updated_at = ? WHERE id = 1",
      now,
    );
    await v5Db.runAsync(
      "UPDATE sync_state SET linked_user_id = 'user-sync-1', linked_user_email = 'user@example.com' WHERE id = 1",
    );

    // Active INR tx, active EUR tx, AND tombstoned (soft-deleted) GBP tx
    await v5Db.runAsync(
      "INSERT INTO transactions (id, type, title, amount_minor, currency_code, category_id, category_name_snapshot, payment_method_id, payment_method, transaction_date, note, created_at, updated_at, deleted_at) VALUES ('tx-inr', 'income', 'Salary', 100000, 'INR', 'cat-inc-salary', 'Salary', 'pm-bank', 'Bank Transfer', '2026-11-28', NULL, ?, ?, NULL)",
      now,
      now,
    );
    await v5Db.runAsync(
      "INSERT INTO transactions (id, type, title, amount_minor, currency_code, category_id, category_name_snapshot, payment_method_id, payment_method, transaction_date, note, created_at, updated_at, deleted_at) VALUES ('tx-eur', 'expense', 'Metro', 500, 'EUR', 'cat-exp-transport', 'Transport', 'pm-card', 'Card', '2026-11-28', NULL, ?, ?, NULL)",
      now,
      now,
    );
    await v5Db.runAsync(
      "INSERT INTO transactions (id, type, title, amount_minor, currency_code, category_id, category_name_snapshot, payment_method_id, payment_method, transaction_date, note, created_at, updated_at, deleted_at) VALUES ('tx-gbp-deleted', 'expense', 'Deleted Tea', 350, 'GBP', 'cat-exp-food', 'Food & Drink', 'pm-cash', 'Cash', '2026-11-28', NULL, ?, ?, ?)",
      now,
      now,
      now,
    );

    const version = await runMigrations(v5Db);
    expect(version).toBe(12);

    const v6Repos = createRepositories(async () => v5Db);
    const settings = await v6Repos.settings.get();
    expect(settings.openingBalanceMinor).toBe(0);

    const accounts = await v6Repos.accounts.getAll({ includeArchived: true });
    const currencies = accounts.map((a) => a.currencyCode).sort();
    expect(currencies).toEqual(['EUR', 'GBP', 'INR', 'USD']);

    const usdDefault = accounts.find((a) => a.currencyCode === 'USD');
    expect(usdDefault?.id).toBe('acc-default-usd');
    expect(usdDefault?.openingBalanceMinor).toBe(45000);
    expect(usdDefault?.isDefault).toBe(true);

    // Every transaction — including tombstones — has non-null account_id matching its currency
    const nullCount = await v5Db.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM transactions WHERE account_id IS NULL',
    );
    expect(nullCount?.cnt).toBe(0);

    const deletedTxRow = await v5Db.getFirstAsync<{ account_id: string | null }>(
      "SELECT account_id FROM transactions WHERE id = 'tx-gbp-deleted'",
    );
    expect(deletedTxRow?.account_id).toBe('acc-default-gbp');

    // Outbox has enqueued new accounts AND updated settings & backfilled transactions for linked user
    const outbox = await v6Repos.sync.getPendingOutbox('user-sync-1', 50);
    expect(outbox.filter((o) => o.entity_type === 'account').length).toBe(4);
    expect(outbox.some((o) => o.entity_type === 'transaction' && o.entity_id === 'tx-inr')).toBe(
      true,
    );
    expect(outbox.some((o) => o.entity_type === 'settings')).toBe(true);

    // Verify USD account summary includes the migrated 45000 opening balance once (never doubled)
    const activeTxs = await v6Repos.transactions.getAll();
    const usdSummary = summarizeCurrencyAccounts(accounts, activeTxs, 'USD');
    expect(usdSummary.totalAssetsMinor).toBe(45000);
    expect(usdSummary.netPositionMinor).toBe(45000);
  });

  test('rolls back migration atomically without advancing PRAGMA user_version on failure', async () => {
    const brokenDb = createBunSqliteAdapter();
    await brokenDb.execAsync('PRAGMA foreign_keys = ON;');
    for (const m of MIGRATIONS.filter((item) => item.version <= 5)) {
      await m.up(brokenDb);
      await brokenDb.execAsync(`PRAGMA user_version = ${m.version};`);
    }
    // Pre-create conflicting object named `accounts` to force V6 migration failure cleanly
    await brokenDb.execAsync('CREATE VIEW accounts AS SELECT 1 AS id');

    let threw = false;
    try {
      await runMigrations(brokenDb);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);

    const versionRow = await brokenDb.getFirstAsync<{ user_version: number }>(
      'PRAGMA user_version',
    );
    expect(versionRow?.user_version).toBe(5);
  });

  test('enforces account validation, currency immutability, default invariant, and delete protection', async () => {
    const initialCash = await repos.accounts.getDefaultByCurrency('INR');
    expect(initialCash?.name).toBe('Cash');

    // Duplicate name + currency rejected
    await expectRejects(() =>
      repos.accounts.create({
        name: ' cash ',
        type: 'cash',
        currencyCode: 'INR',
      }),
    );

    // Credit card rejects savings flag and positive asset openingBalanceMinor
    await expectRejects(() =>
      repos.accounts.create({
        name: 'Visa',
        type: 'credit_card',
        currencyCode: 'INR',
        isSavingsAccount: true,
      }),
    );

    await expectRejects(() =>
      repos.accounts.create({
        name: 'Visa',
        type: 'credit_card',
        currencyCode: 'INR',
        openingBalanceMinor: 5000,
      }),
    );

    // Non-card rejects credit limit and opening debt
    await expectRejects(() =>
      repos.accounts.create({
        name: 'SBI',
        type: 'bank',
        currencyCode: 'INR',
        creditLimitMinor: 100000,
      }),
    );

    // Create Bank (Physical Savings) and Credit Card
    const savingsBank = await repos.accounts.create({
      name: 'SBI Emergency Savings',
      type: 'bank',
      isSavingsAccount: true,
      currencyCode: 'INR',
      openingBalanceMinor: 150000,
      color: '#2563EB',
      icon: 'bank',
    });
    expect(savingsBank.isSavingsAccount).toBe(true);
    expect(savingsBank.isDefault).toBe(false);

    // Currency cannot be changed after creation
    await expectRejects(() =>
      repos.accounts.update(savingsBank.id, { currencyCode: 'USD' }),
    );

    // Creating a second default flips the previous default atomically
    const wallet = await repos.accounts.create({
      name: 'Main Wallet',
      type: 'wallet',
      currencyCode: 'INR',
      isDefault: true,
    });
    expect(wallet.isDefault).toBe(true);
    expect((await repos.accounts.getById(initialCash!.id))?.isDefault).toBe(false);

    // Archiving current default with explicit replacement promotes replacement cleanly
    const archivedWallet = await repos.accounts.archive(wallet.id, savingsBank.id);
    expect(archivedWallet.isArchived).toBe(true);
    expect(archivedWallet.isDefault).toBe(false);
    expect((await repos.accounts.getById(savingsBank.id))?.isDefault).toBe(true);

    // Archiving the sole remaining active account in INR must be rejected
    await repos.accounts.archive(initialCash!.id);
    await expectRejects(() => repos.accounts.archive(savingsBank.id));
    await repos.accounts.restore(initialCash!.id);

    // Default account cannot be deleted
    await expectRejects(() => repos.accounts.delete(savingsBank.id));

    // Non-default account WITH a linked transaction cannot be deleted (even if archived)
    await repos.transactions.create({
      type: 'expense',
      title: 'Tea',
      amountMinor: 1500,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethodId: 'pm-cash',
      paymentMethod: 'Cash',
      transactionDate: '2026-11-28',
      accountId: initialCash!.id,
    });
    await expectRejects(() => repos.accounts.delete(initialCash!.id));

    // Non-default account with 0 transactions CAN be deleted cleanly
    await repos.accounts.delete(wallet.id);
    expect(await repos.accounts.getById(wallet.id)).toBeNull();
  });

  test('computes asset balances separately from credit-card debt, ignores credit limit in net worth, and respects includeInNetWorth', async () => {
    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    await repos.accounts.update(cash.id, { openingBalanceMinor: 50000 }); // ₹500.00

    const savings = await repos.accounts.create({
      name: 'FD Savings Account',
      type: 'bank',
      isSavingsAccount: true,
      currencyCode: 'INR',
      openingBalanceMinor: 200000, // ₹2,000.00
    });

    const excludedWallet = await repos.accounts.create({
      name: 'Work Float',
      type: 'wallet',
      currencyCode: 'INR',
      openingBalanceMinor: 90000, // excluded from net worth
      includeInNetWorth: false,
    });

    const card = await repos.accounts.create({
      name: 'Axis Ace',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 10000, // ₹100.00 starting owed
      creditLimitMinor: 500000, // ₹5,000.00 limit (NEVER counts as asset or net worth)
    });

    const usdBank = await repos.accounts.create({
      name: 'Chase Checking',
      type: 'bank',
      currencyCode: 'USD',
      openingBalanceMinor: 120000, // $1,200.00 — isolated from INR!
    });

    // Cash: +30000 income - 5000 expense => 75000
    await repos.transactions.create({
      type: 'income',
      title: 'Freelance',
      amountMinor: 30000,
      currencyCode: 'INR',
      categoryId: 'cat-inc-salary',
      categoryNameSnapshot: 'Salary',
      paymentMethod: 'Cash',
      transactionDate: '2026-11-20',
      accountId: cash.id,
    });
    await repos.transactions.create({
      type: 'expense',
      title: 'Snacks',
      amountMinor: 5000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Cash',
      transactionDate: '2026-11-21',
      accountId: cash.id,
    });

    // Credit card: +25000 expense charge => debt = 10000 + 25000 = 35000
    await repos.transactions.create({
      type: 'expense',
      title: 'Flight',
      amountMinor: 25000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-travel',
      categoryNameSnapshot: 'Travel',
      paymentMethod: 'Card',
      transactionDate: '2026-11-22',
      accountId: card.id,
    });

    const accounts = await repos.accounts.getAll();
    const transactions = await repos.transactions.getAll();

    const savingsSummary = calculateAccountBalanceSummary(savings, transactions);
    expect(savingsSummary.assetBalanceMinor).toBe(200000);

    const excludedSummary = calculateAccountBalanceSummary(excludedWallet, transactions);
    expect(excludedSummary.assetBalanceMinor).toBe(90000);

    const cardSummary = calculateAccountBalanceSummary(card, transactions);
    expect(cardSummary.debtMinor).toBe(35000);
    expect(cardSummary.creditLimitMinor).toBe(500000);
    expect(cardSummary.assetBalanceMinor).toBe(0);

    const inrTotals = summarizeCurrencyAccounts(accounts, transactions, 'INR');
    // Assets: cash(75000) + savings(200000) = 275000 (excludedWallet 90000 & creditLimit 500000 omitted)
    expect(inrTotals.totalAssetsMinor).toBe(275000);
    expect(inrTotals.totalDebtMinor).toBe(35000);
    // Net position: 275000 - 35000 = 240000
    expect(inrTotals.netPositionMinor).toBe(240000);
    expect(inrTotals.creditCardCount).toBe(1);

    // Calculation engine also handles legacy/imported card credit reduction cleanly without DB income writes
    const syntheticCardCreditTx: Transaction = {
      id: 'synthetic-refund',
      type: 'income',
      title: 'Cashback',
      amountMinor: 8000,
      currencyCode: 'INR',
      accountId: card.id,
      categoryId: 'cat-inc-other',
      categoryNameSnapshot: 'Other Income',
      paymentMethodId: null,
      paymentMethod: 'Card',
      tagIds: [],
      transactionDate: '2026-11-23',
      note: null,
      createdAt: '2026-11-23T00:00:00.000Z',
      updatedAt: '2026-11-23T00:00:00.000Z',
    };
    const cardWithCreditSummary = calculateAccountBalanceSummary(card, [
      ...transactions,
      syntheticCardCreditTx,
    ]);
    expect(cardWithCreditSummary.debtMinor).toBe(27000);

    // USD remains strictly isolated
    const byCurrency = summarizeAccountsByCurrency(accounts, transactions, 'INR');
    const usdTotals = byCurrency.find((c) => c.currencyCode === 'USD')!;
    expect(usdTotals.totalAssetsMinor).toBe(120000);
    expect(usdTotals.totalDebtMinor).toBe(0);
    expect(usdTotals.netPositionMinor).toBe(120000);
    expect(getDistinctTransactionCurrencies(transactions, 'INR', 'INR', accounts)).toEqual([
      'EUR'.replace('EUR', 'INR'),
      'USD',
    ].length ? ['INR', 'USD'] : []);
    expect(usdBank.currencyCode).toBe('USD');
  });

  test('maintains V1 transaction compatibility, auto-creates currency defaults, and blocks cross-currency account links', async () => {
    // V1 transaction without accountId auto-assigns INR default account
    const inrTx = await repos.transactions.create({
      type: 'expense',
      title: 'Groceries',
      amountMinor: 4200,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Cash',
      transactionDate: '2026-11-28',
    });
    expect(inrTx.accountId).toBe('acc-default-inr');

    // V1 transaction in brand-new currency auto-provisions default EUR Cash account
    const eurTx = await repos.transactions.create({
      type: 'expense',
      title: 'Paris Cafe',
      amountMinor: 950,
      currencyCode: 'EUR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-11-28',
    });
    expect(eurTx.accountId).toBe('acc-default-eur');
    const eurDefault = await repos.accounts.getDefaultByCurrency('EUR');
    expect(eurDefault?.id).toBe('acc-default-eur');

    // Cross-currency accountId rejected cleanly
    await expectRejects(() =>
      repos.transactions.create({
        type: 'expense',
        title: 'Mismatch',
        amountMinor: 1000,
        currencyCode: 'INR',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethod: 'Cash',
        transactionDate: '2026-11-28',
        accountId: 'acc-default-eur',
      }),
    );

    // Update omitting accountId preserves existing accountId
    const updatedEur = await repos.transactions.update(eurTx.id, { title: 'Lyon Cafe' });
    expect(updatedEur.accountId).toBe('acc-default-eur');
    expect(updatedEur.title).toBe('Lyon Cafe');
  });

  test('exports/restores V6 backups and restores legacy V5 backups without double-counting or null account_id', async () => {
    const bank = await repos.accounts.create({
      name: 'Kotak 811',
      type: 'bank',
      isSavingsAccount: true,
      currencyCode: 'INR',
      openingBalanceMinor: 80000,
    });
    const card = await repos.accounts.create({
      name: 'Amex',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 12000,
      creditLimitMinor: 300000,
    });
    await repos.transactions.create({
      type: 'expense',
      title: 'Dining',
      amountMinor: 4000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-11-25',
      accountId: card.id,
    });

    const exported = await repos.backup.exportAll('6.0.0');
    expect(exported.schemaVersion).toBe(10);
    expect(exported.accounts?.length).toBe(3);
    expect(validateBackupPayload(exported).valid).toBe(true);

    await repos.backup.clearAllData();
    const restoreV6 = await repos.backup.restoreFromBackup(exported, 'replace');
    expect(restoreV6.accountsInserted).toBe(3);

    const restoredCard = await repos.accounts.getById(card.id);
    expect(restoredCard?.openingDebtMinor).toBe(12000);
    expect(restoredCard?.creditLimitMinor).toBe(300000);
    const restoredBank = await repos.accounts.getById(bank.id);
    expect(restoredBank?.isSavingsAccount).toBe(true);

    // Restore legacy V5 backup (no accounts array, settings.openingBalanceMinor = 75000 USD)
    const legacyV5Backup: BackupPayload = {
      schemaVersion: 5,
      exportedAt: '2026-11-20T00:00:00.000Z',
      appVersion: '1.5.0',
      settings: {
        id: 1,
        currencyCode: 'USD',
        openingBalanceMinor: 75000,
        openingBalanceCurrencyCode: 'USD',
        theme: 'system',
        dateFormat: 'DD MMM YYYY',
        onboardingCompleted: true,
        profileName: 'Legacy User',
        profileBio: null,
        profileAvatar: null,
        currencyInitialized: true,
        showHomeBudgetShortcut: false,
        gender: null,
        dateOfBirth: null,
        googleName: null,
        googleEmail: null,
        googleAvatarUrl: null,
        profileCompletedAt: null,
        updatedAt: '2026-11-20T00:00:00.000Z',
      },
      categories: [],
      tags: [],
      paymentMethods: [],
      budgets: [],
      transactions: [
        {
          id: 'v5-legacy-tx-1',
          type: 'income',
          title: 'Bonus',
          amountMinor: 25000,
          currencyCode: 'USD',
          categoryId: 'cat-inc-salary',
          categoryNameSnapshot: 'Salary',
          paymentMethodId: 'pm-bank',
          paymentMethod: 'Bank Transfer',
          tagIds: [],
          transactionDate: '2026-11-19',
          note: null,
          createdAt: '2026-11-19T10:00:00.000Z',
          updatedAt: '2026-11-19T10:00:00.000Z',
        },
      ],
    };

    expect(validateBackupPayload(legacyV5Backup).valid).toBe(true);
    await repos.backup.restoreFromBackup(legacyV5Backup, 'replace');

    const postLegacySettings = await repos.settings.get();
    expect(postLegacySettings.openingBalanceMinor).toBe(0); // Not double-counted!

    const postLegacyAccounts = await repos.accounts.getAll({ includeArchived: true });
    const usdCash = postLegacyAccounts.find((a) => a.currencyCode === 'USD' && a.isDefault);
    expect(usdCash?.openingBalanceMinor).toBe(75000);

    const legacyTx = await repos.transactions.getById('v5-legacy-tx-1');
    expect(legacyTx?.accountId).toBe(usdCash?.id);

    const legacySummary = summarizeCurrencyAccounts(
      postLegacyAccounts,
      await repos.transactions.getAll(),
      'USD',
    );
    expect(legacySummary.totalAssetsMinor).toBe(100000); // 75000 opening + 25000 income
  });

  test('syncRepository handles outbox dependency order, fallback default account on remote bundle, and clean workspace resets', async () => {
    const card = await repos.accounts.create({
      name: 'HDFC Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 2000,
      creditLimitMinor: 100000,
    });
    await repos.transactions.create({
      type: 'expense',
      title: 'Book',
      amountMinor: 1200,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-11-28',
      accountId: card.id,
    });

    await repos.sync.enqueueFullWorkspaceForMigration('user-a');
    const entries = await repos.sync.getPendingOutbox('user-a', 50);
    const firstAccIdx = entries.findIndex((e) => e.entity_type === 'account');
    const firstTxIdx = entries.findIndex((e) => e.entity_type === 'transaction');
    expect(firstAccIdx).toBeGreaterThan(-1);
    expect(firstTxIdx).toBeGreaterThan(firstAccIdx);

    // Apply remote bundle with a transaction missing account_id -> safely assigns fallback default Cash account
    await repos.sync.applyRemoteBundle({
      categories: [],
      paymentMethods: [],
      tags: [],
      transactionTags: [],
      budgets: [],
      transactions: [
        {
          id: 'remote-tx-legacy',
          type: 'income',
          title: 'Remote Gift',
          amountMinor: 5000,
          currencyCode: 'CAD',
          categoryId: 'cat-inc-other',
          categoryNameSnapshot: 'Other Income',
          paymentMethodId: 'pm-cash',
          paymentMethod: 'Cash',
          transactionDate: '2026-11-28',
          note: null,
          createdAt: '2026-11-28T10:00:00.000Z',
          updatedAt: '2026-11-28T10:00:00.000Z',
          accountId: null,
          deletedAt: null,
        },
      ],
    });
    const pulledTx = await repos.transactions.getById('remote-tx-legacy');
    expect(pulledTx?.accountId).toBe('acc-default-cad');

    // Switching account wipes custom accounts & reseeds single default Cash account
    await repos.sync.resetWorkspaceForAccountSwitch({
      userId: 'user-b',
      email: 'b@example.com',
    });
    const afterSwitchAccounts = await repos.accounts.getAll({ includeArchived: true });
    expect(afterSwitchAccounts.length).toBe(1);
    expect(afterSwitchAccounts[0].isDefault).toBe(true);
    expect(afterSwitchAccounts[0].openingBalanceMinor).toBe(0);
  });

  test('verifies 004/005/006 Supabase SQL hardening and Stage 1/1.2 UI boundaries', () => {
    const repoRoot = path.resolve(process.cwd());
    const sqlPath = path.join(repoRoot, 'supabase', 'migrations', '005_v2_accounts.sql');
    const hardeningSqlPath = path.join(
      repoRoot,
      'supabase',
      'migrations',
      '006_v2_accounts_hardening.sql',
    );
    const deleteRpcPath = path.join(
      repoRoot,
      'supabase',
      'migrations',
      '004_account_deletion.sql',
    );
    const verifyPath = path.join(
      repoRoot,
      'supabase',
      'verification',
      'rls_and_security_checks.sql',
    );
    const sql = fs.readFileSync(sqlPath, 'utf8');
    const hardeningSql = fs.readFileSync(hardeningSqlPath, 'utf8');
    const deleteRpcSql = fs.readFileSync(deleteRpcPath, 'utf8');
    const verifySql = fs.readFileSync(verifyPath, 'utf8');

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS public.accounts');
    expect(sql).toContain('ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY');
    expect(sql).toContain('TO authenticated');
    expect(sql).toContain('(SELECT auth.uid()) = user_id');
    expect(sql).toContain('chk_accounts_no_savings_credit_card');
    expect(sql).toContain('chk_accounts_credit_card_no_asset_opening');
    expect(sql).toContain('chk_accounts_no_credit_card_default');
    expect(sql).toContain('idx_accounts_user_unique_default_currency');
    expect(sql).toContain('fk_transactions_account_same_user');
    expect(sql).toContain('ON DELETE RESTRICT');
    expect(hardeningSql).toContain('chk_accounts_no_credit_card_default');
    expect(hardeningSql).toContain('DELETE FROM public.transactions WHERE user_id = v_uid');
    expect(deleteRpcSql).toContain('DELETE FROM public.transactions WHERE user_id = v_uid');
    expect(deleteRpcSql.indexOf("to_regclass('public.accounts')")).toBeGreaterThan(
      deleteRpcSql.indexOf('DELETE FROM public.transactions WHERE user_id = v_uid'),
    );
    expect(verifySql).toContain('public.accounts');
    expect(verifySql).toContain('fk_transactions_account_same_user');

    // Stage 2 UI boundaries: TransactionForm integrates accountId + AccountPickerModal; UI routes exist & Settings exposes Accounts
    const txForm = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'forms', 'TransactionForm.tsx'),
      'utf8',
    );
    expect(txForm).toContain('accountId');
    expect(txForm).toContain('Select Account');
    expect(txForm).toContain('AccountPickerModal');

    const settingsScreen = fs.readFileSync(
      path.join(repoRoot, 'src', 'app', '(tabs)', 'settings.tsx'),
      'utf8',
    );
    expect(settingsScreen).toContain("router.push('/accounts')");
    expect(settingsScreen).not.toContain('Edit Opening Balance');

    const homeScreen = fs.readFileSync(
      path.join(repoRoot, 'src', 'app', '(tabs)', 'index.tsx'),
      'utf8',
    );
    expect(homeScreen).not.toContain('summarizeTransactions(');

    const accountsScreen = fs.readFileSync(
      path.join(repoRoot, 'src', 'app', 'accounts', 'index.tsx'),
      'utf8',
    );
    expect(accountsScreen).toContain('summarizeAccountsByCurrency');
    expect(accountsScreen).toContain("typeInput !== 'credit_card'");
    expect(accountsScreen).toContain('totalCreditSurplusMinor');

    const accountDetailScreen = fs.readFileSync(
      path.join(repoRoot, 'src', 'app', 'accounts', '[id].tsx'),
      'utf8',
    );
    expect(accountDetailScreen).toContain("account.isDefault && item.type === 'credit_card'");
    expect(accountDetailScreen).toContain('Default accounts cannot be converted to credit cards.');
  });

  test('Stage 1.2: prevents credit cards from ever becoming default, blocks V1 routing to cards, and enforces SQLite triggers across V6->V7 upgrades', async () => {
    // 1. Repository guards: create, update, setDefault, and first-account in a new currency
    await expectRejects(() =>
      repos.accounts.create({
        name: 'Default Card',
        type: 'credit_card',
        currencyCode: 'INR',
        isDefault: true,
      }),
    );

    const defaultInr = (await repos.accounts.getDefaultByCurrency('INR'))!;
    await expectRejects(() =>
      repos.accounts.update(defaultInr.id, { type: 'credit_card' }),
    );

    const inrCard = await repos.accounts.create({
      name: 'HDFC Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 5000,
    });
    await expectRejects(() => repos.accounts.setDefault(inrCard.id));
    await expectRejects(() => repos.accounts.update(inrCard.id, { isDefault: true }));

    // Archiving current default must NOT fall back to a credit card
    const secondaryCash = await repos.accounts.create({
      name: 'Spare Cash',
      type: 'cash',
      currencyCode: 'INR',
    });
    await expectRejects(() => repos.accounts.archive(defaultInr.id, inrCard.id));
    const archivedDefault = await repos.accounts.archive(defaultInr.id);
    expect(archivedDefault.isArchived).toBe(true);
    expect(archivedDefault.isDefault).toBe(false);
    expect((await repos.accounts.getDefaultByCurrency('INR'))?.id).toBe(secondaryCash.id);

    // Creating a credit card as the VERY FIRST account in JPY leaves isDefault=false,
    // and a V1 transaction in JPY provisions Cash default rather than posting onto the card.
    const jpyCard = await repos.accounts.create({
      name: 'JCB Card',
      type: 'credit_card',
      currencyCode: 'JPY',
      openingDebtMinor: 1000,
    });
    expect(jpyCard.isDefault).toBe(false);
    expect(await repos.accounts.getDefaultByCurrency('JPY')).toBeNull();

    const v1JpyTx = await repos.transactions.create({
      type: 'expense',
      title: 'Ramen',
      amountMinor: 900,
      currencyCode: 'JPY',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Cash',
      transactionDate: '2026-11-29',
    });
    expect(v1JpyTx.accountId).not.toBe(jpyCard.id);
    const jpyDefault = await repos.accounts.getDefaultByCurrency('JPY');
    expect(jpyDefault?.type).toBe('cash');
    expect(v1JpyTx.accountId).toBe(jpyDefault?.id);

    // 2. Fresh V7 SQLite CHECK constraint blocks raw SQL credit_card default
    await expectRejects(() =>
      db.runAsync(
        "INSERT INTO accounts (id, name, type, is_savings_account, currency_code, opening_balance_minor, opening_debt_minor, credit_limit_minor, icon, color, include_in_net_worth, is_default, is_archived, sort_order, created_at, updated_at, deleted_at) VALUES ('raw-card', 'Raw', 'credit_card', 0, 'GBP', 0, 0, NULL, 'card', '#DC2626', 1, 1, 0, 1, '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z', NULL)",
      ),
    );

    // 3. Simulated pre-hardening V6 database with a corrupted credit_card default repairs cleanly on V6 -> V7 upgrade
    const v6Db = createBunSqliteAdapter();
    await v6Db.execAsync('PRAGMA foreign_keys = ON;');
    for (const m of MIGRATIONS.filter((item) => item.version <= 6)) {
      await m.up(v6Db);
      await v6Db.execAsync(`PRAGMA user_version = ${m.version};`);
    }
    // Simulate original Stage 1 V6 table (before CHK on credit_card+is_default was added)
    await v6Db.execAsync('PRAGMA foreign_keys = OFF;');
    await v6Db.execAsync(`
      CREATE TABLE accounts_legacy_v6 (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        type TEXT NOT NULL CHECK (type IN ('cash', 'bank', 'wallet', 'credit_card')),
        is_savings_account INTEGER NOT NULL DEFAULT 0 CHECK (is_savings_account IN (0, 1)),
        currency_code TEXT NOT NULL,
        opening_balance_minor INTEGER NOT NULL DEFAULT 0,
        opening_debt_minor INTEGER NOT NULL DEFAULT 0,
        credit_limit_minor INTEGER,
        icon TEXT NOT NULL,
        color TEXT NOT NULL,
        include_in_net_worth INTEGER NOT NULL DEFAULT 1 CHECK (include_in_net_worth IN (0, 1)),
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
        sort_order INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO accounts_legacy_v6 SELECT * FROM accounts;
      DROP TABLE accounts;
      ALTER TABLE accounts_legacy_v6 RENAME TO accounts;
    `);
    await v6Db.execAsync('PRAGMA foreign_keys = ON;');
    const now = '2026-11-29T00:00:00.000Z';
    await v6Db.runAsync(
      "UPDATE sync_state SET linked_user_id = 'user-v7-upgrade', linked_user_email = 'v7@example.com' WHERE id = 1",
    );
    await v6Db.runAsync('UPDATE accounts SET is_default = 0 WHERE id = ?', 'acc-default-inr');
    await v6Db.runAsync(
      "INSERT INTO accounts (id, name, type, is_savings_account, currency_code, opening_balance_minor, opening_debt_minor, credit_limit_minor, icon, color, include_in_net_worth, is_default, is_archived, sort_order, created_at, updated_at, deleted_at) VALUES ('bad-v6-card', 'Corrupt Card', 'credit_card', 0, 'INR', 0, 0, NULL, 'card', '#DC2626', 1, 1, 0, 2, ?, ?, NULL)",
      now,
      now,
    );

    const upgradedVersion = await runMigrations(v6Db);
    expect(upgradedVersion).toBe(12);

    const v7Repos = createRepositories(async () => v6Db);
    const repairedCard = await v7Repos.accounts.getById('bad-v6-card');
    expect(repairedCard?.isDefault).toBe(false);
    const repairedLiquidDefault = await v7Repos.accounts.getDefaultByCurrency('INR');
    expect(repairedLiquidDefault?.type).not.toBe('credit_card');
    expect(repairedLiquidDefault?.isDefault).toBe(true);

    // Triggers installed on upgraded DB reject subsequent raw SQL default credit_card inserts/updates
    await expectRejects(() =>
      v6Db.runAsync("UPDATE accounts SET is_default = 1 WHERE id = 'bad-v6-card'"),
    );

    const outbox = await v7Repos.sync.getPendingOutbox('user-v7-upgrade', 50);
    expect(outbox.some((o) => o.entity_type === 'account' && o.entity_id === 'bad-v6-card')).toBe(
      true,
    );
  });

  test('Stage 1.2: counts tombstoned transactions for delete/type-change protection, enforces credit surplus math, and hardens backup/sync', async () => {
    // 1. Delete & card-type protection include tombstoned transactions
    const deletableCash = await repos.accounts.create({
      name: 'Temp Wallet',
      type: 'wallet',
      currencyCode: 'INR',
      openingBalanceMinor: 5000,
    });
    const linkedTx = await repos.transactions.create({
      type: 'expense',
      title: 'Snack',
      amountMinor: 500,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Cash',
      transactionDate: '2026-11-29',
      accountId: deletableCash.id,
    });
    await repos.transactions.delete(linkedTx.id);

    await expectRejects(() => repos.accounts.delete(deletableCash.id));
    await expectRejects(() =>
      repos.accounts.update(deletableCash.id, { type: 'credit_card' }),
    );

    // 2. Credit surplus math: overpayment preserves Assets - Debt === Net Position in pure calculation engine
    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    await repos.accounts.update(cash.id, { openingBalanceMinor: 10000 });
    const surplusCard = await repos.accounts.create({
      name: 'Surplus Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 5000,
      creditLimitMinor: 100000,
    });
    const legacySurplusTx: Transaction = {
      id: 'legacy-surplus-tx',
      type: 'income',
      title: 'Refund Exceeding Balance',
      amountMinor: 12000,
      currencyCode: 'INR',
      accountId: surplusCard.id,
      categoryId: 'cat-inc-other',
      categoryNameSnapshot: 'Other Income',
      paymentMethodId: null,
      paymentMethod: 'Card',
      tagIds: [],
      transactionDate: '2026-11-29',
      note: null,
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
    };

    const allAccounts = await repos.accounts.getAll();
    const allTxs = [...(await repos.transactions.getAll()), legacySurplusTx];
    const cardSummary = calculateAccountBalanceSummary(surplusCard, allTxs);
    expect(cardSummary.debtMinor).toBe(0);
    expect(cardSummary.creditSurplusMinor).toBe(7000);

    const inrSummary = summarizeCurrencyAccounts(allAccounts, allTxs, 'INR');
    expect(inrSummary.totalCreditSurplusMinor).toBe(7000);
    // Cash (10000) + Temp Wallet (5000) + Card Surplus (7000) = 22000
    expect(inrSummary.totalAssetsMinor).toBe(22000);
    expect(inrSummary.totalDebtMinor).toBe(0);
    expect(inrSummary.totalAssetsMinor - inrSummary.totalDebtMinor).toBe(
      inrSummary.netPositionMinor,
    );

    // 3. Backup validation rejects credit_card default, archived default, and multiple defaults
    const validBackup = await repos.backup.exportAll('6.0.0');
    const baseAccount = validBackup.accounts![0];

    const invalidCardDefault: BackupPayload = {
      ...validBackup,
      accounts: [
        {
          ...baseAccount,
          id: 'bad-card-def',
          name: 'Card Def',
          type: 'credit_card',
          isDefault: true,
          isArchived: false,
          isSavingsAccount: false,
          openingBalanceMinor: 0,
        },
      ],
    };
    expect(validateBackupPayload(invalidCardDefault).valid).toBe(false);

    const invalidArchivedDefault: BackupPayload = {
      ...validBackup,
      accounts: [
        {
          ...baseAccount,
          isDefault: true,
          isArchived: true,
        },
      ],
    };
    expect(validateBackupPayload(invalidArchivedDefault).valid).toBe(false);

    const invalidDupDefault: BackupPayload = {
      ...validBackup,
      accounts: [
        { ...baseAccount, id: 'd1', name: 'D1', isDefault: true, isArchived: false },
        { ...baseAccount, id: 'd2', name: 'D2', isDefault: true, isArchived: false },
      ],
    };
    expect(validateBackupPayload(invalidDupDefault).valid).toBe(false);

    // 4. Legacy V5 merge restore applies openingBalanceMinor once into 0-balance default and never double-counts on repeat merge
    await repos.backup.clearAllData();
    const legacyV5Merge: BackupPayload = {
      schemaVersion: 5,
      exportedAt: '2026-11-29T00:00:00.000Z',
      appVersion: '1.5.0',
      settings: {
        id: 1,
        currencyCode: 'INR',
        openingBalanceMinor: 60000,
        openingBalanceCurrencyCode: 'INR',
        theme: 'system',
        dateFormat: 'DD MMM YYYY',
        onboardingCompleted: true,
        profileName: 'Merge User',
        profileBio: null,
        profileAvatar: null,
        currencyInitialized: true,
        showHomeBudgetShortcut: false,
        gender: null,
        dateOfBirth: null,
        googleName: null,
        googleEmail: null,
        googleAvatarUrl: null,
        profileCompletedAt: null,
        updatedAt: '2026-11-29T00:00:00.000Z',
      },
      categories: [],
      tags: [],
      paymentMethods: [],
      budgets: [],
      transactions: [
        {
          id: 'legacy-merge-tx-1',
          type: 'income',
          title: 'Initial Pay',
          amountMinor: 10000,
          currencyCode: 'INR',
          categoryId: 'cat-inc-salary',
          categoryNameSnapshot: 'Salary',
          paymentMethodId: 'pm-cash',
          paymentMethod: 'Cash',
          tagIds: [],
          transactionDate: '2026-11-29',
          note: null,
          createdAt: '2026-11-29T00:00:00.000Z',
          updatedAt: '2026-11-29T00:00:00.000Z',
        },
      ],
    };

    await repos.backup.restoreFromBackup(legacyV5Merge, 'merge');
    expect((await repos.accounts.getDefaultByCurrency('INR'))?.openingBalanceMinor).toBe(60000);
    // Repeat merge restore must NOT double-count openingBalanceMinor
    await repos.backup.restoreFromBackup(legacyV5Merge, 'merge');
    expect((await repos.accounts.getDefaultByCurrency('INR'))?.openingBalanceMinor).toBe(60000);

    // 5. Sync repository demotes incoming credit_card defaults cleanly
    await repos.sync.applyRemoteBundle({
      accounts: [
        {
          id: 'remote-bad-card',
          name: 'Remote Card',
          type: 'credit_card',
          isSavingsAccount: false,
          currencyCode: 'AUD',
          openingBalanceMinor: 0,
          openingDebtMinor: 3000,
          creditLimitMinor: 100000,
          icon: 'credit-card',
          color: '#EF4444',
          includeInNetWorth: true,
          isDefault: true,
          isArchived: false,
          sortOrder: 1,
          createdAt: '2026-11-29T00:00:00.000Z',
          updatedAt: '2026-11-29T00:00:00.000Z',
          deletedAt: null,
        },
      ],
      categories: [],
      paymentMethods: [],
      tags: [],
      transactionTags: [],
      budgets: [],
      transactions: [],
    });
    const pulledRemoteCard = await repos.accounts.getById('remote-bad-card');
    expect(pulledRemoteCard?.isDefault).toBe(false);
  });
});
