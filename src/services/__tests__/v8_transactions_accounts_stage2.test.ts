import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import { MIGRATIONS, runMigrations } from '@/database/migrations';
import { createRepositories } from '@/database/repositories/factory';
import {
  calculateAccountBalanceSummary,
  summarizeCurrencyAccounts,
} from '@/services/calculations/financialCalculations';
import type { BackupPayload } from '@/types/database';
import type { Account } from '@/types/models';
import {
  ACCOUNT_TYPE_LABELS,
  buildAccountPreferenceKey,
  getEligibleAccountsForTransaction,
  isAccountEligibleForTransaction,
  parseLastUsedAccountMap,
  resolvePreferredAccountForTransaction,
  resolveTransactionAccountDisplay,
} from '@/utils/accountSelection';
import { validateBackupPayload, validateTransactionInput } from '@/utils/validation';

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

describe('V8 Stage 2: Transaction-Account Integration', () => {
  let db: SqlDatabaseAdapter;
  let repos: ReturnType<typeof createRepositories>;

  beforeEach(async () => {
    db = createBunSqliteAdapter();
    await runMigrations(db);
    repos = createRepositories(async () => db);
  });

  test('1. assigns income transactions to Cash, Bank, and Digital Wallet and updates balances accurately', async () => {
    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    const bank = await repos.accounts.create({
      name: 'HDFC Savings',
      type: 'bank',
      isSavingsAccount: true,
      currencyCode: 'INR',
      openingBalanceMinor: 50000,
    });
    const wallet = await repos.accounts.create({
      name: 'Paytm Wallet',
      type: 'wallet',
      currencyCode: 'INR',
      openingBalanceMinor: 10000,
    });

    const txCash = await repos.transactions.create({
      type: 'income',
      title: 'Cash Bonus',
      amountMinor: 20000,
      currencyCode: 'INR',
      accountId: cash.id,
      requireExplicitAccount: true,
      categoryId: 'cat-inc-other',
      categoryNameSnapshot: 'Other Income',
      paymentMethod: 'Cash',
      transactionDate: '2026-11-28',
    });
    const txBank = await repos.transactions.create({
      type: 'income',
      title: 'Salary',
      amountMinor: 150000,
      currencyCode: 'INR',
      accountId: bank.id,
      requireExplicitAccount: true,
      categoryId: 'cat-inc-salary',
      categoryNameSnapshot: 'Salary',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-28',
    });
    const txWallet = await repos.transactions.create({
      type: 'income',
      title: 'Cashback Reward',
      amountMinor: 5000,
      currencyCode: 'INR',
      accountId: wallet.id,
      requireExplicitAccount: true,
      categoryId: 'cat-inc-other',
      categoryNameSnapshot: 'Other Income',
      paymentMethod: 'UPI',
      transactionDate: '2026-11-28',
    });

    expect(txCash.accountId).toBe(cash.id);
    expect(txBank.accountId).toBe(bank.id);
    expect(txWallet.accountId).toBe(wallet.id);

    const allTxs = await repos.transactions.getAll();
    const allAccounts = await repos.accounts.getAll();
    expect(calculateAccountBalanceSummary(cash, allTxs).assetBalanceMinor).toBe(20000);
    expect(calculateAccountBalanceSummary(bank, allTxs).assetBalanceMinor).toBe(200000);
    expect(calculateAccountBalanceSummary(wallet, allTxs).assetBalanceMinor).toBe(15000);

    const summary = summarizeCurrencyAccounts(allAccounts, allTxs, 'INR');
    expect(summary.totalAssetsMinor).toBe(235000);
    expect(summary.totalDebtMinor).toBe(0);
    expect(summary.netPositionMinor).toBe(235000);
  });

  test('2. assigns expense transactions to Cash, Bank, Digital Wallet, and Credit Card cleanly', async () => {
    const initialCash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    const cash = await repos.accounts.update(initialCash.id, { openingBalanceMinor: 30000 });
    const bank = await repos.accounts.create({
      name: 'ICICI Checking',
      type: 'bank',
      currencyCode: 'INR',
      openingBalanceMinor: 100000,
    });
    const wallet = await repos.accounts.create({
      name: 'Amazon Pay',
      type: 'wallet',
      currencyCode: 'INR',
      openingBalanceMinor: 25000,
    });
    const card = await repos.accounts.create({
      name: 'Axis Magnus',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 5000,
      creditLimitMinor: 300000,
    });

    await repos.transactions.create({
      type: 'expense',
      title: 'Coffee',
      amountMinor: 3000,
      currencyCode: 'INR',
      accountId: cash.id,
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Cash',
      transactionDate: '2026-11-28',
    });
    await repos.transactions.create({
      type: 'expense',
      title: 'Electricity',
      amountMinor: 15000,
      currencyCode: 'INR',
      accountId: bank.id,
      categoryId: 'cat-exp-bills',
      categoryNameSnapshot: 'Utilities',
      paymentMethod: 'Bank Transfer',
      transactionDate: '2026-11-28',
    });
    await repos.transactions.create({
      type: 'expense',
      title: 'Cab',
      amountMinor: 4000,
      currencyCode: 'INR',
      accountId: wallet.id,
      categoryId: 'cat-exp-transport',
      categoryNameSnapshot: 'Transport',
      paymentMethod: 'UPI',
      transactionDate: '2026-11-28',
    });
    await repos.transactions.create({
      type: 'expense',
      title: 'Hotel',
      amountMinor: 40000,
      currencyCode: 'INR',
      accountId: card.id,
      categoryId: 'cat-exp-travel',
      categoryNameSnapshot: 'Travel',
      paymentMethod: 'Card',
      transactionDate: '2026-11-28',
    });

    const allTxs = await repos.transactions.getAll();
    const allAccounts = await repos.accounts.getAll();
    expect(calculateAccountBalanceSummary(cash, allTxs).assetBalanceMinor).toBe(27000);
    expect(calculateAccountBalanceSummary(bank, allTxs).assetBalanceMinor).toBe(85000);
    expect(calculateAccountBalanceSummary(wallet, allTxs).assetBalanceMinor).toBe(21000);
    expect(calculateAccountBalanceSummary(card, allTxs).debtMinor).toBe(45000);
    expect(calculateAccountBalanceSummary(card, allTxs).assetBalanceMinor).toBe(0);

    const summary = summarizeCurrencyAccounts(allAccounts, allTxs, 'INR');
    expect(summary.totalAssetsMinor).toBe(133000);
    expect(summary.totalDebtMinor).toBe(45000);
    expect(summary.netPositionMinor).toBe(88000);
  });

  test('3. rejects credit-card income in repository and UI eligibility helpers', async () => {
    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    const card = await repos.accounts.create({
      name: 'SBI Card',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 1000,
      creditLimitMinor: 100000,
    });

    await expectRejects(() =>
      repos.transactions.create({
        type: 'income',
        title: 'Invalid Card Income',
        amountMinor: 5000,
        currencyCode: 'INR',
        accountId: card.id,
        categoryId: 'cat-inc-other',
        categoryNameSnapshot: 'Other Income',
        paymentMethod: 'Card',
        transactionDate: '2026-11-28',
      }),
    );

    // Updating an existing expense on card -> type 'income' without switching away from card is rejected
    const cardExpense = await repos.transactions.create({
      type: 'expense',
      title: 'Card Dinner',
      amountMinor: 2500,
      currencyCode: 'INR',
      accountId: card.id,
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-11-28',
    });
    await expectRejects(() =>
      repos.transactions.update(cardExpense.id, { type: 'income' }),
    );

    // Updating an existing Cash income -> moving onto a credit card is rejected
    const cashIncome = await repos.transactions.create({
      type: 'income',
      title: 'Cash Salary',
      amountMinor: 9000,
      currencyCode: 'INR',
      accountId: cash.id,
      categoryId: 'cat-inc-salary',
      categoryNameSnapshot: 'Salary',
      paymentMethod: 'Cash',
      transactionDate: '2026-11-28',
    });
    await expectRejects(() =>
      repos.transactions.update(cashIncome.id, { accountId: card.id }),
    );

    // UI selection filters exclude credit_card for income but include it for expense
    expect(
      isAccountEligibleForTransaction(card, { type: 'income', currencyCode: 'INR' }),
    ).toBe(false);
    expect(
      isAccountEligibleForTransaction(card, { type: 'expense', currencyCode: 'INR' }),
    ).toBe(true);
    const incomeEligible = getEligibleAccountsForTransaction([cash, card], {
      type: 'income',
      currencyCode: 'INR',
    });
    expect(incomeEligible.map((a) => a.id)).toEqual([cash.id]);
  });

  test('4. rejects credit-card income, null account_id, and currency mismatches at SQLite trigger level', async () => {
    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    const card = await repos.accounts.create({
      name: 'Raw SQL Card',
      type: 'credit_card',
      currencyCode: 'INR',
    });
    const usdBank = await repos.accounts.create({
      name: 'USD Checking',
      type: 'bank',
      currencyCode: 'USD',
    });

    const now = '2026-11-29T00:00:00.000Z';

    // Raw SQL INSERT of income on credit card -> blocked by trg_transactions_no_credit_card_income_insert
    await expectRejects(() =>
      db.runAsync(
        `INSERT INTO transactions (
          id, type, title, amount_minor, currency_code, account_id, category_id,
          category_name_snapshot, payment_method_id, payment_method, transaction_date,
          note, deleted_at, created_at, updated_at
        ) VALUES ('raw-cc-inc', 'income', 'Illegal', 1000, 'INR', ?, NULL, 'Other', NULL, 'Card', '2026-11-29', NULL, NULL, ?, ?)`,
        card.id,
        now,
        now,
      ),
    );

    // Raw SQL INSERT with NULL / empty account_id -> blocked by trg_transactions_require_account_insert
    await expectRejects(() =>
      db.runAsync(
        `INSERT INTO transactions (
          id, type, title, amount_minor, currency_code, account_id, category_id,
          category_name_snapshot, payment_method_id, payment_method, transaction_date,
          note, deleted_at, created_at, updated_at
        ) VALUES ('raw-null-acc', 'expense', 'NoAcc', 1000, 'INR', NULL, NULL, 'Food', NULL, 'Cash', '2026-11-29', NULL, NULL, ?, ?)`,
        now,
        now,
      ),
    );
    await expectRejects(() =>
      db.runAsync(
        `INSERT INTO transactions (
          id, type, title, amount_minor, currency_code, account_id, category_id,
          category_name_snapshot, payment_method_id, payment_method, transaction_date,
          note, deleted_at, created_at, updated_at
        ) VALUES ('raw-empty-acc', 'expense', 'EmptyAcc', 1000, 'INR', '   ', NULL, 'Food', NULL, 'Cash', '2026-11-29', NULL, NULL, ?, ?)`,
        now,
        now,
      ),
    );

    // Raw SQL INSERT with mismatched currency -> blocked by trg_transactions_currency_match_insert
    await expectRejects(() =>
      db.runAsync(
        `INSERT INTO transactions (
          id, type, title, amount_minor, currency_code, account_id, category_id,
          category_name_snapshot, payment_method_id, payment_method, transaction_date,
          note, deleted_at, created_at, updated_at
        ) VALUES ('raw-cur-mismatch', 'expense', 'Mismatch', 1000, 'INR', ?, NULL, 'Food', NULL, 'Bank', '2026-11-29', NULL, NULL, ?, ?)`,
        usdBank.id,
        now,
        now,
      ),
    );

    // Raw SQL UPDATE flipping valid expense to income on card -> blocked by trg_transactions_no_credit_card_income_update
    const validCardExp = await repos.transactions.create({
      type: 'expense',
      title: 'Card Coffee',
      amountMinor: 500,
      currencyCode: 'INR',
      accountId: card.id,
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-11-29',
    });
    await expectRejects(() =>
      db.runAsync(
        "UPDATE transactions SET type = 'income' WHERE id = ?",
        validCardExp.id,
      ),
    );

    // Soft-deleting a transaction must remain allowed
    await repos.transactions.delete(validCardExp.id);
    expect(await repos.transactions.getById(validCardExp.id)).toBeNull();
    expect(cash.id).toBeTruthy();
  });

  test('5 & 6. rejects missing, deleted, archived, cross-user, and cross-currency accounts while preserving historical archived links on edit', async () => {
    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    const tempWallet = await repos.accounts.create({
      name: 'Old Wallet',
      type: 'wallet',
      currencyCode: 'INR',
      openingBalanceMinor: 8000,
    });
    const anotherWallet = await repos.accounts.create({
      name: 'Archived Spare',
      type: 'wallet',
      currencyCode: 'INR',
    });
    await repos.accounts.archive(anotherWallet.id);
    const usdAccount = await repos.accounts.create({
      name: 'US Bank',
      type: 'bank',
      currencyCode: 'USD',
    });
    const deletableWallet = await repos.accounts.create({
      name: 'Deletable',
      type: 'wallet',
      currencyCode: 'INR',
    });
    await repos.accounts.delete(deletableWallet.id);

    // Missing explicit accounts rejected by repo & validation
    await expectRejects(() =>
      repos.transactions.create({
        type: 'expense',
        title: 'Null Account',
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: null,
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethod: 'Cash',
        transactionDate: '2026-11-29',
      }),
    );
    await expectRejects(() =>
      repos.transactions.create({
        type: 'expense',
        title: 'Blank Account',
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: ' ',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethod: 'Cash',
        transactionDate: '2026-11-29',
      }),
    );
    await expectRejects(() =>
      repos.transactions.create({
        type: 'expense',
        title: 'Required Explicit Missing',
        amountMinor: 1000,
        currencyCode: 'INR',
        requireExplicitAccount: true,
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethod: 'Cash',
        transactionDate: '2026-11-29',
      }),
    );
    expect(
      validateTransactionInput({
        type: 'expense',
        title: 'UI Missing Account',
        rawAmount: '10',
        currencyCode: 'INR',
        accountId: null,
        requireAccount: true,
        categoryId: 'cat-exp-food',
        transactionDate: '2026-11-29',
        paymentMethod: 'Cash',
      }).valid,
    ).toBe(false);

    // Deleted account rejected
    await expectRejects(() =>
      repos.transactions.create({
        type: 'expense',
        title: 'Deleted Account',
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: deletableWallet.id,
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethod: 'Cash',
        transactionDate: '2026-11-29',
      }),
    );

    // Archived account rejected for new transaction
    await expectRejects(() =>
      repos.transactions.create({
        type: 'expense',
        title: 'Archived Account',
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: anotherWallet.id,
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethod: 'Cash',
        transactionDate: '2026-11-29',
      }),
    );

    // Cross-currency account rejected
    await expectRejects(() =>
      repos.transactions.create({
        type: 'expense',
        title: 'Currency Mismatch',
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: usdAccount.id,
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethod: 'Bank',
        transactionDate: '2026-11-29',
      }),
    );

    // Ownership mismatch rejected when workspace is linked to user A and caller claims user B
    await db.runAsync(
      "UPDATE sync_state SET linked_user_id = 'user-owner-a' WHERE id = 1",
    );
    await expectRejects(() =>
      repos.transactions.create({
        type: 'expense',
        title: 'Other User',
        amountMinor: 1000,
        currencyCode: 'INR',
        accountId: cash.id,
        ownerUserId: 'user-other-b',
        categoryId: 'cat-exp-food',
        categoryNameSnapshot: 'Food & Drink',
        paymentMethod: 'Cash',
        transactionDate: '2026-11-29',
      }),
    );
    await db.runAsync('UPDATE sync_state SET linked_user_id = NULL WHERE id = 1');

    // Create valid tx on tempWallet, then archive tempWallet -> reading & editing title preserves tempWallet!
    const historicalTx = await repos.transactions.create({
      type: 'expense',
      title: 'Old Wallet Metro',
      amountMinor: 1200,
      currencyCode: 'INR',
      accountId: tempWallet.id,
      categoryId: 'cat-exp-transport',
      categoryNameSnapshot: 'Transport',
      paymentMethod: 'UPI',
      transactionDate: '2026-11-25',
    });
    await repos.accounts.archive(tempWallet.id);

    const editedSameAccount = await repos.transactions.update(historicalTx.id, {
      title: 'Old Wallet Metro Updated',
      note: 'Historical edit preserves archived account',
    });
    expect(editedSameAccount.accountId).toBe(tempWallet.id);
    expect(editedSameAccount.title).toBe('Old Wallet Metro Updated');

    // Reassigning to a DIFFERENT archived account is still rejected
    await expectRejects(() =>
      repos.transactions.update(historicalTx.id, { accountId: anotherWallet.id }),
    );
  });

  test('7 & 8. remembers last-used account per (type, currency) and falls back cleanly when invalid or missing default', async () => {
    const inrCash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    const inrBank = await repos.accounts.create({
      name: 'HDFC Bank',
      type: 'bank',
      currencyCode: 'INR',
    });
    const inrCard = await repos.accounts.create({
      name: 'HDFC Millennia',
      type: 'credit_card',
      currencyCode: 'INR',
    });
    const usdCash = await repos.accounts.create({
      name: 'USD Cash',
      type: 'cash',
      currencyCode: 'USD',
      isDefault: true,
    });
    const usdBank = await repos.accounts.create({
      name: 'Chase Checking',
      type: 'bank',
      currencyCode: 'USD',
    });

    const prefs: Record<string, string> = {
      [buildAccountPreferenceKey('income', 'INR')]: inrBank.id,
      [buildAccountPreferenceKey('expense', 'INR')]: inrCard.id,
      [buildAccountPreferenceKey('expense', 'USD')]: usdBank.id,
    };

    const parsedPrefs = parseLastUsedAccountMap(JSON.stringify(prefs));
    expect(parsedPrefs['income:INR']).toBe(inrBank.id);
    expect(parsedPrefs['expense:INR']).toBe(inrCard.id);
    expect(parsedPrefs['expense:USD']).toBe(usdBank.id);

    const allAccounts = await repos.accounts.getAll({ includeArchived: true });

    // 1. Uses separate remembered accounts by (type, currency)
    expect(
      resolvePreferredAccountForTransaction({
        accounts: allAccounts,
        type: 'income',
        currencyCode: 'INR',
        lastUsedAccountByTypeCurrency: parsedPrefs,
      })?.id,
    ).toBe(inrBank.id);

    expect(
      resolvePreferredAccountForTransaction({
        accounts: allAccounts,
        type: 'expense',
        currencyCode: 'INR',
        lastUsedAccountByTypeCurrency: parsedPrefs,
      })?.id,
    ).toBe(inrCard.id);

    expect(
      resolvePreferredAccountForTransaction({
        accounts: allAccounts,
        type: 'expense',
        currencyCode: 'USD',
        lastUsedAccountByTypeCurrency: parsedPrefs,
      })?.id,
    ).toBe(usdBank.id);

    // 2. No preference for income:USD -> falls back to USD default Cash (not INR, not USD non-default)
    expect(
      resolvePreferredAccountForTransaction({
        accounts: allAccounts,
        type: 'income',
        currencyCode: 'USD',
        lastUsedAccountByTypeCurrency: parsedPrefs,
      })?.id,
    ).toBe(usdCash.id);

    // 3. Invalid preference: credit card stored under income:INR -> falls back to eligible INR default Cash
    const invalidIncomePrefs = {
      'income:INR': inrCard.id,
      'expense:INR': 'nonexistent-deleted-id',
      'expense:USD': usdBank.id,
    };
    expect(
      resolvePreferredAccountForTransaction({
        accounts: allAccounts,
        type: 'income',
        currencyCode: 'INR',
        lastUsedAccountByTypeCurrency: invalidIncomePrefs,
      })?.id,
    ).toBe(inrCash.id);
    expect(
      resolvePreferredAccountForTransaction({
        accounts: allAccounts,
        type: 'expense',
        currencyCode: 'INR',
        lastUsedAccountByTypeCurrency: invalidIncomePrefs,
      })?.id,
    ).toBe(inrCash.id);

    // 4. Archived remembered account -> falls back to eligible default
    await repos.accounts.archive(usdBank.id);
    const afterArchiveAccounts = await repos.accounts.getAll({ includeArchived: true });
    expect(
      resolvePreferredAccountForTransaction({
        accounts: afterArchiveAccounts,
        type: 'expense',
        currencyCode: 'USD',
        lastUsedAccountByTypeCurrency: parsedPrefs,
      })?.id,
    ).toBe(usdCash.id);

    // 5. Wrong-currency remembered account -> falls back to eligible default
    const crossCurrencyPrefs = { 'income:USD': inrBank.id };
    expect(
      resolvePreferredAccountForTransaction({
        accounts: afterArchiveAccounts,
        type: 'income',
        currencyCode: 'USD',
        lastUsedAccountByTypeCurrency: crossCurrencyPrefs,
      })?.id,
    ).toBe(usdCash.id);

    // 6. Currency with ONLY a credit card & no default account for income -> returns null (never silently picks credit card or other currency)
    const jpyCard = await repos.accounts.create({
      name: 'JCB Card',
      type: 'credit_card',
      currencyCode: 'JPY',
    });
    expect(
      resolvePreferredAccountForTransaction({
        accounts: [...afterArchiveAccounts, jpyCard],
        type: 'income',
        currencyCode: 'JPY',
        lastUsedAccountByTypeCurrency: {},
      }),
    ).toBeNull();
  });

  test('9. formats associated account labels safely across active, archived, missing, and deleted references without currency guessing', async () => {
    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    const wallet = await repos.accounts.create({
      name: 'Legacy Paytm',
      type: 'wallet',
      currencyCode: 'INR',
    });
    await repos.accounts.archive(wallet.id);
    const archivedWallet = (await repos.accounts.getById(wallet.id))!;

    const accountMap = new Map<string, Account>([
      [cash.id, cash],
      [archivedWallet.id, archivedWallet],
    ]);

    expect(ACCOUNT_TYPE_LABELS.wallet).toBe('Digital Wallet');

    const activeDisplay = resolveTransactionAccountDisplay(cash.id, accountMap);
    expect(activeDisplay.displayName).toBe('Cash');
    expect(activeDisplay.detailLabel).toBe('Cash · Cash');
    expect(activeDisplay.isMissing).toBe(false);

    const archivedDisplay = resolveTransactionAccountDisplay(archivedWallet.id, accountMap);
    expect(archivedDisplay.displayName).toBe('Legacy Paytm (Archived)');
    expect(archivedDisplay.detailLabel).toBe('Legacy Paytm · Digital Wallet (Archived)');
    expect(archivedDisplay.isArchived).toBe(true);

    // Missing / deleted references never crash and never fall back to Cash by currency
    const deletedDisplay = resolveTransactionAccountDisplay('deleted-acc-id', accountMap);
    expect(deletedDisplay.displayName).toBe('Deleted Account');
    expect(deletedDisplay.isMissing).toBe(true);
    expect(deletedDisplay.account).toBeNull();

    const missingDisplay = resolveTransactionAccountDisplay(null, accountMap);
    expect(missingDisplay.displayName).toBe('Unavailable Account');
    expect(missingDisplay.isMissing).toBe(true);

    // Verify UI wiring in TransactionRowItem, (tabs)/transactions.tsx, (tabs)/index.tsx, and transactions/[id].tsx
    const repoRoot = path.resolve(process.cwd());
    const rowFile = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'transactions', 'TransactionRowItem.tsx'),
      'utf8',
    );
    const txTabFile = fs.readFileSync(
      path.join(repoRoot, 'src', 'app', '(tabs)', 'transactions.tsx'),
      'utf8',
    );
    const detailFile = fs.readFileSync(
      path.join(repoRoot, 'src', 'app', 'transactions', '[id].tsx'),
      'utf8',
    );
    expect(rowFile).toContain('resolveTransactionAccountDisplay');
    expect(txTabFile).toContain('showAccountLabel');
    expect(detailFile).toContain('label="Account"');
  });

  test('10. editing transaction account assignment preserves ID/category/tags/PM, recalculates balances, and avoids duplicate outbox entries', async () => {
    const initialCash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    const cash = await repos.accounts.update(initialCash.id, { openingBalanceMinor: 50000 });
    const card = await repos.accounts.create({
      name: 'ICICI Coral',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 2000,
      creditLimitMinor: 200000,
    });
    const tag1 = await repos.tags.create({ name: 'TravelTag', color: '#2563EB' });

    await db.runAsync(
      "UPDATE sync_state SET linked_user_id = 'user-edit-1', linked_user_email = 'edit@example.com' WHERE id = 1",
    );

    const created = await repos.transactions.create({
      type: 'expense',
      title: 'Flight Ticket',
      amountMinor: 12000,
      currencyCode: 'INR',
      accountId: cash.id,
      categoryId: 'cat-exp-travel',
      categoryNameSnapshot: 'Travel',
      paymentMethodId: 'pm-card',
      paymentMethod: 'Card',
      tagIds: [tag1.id],
      transactionDate: '2026-11-28',
      note: 'Booked online',
    });

    // Clear initial outbox entries to isolate the edit operation
    await db.runAsync('DELETE FROM sync_outbox');

    const updated = await repos.transactions.update(created.id, {
      accountId: card.id,
    });

    expect(updated.id).toBe(created.id);
    expect(updated.accountId).toBe(card.id);
    expect(updated.categoryId).toBe('cat-exp-travel');
    expect(updated.categoryNameSnapshot).toBe('Travel');
    expect(updated.paymentMethodId).toBe('pm-card');
    expect(updated.paymentMethod).toBe('Card');
    expect(updated.tagIds).toEqual([tag1.id]);

    const allTxs = await repos.transactions.getAll();
    expect(allTxs.length).toBe(1);
    expect(calculateAccountBalanceSummary(cash, allTxs).assetBalanceMinor).toBe(50000);
    expect(calculateAccountBalanceSummary(card, allTxs).debtMinor).toBe(14000);

    const outbox = await repos.sync.getPendingOutbox('user-edit-1', 50);
    const txOutbox = outbox.filter(
      (item) => item.entity_type === 'transaction' && item.entity_id === created.id,
    );
    expect(txOutbox.length).toBe(1);
    expect(txOutbox[0].operation).toBe('upsert');
  });

  test('11. deleting a transaction recalculates account balances & dashboard totals and preserves tombstone sync', async () => {
    const cash = (await repos.accounts.getDefaultByCurrency('INR'))!;
    await repos.accounts.update(cash.id, { openingBalanceMinor: 40000 });
    const card = await repos.accounts.create({
      name: 'HDFC Regalia',
      type: 'credit_card',
      currencyCode: 'INR',
      openingDebtMinor: 3000,
    });

    await db.runAsync(
      "UPDATE sync_state SET linked_user_id = 'user-del-1', linked_user_email = 'del@example.com' WHERE id = 1",
    );

    const tx = await repos.transactions.create({
      type: 'expense',
      title: 'Electronics',
      amountMinor: 15000,
      currencyCode: 'INR',
      accountId: card.id,
      categoryId: 'cat-exp-shopping',
      categoryNameSnapshot: 'Shopping',
      paymentMethod: 'Card',
      transactionDate: '2026-11-28',
    });

    let accounts = await repos.accounts.getAll();
    let txs = await repos.transactions.getAll();
    expect(calculateAccountBalanceSummary(card, txs).debtMinor).toBe(18000);
    expect(summarizeCurrencyAccounts(accounts, txs, 'INR').netPositionMinor).toBe(22000);

    await repos.transactions.delete(tx.id);

    accounts = await repos.accounts.getAll();
    txs = await repos.transactions.getAll();
    expect(txs.length).toBe(0);
    expect(calculateAccountBalanceSummary(card, txs).debtMinor).toBe(3000);
    expect(summarizeCurrencyAccounts(accounts, txs, 'INR').netPositionMinor).toBe(37000);

    const tombstoneRow = await db.getFirstAsync<{
      deleted_at: string | null;
      account_id: string | null;
    }>('SELECT deleted_at, account_id FROM transactions WHERE id = ?', tx.id);
    expect(tombstoneRow?.deleted_at).not.toBeNull();
    expect(tombstoneRow?.account_id).toBe(card.id);

    const outbox = await repos.sync.getPendingOutbox('user-del-1', 50);
    const deleteEntry = outbox.find(
      (item) => item.entity_type === 'transaction' && item.entity_id === tx.id,
    );
    expect(deleteEntry?.operation).toBe('delete');
  });

  test('12 & 13. preserves V1 upgrade/restore behavior under V8 triggers and safeguards remote bundles', async () => {
    // A. Simulate V1 -> V8 upgrade
    const v1Db = createBunSqliteAdapter();
    await v1Db.execAsync('PRAGMA foreign_keys = ON;');
    for (const m of MIGRATIONS.filter((item) => item.version <= 1)) {
      await m.up(v1Db);
      await v1Db.execAsync(`PRAGMA user_version = ${m.version};`);
    }
    const now = '2026-10-01T10:00:00.000Z';
    await v1Db.runAsync(
      "UPDATE app_settings SET currency_code = 'INR', opening_balance_minor = 12000, theme = 'system', date_format = 'DD MMM YYYY', onboarding_completed = 1 WHERE id = 1",
    );
    await v1Db.runAsync(
      "INSERT INTO transactions (id, type, title, amount_minor, category_id, category_name_snapshot, payment_method, transaction_date, note, created_at, updated_at) VALUES ('v1-keep-1', 'expense', 'V1 Coffee', 400, NULL, 'Food', 'Cash', '2026-10-02', NULL, ?, ?)",
      now,
      now,
    );

    const version = await runMigrations(v1Db);
    expect(version).toBe(11);

    const upgradedRepos = createRepositories(async () => v1Db);
    const v1Tx = await upgradedRepos.transactions.getById('v1-keep-1');
    expect(v1Tx?.accountId).toBe('acc-default-inr');

    // Legacy V1 DTO create (omitting accountId) still assigns eligible default Cash account
    const v1CompatTx = await upgradedRepos.transactions.create({
      type: 'income',
      title: 'V1 DTO Income',
      amountMinor: 5000,
      currencyCode: 'INR',
      categoryId: 'cat-inc-other',
      categoryNameSnapshot: 'Other Income',
      paymentMethod: 'Cash',
      transactionDate: '2026-11-29',
    });
    expect(v1CompatTx.accountId).toBe('acc-default-inr');

    // B. Simulate remote bundle pulling a mismatched-currency or card-income anomaly -> safely repaired to Cash default
    const card = await repos.accounts.create({
      name: 'Remote Card',
      type: 'credit_card',
      currencyCode: 'INR',
    });
    await repos.sync.applyRemoteBundle({
      categories: [],
      paymentMethods: [],
      tags: [],
      transactionTags: [],
      budgets: [],
      transactions: [
        {
          id: 'remote-bad-cc-inc',
          type: 'income',
          title: 'Corrupt Card Income',
          amountMinor: 2000,
          currencyCode: 'INR',
          accountId: card.id,
          categoryId: 'cat-inc-other',
          categoryNameSnapshot: 'Other Income',
          paymentMethodId: null,
          paymentMethod: 'Card',
          transactionDate: '2026-11-29',
          note: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      ],
    });
    const repairedRemoteTx = await repos.transactions.getById('remote-bad-cc-inc');
    expect(repairedRemoteTx?.accountId).toBe('acc-default-inr');

    // C. Legacy V5 backup restores cleanly under V8 triggers
    const legacyV5Backup: BackupPayload = {
      schemaVersion: 5,
      exportedAt: '2026-11-20T00:00:00.000Z',
      appVersion: '1.5.0',
      settings: {
        id: 1,
        currencyCode: 'USD',
        openingBalanceMinor: 50000,
        openingBalanceCurrencyCode: 'USD',
        theme: 'system',
        dateFormat: 'DD MMM YYYY',
        onboardingCompleted: true,
        profileName: 'V5 User',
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
          id: 'v5-restore-tx-1',
          type: 'expense',
          title: 'Metro Card',
          amountMinor: 1500,
          currencyCode: 'USD',
          categoryId: null,
          categoryNameSnapshot: 'Transport',
          paymentMethodId: null,
          paymentMethod: 'Card',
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
    const restoredV5Tx = await repos.transactions.getById('v5-restore-tx-1');
    expect(restoredV5Tx?.accountId).toBe('acc-default-usd');
  });
});
