import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SqlBindValue, SqlDatabaseAdapter } from '@/database/driver';
import { MIGRATIONS, runMigrations } from '@/database/migrations';
import { createRepositories } from '@/database/repositories/factory';
import type { BackupPayload } from '@/types/database';
import type { TransactionTaxSyncRecord } from '@/types/models';
import {
  buildTaxCustomNameKey,
  classifyTaxSyncError,
  computeConflictPayloadHash,
  computeTaxBreakdown,
  normalizeTaxCustomName,
  parseAndValidateTaxDraftRows,
  sha256Hex,
  validateTaxComponents,
} from '@/utils/tax';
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

async function expectRejects(promise: Promise<unknown> | undefined): Promise<void> {
  if (!promise) {
    throw new Error('Expected promise to reject, but received undefined.');
  }
  let rejected = false;
  try {
    await promise;
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);
}

function readConstStringArrayFromFile(relPath: string, constName: string): string[] {
  const source = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
  const match = source.match(new RegExp(`const\\s+${constName}(?:\\s*:[^=]+)?\\s*=\\s*\\[([\\s\\S]*?)\\]`));
  if (!match || !match[1]) {
    throw new Error(`Could not find array ${constName} in ${relPath}`);
  }
  const items: string[] = [];
  const itemRegex = /'([^']+)'/g;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemRegex.exec(match[1])) !== null) {
    items.push(itemMatch[1]!);
  }
  return items;
}

async function subtleSha256Hex(input: string): Promise<string> {
  const buf = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(input),
  );
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function linkUser(db: SqlDatabaseAdapter, userId = 'user-tax-test') {
  await db.runAsync(
    `UPDATE sync_state SET linked_user_id = ?, linked_user_email = 'test@example.com' WHERE id = 1`,
    userId,
  );
}

describe('Gate A — Multi-component transaction taxes & durable sync conflicts', () => {
  let db: SqlDatabaseAdapter;
  let repos: ReturnType<typeof createRepositories>;

  beforeEach(async () => {
    db = createBunSqliteAdapter();
    await runMigrations(db);
    repos = createRepositories(async () => db);
  });

  test('Unicode normalization & customNameKey fold NFC/NFD, whitespace, and case identically', () => {
    const nfc = 'Caf\u00e9   Tax';
    const nfd = 'Cafe\u0301 Tax';
    expect(normalizeTaxCustomName(nfc)).toBe('Caf\u00e9 Tax');
    expect(normalizeTaxCustomName(nfd)).toBe('Caf\u00e9 Tax');
    expect(buildTaxCustomNameKey(nfc)).toBe('caf\u00e9 tax');
    expect(buildTaxCustomNameKey(nfd)).toBe('caf\u00e9 tax');
    expect(buildTaxCustomNameKey('  Service   Fee  ')).toBe('service fee');
  });

  test('pure-TS sha256Hex matches Web Crypto SHA-256 across empty, ASCII, Unicode, and multi-block inputs', async () => {
    const samples = [
      '',
      'abc',
      'caf\u00e9-tax-snapshot-\u{1F4B0}',
      'x'.repeat(200),
      JSON.stringify({ a: 1, b: 'long payload '.repeat(12) }),
    ];
    for (const sample of samples) {
      expect(sha256Hex(sample)).toBe(await subtleSha256Hex(sample));
    }
  });

  test('validateTaxComponents & parseAndValidateTaxDraftRows handle multi-component, currencies, duplicates, and bounds', () => {
    const valid = validateTaxComponents({
      transactionType: 'expense',
      totalMinor: 11800,
      components: [
        { taxType: 'cgst', amountMinor: 900 },
        { taxType: 'sgst', amountMinor: 900 },
        { taxType: 'other', customName: '  Caf\u00e9  Cess ', amountMinor: 100 },
      ],
    });
    expect(valid.valid).toBe(true);
    expect(valid.totalTaxMinor).toBe(1900);
    expect(valid.components[2]?.customName).toBe('Caf\u00e9 Cess');
    expect(valid.components[2]?.customNameKey).toBe('caf\u00e9 cess');

    const breakdown = computeTaxBreakdown(11800, valid.components.map((c) => ({ amountMinor: c.amountMinor })));
    expect(breakdown).toEqual({
      totalMinor: 11800,
      totalTaxMinor: 1900,
      baseAmountMinor: 9900,
      exceedsTotal: false,
    });

    // Reject reserved standard names in Other
    const reserved = validateTaxComponents({
      transactionType: 'expense',
      totalMinor: 1000,
      components: [{ taxType: 'other', customName: ' CGST ', amountMinor: 100 }],
    });
    expect(reserved.valid).toBe(false);
    expect(reserved.error?.field).toBe('customName');

    // Reject Unicode NFC/NFD duplicate custom names
    const dupUnicode = validateTaxComponents({
      transactionType: 'expense',
      totalMinor: 1000,
      components: [
        { taxType: 'other', customName: 'Caf\u00e9 Tax', amountMinor: 100 },
        { taxType: 'other', customName: 'Cafe\u0301  tax', amountMinor: 100 },
      ],
    });
    expect(dupUnicode.valid).toBe(false);
    expect(dupUnicode.error?.field).toBe('duplicate');

    // Reject duplicate standard types
    const dupStd = validateTaxComponents({
      transactionType: 'income',
      totalMinor: 1000,
      components: [
        { taxType: 'igst', amountMinor: 100 },
        { taxType: 'igst', amountMinor: 50 },
      ],
    });
    expect(dupStd.valid).toBe(false);
    expect(dupStd.error?.field).toBe('duplicate');

    // Reject sum > total
    const exceeds = validateTaxComponents({
      transactionType: 'expense',
      totalMinor: 500,
      components: [
        { taxType: 'cgst', amountMinor: 300 },
        { taxType: 'sgst', amountMinor: 201 },
      ],
    });
    expect(exceeds.valid).toBe(false);
    expect(exceeds.error?.field).toBe('sum');

    // Currency-aware draft row parsing (0-decimal JPY, 2-decimal INR, 3-decimal KWD) + blank omission
    const jpy = parseAndValidateTaxDraftRows({
      transactionType: 'expense',
      totalMinor: 1000,
      currencyCode: 'JPY',
      rows: [
        { localKey: '1', taxType: 'igst', customName: '', amountText: '100' },
        { localKey: '2', taxType: 'cgst', customName: '', amountText: '' },
      ],
    });
    expect(jpy.valid).toBe(true);
    expect(jpy.components.length).toBe(1);
    expect(jpy.components[0]?.amountMinor).toBe(100);

    const kwd = parseAndValidateTaxDraftRows({
      transactionType: 'expense',
      totalMinor: 10000,
      currencyCode: 'KWD',
      rows: [{ localKey: '1', taxType: 'other', customName: 'VAT', amountText: '1.250' }],
    });
    expect(kwd.valid).toBe(true);
    expect(kwd.components[0]?.amountMinor).toBe(1250);

    const neg = parseAndValidateTaxDraftRows({
      transactionType: 'expense',
      totalMinor: 10000,
      currencyCode: 'INR',
      rows: [{ localKey: '1', taxType: 'cgst', customName: '', amountText: '-5' }],
    });
    expect(neg.valid).toBe(false);
  });

  test('upgrades V11 -> V12 non-destructively and enforces SQLite triggers & partial unique indexes', async () => {
    const v11Db = createBunSqliteAdapter();
    await v11Db.execAsync('PRAGMA foreign_keys = ON;');
    for (const m of MIGRATIONS.filter((item) => item.version <= 11)) {
      await m.up(v11Db);
      await v11Db.execAsync(`PRAGMA user_version = ${m.version};`);
    }
    const v11Repos = createRepositories(async () => v11Db);
    const existingTx = await v11Repos.transactions.create({
      type: 'expense',
      title: 'Pre-V12 Coffee',
      amountMinor: 5000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Cash',
      transactionDate: '2026-12-01',
    });

    const upgraded = await runMigrations(v11Db);
    expect(upgraded).toBe(12);
    expect(await runMigrations(v11Db)).toBe(12);

    const loaded = await v11Repos.transactions.getById(existingTx.id);
    expect(loaded?.amountMinor).toBe(5000);
    expect(loaded?.taxComponents).toEqual([]);

    // Direct trigger checks
    const now = '2026-12-02T00:00:00.000Z';
    await v11Db.runAsync(
      `INSERT INTO transaction_taxes (id, transaction_id, tax_type, custom_name, custom_name_key, amount_minor, sort_order, deleted_at, created_at, updated_at)
       VALUES ('tax-1', ?, 'cgst', NULL, NULL, 3000, 0, NULL, ?, ?)`,
      existingTx.id,
      now,
      now,
    );

    // Exceed sum on insert fails
    await expectRejects(
      v11Db.runAsync(
        `INSERT INTO transaction_taxes (id, transaction_id, tax_type, custom_name, custom_name_key, amount_minor, sort_order, deleted_at, created_at, updated_at)
         VALUES ('tax-2', ?, 'sgst', NULL, NULL, 2500, 1, NULL, ?, ?)`,
        existingTx.id,
        now,
        now,
      ),
    );

    // Immutable parent trigger fails
    await expectRejects(
      v11Db.runAsync(`UPDATE transaction_taxes SET transaction_id = 'other-tx' WHERE id = 'tax-1'`),
    );

    // Duplicate standard active row fails
    await expectRejects(
      v11Db.runAsync(
        `INSERT INTO transaction_taxes (id, transaction_id, tax_type, custom_name, custom_name_key, amount_minor, sort_order, deleted_at, created_at, updated_at)
         VALUES ('tax-dup', ?, 'cgst', NULL, NULL, 100, 1, NULL, ?, ?)`,
        existingTx.id,
        now,
        now,
      ),
    );

    // Guard blocks shrinking parent below active tax sum
    await expectRejects(
      v11Db.runAsync(`UPDATE transactions SET amount_minor = 2000 WHERE id = ?`, existingTx.id),
    );

    // Guard blocks soft-deleting parent while active tax row exists
    await expectRejects(
      v11Db.runAsync(`UPDATE transactions SET deleted_at = ? WHERE id = ?`, now, existingTx.id),
    );

    // Custom key uniqueness enforced directly on custom_name_key
    await v11Db.runAsync(
      `INSERT INTO transaction_taxes (id, transaction_id, tax_type, custom_name, custom_name_key, amount_minor, sort_order, deleted_at, created_at, updated_at)
       VALUES ('tax-c1', ?, 'other', 'Caf\u00e9', 'caf\u00e9', 500, 1, NULL, ?, ?)`,
      existingTx.id,
      now,
      now,
    );
    await expectRejects(
      v11Db.runAsync(
        `INSERT INTO transaction_taxes (id, transaction_id, tax_type, custom_name, custom_name_key, amount_minor, sort_order, deleted_at, created_at, updated_at)
         VALUES ('tax-c2', ?, 'other', 'caf\u00e9', 'caf\u00e9', 100, 2, NULL, ?, ?)`,
        existingTx.id,
        now,
        now,
      ),
    );
  });

  test('repository create/update/delete preserves IDs, phases shrinks cleanly, never alters amountMinor, and soft-deletes taxes before parent', async () => {
    await linkUser(db);
    const created = await repos.transactions.create({
      type: 'expense',
      title: 'Hotel Stay',
      amountMinor: 11800,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-12-10',
      taxComponents: [
        { taxType: 'cgst', amountMinor: 900 },
        { taxType: 'sgst', amountMinor: 900 },
      ],
    });
    expect(created.amountMinor).toBe(11800);
    expect(created.taxComponents?.length).toBe(2);
    const cgstId = created.taxComponents!.find((c) => c.taxType === 'cgst')!.id;
    const sgstId = created.taxComponents!.find((c) => c.taxType === 'sgst')!.id;

    // Phased shrink: reduce total from 11800 to 1000 while swapping SGST -> Other
    const updated = await repos.transactions.update(created.id, {
      amountMinor: 1000,
      taxComponents: [
        { id: cgstId, taxType: 'cgst', amountMinor: 500 },
        { taxType: 'other', customName: '  Luxury  Cess ', amountMinor: 500 },
      ],
    });
    expect(updated.amountMinor).toBe(1000);
    expect(updated.taxComponents?.length).toBe(2);
    expect(updated.taxComponents?.find((c) => c.taxType === 'cgst')?.id).toBe(cgstId);
    const cess = updated.taxComponents!.find((c) => c.taxType === 'other')!;
    expect(cess.customName).toBe('Luxury Cess');
    expect(cess.customNameKey).toBe('luxury cess');

    // Removed SGST row is soft-deleted
    const sgstRow = await db.getFirstAsync<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM transaction_taxes WHERE id = ?',
      sgstId,
    );
    expect(sgstRow?.deleted_at).toBeTruthy();

    // Update amount below existing tax sum without passing taxComponents fails
    await expectRejects(
      repos.transactions.update(created.id, { amountMinor: 400 }),
    );

    // Delete soft-deletes active taxes before parent and enqueues outbox tombstones
    await repos.transactions.delete(created.id);
    expect(await repos.transactions.getById(created.id)).toBeNull();
    const activeTaxCount = await db.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM transaction_taxes WHERE transaction_id = ? AND deleted_at IS NULL',
      created.id,
    );
    expect(activeTaxCount?.cnt).toBe(0);
    const outbox = await repos.sync.getPendingOutbox('user-tax-test', 50);
    const txIdx = outbox.findIndex((o) => o.entity_type === 'transaction' && o.entity_id === created.id);
    const taxIdx = outbox.findIndex((o) => o.entity_type === 'transaction_tax' && o.entity_id === cgstId);
    expect(txIdx >= 0).toBe(true);
    expect(taxIdx).toBeGreaterThan(txIdx);
  });

  test('backup v10 round-trip validates tampered keys/sums/duplicates, merge skips tombstoned tax rows, and clearAllData clears conflicts', async () => {
    const tx = await repos.transactions.create({
      type: 'expense',
      title: 'Software Invoice',
      amountMinor: 11800,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-12-11',
      taxComponents: [
        { taxType: 'cgst', amountMinor: 900 },
        { taxType: 'other', customName: 'Caf\u00e9 Cess', amountMinor: 300 },
      ],
    });
    const exported = await repos.backup.exportAll('10.0.0');
    expect(exported.schemaVersion).toBe(10);
    expect(exported.transactionTaxes?.length).toBe(2);
    expect(validateBackupPayload(exported).valid).toBe(true);

    // Reject tampered customNameKey in validation
    const tamperedKey: BackupPayload = {
      ...exported,
      transactionTaxes: exported.transactionTaxes!.map((t) =>
        t.taxType === 'other' ? { ...t, customNameKey: 'wrong-key' } : t,
      ),
    };
    expect(validateBackupPayload(tamperedKey).valid).toBe(false);

    // Reject sum overflow in validation
    const tamperedSum: BackupPayload = {
      ...exported,
      transactionTaxes: exported.transactionTaxes!.map((t) => ({
        ...t,
        amountMinor: 9000,
      })),
    };
    expect(validateBackupPayload(tamperedSum).valid).toBe(false);

    // Restore replace recomputes keys even if passed directly to repository
    const forcedKeyPayload: BackupPayload = {
      ...exported,
      transactionTaxes: exported.transactionTaxes!.map((t) =>
        t.taxType === 'other' ? { ...t, customName: 'Cafe\u0301  Cess', customNameKey: 'spoofed' } : t,
      ),
    };
    await repos.backup.restoreFromBackup(forcedKeyPayload, 'replace');
    const restored = await repos.transactions.getById(tx.id);
    const restoredOther = restored?.taxComponents?.find((t) => t.taxType === 'other');
    expect(restoredOther?.customName).toBe('Caf\u00e9 Cess');
    expect(restoredOther?.customNameKey).toBe('caf\u00e9 cess');

    // Merge mode never resurrects a locally deleted tax row
    await repos.transactions.update(tx.id, { taxComponents: [] });
    const mergeRes = await repos.backup.restoreFromBackup(exported, 'merge');
    expect(mergeRes.transactionTaxesInserted).toBe(0);
    expect((await repos.transactions.getById(tx.id))?.taxComponents).toEqual([]);

    // clearAllData clears both transaction_taxes and sync_conflicts
    await repos.sync.recordSyncConflict?.({
      entityType: 'transaction_tax',
      entityId: 'tax-x',
      transactionId: tx.id,
      direction: 'push_rejected',
      reasonCode: 'tax_sum_exceeds_total',
      message: 'test conflict',
      localPayload: {
        schemaVersion: 1,
        offendingEntityId: 'tax-x',
        transaction: null,
        taxComponents: [],
      },
      remotePayload: null,
    });
    await repos.backup.clearAllData();
    const conflictsAfterClear = await repos.sync.getOpenSyncConflicts?.();
    expect(conflictsAfterClear).toEqual([]);
  });

  test('sync ordering, error classification, missing-table deferral, conflict deduplication, no auto-resolution, explicit resolution & pruning', async () => {
    const entityPushOrder = readConstStringArrayFromFile(
      'src/services/sync/syncEngine.ts',
      'ENTITY_PUSH_ORDER',
    );
    const userOwnedTablesDeleteOrder = readConstStringArrayFromFile(
      'src/services/auth/accountDeletionService.ts',
      'USER_OWNED_TABLES_DELETE_ORDER',
    );
    expect(entityPushOrder.indexOf('transaction_tax')).toBeGreaterThan(
      entityPushOrder.indexOf('transaction'),
    );
    expect(userOwnedTablesDeleteOrder.indexOf('transaction_taxes') >= 0).toBe(true);
    expect(
      userOwnedTablesDeleteOrder.indexOf('transaction_taxes') <
        userOwnedTablesDeleteOrder.indexOf('transactions'),
    ).toBe(true);

    // Error classification
    expect(classifyTaxSyncError({ code: 'PGRST205', message: 'Could not find the table' }).kind).toBe('missing_table');
    expect(classifyTaxSyncError({ code: '42P01', message: 'relation transaction_taxes does not exist' }).kind).toBe('missing_table');
    expect(classifyTaxSyncError({ status: 503, message: 'Service Unavailable' }).kind).toBe('transient');
    expect(classifyTaxSyncError({ code: '40001', message: 'serialization failure' }).kind).toBe('transient');
    expect(classifyTaxSyncError({ code: '23505', message: 'duplicate key idx_custom_name_key' })).toEqual({
      kind: 'permanent_conflict',
      reasonCode: 'tax_duplicate_custom_name',
    });
    expect(classifyTaxSyncError({ code: 'P0001', message: 'Combined tax amount exceeds transaction total' })).toEqual({
      kind: 'permanent_conflict',
      reasonCode: 'tax_sum_exceeds_total',
    });

    await linkUser(db);
    const tx = await repos.transactions.create({
      type: 'expense',
      title: 'Equipment',
      amountMinor: 10000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-12-12',
      taxComponents: [{ taxType: 'cgst', amountMinor: 4000 }],
    });
    const cgst = tx.taxComponents![0]!;

    // deferOutboxItems preserves pending status and retry_count while setting next_retry_at
    const pendingBefore = await repos.sync.getPendingOutbox('user-tax-test', 50);
    const taxOutbox = pendingBefore.find((o) => o.entity_type === 'transaction_tax')!;
    const futureIso = new Date(Date.now() + 15 * 60_000).toISOString();
    await repos.sync.deferOutboxItems?.([taxOutbox.id], futureIso);
    const rawDeferred = await db.getFirstAsync<{ status: string; retry_count: number; last_error: string | null }>(
      'SELECT status, retry_count, last_error FROM sync_outbox WHERE id = ?',
      taxOutbox.id,
    );
    expect(rawDeferred).toEqual({ status: 'pending', retry_count: 0, last_error: null });

    // Stale processing recovery
    await db.runAsync(`UPDATE sync_outbox SET status = 'processing' WHERE id = ?`, taxOutbox.id);
    await repos.sync.resetStaleProcessingOutbox?.();
    const rawRecovered = await db.getFirstAsync<{ status: string }>(
      'SELECT status FROM sync_outbox WHERE id = ?',
      taxOutbox.id,
    );
    expect(rawRecovered?.status).toBe('pending');

    // Remote pull shrinking transaction below unpushed local tax edits records pull_blocked conflict
    await repos.sync.applyRemoteBundle({
      categories: [],
      paymentMethods: [],
      tags: [],
      transactionTags: [],
      budgets: [],
      transactions: [
        {
          id: tx.id,
          type: 'expense',
          title: 'Equipment',
          amountMinor: 2000,
          currencyCode: 'INR',
          accountId: tx.accountId ?? null,
          categoryId: tx.categoryId,
          categoryNameSnapshot: tx.categoryNameSnapshot,
          paymentMethodId: tx.paymentMethodId,
          paymentMethod: tx.paymentMethod,
          transactionDate: tx.transactionDate,
          note: null,
          deletedAt: null,
          createdAt: tx.createdAt,
          updatedAt: '2099-01-01T00:00:00.000Z',
        },
      ],
      transactionTaxes: [
        {
          id: cgst.id,
          transactionId: tx.id,
          taxType: 'cgst',
          customName: null,
          customNameKey: null,
          amountMinor: 500,
          sortOrder: 0,
          deletedAt: null,
          createdAt: cgst.createdAt,
          updatedAt: '2099-01-01T00:00:00.000Z',
        },
      ],
    });

    const openConflicts = (await repos.sync.getOpenSyncConflictsForTransaction?.(tx.id)) ?? [];
    expect(openConflicts.length).toBe(1);
    expect(openConflicts[0]!.direction).toBe('pull_blocked');
    expect(openConflicts[0]!.reasonCode).toBe('tax_sum_exceeds_total');
    // Original local payload preserved (4000) and parent NOT silently shrunk
    expect(openConflicts[0]!.localPayload.taxComponents[0]?.amountMinor).toBe(4000);
    expect((await repos.transactions.getById(tx.id))?.amountMinor).toBe(10000);

    // Deduplication preserves original localPayload & increments attemptCount
    await repos.sync.recordSyncConflict?.({
      entityType: 'transaction',
      entityId: tx.id,
      transactionId: tx.id,
      direction: 'pull_blocked',
      reasonCode: 'tax_sum_exceeds_total',
      message: 'updated message',
      localPayload: {
        schemaVersion: 1,
        offendingEntityId: tx.id,
        transaction: null,
        taxComponents: [],
      },
      remotePayload: null,
    });
    const deduped = (await repos.sync.getOpenSyncConflictsForTransaction?.(tx.id)) ?? [];
    expect(deduped.length).toBe(1);
    expect(deduped[0]!.attemptCount).toBe(2);
    expect(deduped[0]!.localPayload.taxComponents[0]?.amountMinor).toBe(4000);
    expect(deduped[0]!.payloadHash).toBe(computeConflictPayloadHash(openConflicts[0]!.localPayload));

    // Ordinary transaction edit does NOT auto-resolve open conflict
    await repos.transactions.update(tx.id, { note: 'Unrelated edit' });
    expect(((await repos.sync.getOpenSyncConflictsForTransaction?.(tx.id)) ?? []).length).toBe(1);

    // Failed conflict resolution retains open snapshot (e.g., if parent total shrunk manually via SQL or remote incompatible)
    const oldResolvedId = 'res-old-1';
    await db.runAsync(
      `INSERT INTO sync_conflicts (
        id, entity_type, entity_id, transaction_id, direction, reason_code,
        message, local_payload_json, remote_payload_json, payload_hash,
        status, resolution, attempt_count, created_at, updated_at, resolved_at
      ) VALUES (?, 'transaction_tax', 'old', ?, 'push_rejected', 'tax_sum_exceeds_total',
        'old', '{}', NULL, 'hash', 'resolved', 'kept_remote', 1,
        '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`,
      oldResolvedId,
      tx.id,
    );

    // Pruning removes only old resolved conflicts, never open conflicts
    const pruned = await repos.sync.pruneResolvedSyncConflicts?.(30);
    expect(pruned).toBe(1);
    expect(((await repos.sync.getOpenSyncConflictsForTransaction?.(tx.id)) ?? []).length).toBe(1);

    // Explicit resolution 'kept_remote' applies remote snapshot and resolves conflict
    const resolved = await repos.sync.resolveSyncConflict?.({
      conflictId: deduped[0]!.id,
      resolution: 'kept_remote',
    });
    expect(resolved?.status).toBe('resolved');
    expect(resolved?.resolution).toBe('kept_remote');
    const afterKeep = await repos.transactions.getById(tx.id);
    expect(afterKeep?.amountMinor).toBe(2000);
    expect(afterKeep?.taxComponents?.[0]?.amountMinor).toBe(500);
    expect(((await repos.sync.getOpenSyncConflictsForTransaction?.(tx.id)) ?? []).length).toBe(0);

    // Failed 'replaced_remote' (saved 4000 > current 2000) rolls back & keeps conflict open
    const pushConflict = await repos.sync.applyPushTaxRejectionAtomic?.({
      outboxIds: [],
      conflict: {
        entityType: 'transaction_tax',
        entityId: cgst.id,
        transactionId: tx.id,
        direction: 'push_rejected',
        reasonCode: 'tax_sum_exceeds_total',
        message: 'Exceeds total',
        localPayload: {
          schemaVersion: 1,
          offendingEntityId: cgst.id,
          transaction: null,
          taxComponents: [
            {
              id: cgst.id,
              transactionId: tx.id,
              taxType: 'cgst',
              customName: null,
              customNameKey: null,
              amountMinor: 4000,
              sortOrder: 0,
              deletedAt: null,
              createdAt: cgst.createdAt,
              updatedAt: cgst.updatedAt,
            } as TransactionTaxSyncRecord,
          ],
        },
        remotePayload: null,
      },
    });
    expect(pushConflict?.status).toBe('open');
    await expectRejects(
      repos.sync.resolveSyncConflict?.({
        conflictId: pushConflict!.id,
        resolution: 'replaced_remote',
      }),
    );
    expect(((await repos.sync.getOpenSyncConflictsForTransaction?.(tx.id)) ?? []).length).toBe(1);
    expect((await repos.transactions.getById(tx.id))?.taxComponents?.[0]?.amountMinor).toBe(500);
  });

  test('resolveSyncConflict(kept_remote) handles standard, custom-name, and 3-way slot swaps preserving IDs and rolls back atomically on failure', async () => {
    await linkUser(db);

    // 1. Standard 2-way slot swap (cgst <-> sgst) with simultaneous parent amount shrink
    const txStd = await repos.transactions.create({
      type: 'expense',
      title: 'Standard Slot Swap',
      amountMinor: 10000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-12-13',
      taxComponents: [
        { taxType: 'cgst', amountMinor: 500 },
        { taxType: 'sgst', amountMinor: 600 },
      ],
    });
    const stdA = txStd.taxComponents!.find((c) => c.taxType === 'cgst')!;
    const stdB = txStd.taxComponents!.find((c) => c.taxType === 'sgst')!;

    const stdConflict = await repos.sync.recordSyncConflict?.({
      entityType: 'transaction',
      entityId: txStd.id,
      transactionId: txStd.id,
      direction: 'pull_blocked',
      reasonCode: 'tax_duplicate_standard',
      message: 'Swapped CGST/SGST',
      localPayload: {
        schemaVersion: 1,
        offendingEntityId: txStd.id,
        transaction: {
          id: txStd.id,
          type: 'expense',
          amountMinor: 10000,
          currencyCode: 'INR',
          deletedAt: null,
          updatedAt: txStd.updatedAt,
        },
        taxComponents: txStd.taxComponents!.map((c) => ({
          ...c,
          deletedAt: null,
        })),
      },
      remotePayload: {
        schemaVersion: 1,
        offendingEntityId: txStd.id,
        transaction: {
          id: txStd.id,
          type: 'expense',
          amountMinor: 1000,
          currencyCode: 'INR',
          deletedAt: null,
          updatedAt: '2026-12-20T00:00:00.000Z',
        },
        taxComponents: [
          {
            id: stdA.id,
            transactionId: txStd.id,
            taxType: 'sgst',
            customName: null,
            customNameKey: null,
            amountMinor: 400,
            sortOrder: 0,
            deletedAt: null,
            createdAt: stdA.createdAt,
            updatedAt: '2026-12-20T00:00:00.000Z',
          },
          {
            id: stdB.id,
            transactionId: txStd.id,
            taxType: 'cgst',
            customName: null,
            customNameKey: null,
            amountMinor: 600,
            sortOrder: 1,
            deletedAt: null,
            createdAt: stdB.createdAt,
            updatedAt: '2026-12-20T00:00:00.000Z',
          },
        ],
      },
    });
    expect(stdConflict?.status).toBe('open');

    const resolvedStd = await repos.sync.resolveSyncConflict?.({
      conflictId: stdConflict!.id,
      resolution: 'kept_remote',
    });
    expect(resolvedStd?.status).toBe('resolved');
    const afterStd = await repos.transactions.getById(txStd.id);
    expect(afterStd?.amountMinor).toBe(1000);
    const afterStdA = afterStd?.taxComponents?.find((c) => c.id === stdA.id);
    const afterStdB = afterStd?.taxComponents?.find((c) => c.id === stdB.id);
    expect(afterStdA?.taxType).toBe('sgst');
    expect(afterStdA?.amountMinor).toBe(400);
    expect(afterStdA?.createdAt).toBe(stdA.createdAt);
    expect(afterStdB?.taxType).toBe('cgst');
    expect(afterStdB?.amountMinor).toBe(600);
    expect(afterStdB?.createdAt).toBe(stdB.createdAt);

    // 2. Custom-name 2-way slot swap (including NFD -> NFC key recomputation)
    const txCustom = await repos.transactions.create({
      type: 'expense',
      title: 'Custom Slot Swap',
      amountMinor: 5000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-12-14',
      taxComponents: [
        { taxType: 'other', customName: 'Caf\u00e9 Cess', amountMinor: 300 },
        { taxType: 'other', customName: 'Surcharge', amountMinor: 200 },
      ],
    });
    const custA = txCustom.taxComponents!.find((c) => c.customNameKey === 'caf\u00e9 cess')!;
    const custB = txCustom.taxComponents!.find((c) => c.customNameKey === 'surcharge')!;

    const custConflict = await repos.sync.recordSyncConflict?.({
      entityType: 'transaction',
      entityId: txCustom.id,
      transactionId: txCustom.id,
      direction: 'pull_blocked',
      reasonCode: 'tax_duplicate_custom_name',
      message: 'Swapped custom names',
      localPayload: {
        schemaVersion: 1,
        offendingEntityId: txCustom.id,
        transaction: null,
        taxComponents: txCustom.taxComponents!.map((c) => ({ ...c, deletedAt: null })),
      },
      remotePayload: {
        schemaVersion: 1,
        offendingEntityId: txCustom.id,
        transaction: null,
        taxComponents: [
          {
            id: custA.id,
            transactionId: txCustom.id,
            taxType: 'other',
            customName: 'Surcharge',
            customNameKey: 'spoofed-key-1',
            amountMinor: 250,
            sortOrder: 0,
            deletedAt: null,
            createdAt: custA.createdAt,
            updatedAt: '2026-12-20T00:00:00.000Z',
          },
          {
            id: custB.id,
            transactionId: txCustom.id,
            taxType: 'other',
            customName: 'Cafe\u0301  Cess',
            customNameKey: 'spoofed-key-2',
            amountMinor: 250,
            sortOrder: 1,
            deletedAt: null,
            createdAt: custB.createdAt,
            updatedAt: '2026-12-20T00:00:00.000Z',
          },
        ],
      },
    });
    const resolvedCustom = await repos.sync.resolveSyncConflict?.({
      conflictId: custConflict!.id,
      resolution: 'kept_remote',
    });
    expect(resolvedCustom?.status).toBe('resolved');
    const afterCust = await repos.transactions.getById(txCustom.id);
    const afterCustA = afterCust?.taxComponents?.find((c) => c.id === custA.id);
    const afterCustB = afterCust?.taxComponents?.find((c) => c.id === custB.id);
    expect(afterCustA?.customNameKey).toBe('surcharge');
    expect(afterCustA?.amountMinor).toBe(250);
    expect(afterCustB?.customName).toBe('Caf\u00e9 Cess');
    expect(afterCustB?.customNameKey).toBe('caf\u00e9 cess');
    expect(afterCustB?.amountMinor).toBe(250);

    // 3. 3-way cycle swap (cgst -> sgst -> igst -> cgst)
    const txCycle = await repos.transactions.create({
      type: 'expense',
      title: 'Cycle Swap',
      amountMinor: 9000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-12-15',
      taxComponents: [
        { taxType: 'cgst', amountMinor: 300 },
        { taxType: 'sgst', amountMinor: 300 },
        { taxType: 'igst', amountMinor: 300 },
      ],
    });
    const cy1 = txCycle.taxComponents!.find((c) => c.taxType === 'cgst')!;
    const cy2 = txCycle.taxComponents!.find((c) => c.taxType === 'sgst')!;
    const cy3 = txCycle.taxComponents!.find((c) => c.taxType === 'igst')!;

    const cycleConflict = await repos.sync.recordSyncConflict?.({
      entityType: 'transaction',
      entityId: txCycle.id,
      transactionId: txCycle.id,
      direction: 'pull_blocked',
      reasonCode: 'tax_duplicate_standard',
      message: '3-way swap',
      localPayload: {
        schemaVersion: 1,
        offendingEntityId: txCycle.id,
        transaction: null,
        taxComponents: txCycle.taxComponents!.map((c) => ({ ...c, deletedAt: null })),
      },
      remotePayload: {
        schemaVersion: 1,
        offendingEntityId: txCycle.id,
        transaction: {
          id: txCycle.id,
          type: 'expense',
          amountMinor: 900,
          currencyCode: 'INR',
          deletedAt: null,
          updatedAt: '2026-12-20T00:00:00.000Z',
        },
        taxComponents: [
          { ...cy1, taxType: 'sgst', deletedAt: null, updatedAt: '2026-12-20T00:00:00.000Z' },
          { ...cy2, taxType: 'igst', deletedAt: null, updatedAt: '2026-12-20T00:00:00.000Z' },
          { ...cy3, taxType: 'cgst', deletedAt: null, updatedAt: '2026-12-20T00:00:00.000Z' },
        ],
      },
    });
    await repos.sync.resolveSyncConflict?.({
      conflictId: cycleConflict!.id,
      resolution: 'kept_remote',
    });
    const afterCycle = await repos.transactions.getById(txCycle.id);
    expect(afterCycle?.amountMinor).toBe(900);
    expect(afterCycle?.taxComponents?.find((c) => c.id === cy1.id)?.taxType).toBe('sgst');
    expect(afterCycle?.taxComponents?.find((c) => c.id === cy2.id)?.taxType).toBe('igst');
    expect(afterCycle?.taxComponents?.find((c) => c.id === cy3.id)?.taxType).toBe('cgst');

    // 4. Rollback safety: duplicate remote slots, sum overflow, mismatched txId, and mid-Phase-3 abort
    const badDupConflict = await repos.sync.recordSyncConflict?.({
      entityType: 'transaction',
      entityId: cy1.id,
      transactionId: txCycle.id,
      direction: 'push_rejected',
      reasonCode: 'tax_duplicate_standard',
      message: 'Bad duplicate remote',
      localPayload: {
        schemaVersion: 1,
        offendingEntityId: cy1.id,
        transaction: null,
        taxComponents: [{ ...cy1, taxType: 'cgst', amountMinor: 400, deletedAt: null }],
      },
      remotePayload: {
        schemaVersion: 1,
        offendingEntityId: cy1.id,
        transaction: null,
        taxComponents: [
          { ...cy1, taxType: 'cgst', amountMinor: 100, deletedAt: null },
          { ...cy2, taxType: 'cgst', amountMinor: 100, deletedAt: null },
        ],
      },
    });
    await expectRejects(
      repos.sync.resolveSyncConflict?.({ conflictId: badDupConflict!.id, resolution: 'kept_remote' }),
    );
    expect((await repos.sync.getOpenSyncConflictsForTransaction?.(txCycle.id))?.length).toBe(1);
    expect((await repos.transactions.getById(txCycle.id))?.taxComponents?.find((c) => c.id === cy1.id)?.taxType).toBe('sgst');

    const badTxIdConflict = await repos.sync.recordSyncConflict?.({
      entityType: 'transaction',
      entityId: txCycle.id,
      transactionId: txCycle.id,
      direction: 'pull_blocked',
      reasonCode: 'tax_sum_exceeds_total',
      message: 'Wrong tx id',
      localPayload: {
        schemaVersion: 1,
        offendingEntityId: txCycle.id,
        transaction: null,
        taxComponents: [],
      },
      remotePayload: {
        schemaVersion: 1,
        offendingEntityId: txCycle.id,
        transaction: null,
        taxComponents: [{ ...stdA, transactionId: txStd.id, deletedAt: null }],
      },
    });
    await expectRejects(
      repos.sync.resolveSyncConflict?.({ conflictId: badTxIdConflict!.id, resolution: 'kept_remote' }),
    );
    expect((await repos.sync.getOpenSyncConflictsForTransaction?.(txCycle.id))?.length).toBe(2);

    const badSumConflict = await repos.sync.recordSyncConflict?.({
      entityType: 'transaction',
      entityId: cy2.id,
      transactionId: txCycle.id,
      direction: 'push_rejected',
      reasonCode: 'tax_sum_exceeds_total',
      message: 'Remote sum exceeds total',
      localPayload: {
        schemaVersion: 1,
        offendingEntityId: cy2.id,
        transaction: null,
        taxComponents: [{ ...cy2, amountMinor: 450, deletedAt: null }],
      },
      remotePayload: {
        schemaVersion: 1,
        offendingEntityId: cy2.id,
        transaction: {
          id: txCycle.id,
          type: 'expense',
          amountMinor: 500,
          currencyCode: 'INR',
          deletedAt: null,
          updatedAt: '2026-12-21T00:00:00.000Z',
        },
        taxComponents: [
          { ...cy1, taxType: 'cgst', amountMinor: 400, deletedAt: null },
          { ...cy2, taxType: 'sgst', amountMinor: 400, deletedAt: null },
        ],
      },
    });
    await expectRejects(
      repos.sync.resolveSyncConflict?.({ conflictId: badSumConflict!.id, resolution: 'kept_remote' }),
    );
    expect((await repos.transactions.getById(txCycle.id))?.amountMinor).toBe(900);

    // Trigger failure mid-Phase-3 after Phase 1 already staged soft-deletes -> full atomic rollback
    await db.execAsync(`
      CREATE TRIGGER trg_test_abort_phase3
      BEFORE UPDATE OF tax_type ON transaction_taxes
      WHEN NEW.id = '${cy2.id}' AND NEW.tax_type = 'cgst'
      BEGIN
        SELECT RAISE(ABORT, 'simulated phase 3 failure');
      END;
    `);
    const midFailConflict = await repos.sync.recordSyncConflict?.({
      entityType: 'transaction',
      entityId: cy3.id,
      transactionId: txCycle.id,
      direction: 'push_rejected',
      reasonCode: 'tax_duplicate_standard',
      message: 'Phase 3 abort test',
      localPayload: {
        schemaVersion: 1,
        offendingEntityId: cy3.id,
        transaction: null,
        taxComponents: [{ ...cy3, taxType: 'cgst', amountMinor: 321, deletedAt: null }],
      },
      remotePayload: {
        schemaVersion: 1,
        offendingEntityId: cy3.id,
        transaction: {
          id: txCycle.id,
          type: 'expense',
          amountMinor: 1200,
          currencyCode: 'INR',
          deletedAt: null,
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
        taxComponents: [
          { ...cy1, taxType: 'igst', amountMinor: 300, deletedAt: null },
          { ...cy2, taxType: 'cgst', amountMinor: 300, deletedAt: null },
          { ...cy3, taxType: 'sgst', amountMinor: 300, deletedAt: null },
        ],
      },
    });
    await expectRejects(
      repos.sync.resolveSyncConflict?.({ conflictId: midFailConflict!.id, resolution: 'kept_remote' }),
    );
    // Verify Phase 1 soft-deletes, Phase 2 amount update, and conflict status ALL rolled back
    const afterAbort = await repos.transactions.getById(txCycle.id);
    expect(afterAbort?.amountMinor).toBe(900);
    expect(afterAbort?.taxComponents?.length).toBe(3);
    expect(afterAbort?.taxComponents?.find((c) => c.id === cy1.id)?.taxType).toBe('sgst');
    expect(afterAbort?.taxComponents?.find((c) => c.id === cy2.id)?.taxType).toBe('igst');
    expect(afterAbort?.taxComponents?.find((c) => c.id === cy3.id)?.taxType).toBe('cgst');
    const stillOpen = (await repos.sync.getOpenSyncConflictsForTransaction?.(txCycle.id))?.find(
      (c) => c.id === midFailConflict!.id,
    );
    expect(stillOpen?.status).toBe('open');
    expect(stillOpen?.localPayload.taxComponents[0]?.amountMinor).toBe(321);
    await db.execAsync('DROP TRIGGER IF EXISTS trg_test_abort_phase3;');
  });

  test('classifyTaxSyncError detects missing replace_transaction_taxes RPC and repository helpers recompute canonical keys', async () => {
    expect(
      classifyTaxSyncError({
        code: 'PGRST202',
        message: 'Could not find the function public.replace_transaction_taxes in the schema cache',
      }).kind,
    ).toBe('missing_table');
    expect(
      classifyTaxSyncError({
        code: '42883',
        message: 'function public.replace_transaction_taxes(text, jsonb, bigint, text) does not exist',
      }).kind,
    ).toBe('missing_table');
    expect(
      classifyTaxSyncError({
        message: 'Could not find the function public.foo_bar in schema cache',
      }).kind,
    ).toBe('missing_table');
    expect(
      classifyTaxSyncError({
        message: 'replace_transaction_taxes does not exist',
      }).kind,
    ).toBe('missing_table');

    await linkUser(db);
    const tx1 = await repos.transactions.create({
      type: 'expense',
      title: 'Repo Helper Tx 1',
      amountMinor: 10000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-12-16',
      taxComponents: [
        { taxType: 'cgst', amountMinor: 500 },
        { taxType: 'other', customName: 'Caf\u00e9 Cess', amountMinor: 200 },
      ],
    });
    const tx2 = await repos.transactions.create({
      type: 'expense',
      title: 'Repo Helper Tx 2',
      amountMinor: 5000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-12-17',
      taxComponents: [{ taxType: 'igst', amountMinor: 900 }],
    });

    // Tamper stored SQLite custom_name / custom_name_key to NFD + spoofed key
    const otherTax = tx1.taxComponents!.find((c) => c.taxType === 'other')!;
    await db.runAsync(
      `UPDATE transaction_taxes SET custom_name = ?, custom_name_key = ? WHERE id = ?`,
      'Cafe\u0301  Cess',
      'spoofed-key',
      otherTax.id,
    );

    const allTx1 = (await repos.sync.getAllTaxRecordsForTransactions?.([tx1.id])) ?? [];
    expect(allTx1.length).toBe(2);
    const recomputedOther = allTx1.find((c) => c.id === otherTax.id);
    expect(recomputedOther?.customName).toBe('Caf\u00e9 Cess');
    expect(recomputedOther?.customNameKey).toBe('caf\u00e9 cess');

    // Clear tx2 tax outbox so only tx1 tax outbox items are pending
    const pendingBefore = await repos.sync.getPendingOutbox('user-tax-test', 100);
    const tx2TaxOutboxIds = pendingBefore
      .filter((o) => o.entity_type === 'transaction_tax' && o.entity_id === tx2.taxComponents![0]!.id)
      .map((o) => o.id);
    await repos.sync.removeOutboxItems(tx2TaxOutboxIds);

    const pendingBoth = await repos.sync.getPendingTaxOutboxForTransactions?.('user-tax-test', [
      tx1.id,
      tx2.id,
    ]);
    expect(pendingBoth?.taxes.length).toBe(2);
    expect(pendingBoth?.outboxItems.length).toBe(2);
    expect(pendingBoth?.taxes.every((t) => t.transactionId === tx1.id)).toBe(true);
    expect(pendingBoth?.taxes.find((t) => t.id === otherTax.id)?.customNameKey).toBe('caf\u00e9 cess');
  });

  test('classifyTaxSyncError prioritizes snapshot_mismatch and remote active tax baseline tracks synced state even on LWW-skipped pull', async () => {
    // snapshot_mismatch must take precedence over generic 40001 transient
    expect(
      classifyTaxSyncError({
        code: '40001',
        message: 'TAX_SNAPSHOT_MISMATCH: Active remote tax components changed concurrently',
      }),
    ).toEqual({ kind: 'snapshot_mismatch' });
    expect(
      classifyTaxSyncError({
        code: '40001',
        message: 'could not serialize access due to concurrent update',
      }),
    ).toEqual({ kind: 'transient' });

    await linkUser(db);
    const tx = await repos.transactions.create({
      type: 'expense',
      title: 'Baseline Tx',
      amountMinor: 10000,
      currencyCode: 'INR',
      categoryId: 'cat-exp-food',
      categoryNameSnapshot: 'Food & Drink',
      paymentMethod: 'Card',
      transactionDate: '2026-12-20',
      taxComponents: [{ taxType: 'cgst', amountMinor: 500 }],
    });
    const cgst = tx.taxComponents![0]!;

    // Initially empty baseline
    const initialMap = await repos.sync.getRemoteActiveTaxIds!([tx.id]);
    expect(initialMap.get(tx.id) ?? []).toEqual([]);

    // replaceRemoteActiveTaxIds sets exact active set
    await repos.sync.replaceRemoteActiveTaxIds!(tx.id, [cgst.id, 'remote-igst']);
    expect((await repos.sync.getRemoteActiveTaxIds!([tx.id])).get(tx.id)).toEqual(
      [cgst.id, 'remote-igst'].sort(),
    );

    // upsertRemoteActiveTaxId toggles add/remove
    await repos.sync.upsertRemoteActiveTaxId!(tx.id, 'remote-sgst', true);
    await repos.sync.upsertRemoteActiveTaxId!(tx.id, 'remote-igst', false);
    expect((await repos.sync.getRemoteActiveTaxIds!([tx.id])).get(tx.id)).toEqual(
      [cgst.id, 'remote-sgst'].sort(),
    );

    // applyRemoteBundle records incoming remote active state even when LWW skips merging an older remote edit
    await repos.sync.applyRemoteBundle({
      categories: [],
      paymentMethods: [],
      tags: [],
      budgets: [],
      transactions: [],
      transactionTags: [],
      transactionTaxes: [
        {
          id: 'remote-older-active',
          transactionId: tx.id,
          taxType: 'cgst',
          customName: null,
          customNameKey: null,
          amountMinor: 100,
          sortOrder: 0,
          deletedAt: null,
          createdAt: '2020-01-01T00:00:00.000Z',
          updatedAt: '2020-01-01T00:00:00.000Z',
        },
        {
          id: 'remote-sgst',
          transactionId: tx.id,
          taxType: 'sgst',
          customName: null,
          customNameKey: null,
          amountMinor: 200,
          sortOrder: 1,
          deletedAt: '2026-12-21T00:00:00.000Z',
          createdAt: '2026-12-20T00:00:00.000Z',
          updatedAt: '2026-12-21T00:00:00.000Z',
        },
      ],
    });
    const afterPullMap = await repos.sync.getRemoteActiveTaxIds!([tx.id]);
    expect(afterPullMap.get(tx.id)).toEqual([cgst.id, 'remote-older-active'].sort());
  });
});


