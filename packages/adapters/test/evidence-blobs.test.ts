import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  lockDatabase,
  testDatabaseUrl,
  verifyDisposableDatabase,
} from '../../../test/support/database.js';
import { createDatabase } from '../src/database.js';
import { EVIDENCE_BLOB_LOCK, NodeEvidenceBlobs } from '../src/evidence-blobs.js';
import { applyMigrations } from '../src/migrations.js';

const owner = randomUUID();
const bytes = Buffer.from('original');
let root: string;
let store: NodeEvidenceBlobs;
const path = (...parts: string[]) => join(root, 'evidence', owner, ...parts);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'media-evidence-'));
  store = new NodeEvidenceBlobs(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('publishes private independent copies without leaving temporary files', async () => {
  const refs = await Promise.all([store.put(owner, bytes), store.put(owner, bytes)]);
  expect(refs[0]).not.toBe(refs[1]);
  expect((await readdir(path())).sort()).toEqual([...refs].sort());
  expect((await stat(path())).mode & 0o777).toBe(0o700);
  expect((await stat(path(refs[0]))).mode & 0o777).toBe(0o600);
  expect(await store.get(owner, refs[0])).toEqual(bytes);
  expect(await store.get('other', refs[0])).toBeNull();
  expect(await store.get(owner, `../${owner}/${refs[0]}`)).toBeNull();
  expect(await store.get(`../${owner}`, refs[0])).toBeNull();
  await expect(store.put('..', bytes)).rejects.toMatchObject({ code: 'invalid_input' });
  await expect(store.put(owner, Buffer.alloc(0))).rejects.toMatchObject({ code: 'invalid_media' });
});

it('rejects length changes, same-size corruption and missing files', async () => {
  const ref = await store.put(owner, bytes);
  for (const content of ['short', 'tampered']) {
    await writeFile(path(ref), content);
    expect(await store.get(owner, ref)).toBeNull();
  }
  await rm(path(ref));
  expect(await store.get(owner, ref)).toBeNull();
});

it('does not follow owner or file symlinks and reports safe storage failures', async () => {
  const ref = await store.put(owner, bytes);
  await symlink(path(), join(root, 'evidence', 'other'));
  expect(await store.get('other', ref)).toBeNull();
  await expect(store.put('other', bytes)).rejects.toMatchObject({
    code: 'storage_error',
    retryable: true,
  });
  const second = await store.put(owner, bytes);
  await rm(path(second));
  await symlink(path(ref), path(second));
  await expect(store.get(owner, second)).rejects.toMatchObject({
    code: 'storage_error',
    retryable: true,
    message: 'Could not read evidence',
  });
});

const url = testDatabaseUrl();
describe.skipIf(!url)('evidence cleanup', () => {
  const db = createDatabase(url ?? 'postgres://localhost/media_ingest_test', 4);
  let unlock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    await verifyDisposableDatabase(db, url!);
    unlock = await lockDatabase(db);
    await applyMigrations(db);
  }, 600_000);
  afterAll(async () => {
    try {
      if (unlock) {
        await db.deleteFrom('media_v3.evidence').where('owner_id', '=', owner).execute();
        await db.deleteFrom('media_v3.media').where('owner_id', '=', owner).execute();
      }
    } finally {
      await unlock?.();
      await db.destroy();
    }
  });

  it('removes only stale unreferenced files, even with concurrent sweeps', async () => {
    expect(await store.sweep(db)).toBe(0);
    const orphan = await store.put(owner, bytes);
    const fresh = await store.put(owner, bytes);
    await writeFile(path(`${orphan}.tmp`), bytes);
    await writeFile(path('unrelated'), bytes);
    for (const name of [orphan, `${orphan}.tmp`, 'unrelated']) await utimes(path(name), 1, 1);
    const counts = await Promise.all([store.sweep(db), store.sweep(db)]);
    expect(counts[0] + counts[1]).toBe(2);
    expect((await readdir(path())).sort()).toEqual([fresh, 'unrelated']);
  });

  it('does not read, publish or sweep through a redirected evidence root', async () => {
    const ref = await store.put(owner, bytes);
    await utimes(path(ref), 1, 1);
    const target = join(root, 'elsewhere');
    await rename(join(root, 'evidence'), target);
    await symlink(target, join(root, 'evidence'));
    await expect(store.get(owner, ref)).rejects.toMatchObject({ code: 'storage_error' });
    await expect(store.put(owner, bytes)).rejects.toMatchObject({ code: 'storage_error' });
    await expect(store.sweep(db)).rejects.toMatchObject({ code: 'storage_error' });
    expect(await readdir(join(target, owner))).toEqual([ref]);
  });

  it('waits for a publisher, then preserves its referenced file while reading', async () => {
    const ref = await store.put(owner, bytes);
    await utimes(path(ref), 1, 1);
    const publisher = await db.startTransaction().execute();
    let sweep: Promise<number> | undefined;
    try {
      await sql`SELECT pg_advisory_xact_lock_shared(${EVIDENCE_BLOB_LOCK})`.execute(publisher);
      const media = await publisher
        .insertInto('media_v3.media')
        .values({ owner_id: owner, namespace: 'youtube', source_key: randomUUID() })
        .returning('id')
        .executeTakeFirstOrThrow();
      const evidence = randomUUID();
      await publisher
        .insertInto('media_v3.evidence')
        .values({
          id: evidence,
          owner_id: owner,
          media_id: media.id,
          kind: 'scenes',
          input_key: 'a'.repeat(64),
          output_digest: 'b'.repeat(64),
          version: 1,
          is_current: false,
          reusable: false,
          expires_at: new Date(0),
        })
        .execute();
      await publisher
        .insertInto('media_v3.evidence_blobs')
        .values({
          evidence_id: evidence,
          ordinal: 0,
          blob_ref: ref,
          sha256: ref.slice(0, 64),
          size_bytes: bytes.length,
          frame_id: 'f01',
          at_ms: 0,
        })
        .execute();
      sweep = store.sweep(db);
      await vi.waitFor(async () => {
        const waiting =
          await sql`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=${EVIDENCE_BLOB_LOCK} AND NOT granted`.execute(
            db,
          );
        expect(waiting.rows).toHaveLength(1);
      });
      await publisher.commit().execute();
    } finally {
      if (!publisher.isCommitted) await publisher.rollback().execute();
      await sweep;
    }
    expect(await sweep).toBe(0);
    expect(await Promise.all([store.get(owner, ref), store.sweep(db)])).toEqual([bytes, 0]);
  });
});
