import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sql } from 'kysely';
import { expect, it } from 'vitest';
import { createDatabase } from '../../packages/adapters/src/database.js';
import { LATEST_MIGRATION_VERSION } from '../../packages/adapters/src/migrations.js';
import {
  lockDatabase,
  requireDisposableDatabase,
  verifyDisposableDatabase,
} from '../support/database.js';

const run = promisify(execFile);

it('refuses v1 and incomplete v2, then cuts over and rolls back without changing archived data', async () => {
  const url = requireDisposableDatabase(process.env.TEST_DATABASE_URL ?? '');
  const database = createDatabase(url, 3);
  const root = await mkdtemp(join(tmpdir(), 'media-cutover-'));
  const legacy = join(root, 'archived-upload');
  const current = join(root, 'v2', 'new-upload');
  const invoke = (entry: 'main' | 'migrate') =>
    run(process.execPath, [`apps/api/dist/${entry}.js`], {
      env: {
        DATABASE_URL: url,
        MEDIA_OWNER_TOKEN: 'fixture'.repeat(6),
        MEDIA_WORK_ROOT: root,
        MEDIA_HOST: '127.0.0.1',
        HOME: root,
      },
      timeout: 5000,
    });
  const snapshot = async () => ({
    ledger: (await sql`SELECT * FROM media_v1.migrations ORDER BY version`.execute(database)).rows,
    sentinel: (await sql`SELECT * FROM media_v1.cutover_sentinel`.execute(database)).rows,
    upload: await readFile(legacy, 'utf8'),
  });
  let unlock: (() => Promise<void>) | undefined;
  try {
    await verifyDisposableDatabase(database, url);
    unlock = await lockDatabase(database);
    await writeFile(legacy, 'old bytes');
    const {
      rows: [prior],
    } = await sql<{
      schema: boolean;
      ledger: boolean;
      active: boolean;
    }>`SELECT to_regnamespace('media_v1') IS NOT NULL AS schema, to_regclass('media_v1.migrations') IS NOT NULL AS ledger, to_regnamespace('media_v2') IS NOT NULL AS active`.execute(
      database,
    );
    if (!prior) throw new Error('Missing schema inventory');
    await database.transaction().execute(async (transaction) => {
      if (prior.active)
        await sql`ALTER SCHEMA media_v2 RENAME TO media_v2_before_rehearsal`.execute(transaction);
      if (!prior.schema) await sql`CREATE SCHEMA media_v1`.execute(transaction);
      if (!prior.ledger)
        await sql`CREATE TABLE media_v1.migrations (version integer PRIMARY KEY); INSERT INTO media_v1.migrations VALUES (7)`.execute(
          transaction,
        );
      await sql`CREATE TABLE media_v1.cutover_sentinel (id text PRIMARY KEY); INSERT INTO media_v1.cutover_sentinel VALUES ('archived')`.execute(
        transaction,
      );
    });
    try {
      const archived = await snapshot();
      await expect(invoke('main')).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('media_v2.jobs'),
      });
      await sql`CREATE SCHEMA media_v2; CREATE TABLE media_v2.jobs (id text); CREATE TABLE media_v2.migrations (version integer PRIMARY KEY)`.execute(
        database,
      );
      await expect(invoke('main')).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('Apply migrations through'),
      });
      await sql`DROP SCHEMA media_v2 CASCADE`.execute(database);
      await invoke('migrate');
      const ledger = await database.selectFrom('media_v2.migrations').selectAll().execute();
      expect(ledger).toEqual(
        Array.from({ length: LATEST_MIGRATION_VERSION }, (_, index) => ({
          version: index + 1,
          applied_at: expect.any(Date),
        })),
      );
      await invoke('migrate');
      expect(await database.selectFrom('media_v2.migrations').selectAll().execute()).toEqual(
        ledger,
      );
      expect(await database.selectFrom('media_v2.jobs').select('id').execute()).toEqual([]);
      expect(await snapshot()).toEqual(archived);
      await mkdir(join(root, 'v2'));
      await writeFile(current, 'new bytes');
      await sql`INSERT INTO media_v2.processing_defaults (transcription, understanding, article) VALUES ('auto', 'codex', 'claude-code')`.execute(
        database,
      );
      await database.transaction().execute(async (transaction) => {
        await sql`ALTER SCHEMA media_v2 RENAME TO media_v2_quarantined`.execute(transaction);
        expect(await snapshot()).toEqual(archived);
        expect(await readFile(current, 'utf8')).toBe('new bytes');
        expect(
          (
            await sql`SELECT transcription FROM media_v2_quarantined.processing_defaults`.execute(
              transaction,
            )
          ).rows,
        ).toEqual([{ transcription: 'auto' }]);
        await sql`ALTER SCHEMA media_v2_quarantined RENAME TO media_v2`.execute(transaction);
      });
    } finally {
      await database.transaction().execute(async (transaction) => {
        await sql`DROP SCHEMA IF EXISTS media_v2 CASCADE`.execute(transaction);
        if (prior.active)
          await sql`ALTER SCHEMA media_v2_before_rehearsal RENAME TO media_v2`.execute(transaction);
        await sql`DROP TABLE media_v1.cutover_sentinel`.execute(transaction);
        if (!prior.ledger) await sql`DROP TABLE media_v1.migrations`.execute(transaction);
        if (!prior.schema) await sql`DROP SCHEMA media_v1`.execute(transaction);
      });
    }
  } finally {
    await unlock?.();
    await database.destroy();
    await rm(root, { recursive: true, force: true });
  }
});
