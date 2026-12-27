import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import type { Database } from './database.js';

const MIGRATIONS = [
  [1, 'v3/001_initial.sql'],
  [2, 'v3/002_job_events.sql'],
] as const;

/** Schema version this code requires; the server should refuse to start on an older one. */
export const LATEST_MIGRATION_VERSION: number = MIGRATIONS.at(-1)![0];

const LOCK = sql`SELECT pg_advisory_xact_lock(716385901)`;

/** Migrations are explicit: API startup must not silently change a production schema. */
export async function applyMigrations(database: Database): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    await LOCK.execute(transaction);
    await sql`CREATE SCHEMA IF NOT EXISTS media_v3`.execute(transaction);
    await sql`CREATE TABLE IF NOT EXISTS media_v3.migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`.execute(
      transaction,
    );
    // Bookkeeping like the ledger, so it is not a schema version an older image would refuse.
    await sql`CREATE TABLE IF NOT EXISTS media_v3.document_checks (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), format text NOT NULL, checked_at timestamptz NOT NULL)`.execute(
      transaction,
    );
    const rows = await transaction.selectFrom('media_v3.migrations').select('version').execute();
    const applied = new Set(rows.map((row) => row.version));
    for (const [version, file] of MIGRATIONS) {
      if (applied.has(version)) continue;
      const migration = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      await sql.raw(migration).execute(transaction);
      await transaction.insertInto('media_v3.migrations').values({ version }).execute();
    }
  });
}
