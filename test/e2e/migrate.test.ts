import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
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

it('refuses a missing or incomplete schema at startup, migrates repeatably and checks stored records', async () => {
  const url = requireDisposableDatabase(process.env.TEST_DATABASE_URL ?? '');
  const database = createDatabase(url, 3);
  const root = await mkdtemp(join(tmpdir(), 'media-migrate-'));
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
  let unlock: (() => Promise<void>) | undefined;
  try {
    await verifyDisposableDatabase(database, url);
    unlock = await lockDatabase(database);
    const {
      rows: [prior],
    } = await sql<{
      v3: boolean;
    }>`SELECT to_regnamespace('media_v3') IS NOT NULL AS v3`.execute(database);
    if (!prior) throw new Error('Missing schema inventory');
    if (prior.v3)
      await sql`ALTER SCHEMA media_v3 RENAME TO media_v3_before_rehearsal`.execute(database);
    try {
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

      expect((await invoke('migrate')).stdout).toContain('Checked every stored document');
      const ledger = await database.selectFrom('media_v3.migrations').selectAll().execute();
      expect(ledger).toEqual(
        Array.from({ length: LATEST_MIGRATION_VERSION }, (_, index) => ({
          version: index + 1,
          applied_at: expect.any(Date),
        })),
      );
      // Repeating the migration changes nothing.
      expect((await invoke('migrate')).stdout).toContain('Document format unchanged');
      expect(await database.selectFrom('media_v3.migrations').selectAll().execute()).toEqual(
        ledger,
      );
      expect(await database.selectFrom('media_v3.jobs').select('id').execute()).toEqual([]);

      // A stored record this version cannot read stops the deploy before the service starts.
      await sql`INSERT INTO media_v3.auth_entries VALUES ('token:unreadable', '{"resource":1}', ${Date.now() + 60_000})`.execute(
        database,
      );
      await expect(invoke('migrate')).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/1 stored records cannot be read[\s\S]*auth token entry/),
      });
      await sql`DELETE FROM media_v3.auth_entries WHERE key = 'token:unreadable'`.execute(database);
      expect((await invoke('migrate')).stdout).toContain('Stored documents are readable');
    } finally {
      await database.transaction().execute(async (transaction) => {
        await sql`DROP SCHEMA IF EXISTS media_v3 CASCADE`.execute(transaction);
        if (prior.v3)
          await sql`ALTER SCHEMA media_v3_before_rehearsal RENAME TO media_v3`.execute(transaction);
      });
    }
  } finally {
    await unlock?.();
    await database.destroy();
    await rm(root, { recursive: true, force: true });
  }
});
