import { createHash, randomUUID } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { createDatabase } from '../src/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresFrameStore } from '../src/frame-store.js';
import { applyMigrations } from '../src/postgres.js';
import {
  lockDatabase,
  testDatabaseUrl,
  verifyDisposableDatabase,
} from '../../../test/support/database.js';

const url = testDatabaseUrl();
describe.skipIf(!url)('article frame store', () => {
  const database = createDatabase(url ?? 'postgres://localhost/media_ingest_test', 4);
  const owner = `frames-${randomUUID()}`;
  const other = `frames-${randomUUID()}`;
  const bytes = Buffer.from('RIFF....WEBP frame bytes');
  const id = createHash('sha256').update(bytes).digest('hex');
  let root: string;
  let store: PostgresFrameStore;
  let verified = false;
  const exists = (ownerId: string, frame: string) =>
    access(join(root, 'frames', ownerId, frame.slice(0, 2), `${frame}.webp`)).then(
      () => true,
      () => false,
    );
  const age = (jobId: string, days: number) =>
    sql`UPDATE media_v2.article_frames SET created_at = clock_timestamp() - make_interval(days => ${days})
      WHERE owner_id=${owner} AND job_id=${jobId}`.execute(database);
  let unlock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    await verifyDisposableDatabase(database, url!);
    verified = true;
    unlock = await lockDatabase(database);
    await applyMigrations(database);
    root = await mkdtemp(join(tmpdir(), 'media-frames-'));
    store = new PostgresFrameStore(database, root);
  }, 600_000);
  afterAll(async () => {
    try {
      if (verified) {
        await database
          .deleteFrom('media_v2.article_frames')
          .where('owner_id', 'in', [owner, other])
          .execute();
        await database.deleteFrom('media_v2.results').where('owner_id', '=', owner).execute();
        await database.deleteFrom('media_v2.jobs').where('owner_id', '=', owner).execute();
        await database.deleteFrom('media_v2.media').where('owner_id', '=', owner).execute();
      }
    } finally {
      await unlock?.();
      await database.destroy();
      if (root) await rm(root, { recursive: true, force: true });
    }
  });

  it('stores bytes under their hash and reads them only for their owner', async () => {
    const job = randomUUID();
    expect(await store.put(owner, job, bytes)).toBe(id);
    expect(await store.put(owner, job, bytes)).toBe(id);
    expect(Buffer.from((await store.read(owner, id))!)).toEqual(bytes);
    expect(await store.read(other, id)).toBeNull();
    expect(await store.read(owner, 'f'.repeat(64))).toBeNull();
    expect(await store.read(owner, '../../etc/passwd')).toBeNull();
    await expect(store.put('bad/owner', job, bytes)).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(store.put(owner, job, new Uint8Array())).rejects.toMatchObject({
      code: 'invalid_media',
    });
    const {
      rows: [row],
    } = await sql<{ rows: number }>`SELECT count(*)::int AS rows FROM media_v2.article_frames
      WHERE owner_id=${owner} AND id=${id}`.execute(database);
    expect(row!.rows).toBe(1);
    // A record without its file reads as missing instead of failing.
    await rm(join(root, 'frames', owner), { recursive: true });
    expect(await store.read(owner, id)).toBeNull();
    await database.deleteFrom('media_v2.article_frames').where('owner_id', '=', owner).execute();
  });

  it('sweeps only old frames whose job left no result and is not still active', async () => {
    const [retained, active, orphan, fresh] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    const frame = (label: string) => Buffer.from(`frame ${label}`);
    const ids = {
      retained: await store.put(owner, retained, frame('retained')),
      active: await store.put(owner, active, frame('active')),
      orphan: await store.put(owner, orphan, frame('orphan')),
      fresh: await store.put(owner, fresh, frame('fresh')),
    };
    // The same picture also belongs to the retained job, so its file must survive the orphan.
    await store.put(owner, retained, frame('orphan'));
    await sql`WITH item AS (INSERT INTO media_v2.media (owner_id,source_kind,namespace,source_key)
      VALUES (${owner},'http','fixture','media') RETURNING id)
      INSERT INTO media_v2.results (id,owner_id,media_id,external_id,created_at,completed_at,request_kind,source_kind,source_uri,request_provider,output)
      SELECT ${retained},${owner},id,'media',now(),now(),'transcription','http','https://example.com/media','auto','{}' FROM item`.execute(
      database,
    );
    await sql`INSERT INTO media_v2.jobs (id, owner_id, status, created_at, request_kind, source_kind, source_uri, request_provider)
      VALUES (${active}, ${owner}, 'queued', clock_timestamp(), 'transcription', 'http', 'https://example.com/media', 'auto')`.execute(
      database,
    );
    for (const job of [retained, active, orphan]) await age(job, 31);
    expect(await store.sweep()).toBe(1);
    expect(await exists(owner, ids.orphan)).toBe(true);
    expect(await store.read(owner, ids.orphan)).not.toBeNull();
    await database.deleteFrom('media_v2.jobs').where('id', '=', active).execute();
    expect(await store.sweep()).toBe(1);
    expect(await exists(owner, ids.active)).toBe(false);
    expect(await store.read(owner, ids.active)).toBeNull();
    expect(await store.read(owner, ids.retained)).not.toBeNull();
    expect(await store.read(owner, ids.fresh)).not.toBeNull();
    // Rendering an old orphan again restarts its retention.
    await age(fresh, 31);
    await store.put(owner, fresh, frame('fresh'));
    expect(await store.sweep()).toBe(0);
  });
});
