import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { sql } from 'kysely';
import type { Database } from './database.js';
import { LATEST_MIGRATION_VERSION } from './migrations.js';
import { findUnreadableDocuments } from './postgres.js';

/** Covers clock differences between the API and the database, and writes in flight at a check. */
const OVERLAP_MS = 60 * 60_000;

/**
 * Identifies the code that decides whether a stored document is readable: the modules that define
 * the document schemas and invariants, the zod release and the schema version. Hashing the modules
 * also covers refinements, which a JSON Schema leaves out; an unrelated edit only costs one full
 * check.
 */
async function documentFormat(): Promise<string> {
  const { resolve } = createRequire(import.meta.url);
  const contracts = dirname(resolve('@media-ingest/contracts'));
  const sdk = dirname(resolve('@media-ingest/sdk'));
  const hash = createHash('sha256').update(`${LATEST_MIGRATION_VERSION}\n`);
  for (const file of [
    join(contracts, 'media.js'),
    join(sdk, 'documents.js'),
    join(sdk, 'invariants.js'),
    resolve('zod/package.json'),
  ])
    hash.update(await readFile(file)).update('\n');
  return hash.digest('hex');
}

/**
 * Finds stored documents this version cannot read. Reading them all transfers the whole database,
 * so after a clean check by the same document format only rows written since are read. A failed
 * check is not recorded.
 */
export async function checkStoredDocuments(
  db: Database,
): Promise<{ failures: string[]; since: Date | null }> {
  const format = await documentFormat();
  const last = await db
    .selectFrom('media_v3.document_checks')
    .select(['format', 'checked_at'])
    .executeTakeFirst();
  const since = last?.format === format ? new Date(last.checked_at.getTime() - OVERLAP_MS) : null;
  const { now } = await db
    .selectNoFrom(sql<Date>`clock_timestamp()`.as('now'))
    .executeTakeFirstOrThrow();
  const failures = await findUnreadableDocuments(db, since ?? undefined);
  if (!failures.length) {
    const record = { format, checked_at: now };
    await db
      .insertInto('media_v3.document_checks')
      .values(record)
      .onConflict((conflict) => conflict.column('singleton').doUpdateSet(record))
      .execute();
  }
  return { failures, since };
}
