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

it('refuses missing or incomplete v3, migrates, carries over configuration and leaves v2 unchanged', async () => {
  const url = requireDisposableDatabase(process.env.TEST_DATABASE_URL ?? '');
  const database = createDatabase(url, 3);
  const root = await mkdtemp(join(tmpdir(), 'media-cutover-'));
  const archivedFile = join(root, 'v2', 'evidence', 'owner', 'archived-blob');
  const invoke = (entry: 'main' | 'migrate', ...args: string[]) =>
    run(process.execPath, [`apps/api/dist/${entry}.js`, ...args], {
      env: {
        DATABASE_URL: url,
        MEDIA_OWNER_TOKEN: 'fixture'.repeat(6),
        MEDIA_WORK_ROOT: root,
        MEDIA_HOST: '127.0.0.1',
        HOME: root,
      },
      timeout: 5000,
    });
  const archive = async () => ({
    ledger: (await sql`SELECT * FROM media_v2.migrations ORDER BY version`.execute(database)).rows,
    auth: (await sql`SELECT * FROM media_v2.auth_entries ORDER BY key`.execute(database)).rows,
    defaults: (await sql`SELECT * FROM media_v2.processing_defaults`.execute(database)).rows,
    sentinel: (await sql`SELECT * FROM media_v2.cutover_sentinel`.execute(database)).rows,
    file: await readFile(archivedFile, 'utf8'),
  });
  let unlock: (() => Promise<void>) | undefined;
  try {
    await verifyDisposableDatabase(database, url);
    unlock = await lockDatabase(database);
    const {
      rows: [prior],
    } = await sql<{
      v2: boolean;
      v3: boolean;
    }>`SELECT to_regnamespace('media_v2') IS NOT NULL AS v2, to_regnamespace('media_v3') IS NOT NULL AS v3`.execute(
      database,
    );
    if (!prior) throw new Error('Missing schema inventory');
    const live = Date.now() + 3_600_000;
    await database.transaction().execute(async (transaction) => {
      if (prior.v2)
        await sql`ALTER SCHEMA media_v2 RENAME TO media_v2_before_rehearsal`.execute(transaction);
      if (prior.v3)
        await sql`ALTER SCHEMA media_v3 RENAME TO media_v3_before_rehearsal`.execute(transaction);
      // The parts of a media_v2 installation that the cutover reads, with its enum-typed defaults.
      await sql`CREATE SCHEMA media_v2;
        CREATE TABLE media_v2.migrations (version integer PRIMARY KEY);
        INSERT INTO media_v2.migrations VALUES (1), (2), (3), (4), (5), (6);
        CREATE TYPE media_v2.transcription_provider AS ENUM ('auto', 'local');
        CREATE TABLE media_v2.processing_defaults (singleton boolean PRIMARY KEY DEFAULT true, transcription media_v2.transcription_provider NOT NULL, understanding text NOT NULL, article text NOT NULL);
        INSERT INTO media_v2.processing_defaults (transcription, understanding, article) VALUES ('local', 'google-gemini', 'codex');
        CREATE TABLE media_v2.auth_entries (key text PRIMARY KEY, value jsonb NOT NULL, expires_at bigint NOT NULL);
        CREATE TABLE media_v2.cutover_sentinel (id text PRIMARY KEY);
        INSERT INTO media_v2.cutover_sentinel VALUES ('archived')`.execute(transaction);
      await sql`INSERT INTO media_v2.auth_entries VALUES ('client:live', '{"name":"agent"}', ${live}), ('code:expired', '{"grant":1}', 1)`.execute(
        transaction,
      );
    });
    try {
      await mkdir(join(root, 'v2', 'evidence', 'owner'), { recursive: true });
      await writeFile(archivedFile, 'old bytes');
      const archived = await archive();
      await expect(invoke('main')).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('media_v3.jobs'),
      });
      await sql`CREATE SCHEMA media_v3; CREATE TABLE media_v3.jobs (id text); CREATE TABLE media_v3.migrations (version integer PRIMARY KEY)`.execute(
        database,
      );
      await expect(invoke('main')).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('Apply migrations through'),
      });
      await sql`DROP SCHEMA media_v3 CASCADE`.execute(database);

      await invoke('migrate', '--carry-over-v2');
      const ledger = await database.selectFrom('media_v3.migrations').selectAll().execute();
      expect(ledger).toEqual(
        Array.from({ length: LATEST_MIGRATION_VERSION }, (_, index) => ({
          version: index + 1,
          applied_at: expect.any(Date),
        })),
      );
      // Repeating both steps changes nothing.
      await invoke('migrate', '--carry-over-v2');
      expect(await database.selectFrom('media_v3.migrations').selectAll().execute()).toEqual(
        ledger,
      );
      expect(await database.selectFrom('media_v3.jobs').select('id').execute()).toEqual([]);
      expect(
        await database.selectFrom('media_v3.auth_entries').selectAll().orderBy('key').execute(),
      ).toEqual([{ key: 'client:live', value: { name: 'agent' }, expires_at: String(live) }]);
      expect(
        await database
          .selectFrom('media_v3.processing_defaults')
          .select(['transcription', 'understanding', 'article'])
          .execute(),
      ).toEqual([{ transcription: 'local', understanding: 'google-gemini', article: 'codex' }]);
      // media_v2 and its files remain the rollback target.
      expect(await archive()).toEqual(archived);

      await sql`ALTER SCHEMA media_v2 RENAME TO media_v2_hidden`.execute(database);
      try {
        await expect(invoke('migrate', '--carry-over-v2')).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining('No media_v2 installation'),
        });
      } finally {
        await sql`ALTER SCHEMA media_v2_hidden RENAME TO media_v2`.execute(database);
      }
    } finally {
      await database.transaction().execute(async (transaction) => {
        await sql`DROP SCHEMA IF EXISTS media_v3 CASCADE`.execute(transaction);
        await sql`DROP SCHEMA IF EXISTS media_v2 CASCADE`.execute(transaction);
        if (prior.v3)
          await sql`ALTER SCHEMA media_v3_before_rehearsal RENAME TO media_v3`.execute(transaction);
        if (prior.v2)
          await sql`ALTER SCHEMA media_v2_before_rehearsal RENAME TO media_v2`.execute(transaction);
      });
    }
  } finally {
    await unlock?.();
    await database.destroy();
    await rm(root, { recursive: true, force: true });
  }
});
