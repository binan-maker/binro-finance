import type { SqlDatabaseAdapter } from '@/database/driver';

const dbWriteQueues = new WeakMap<SqlDatabaseAdapter, Promise<void>>();

/**
 * Serializes write transactions per database adapter instance so concurrent async repository
 * operations (such as Promise.all calls) execute one after another without nested BEGIN errors
 * or stale read-then-write balance races.
 */
export async function runInSerializedTransaction(
  db: SqlDatabaseAdapter,
  task: () => Promise<void>,
): Promise<void> {
  const prev = dbWriteQueues.get(db) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  dbWriteQueues.set(db, current);
  await prev;
  try {
    await db.withTransactionAsync(task);
  } finally {
    release();
  }
}
