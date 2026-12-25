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
  calculateAccountBalanceSummary,
  calculateBudgetProgress,
  calculateCreditCardDebtMinor,
  calculatePeriodSummary,
  filterAndSortTransfers,
  summarizeCurrencyAccounts,
} from '@/services/calculations/financialCalculations';
import { ENTITY_PUSH_ORDER } from '@/services/sync/syncEngine';
import type { SyncOutboxRow } from '@/types/database';
import {
  getEligibleCreditCardsForRepayment,
  getEligibleTransferDestinationAccounts,
  getEligibleTransferSourceAccounts,
} from '@/utils/accountSelection';
import { validateBackupPayload, validateTransferInput } from '@/utils/validation';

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

describe('BinRo Stage 3 Transfers & Credit-Card Repayments (V9)', () => {
  let db: SqlDatabaseAdapter;
  let repos: Repositories;

  beforeEach(async () => {
    db = createBunSqliteAdapter();
    await runMigrations(db);
    repos = createRepositories(async () => db);
  });

  test('runs V9 migration cleanly and transfers funds Cash -> Bank -> Wallet -> Cash preserving net worth & excluding income/expense/reports/budgets', async () => {
    const version = await runMigrations(db);
    expect(version).toBe(12);

    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    await repos.accounts.update(cash.id, { openingBalanceMinor: 100000 }); // 1,000.00
    const bank = await repos.accounts.create({
      name: 'ICICI Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 50000, // 500.00
    });
    const wallet = await repos.accounts.create({
      name: 'Paytm Wallet',
      type: 'wallet',
      currencyCode: 'INR',
      openingBalanceMinor: 20000, // 200.00
    });

    // Seed baseline income & expense so reports/budgets have real activity
    await repos.transactions.create({
      type: 'income',
      title: 'Salary Bonus',
      amountMinor: 30000,
      currencyCode: 'INR',
      accountId: bank.id,
      categoryId: 'cat-inc-salary',
      categoryNameSnapshot: 'Salary',
      paymentMethodId: 'pm-bank',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-10',
    });
    await repos.transactions.create({
      type: 'expense',
      title: 'Groceries',
      amountMinor: 10000,
      currencyCode: 'INR',
      accountId: cash.id,
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethodId: 'pm-cash',
      paymentMethod: 'Cash',
      transactionDate: '2026-11-12',
    });
    const budget = await repos.budgets.upsert({
      amountMinor: 50000,
      currencyCode: 'INR',
      period: 'monthly',
      month: 11,
      year: 2026,
      categoryId: null,
    });

    const accountsBefore = await repos.accounts.getAll();
    const txsBefore = await repos.transactions.getAll();
    const cats = await repos.categories.getAll();

    const summaryBefore = summarizeCurrencyAccounts(accountsBefore, txsBefore, 'INR', []);
    const periodBefore = calculatePeriodSummary({
      transactions: txsBefore,
      categories: cats,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    const analyticsBefore = buildReportAnalytics({
      transactions: txsBefore,
      categories: cats,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      granularity: 'daily',
    });
    const budgetBefore = calculateBudgetProgress({
      budget,
      transactions: txsBefore,
      category: null,
      referenceDate: '2026-11-15',
    });

    // Cash (90,000 avail) -> Bank (+25,000)
    await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: cash.id,
      toAccountId: bank.id,
      amountMinor: 25000,
      currencyCode: 'INR',
      transferDate: '2026-11-14',
      note: 'Deposit cash',
    });
    // Bank (105,000 avail) -> Wallet (+15,000)
    await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: bank.id,
      toAccountId: wallet.id,
      amountMinor: 15000,
      currencyCode: 'INR',
      transferDate: '2026-11-15',
    });
    // Wallet (35,000 avail) -> Cash (+5,000)
    await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: wallet.id,
      toAccountId: cash.id,
      amountMinor: 5000,
      currencyCode: 'INR',
      transferDate: '2026-11-16',
    });

    const transfers = await repos.transfers.getAll();
    expect(transfers.length).toBe(3);

    const cashSummary = calculateAccountBalanceSummary(
      (await repos.accounts.getById(cash.id))!,
      txsBefore,
      transfers,
    );
    const bankSummary = calculateAccountBalanceSummary(
      (await repos.accounts.getById(bank.id))!,
      txsBefore,
      transfers,
    );
    const walletSummary = calculateAccountBalanceSummary(
      (await repos.accounts.getById(wallet.id))!,
      txsBefore,
      transfers,
    );

    expect(cashSummary.assetBalanceMinor).toBe(100000 - 10000 - 25000 + 5000); // 70,000
    expect(bankSummary.assetBalanceMinor).toBe(50000 + 30000 + 25000 - 15000); // 90,000
    expect(walletSummary.assetBalanceMinor).toBe(20000 + 15000 - 5000); // 30,000

    const summaryAfter = summarizeCurrencyAccounts(accountsBefore, txsBefore, 'INR', transfers);
    expect(summaryAfter.totalAssetsMinor).toBe(summaryBefore.totalAssetsMinor); // 190,000
    expect(summaryAfter.netPositionMinor).toBe(summaryBefore.netPositionMinor); // 190,000

    // Income, expenses, reports, and budgets are completely invariant
    const periodAfter = calculatePeriodSummary({
      transactions: txsBefore,
      categories: cats,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    const analyticsAfter = buildReportAnalytics({
      transactions: txsBefore,
      categories: cats,
      currencyCode: 'INR',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      granularity: 'daily',
    });
    const budgetAfter = calculateBudgetProgress({
      budget,
      transactions: txsBefore,
      category: null,
      referenceDate: '2026-11-15',
    });

    expect(periodAfter).toEqual(periodBefore);
    expect(analyticsAfter).toEqual(analyticsBefore);
    expect(budgetAfter).toEqual(budgetBefore);
  });

  test('rejects invalid normal transfers (<=0, insufficient balance, same account, cross-currency, credit card involved, archived/deleted account)', async () => {
    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    await repos.accounts.update(cash.id, { openingBalanceMinor: 10000 });
    const bank = await repos.accounts.create({
      name: 'Bank INR',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 5000,
    });
    const usdBank = await repos.accounts.create({
      name: 'Bank USD',
      type: 'bank',
      currencyCode: 'USD',
      openingBalanceMinor: 10000,
    });
    const card = await repos.accounts.create({
      name: 'Visa Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 2000,
    });
    const archivedWallet = await repos.accounts.create({
      name: 'Old Wallet',
      type: 'wallet',
      currencyCode: 'INR',
      openingBalanceMinor: 5000,
    });
    await repos.accounts.archive(archivedWallet.id);

    const deletedWallet = await repos.accounts.create({
      name: 'Deleted Wallet',
      type: 'wallet',
      currencyCode: 'INR',
      openingBalanceMinor: 5000,
    });
    await repos.accounts.delete(deletedWallet.id);

    // <= 0 amounts
    expect(
      validateTransferInput({
        kind: 'transfer',
        fromAccountId: cash.id,
        toAccountId: bank.id,
        rawAmount: '0',
        currencyCode: 'INR',
        transferDate: '2026-11-29',
        availableSourceBalanceMinor: 10000,
      }).valid,
    ).toBe(false);
    await expectRejects(
      repos.transfers.create({
        kind: 'transfer',
        fromAccountId: cash.id,
        toAccountId: bank.id,
        amountMinor: 0,
        currencyCode: 'INR',
        transferDate: '2026-11-29',
      }),
    );

    // Insufficient source balance
    await expectRejects(
      repos.transfers.create({
        kind: 'transfer',
        fromAccountId: cash.id,
        toAccountId: bank.id,
        amountMinor: 10001,
        currencyCode: 'INR',
        transferDate: '2026-11-29',
      }),
      /Insufficient balance/i,
    );

    // Same account
    await expectRejects(
      repos.transfers.create({
        kind: 'transfer',
        fromAccountId: cash.id,
        toAccountId: cash.id,
        amountMinor: 1000,
        currencyCode: 'INR',
        transferDate: '2026-11-29',
      }),
    );

    // Cross-currency
    await expectRejects(
      repos.transfers.create({
        kind: 'transfer',
        fromAccountId: cash.id,
        toAccountId: usdBank.id,
        amountMinor: 1000,
        currencyCode: 'INR',
        transferDate: '2026-11-29',
      }),
      /currency/i,
    );

    // Credit card as source or destination of regular transfer
    await expectRejects(
      repos.transfers.create({
        kind: 'transfer',
        fromAccountId: card.id,
        toAccountId: bank.id,
        amountMinor: 500,
        currencyCode: 'INR',
        transferDate: '2026-11-29',
      }),
      /credit card/i,
    );
    await expectRejects(
      repos.transfers.create({
        kind: 'transfer',
        fromAccountId: bank.id,
        toAccountId: card.id,
        amountMinor: 500,
        currencyCode: 'INR',
        transferDate: '2026-11-29',
      }),
      /repayment|credit card/i,
    );

    // Archived and deleted accounts
    await expectRejects(
      repos.transfers.create({
        kind: 'transfer',
        fromAccountId: archivedWallet.id,
        toAccountId: bank.id,
        amountMinor: 500,
        currencyCode: 'INR',
        transferDate: '2026-11-29',
      }),
      /archived/i,
    );
    await expectRejects(
      repos.transfers.create({
        kind: 'transfer',
        fromAccountId: cash.id,
        toAccountId: archivedWallet.id,
        amountMinor: 500,
        currencyCode: 'INR',
        transferDate: '2026-11-29',
      }),
      /archived/i,
    );
    await expectRejects(
      repos.transfers.create({
        kind: 'transfer',
        fromAccountId: cash.id,
        toAccountId: deletedWallet.id,
        amountMinor: 500,
        currencyCode: 'INR',
        transferDate: '2026-11-29',
      }),
    );
  });

  test('supports credit card purchases + partial/full repayments, rejects over-repayment / zero debt / missing asset currency, and keeps net worth invariant', async () => {
    const bank = await repos.accounts.create({
      name: 'Salary Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 100000, // 1,000.00
    });
    const card = await repos.accounts.create({
      name: 'Amex Platinum',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 10000, // 100.00
      creditLimitMinor: 250000,
    });
    const zeroCard = await repos.accounts.create({
      name: 'Zero Debt Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 0,
    });
    const jpyCard = await repos.accounts.create({
      name: 'JPY Travel Card',
      type: 'credit_card',
      currencyCode: 'JPY',
      openingDebtMinor: 5000,
    });

    // Eligibility check for card-only currency (no JPY asset account)
    const allAccs = await repos.accounts.getAll();
    expect(getEligibleCreditCardsForRepayment(allAccs).length).toBe(3);
    expect(
      getEligibleTransferSourceAccounts(allAccs, { currencyCode: 'JPY' }).length,
    ).toBe(0);
    expect(
      getEligibleTransferDestinationAccounts(allAccs, { fromAccount: bank }).some(
        (a) => a.type === 'credit_card' || a.currencyCode !== 'INR',
      ),
    ).toBe(false);

    // Purchase on Amex adds to debt (10,000 + 25,000 = 35,000) and lowers net worth
    await repos.transactions.create({
      type: 'expense',
      title: 'Flight Ticket',
      amountMinor: 25000,
      currencyCode: 'INR',
      accountId: card.id,
      categoryId: 'cat-exp-travel',
      categoryNameSnapshot: 'Travel',
      paymentMethod: 'Card',
      transactionDate: '2026-11-15',
    });

    const txs = await repos.transactions.getAll();
    expect(calculateCreditCardDebtMinor(card, txs, [])).toBe(35000);
    const beforeRepayNetWorth = summarizeCurrencyAccounts(
      allAccs,
      txs,
      'INR',
      [],
    ).netPositionMinor; // 100,000 - 35,000 = 65,000
    expect(beforeRepayNetWorth).toBe(65000);

    // Reject over-repayment (> 35,000) & zero-debt repayment
    await expectRejects(
      repos.transfers.create({
        kind: 'credit_card_repayment',
        fromAccountId: bank.id,
        toAccountId: card.id,
        amountMinor: 35001,
        currencyCode: 'INR',
        transferDate: '2026-11-20',
      }),
      /exceed|outstanding credit card debt/i,
    );

    await expectRejects(
      repos.transfers.create({
        kind: 'credit_card_repayment',
        fromAccountId: bank.id,
        toAccountId: zeroCard.id,
        amountMinor: 100,
        currencyCode: 'INR',
        transferDate: '2026-11-20',
      }),
      /no outstanding debt/i,
    );

    // Partial repayment (15,000) -> Bank=85,000, Card Debt=20,000, Net Worth still 65,000!
    await repos.transfers.create({
      kind: 'credit_card_repayment',
      fromAccountId: bank.id,
      toAccountId: card.id,
      amountMinor: 15000,
      currencyCode: 'INR',
      transferDate: '2026-11-20',
    });
    let transfers = await repos.transfers.getAll();
    expect(calculateAccountAvailableBalanceMinor(bank, txs, transfers)).toBe(85000);
    expect(calculateCreditCardDebtMinor(card, txs, transfers)).toBe(20000);
    expect(summarizeCurrencyAccounts(allAccs, txs, 'INR', transfers).netPositionMinor).toBe(
      65000,
    );

    // Full repayment of remaining 20,000 -> Bank=65,000, Card Debt=0, Net Worth still 65,000!
    await repos.transfers.create({
      kind: 'credit_card_repayment',
      fromAccountId: bank.id,
      toAccountId: card.id,
      amountMinor: 20000,
      currencyCode: 'INR',
      transferDate: '2026-11-25',
    });
    transfers = await repos.transfers.getAll();
    expect(calculateAccountAvailableBalanceMinor(bank, txs, transfers)).toBe(65000);
    expect(calculateCreditCardDebtMinor(card, txs, transfers)).toBe(0);
    expect(summarizeCurrencyAccounts(allAccs, txs, 'INR', transfers).netPositionMinor).toBe(
      65000,
    );

    // Reject JPY card repayment from INR bank (cross currency)
    await expectRejects(
      repos.transfers.create({
        kind: 'credit_card_repayment',
        fromAccountId: bank.id,
        toAccountId: jpyCard.id,
        amountMinor: 1000,
        currencyCode: 'JPY',
        transferDate: '2026-11-25',
      }),
      /currency/i,
    );
  });

  test('supports atomic editing (using pre-transfer balance & historical archived account rules), soft deletion, and outbox enqueueing', async () => {
    const cashInitial = (await repos.accounts.getDefaultByCurrency('INR'))!;
    const cash = await repos.accounts.update(cashInitial.id, { openingBalanceMinor: 50000 });
    const bank = await repos.accounts.create({
      name: 'Axis Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 20000,
    });
    const archivedOther = await repos.accounts.create({
      name: 'Archived Wallet',
      type: 'wallet',
      currencyCode: 'INR',
      openingBalanceMinor: 10000,
    });

    await repos.sync.updateSyncState({
      linkedUserId: 'local',
      linkedUserEmail: null,
    });

    const tr = await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: cash.id,
      toAccountId: archivedOther.id,
      amountMinor: 30000,
      currencyCode: 'INR',
      transferDate: '2026-11-20',
      note: 'Initial',
    });

    // Archive destination after transfer exists
    await repos.accounts.archive(archivedOther.id);

    // Editing amount from 30,000 -> 45,000 succeeds because pre-transfer cash balance is 50,000
    // and keeping unchanged historical archived destination is allowed!
    const updated = await repos.transfers.update(tr.id, {
      amountMinor: 45000,
      note: 'Updated amount',
    });
    expect(updated.amountMinor).toBe(45000);
    expect(updated.note).toBe('Updated amount');

    // Editing amount to 50,001 fails & leaves existing 45,000 intact (atomic rollback)
    await expectRejects(
      repos.transfers.update(tr.id, { amountMinor: 50001 }),
      /Insufficient balance/i,
    );
    expect((await repos.transfers.getById(tr.id))?.amountMinor).toBe(45000);

    // Switching to another archived account is rejected
    const archivedSecond = await repos.accounts.create({
      name: 'Second Archived',
      type: 'wallet',
      currencyCode: 'INR',
    });
    await repos.accounts.archive(archivedSecond.id);
    await expectRejects(
      repos.transfers.update(tr.id, { toAccountId: archivedSecond.id }),
      /archived/i,
    );

    // Switching to active bank succeeds
    await repos.transfers.update(tr.id, { toAccountId: bank.id, amountMinor: 15000 });
    let allTransfers = await repos.transfers.getAll();
    expect(calculateAccountAvailableBalanceMinor(cash, [], allTransfers)).toBe(35000);
    expect(calculateAccountAvailableBalanceMinor(bank, [], allTransfers)).toBe(35000);

    // Soft-delete reverses balances, preserves deleted_at row, and queues outbox tombstone
    await repos.transfers.delete(tr.id);
    expect(await repos.transfers.getById(tr.id)).toBeNull();
    allTransfers = await repos.transfers.getAll();
    expect(allTransfers.length).toBe(0);
    expect(calculateAccountAvailableBalanceMinor(cash, [], allTransfers)).toBe(50000);
    expect(calculateAccountAvailableBalanceMinor(bank, [], allTransfers)).toBe(20000);

    const rawRow = await db.getFirstAsync<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM transfers WHERE id = ?',
      tr.id,
    );
    expect(rawRow?.deleted_at).toBeTruthy();

    const outbox = await repos.sync.getPendingOutbox('local', 50);
    expect(
      outbox.some(
        (item: SyncOutboxRow) => item.entity_type === 'transfer' && item.entity_id === tr.id,
      ),
    ).toBe(true);
    expect(ENTITY_PUSH_ORDER.indexOf('transfer')).toBeGreaterThan(
      ENTITY_PUSH_ORDER.indexOf('account'),
    );
  });

  test('enforces SQLite triggers, account delete/type-boundary guards (including tombstoned transfers), and non-destructive V8->V9 migration', async () => {
    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    await repos.accounts.update(cash.id, { openingBalanceMinor: 50000 });
    const wallet = await repos.accounts.create({
      name: 'Temp Wallet',
      type: 'wallet',
      currencyCode: 'INR',
    });
    const usdBank = await repos.accounts.create({
      name: 'USD Bank',
      type: 'bank',
      currencyCode: 'USD',
    });
    const card = await repos.accounts.create({
      name: 'Card One',
      type: 'credit_card',
      currencyCode: 'INR',
    });

    // SQLite trigger rejects cross-currency or card-to-card at raw SQL level
    const now = '2026-11-29T00:00:00.000Z';
    await expectRejects(
      db.runAsync(
        `INSERT INTO transfers (id, kind, from_account_id, to_account_id, amount_minor, currency_code, transfer_date, created_at, updated_at)
         VALUES ('bad-curr', 'transfer', ?, ?, 1000, 'INR', '2026-11-29', ?, ?)`,
        cash.id,
        usdBank.id,
        now,
        now,
      ),
    );

    await expectRejects(
      db.runAsync(
        `INSERT INTO transfers (id, kind, from_account_id, to_account_id, amount_minor, currency_code, transfer_date, created_at, updated_at)
         VALUES ('bad-kind', 'transfer', ?, ?, 1000, 'INR', '2026-11-29', ?, ?)`,
        cash.id,
        card.id,
        now,
        now,
      ),
    );

    // Transfer referencing wallet locks wallet deletion & card-boundary conversion even after transfer is soft-deleted
    const tr = await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: cash.id,
      toAccountId: wallet.id,
      amountMinor: 5000,
      currencyCode: 'INR',
      transferDate: '2026-11-29',
    });

    await expectRejects(repos.accounts.delete(wallet.id), /transfers/i);
    await expectRejects(
      repos.accounts.update(wallet.id, { type: 'credit_card' }),
      /credit card/i,
    );

    await repos.transfers.delete(tr.id);
    // Even after soft delete, tombstoned FK history still protects account deletion
    await expectRejects(repos.accounts.delete(wallet.id), /transfers/i);

    // Non-destructive V8 -> V9 upgrade test
    const v8Db = createBunSqliteAdapter();
    await v8Db.execAsync('PRAGMA foreign_keys = ON;');
    for (const m of MIGRATIONS.filter((item) => item.version <= 8)) {
      await m.up(v8Db);
      await v8Db.execAsync(`PRAGMA user_version = ${m.version};`);
    }
    const v8Repos = createRepositories(async () => v8Db);
    const v8Bank = await v8Repos.accounts.create({
      name: 'Pre-V9 Bank',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 80000,
    });
    const v8Tx = await v8Repos.transactions.create({
      type: 'expense',
      title: 'Pre-V9 Coffee',
      amountMinor: 500,
      currencyCode: 'INR',
      accountId: v8Bank.id,
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-20',
    });

    const upgradedVersion = await runMigrations(v8Db);
    expect(upgradedVersion).toBe(12);
    const v9Repos = createRepositories(async () => v8Db);
    expect((await v9Repos.accounts.getById(v8Bank.id))?.openingBalanceMinor).toBe(80000);
    expect((await v9Repos.transactions.getById(v8Tx.id))?.title).toBe('Pre-V9 Coffee');
    expect(await v9Repos.transfers.getAll()).toEqual([]);
  });

  test('supports Backup v7 export/restore (replace & merge), filterAndSortTransfers, remote bundle validation, and UI Stage 3 wiring', async () => {
    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    await repos.accounts.update(cash.id, { openingBalanceMinor: 100000 });
    const bank = await repos.accounts.create({
      name: 'SBI Savings',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 25000,
    });
    const card = await repos.accounts.create({
      name: 'SBI Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 12000,
    });

    const tr = await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: cash.id,
      toAccountId: bank.id,
      amountMinor: 20000,
      currencyCode: 'INR',
      transferDate: '2026-11-25',
      note: 'Reserve shift',
    });
    const rp = await repos.transfers.create({
      kind: 'credit_card_repayment',
      fromAccountId: bank.id,
      toAccountId: card.id,
      amountMinor: 5000,
      currencyCode: 'INR',
      transferDate: '2026-11-26',
      note: 'Card bill',
    });

    const filtered = filterAndSortTransfers({
      transfers: await repos.transfers.getAll(),
      accounts: await repos.accounts.getAll(),
      searchQuery: 'reserve',
      filters: {
        datePreset: 'all_time',
        selectedYears: [],
        customStartDate: '',
        customEndDate: '',
        categoryIds: [],
        paymentMethodIds: [],
        tagIds: [],
        currencyCode: 'all',
        sortBy: 'newest',
      },
    });
    expect(filtered.map((item) => item.id)).toEqual([tr.id]);

    // Backup V7 roundtrip
    const exported = await repos.backup.exportAll('3.0.0');
    expect(exported.schemaVersion).toBe(10);
    expect(exported.transfers?.length).toBe(2);
    expect(validateBackupPayload(exported).valid).toBe(true);

    // Invalid transfer payload in backup fails validation cleanly
    const badBackup = {
      ...exported,
      transfers: [
        {
          ...tr,
          fromAccountId: card.id,
        },
      ],
    };
    expect(validateBackupPayload(badBackup).valid).toBe(false);

    // Replace restore recovers both transfers accurately
    await repos.backup.clearAllData();
    expect(await repos.transfers.getAll()).toEqual([]);

    const replaceRes = await repos.backup.restoreFromBackup(exported, 'replace');
    expect(replaceRes.transfersInserted).toBe(2);
    expect(replaceRes.transfersSkipped).toBe(0);
    expect((await repos.transfers.getAll()).length).toBe(2);

    // Merge restore deduplicates cleanly
    const mergeRes = await repos.backup.restoreFromBackup(exported, 'merge');
    expect(mergeRes.transfersInserted).toBe(0);
    expect(mergeRes.transfersSkipped).toBe(2);

    // Remote bundle skips invalid cross-currency transfer while applying valid one
    const validRemoteId = 'remote-tr-valid-1';
    const badRemoteId = 'remote-tr-bad-currency';
    await repos.sync.updateSyncState({
      linkedUserId: 'user-stage3-sync',
      linkedUserEmail: 's3@example.com',
    });
    await repos.sync.applyRemoteBundle({
      accounts: [],
      categories: [],
      paymentMethods: [],
      tags: [],
      budgets: [],
      transactions: [],
      transfers: [
        {
          id: validRemoteId,
          kind: 'credit_card_repayment',
          fromAccountId: bank.id,
          toAccountId: card.id,
          amountMinor: 2000,
          currencyCode: 'INR',
          transferDate: '2026-11-28',
          note: 'Remote pay',
          createdAt: '2026-11-28T09:00:00.000Z',
          updatedAt: '2026-11-28T09:00:00.000Z',
          deletedAt: null,
        },
        {
          id: badRemoteId,
          kind: 'transfer',
          fromAccountId: cash.id,
          toAccountId: bank.id,
          amountMinor: 1000,
          currencyCode: 'USD', // mismatch
          transferDate: '2026-11-28',
          note: null,
          createdAt: '2026-11-28T09:00:00.000Z',
          updatedAt: '2026-11-28T09:00:00.000Z',
          deletedAt: null,
        },
      ],
      transactionTags: [],
    });
    expect((await repos.transfers.getById(validRemoteId))?.amountMinor).toBe(2000);
    expect(await repos.transfers.getById(badRemoteId)).toBeNull();
    expect((await repos.transfers.getById(rp.id))?.amountMinor).toBe(5000);

    // UI source wiring & duplicate-submit guards verification
    const repoRoot = process.cwd();
    const newScreen = fs.readFileSync(path.join(repoRoot, 'src/app/transfers/new.tsx'), 'utf8');
    const repayScreen = fs.readFileSync(path.join(repoRoot, 'src/app/transfers/repay.tsx'), 'utf8');
    const detailScreen = fs.readFileSync(path.join(repoRoot, 'src/app/transfers/[id].tsx'), 'utf8');
    const txTabScreen = fs.readFileSync(
      path.join(repoRoot, 'src/app/(tabs)/transactions.tsx'),
      'utf8',
    );
    const accDetailScreen = fs.readFileSync(
      path.join(repoRoot, 'src/app/accounts/[id].tsx'),
      'utf8',
    );

    expect(newScreen).toContain('savingRef.current');
    expect(repayScreen).toContain('savingRef.current');
    expect(detailScreen).toContain('savingRef.current');
    expect(repayScreen).toContain('Avail. credit');
    expect(detailScreen).toContain('label="Status"');
    expect(txTabScreen).toContain("value: 'transfers'");
    expect(txTabScreen).toContain('TransferRowItem');
    expect(accDetailScreen).toContain('Transfers & Repayments');
    expect(accDetailScreen).toContain('linkedTransfers.length');
  });

  test('handles 0-decimal (JPY) and 3-decimal (KWD) transfers/repayments, credit limit available credit updates, wallet repayment, cross-user guards, repeated delete safety, and LWW/tombstone sync', async () => {
    // 0-decimal currency (JPY)
    const jpyBank = await repos.accounts.create({
      name: 'MUFG Yen',
      type: 'bank',
      currencyCode: 'JPY',
      openingBalanceMinor: 50000,
    });
    const jpyCash = await repos.accounts.create({
      name: 'JPY Pocket',
      type: 'cash',
      currencyCode: 'JPY',
      openingBalanceMinor: 10000,
    });
    await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: jpyBank.id,
      toAccountId: jpyCash.id,
      amountMinor: 12500,
      currencyCode: 'JPY',
      transferDate: '2026-11-28',
    });
    let allTransfers = await repos.transfers.getAll();
    expect(calculateAccountAvailableBalanceMinor(jpyBank, [], allTransfers)).toBe(37500);
    expect(calculateAccountAvailableBalanceMinor(jpyCash, [], allTransfers)).toBe(22500);

    // 3-decimal currency (KWD) + credit card limit & over-limit purchase recovery
    const kwdWallet = await repos.accounts.create({
      name: 'KWD Wallet',
      type: 'wallet',
      currencyCode: 'KWD',
      openingBalanceMinor: 250000, // 250.000 KWD
    });
    const kwdCard = await repos.accounts.create({
      name: 'KWD Titanium',
      type: 'credit_card',
      currencyCode: 'KWD',
      openingDebtMinor: 100000, // 100.000 KWD
      creditLimitMinor: 150000, // 150.000 KWD
    });
    const initCardSummary = calculateAccountBalanceSummary(kwdCard, [], []);
    expect(Math.max(0, (initCardSummary.creditLimitMinor ?? 0) - initCardSummary.debtMinor)).toBe(
      50000,
    );

    // Purchase pushes debt to 170.000 (over limit -> available credit floors at 0)
    await repos.transactions.create({
      type: 'expense',
      title: 'Hotel Booking',
      amountMinor: 70000,
      currencyCode: 'KWD',
      accountId: kwdCard.id,
      categoryId: 'cat-exp-travel',
      categoryNameSnapshot: 'Travel',
      paymentMethod: 'Card',
      transactionDate: '2026-11-28',
    });
    const kwdTxs = await repos.transactions.getAll({ currencyCode: 'KWD' });
    const overLimitSummary = calculateAccountBalanceSummary(kwdCard, kwdTxs, []);
    expect(overLimitSummary.debtMinor).toBe(170000);
    expect(Math.max(0, (overLimitSummary.creditLimitMinor ?? 0) - overLimitSummary.debtMinor)).toBe(
      0,
    );

    // Wallet -> Card partial repayment (50.000 KWD) lowers debt to 120.000 -> available credit restores to 30.000
    const kwdRepay = await repos.transfers.create({
      kind: 'credit_card_repayment',
      fromAccountId: kwdWallet.id,
      toAccountId: kwdCard.id,
      amountMinor: 50000,
      currencyCode: 'KWD',
      transferDate: '2026-11-29',
    });
    allTransfers = await repos.transfers.getAll();
    const cardSummary = calculateAccountBalanceSummary(kwdCard, kwdTxs, allTransfers);
    expect(cardSummary.debtMinor).toBe(120000);
    expect(Math.max(0, (cardSummary.creditLimitMinor ?? 0) - cardSummary.debtMinor)).toBe(30000);
    expect(calculateAccountAvailableBalanceMinor(kwdWallet, kwdTxs, allTransfers)).toBe(200000);

    // Cross-user rejection when workspace is linked to user-owner-1
    await repos.sync.updateSyncState({
      linkedUserId: 'user-owner-1',
      linkedUserEmail: 'owner@example.com',
    });
    await expectRejects(
      repos.transfers.create({
        kind: 'transfer',
        fromAccountId: jpyBank.id,
        toAccountId: jpyCash.id,
        amountMinor: 1000,
        currencyCode: 'JPY',
        transferDate: '2026-11-29',
        ownerUserId: 'user-attacker-2',
      }),
      /another user/i,
    );
    await expectRejects(
      repos.transfers.update(kwdRepay.id, {
        amountMinor: 60000,
        ownerUserId: 'user-attacker-2',
      }),
      /another user/i,
    );

    // Repeated soft deletion is safe & idempotent
    await repos.transfers.delete(kwdRepay.id);
    await repos.transfers.delete(kwdRepay.id);
    expect(await repos.transfers.getById(kwdRepay.id)).toBeNull();
    allTransfers = await repos.transfers.getAll();
    expect(calculateAccountAvailableBalanceMinor(kwdWallet, kwdTxs, allTransfers)).toBe(250000);
    expect(calculateAccountBalanceSummary(kwdCard, kwdTxs, allTransfers).debtMinor).toBe(170000);

    // LWW remote bundle ignores stale remote updates and applies newer remote tombstone
    const liveTr = await repos.transfers.create({
      kind: 'transfer',
      fromAccountId: jpyCash.id,
      toAccountId: jpyBank.id,
      amountMinor: 2000,
      currencyCode: 'JPY',
      transferDate: '2026-11-29',
      note: 'Local newer',
    });
    await repos.sync.applyRemoteBundle({
      accounts: [],
      categories: [],
      paymentMethods: [],
      tags: [],
      budgets: [],
      transactions: [],
      transfers: [
        {
          ...liveTr,
          amountMinor: 9999,
          note: 'Stale remote',
          updatedAt: '2000-01-01T00:00:00.000Z',
          deletedAt: null,
        },
      ],
      transactionTags: [],
    });
    expect((await repos.transfers.getById(liveTr.id))?.amountMinor).toBe(2000);

    await repos.sync.applyRemoteBundle({
      accounts: [],
      categories: [],
      paymentMethods: [],
      tags: [],
      budgets: [],
      transactions: [],
      transfers: [
        {
          ...liveTr,
          updatedAt: '2099-01-01T00:00:00.000Z',
          deletedAt: '2099-01-01T00:00:00.000Z',
        },
      ],
      transactionTags: [],
    });
    expect(await repos.transfers.getById(liveTr.id)).toBeNull();
  });
});
