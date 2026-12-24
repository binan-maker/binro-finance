import type { SqlDatabaseAdapter } from '@/database/driver';

export async function hasTable(
  db: SqlDatabaseAdapter,
  tableName: string,
): Promise<boolean> {
  const row = await db.getFirstAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    tableName,
  );
  return Boolean(row);
}

export async function hasColumn(
  db: SqlDatabaseAdapter,
  tableName: string,
  columnName: string,
): Promise<boolean> {
  if (!(await hasTable(db, tableName))) {
    return false;
  }
  const columns = await db.getAllAsync<{ name: string }>(
    `PRAGMA table_info(${tableName})`,
  );
  return columns.some((col) => col.name === columnName);
}
