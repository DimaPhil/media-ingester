import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import type { Database } from './database.js';

const MIGRATIONS = [
  [1, 'v2/001_initial.sql'],
  [2, 'v2/002_plans.sql'],
  [3, 'v2/003_evidence.sql'],
  [4, 'v2/004_inputs.sql'],
  [5, 'v2/005_receipts.sql'],
  [6, 'v2/006_state.sql'],
] as const;

/** Schema version this code requires; the server should refuse to start on an older one. */
export const LATEST_MIGRATION_VERSION: number = MIGRATIONS.at(-1)![0];

/** Migrations are explicit: API startup must not silently change a production schema. */
export async function applyMigrations(database: Database): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    await sql`SELECT pg_advisory_xact_lock(716385901)`.execute(transaction);
    await sql`CREATE SCHEMA IF NOT EXISTS media_v2`.execute(transaction);
    await sql`CREATE TABLE IF NOT EXISTS media_v2.migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`.execute(
      transaction,
    );
    const rows = await transaction.selectFrom('media_v2.migrations').select('version').execute();
    const applied = new Set(rows.map((row) => row.version));
    for (const [version, file] of MIGRATIONS) {
      if (applied.has(version)) continue;
      const migration = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      await sql.raw(migration).execute(transaction);
      await transaction.insertInto('media_v2.migrations').values({ version }).execute();
    }
  });
}
