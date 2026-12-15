import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import type { Database } from './database.js';

const MIGRATIONS = [[1, 'v3/001_initial.sql']] as const;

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

/**
 * Copies unexpired auth entries and the processing defaults from a media_v2 installation into a
 * migrated media_v3 schema. Repeatable; media_v2 is only read.
 */
export async function carryOverFromV2(database: Database): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    await LOCK.execute(transaction);
    const {
      rows: [found],
    } = await sql<{
      source: boolean;
    }>`SELECT to_regclass('media_v2.auth_entries') IS NOT NULL AND to_regclass('media_v2.processing_defaults') IS NOT NULL AS source`.execute(
      transaction,
    );
    if (!found?.source) throw new Error('No media_v2 installation to carry over');
    const migration = await readFile(
      new URL('../migrations/carry-over-from-v2.sql', import.meta.url),
      'utf8',
    );
    await sql.raw(migration).execute(transaction);
  });
}
