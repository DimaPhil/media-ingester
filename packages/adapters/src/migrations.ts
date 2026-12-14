import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import type { Database } from './database.js';

const MIGRATIONS = [
  [1, '001_initial.sql'],
  [2, '002_upload_retention.sql'],
  [3, '003_processed_media.sql'],
  [4, '004_result_reuse.sql'],
  [5, '005_article_frames.sql'],
  [6, '006_job_chunks.sql'],
  [7, '007_processing_defaults.sql'],
] as const;

/** Schema version this code requires; the server should refuse to start on an older one. */
export const LATEST_MIGRATION_VERSION: number = MIGRATIONS.at(-1)![0];

/** Migrations are explicit: API startup must not silently change a production schema. */
export async function applyMigrations(database: Database): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    await sql`SELECT pg_advisory_xact_lock(716385901)`.execute(transaction);
    await sql`CREATE SCHEMA IF NOT EXISTS media_v1`.execute(transaction);
    await sql`CREATE TABLE IF NOT EXISTS media_v1.migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`.execute(
      transaction,
    );
    const rows = await transaction.selectFrom('media_v1.migrations').select('version').execute();
    const applied = new Set(rows.map((row) => row.version));
    for (const [version, file] of MIGRATIONS) {
      if (applied.has(version)) continue;
      const migration = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      await sql.raw(migration).execute(transaction);
      await transaction.insertInto('media_v1.migrations').values({ version }).execute();
    }
  });
}
