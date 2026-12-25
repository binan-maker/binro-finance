import type { SqlDatabaseAdapter } from '../driver';
import { initialMigration, seedDefaultSettings } from './001_initial';
import {
  seedDefaultCurrencies,
  seedDefaultPaymentMethods,
  seedV2DefaultCategoriesSafely,
  v2RedesignMigration,
} from './002_v2_redesign';
import { v3ProfileTagsMigration } from './003_v3_profile_tags_archive';
import { v4BudgetsImagesMigration } from './004_v4_budgets_images';
import { v5PmImagesSyncProfileMigration } from './005_v5_pm_images_sync_profile';
import { v6AccountsMigration } from './006_v6_accounts';
import { v6_1AccountGuardsMigration } from './007_v6_1_account_guards';
import { v8Stage2TxAccountGuardsMigration } from './008_v8_stage2_tx_account_guards';
import { v9Stage3TransfersMigration } from './009_v9_stage3_transfers';
import { v10Stage4SavingsPotsMigration } from './010_v10_stage4_savings_pots';
import { v11Stage5PotSpendingMigration } from './011_v11_stage5_pot_spending';
import { v12TransactionTaxesMigration } from './012_v12_transaction_taxes';
import type { DatabaseMigration } from './types';

export const MIGRATIONS: readonly DatabaseMigration[] = [
  initialMigration,
  v2RedesignMigration,
  v3ProfileTagsMigration,
  v4BudgetsImagesMigration,
  v5PmImagesSyncProfileMigration,
  v6AccountsMigration,
  v6_1AccountGuardsMigration,
  v8Stage2TxAccountGuardsMigration,
  v9Stage3TransfersMigration,
  v10Stage4SavingsPotsMigration,
  v11Stage5PotSpendingMigration,
  v12TransactionTaxesMigration,
];

interface UserVersionRow {
  user_version: number;
}

export async function runMigrations(db: SqlDatabaseAdapter): Promise<number> {
  await db.execAsync('PRAGMA foreign_keys = ON;');

  const row = await db.getFirstAsync<UserVersionRow>('PRAGMA user_version;');
  let currentVersion = row?.user_version ?? 0;

  const pending = MIGRATIONS.filter((m) => m.version > currentVersion).sort(
    (a, b) => a.version - b.version,
  );

  for (const migration of pending) {
    await db.withTransactionAsync(async () => {
      await migration.up(db);
      await db.execAsync(`PRAGMA user_version = ${migration.version};`);
    });
    currentVersion = migration.version;
  }

  // Ensure baseline seed rows exist safely without duplicating after partial clears or upgrades
  await db.withTransactionAsync(async () => {
    await seedDefaultSettings(db);
    await seedDefaultPaymentMethods(db);
    await seedDefaultCurrencies(db);
    await seedV2DefaultCategoriesSafely(db);
  });

  return currentVersion;
}
