import { randomUUID } from 'node:crypto';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { createDatabase } from '../src/database.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { JobRecord, Lease } from '@media-ingest/sdk';
import { LeaseLostError } from '@media-ingest/sdk';
import {
  applyMigrations,
  findUnreadableDocuments,
  LATEST_MIGRATION_VERSION,
  PostgresAuthStore,
  PostgresJobRepository,
} from '../src/postgres.js';
import { checkStoredDocuments } from '../src/document-check.js';
import { NodeFiles } from '../src/files.js';
import { PostgresDefaults } from '../src/defaults.js';
import { PostgresUploadRetention } from '../src/upload-retention.js';
import { PostgresJobRetention } from '../src/job-retention.js';
import {
  lockDatabase,
  testDatabaseUrl,
  verifyDisposableDatabase,
} from '../../../test/support/database.js';

const url = testDatabaseUrl();
describe.skipIf(!url)('PostgreSQL persistence integration', () => {
  const database = createDatabase(url ?? 'postgres://localhost/media_ingest_test', 8);
  const repository = new PostgresJobRepository(database);
  const prefix = `test-${randomUUID()}`;
  const owners: string[] = [];
  let verified = false;
  let workRoot: string;
  function job(idempotencyKey?: string): JobRecord {
    const ownerId = `${prefix}-${randomUUID()}`;
    owners.push(ownerId);
    return {
      id: randomUUID(),
      ownerId,
      idempotencyKey,
      status: 'queued',
      request: {
        kind: 'transcription',
        source: { kind: 'http', uri: 'https://example.com/audio.mp3' },
        provider: 'openai',
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      completedChunks: 0,
      totalChunks: 0,
      attempt: 0,
      result: null,
      error: null,
      plan: null,
      chunks: {},
      leaseToken: null,
      leaseExpiresAt: null,
      sourceFingerprint: null,
    };
  }
  let unlock: (() => Promise<void>) | undefined;
  it('shares a single set of defaults between service instances', async () => {
    const store = new PostgresDefaults(database);
    await database.deleteFrom('media_v3.processing_defaults').execute();
    try {
      const initial = await store.read();
      expect(initial.transcription).toBe('auto');
      await store.save({ ...initial, transcription: 'codex' });
      expect((await new PostgresDefaults(database).read()).transcription).toBe('codex');
      await store.save(initial);
      expect(await store.read()).toEqual(initial);
    } finally {
      await database.deleteFrom('media_v3.processing_defaults').execute();
    }
  });
  beforeAll(async () => {
    await verifyDisposableDatabase(database, url!);
    verified = true;
    unlock = await lockDatabase(database);
    // TEST_DATABASE_URL must point to a disposable database. Queue-wide claims require isolation.
    await Promise.all([applyMigrations(database), applyMigrations(database)]);
    await sql`TRUNCATE media_v3.media, media_v3.jobs, media_v3.auth_entries, media_v3.upload_retention CASCADE`.execute(
      database,
    );
    workRoot = await mkdtemp(join(tmpdir(), 'media-retention-'));
  }, 600_000);
  afterAll(async () => {
    if (!verified) return database.destroy();
    try {
      for (const owner of owners) {
        await database.deleteFrom('media_v3.jobs').where('owner_id', '=', owner).execute();
        await database.deleteFrom('media_v3.results').where('owner_id', '=', owner).execute();
      }
      await database
        .deleteFrom('media_v3.auth_entries')
        .where('key', 'like', prefix + '%')
        .execute();
      await database
        .deleteFrom('media_v3.upload_retention')
        .where('owner_id', 'like', prefix + '%')
        .execute();
    } finally {
      if (workRoot) await rm(workRoot, { recursive: true, force: true });
      await unlock?.();
      await database.destroy();
    }
  });

  it('atomically deduplicates concurrent submissions and rejects mismatched requests', async () => {
    const first = job('same-key');
    const results = await Promise.all(
      Array.from({ length: 5 }, () => repository.enqueue({ ...first, id: randomUUID() })),
    );
    expect(new Set(results.map((value) => value.id)).size).toBe(1);
    expect(
      (
        await repository.enqueue({
          ...first,
          id: randomUUID(),
          request: { ...first.request, source: { uri: first.request.source.uri, kind: 'http' } },
        })
      ).id,
    ).toBe(results[0]!.id);
    await expect(
      repository.enqueue({
        ...first,
        id: randomUUID(),
        request: { ...first.request, model: 'different' },
      }),
    ).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
    expect(await repository.get('different-owner', results[0]!.id)).toBeNull();
    expect(await repository.list(first.ownerId, { limit: 20 })).toHaveLength(1);
    expect(await repository.list(first.ownerId, { limit: 20, status: 'completed' })).toHaveLength(
      0,
    );
    await database.deleteFrom('media_v3.jobs').where('owner_id', '=', first.ownerId).execute();
  });

  it('rolls back a failed baseline and its ledger together', async () => {
    await sql`ALTER SCHEMA media_v3 RENAME TO media_v3_saved`.execute(database);
    try {
      await sql`CREATE SCHEMA media_v3; CREATE TABLE media_v3.processing_defaults (id int)`.execute(
        database,
      );
      await expect(applyMigrations(database)).rejects.toMatchObject({ code: '42P07' });
      const { rows } =
        await sql`SELECT to_regclass('media_v3.jobs') AS jobs, to_regclass('media_v3.migrations') AS ledger`.execute(
          database,
        );
      expect(rows).toEqual([{ jobs: null, ledger: null }]);
    } finally {
      await sql`DROP SCHEMA IF EXISTS media_v3 CASCADE; ALTER SCHEMA media_v3_saved RENAME TO media_v3`.execute(
        database,
      );
    }
    await applyMigrations(database);
  });

  it('expires only terminal execution records and preserves results and failed inputs', async () => {
    const files = new NodeFiles({ workRoot });
    const uploads = new PostgresUploadRetention(database, files);
    const coordinatedFiles = new NodeFiles({ workRoot, uploadLifecycle: uploads });
    const jobs = new PostgresJobRepository(database, undefined, uploads);
    const retention = new PostgresJobRetention(database, uploads);
    const original = job();
    const upload = await coordinatedFiles.upload(
      original.ownerId,
      'recording.wav',
      Buffer.from('keep failed input').toString('base64'),
    );
    original.request.source = upload.source;
    await jobs.enqueue(original);
    const lease = (await jobs.claim(0, 60_000))!;
    expect(lease.job.id).toBe(original.id);
    const chunk = { text: 'Saved words', segments: [], timeRanges: [], detectedLanguage: 'en' };
    const result = {
      ...chunk,
      kind: 'transcription' as const,
      provider: 'openai' as const,
      model: 'fixture',
    };
    await jobs.savePlan(
      original.id,
      lease.token,
      [{ index: 0, startMs: 0, endMs: 1000 }],
      'content',
      0,
    );
    await jobs.saveChunk(original.id, lease.token, 0, chunk, 0);
    await jobs.complete(original.id, lease.token, result, 0, {
      source: {
        source: upload.source,
        fileName: 'recording.wav',
        mimeType: 'audio/wav',
        metadata: { mediaId: upload.source.uri },
      },
      inspection: { durationMs: 1000, hasAudio: true, hasVideo: false },
    });
    const failed = { ...job(), ownerId: original.ownerId };
    failed.request.source = upload.source;
    await jobs.enqueue(failed);
    const failedLease = (await jobs.claim(0, 60_000))!;
    expect(failedLease.job.id).toBe(failed.id);
    await jobs.fail(
      failed.id,
      failedLease.token,
      { code: 'fixture', message: 'Failed', retryable: true },
      0,
    );
    expect(await uploads.drain()).toBe(0);
    const running = await jobs.enqueue(job());
    const runningLease = (await jobs.claim(0, 60_000))!;
    expect(runningLease.job.id).toBe(running.id);
    const queued = await jobs.enqueue(job());
    await sql`UPDATE media_v3.jobs SET expires_at=clock_timestamp()-interval '1 second'
      WHERE id IN (${original.id},${failed.id},${running.id},${queued.id})`.execute(database);
    const counts = await Promise.all([retention.drain(), retention.drain()]);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(2);
    expect(await jobs.get(original.ownerId, original.id)).toBeNull();
    expect(await jobs.get(failed.ownerId, failed.id)).toBeNull();
    expect((await jobs.get(running.ownerId, running.id))?.status).toBe('running');
    expect((await jobs.get(queued.ownerId, queued.id))?.status).toBe('queued');
    expect(await jobs.getResult(original.ownerId, original.id)).toMatchObject({
      mediaId: upload.source.uri,
      result,
      media: { source: { fileName: 'recording.wav' }, inspection: { durationMs: 1000 } },
    });
    expect(await jobs.getResult('different-owner', original.id)).toBeNull();
    expect((await jobs.history(original.ownerId, { limit: 20 })).items).toHaveLength(1);
    expect(await uploads.drain()).toBe(0);
    expect(
      await coordinatedFiles.uploadMetadata(original.ownerId, upload.source.uri),
    ).toBeDefined();
    await database.deleteFrom('media_v3.jobs').where('id', 'in', [running.id, queued.id]).execute();
  });

  it('clears failed jobs of one owner, singly or all, and keeps their uploads and other jobs', async () => {
    const files = new NodeFiles({ workRoot });
    const uploads = new PostgresUploadRetention(database, files);
    const coordinatedFiles = new NodeFiles({ workRoot, uploadLifecycle: uploads });
    const jobs = new PostgresJobRepository(database, undefined, uploads);
    const retention = new PostgresJobRetention(database, uploads);
    const { ownerId } = job();
    const upload = await coordinatedFiles.upload(
      ownerId,
      'recording.wav',
      Buffer.from('keep cleared input').toString('base64'),
    );
    const fail = async (record: ReturnType<typeof job>) => {
      await jobs.enqueue(record);
      const lease = (await jobs.claim(0, 60_000))!;
      expect(lease.job.id).toBe(record.id);
      await jobs.savePlan(record.id, lease.token, [{ index: 0, startMs: 0, endMs: 1 }], 'c', 0);
      const error = { code: 'fixture', message: 'Failed', retryable: true };
      await jobs.fail(record.id, lease.token, error, 0);
      return record;
    };
    const single = await fail({ ...job(), ownerId });
    const uploaded = { ...job(), ownerId };
    uploaded.request.source = upload.source;
    await fail(uploaded);
    const foreign = await fail(job());
    const retried = await fail({ ...job(), ownerId });
    await jobs.retry(ownerId, retried.id, 0);

    expect(await retention.clearFailed(ownerId, foreign.id)).toBe(0);
    expect(await retention.clearFailed(ownerId, retried.id)).toBe(0);
    expect(await retention.clearFailed(ownerId, single.id)).toBe(1);
    expect(await jobs.get(ownerId, single.id)).toBeNull();
    expect(await jobs.events(ownerId, single.id)).toBeNull();
    expect(await jobs.get(ownerId, uploaded.id)).not.toBeNull();

    expect(await retention.clearFailed(ownerId)).toBe(1);
    expect((await jobs.list(ownerId, { limit: 20 })).map(({ id, status }) => [id, status])).toEqual(
      [[retried.id, 'queued']],
    );
    expect((await jobs.get(foreign.ownerId, foreign.id))?.status).toBe('failed');
    expect(await uploads.drain()).toBe(0);
    expect(await coordinatedFiles.uploadMetadata(ownerId, upload.source.uri)).toBeDefined();
    await database
      .deleteFrom('media_v3.jobs')
      .where('id', 'in', [retried.id, foreign.id])
      .execute();
  });

  it('paginates durable history by owner and media ID without returning full outputs', async () => {
    const first = job();
    const inputs = [first, { ...job(), ownerId: first.ownerId }, job()];
    for (const [index, input] of inputs.entries()) {
      await repository.enqueue(input);
      const lease = (await repository.claim(0, 60_000))!;
      expect(lease.job.id).toBe(input.id);
      const chunk = {
        text: (index === 0 ? 'x' : '😀').repeat(400),
        segments: [],
        timeRanges: [],
        detectedLanguage: null,
      };
      await repository.savePlan(
        input.id,
        lease.token,
        [{ index: 0, startMs: 0, endMs: 1 }],
        'shared-content',
        0,
      );
      await repository.saveChunk(input.id, lease.token, 0, chunk, 0);
      await repository.complete(
        input.id,
        lease.token,
        {
          ...chunk,
          kind: 'transcription',
          provider: 'openai',
          model: 'fixture',
        },
        0,
      );
    }
    const firstPage = await repository.history(first.ownerId, {
      limit: 1,
      mediaId: 'shared-content',
    });
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.items[0]?.preview).toHaveLength(240);
    expect(firstPage.items[0]).not.toHaveProperty('result');
    const secondPage = await repository.history(first.ownerId, {
      limit: 1,
      before: firstPage.nextBefore!,
    });
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.items[0]?.id).not.toBe(firstPage.items[0]?.id);
    expect(secondPage.nextBefore).toBeNull();
    expect(await repository.history(first.ownerId, { limit: 20, before: inputs[2]!.id })).toEqual({
      items: [],
      nextBefore: null,
    });
    expect(
      (await repository.history(first.ownerId, { limit: 20, mediaId: 'absent' })).items,
    ).toEqual([]);
    await sql`UPDATE media_v3.jobs SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${first.id}`.execute(
      database,
    );
    await database.deleteFrom('media_v3.results').where('id', '=', first.id).execute();
    const uploads = new PostgresUploadRetention(database, new NodeFiles({ workRoot }));
    await new PostgresJobRetention(database, uploads).drain();
    expect(
      await database
        .selectFrom('media_v3.jobs')
        .select('status')
        .where('id', '=', first.id)
        .executeTakeFirst(),
    ).toEqual({ status: 'completed' });
    await expect(repository.get(first.ownerId, first.id)).rejects.toMatchObject({
      code: 'invalid_state',
    });
  });

  it('finds owner-scoped results newest first and completes fenced jobs from them with a new history record', async () => {
    const owner = job();
    const other = job();
    const result = (text: string) => ({
      kind: 'transcription' as const,
      provider: 'openai' as const,
      model: 'fixture',
      text,
      segments: [],
      timeRanges: [],
      detectedLanguage: null,
    });
    const media = {
      source: {
        source: owner.request.source,
        fileName: 'clip.mp3',
        metadata: { mediaId: `vid-${owner.ownerId}` },
      },
      inspection: { durationMs: 1, hasAudio: true, hasVideo: false },
    };
    const identity = { namespace: 'fixture', sourceKey: 'example' };
    const resultKey = 'a'.repeat(64);
    const preparation = {
      media: identity,
      details: media,
      fingerprint: `reuse-${owner.ownerId}`,
      route: 'openai',
      resultKey,
    };
    const inputs = [owner, { ...job(), ownerId: owner.ownerId }, other];
    for (const [index, input] of inputs.entries()) {
      await repository.enqueue(input);
      const lease = (await repository.claim(0, 60_000))!;
      expect(lease.job.id).toBe(input.id);
      await repository.savePreparation(input.id, lease.token, preparation, 0);
      const chunk = result(`run ${index}`);
      await repository.savePlan(
        input.id,
        lease.token,
        [{ index: 0, startMs: 0, endMs: 1 }],
        `reuse-${owner.ownerId}`,
        0,
      );
      await repository.saveChunk(
        input.id,
        lease.token,
        0,
        { text: chunk.text, segments: [], timeRanges: [], detectedLanguage: null },
        0,
      );
      await repository.complete(input.id, lease.token, chunk, 0, media);
    }
    const exact = await repository.findResult(owner.ownerId, identity, resultKey);
    expect(exact?.id).toBe(inputs[1]!.id);
    expect(await repository.findResult('absent', identity, resultKey)).toBeNull();
    expect(await repository.findResult(owner.ownerId, identity, 'b'.repeat(64))).toBeNull();
    expect(
      await repository.findResult(owner.ownerId, { ...identity, namespace: 'other' }, resultKey),
    ).toBeNull();

    let now = 1000;
    const workers = new PostgresJobRepository(database, () => now);
    const reuse = { ...job(), ownerId: owner.ownerId };
    await workers.enqueue(reuse);
    const stale = (await workers.claim(now, 100))!;
    expect(stale.job.id).toBe(reuse.id);
    await workers.savePreparation(reuse.id, stale.token, preparation, now);
    const otherRecord = await repository.findResult(other.ownerId, identity, resultKey);
    await expect(
      workers.completeFromCache(reuse.id, stale.token, otherRecord!, now),
    ).rejects.toMatchObject({ code: 'not_found' });
    now = 1101;
    const current = (await workers.claim(now, 100))!;
    await expect(
      workers.completeFromCache(reuse.id, stale.token, exact!, now),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await workers.completeFromCache(reuse.id, current.token, exact!, now);
    expect(await workers.get(owner.ownerId, reuse.id)).toMatchObject({
      status: 'completed',
      cachedFrom: inputs[1]!.id,
      result: result('run 1'),
      leaseToken: null,
    });
    expect((await repository.history(owner.ownerId, { limit: 20 })).items).toHaveLength(3);
  });

  it('rolls back stale publications, keeps expired pins through retry and retains snapshot digests after cleanup', async () => {
    let now = 1000;
    const workers = new PostgresJobRepository(database, () => now);
    const input = job();
    const media = { namespace: 'http', sourceKey: input.id };
    const details = {
      source: { source: input.request.source, fileName: 'clip.mp3', metadata: {} },
      inspection: { durationMs: 1, hasAudio: true, hasVideo: false },
    };
    await workers.enqueue(input);
    const { token } = (await workers.claim(now, 1000))!;
    await workers.savePreparation(
      input.id,
      token,
      { media, details, fingerprint: null, route: 'openai' },
      now,
    );
    await expect(workers.savePlan(input.id, token, [], 'changed', now)).rejects.toMatchObject({
      code: 'source_changed',
    });
    await workers.savePlan(input.id, token, [], null, now);
    const transcript = { text: 'speech', detectedLanguage: null, segments: [], timeRanges: [] };
    const blob = { ref: randomUUID(), sha256: 'd'.repeat(64), sizeBytes: 1 };
    const candidate = {
      id: randomUUID(),
      kind: 'transcript' as const,
      inputKey: 'b'.repeat(64),
      outputDigest: 'c'.repeat(64),
      manifest: { version: 1 as const, transcript, blobs: [blob] },
      expiresAt: now + 100,
      reusable: true,
    };
    let reads = 0;
    const stale = new PostgresJobRepository(database, () => (++reads <= 2 ? now : now + 1000));
    const artifact = database
      .selectFrom('media_v3.evidence_blobs')
      .select('evidence_id')
      .where('blob_ref', '=', blob.ref);
    await expect(
      stale.publishEvidence(input.id, token, 'speech', candidate, now),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect(await artifact.execute()).toHaveLength(0);
    await workers.publishEvidence(input.id, token, 'speech', candidate, now);
    await workers.fail(
      input.id,
      token,
      { code: 'fixture', message: 'retry', retryable: true },
      now,
    );
    now = candidate.expiresAt;
    expect(
      await workers.findEvidence(input.ownerId, media, candidate.kind, candidate.inputKey, now),
    ).toBeNull();
    await workers.sweepEvidence();
    expect(await artifact.execute()).toHaveLength(1);
    await workers.retry(input.ownerId, input.id, now);
    const retry = (await workers.claim(now, 1000))!;
    expect(retry.job.pins?.speech).toEqual(candidate);
    await workers.complete(
      input.id,
      retry.token,
      { ...transcript, kind: 'transcription', provider: 'openai', model: 'fixture' },
      now,
    );
    await workers.sweepEvidence();
    expect(await artifact.execute()).toHaveLength(0);
    expect(
      await database
        .selectFrom('media_v3.job_evidence')
        .select('slot')
        .where('job_id', '=', input.id)
        .execute(),
    ).toEqual([]);
    expect(await workers.getResult(input.ownerId, input.id)).not.toBeNull();
  });

  it('claims once and fences an expired worker after another worker reclaims', async () => {
    let now = 1000;
    const workers = new PostgresJobRepository(database, () => now);
    const pending = await repository.enqueue(job());
    const claims = await Promise.all([workers.claim(now, 100), workers.claim(now, 100)]);
    const lease = claims.find((value) => value !== null)!;
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(lease.job.id).toBe(pending.id);
    now = 1050;
    await workers.heartbeat(pending.id, lease.token, now, 100);
    now = 1100;
    expect(await workers.claim(now, 100)).toBeNull();
    now = 1150;
    const replacement = (await workers.claim(now, 100))!;
    expect(replacement.token).not.toBe(lease.token);
    expect(replacement.job.attempt).toBe(2);
    await expect(workers.heartbeat(pending.id, lease.token, now, 100)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    await expect(
      workers.fail(
        pending.id,
        lease.token,
        { code: 'stale', message: 'stale', retryable: true },
        1151,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await workers.fail(
      pending.id,
      replacement.token,
      { code: 'test', message: 'test', retryable: true },
      1151,
    );
  });

  it('drains multiple expired evidence batches and their blobs in one sweep', async () => {
    const { ownerId, id } = job();
    await sql`INSERT INTO media_v3.media (id, owner_id, namespace, source_key)
      VALUES (${id}, ${ownerId}, 'http', 'backlog')`.execute(database);
    await sql`WITH evidence AS (INSERT INTO media_v3.evidence
      (id, owner_id, media_id, kind, input_key, output_digest, version, transcript, is_current, reusable, expires_at)
      SELECT gen_random_uuid(), ${ownerId}, ${id}, 'transcript', repeat('a',64), repeat('b',64),
        1, '{}', false, true, to_timestamp(0) FROM generate_series(1,101) RETURNING id)
      INSERT INTO media_v3.evidence_blobs (evidence_id, ordinal, blob_ref, sha256, size_bytes)
      SELECT id, 0, id::text, repeat('c',64), 1 FROM evidence`.execute(database);
    expect(await repository.sweepEvidence()).toBeGreaterThanOrEqual(101);
    expect(
      await database
        .selectFrom('media_v3.evidence')
        .select('id')
        .where('owner_id', '=', ownerId)
        .execute(),
    ).toEqual([]);
    expect(
      await database
        .selectFrom('media_v3.evidence_blobs')
        .innerJoin('media_v3.evidence', 'evidence.id', 'evidence_blobs.evidence_id')
        .select('evidence_blobs.blob_ref')
        .where('evidence.owner_id', '=', ownerId)
        .execute(),
    ).toEqual([]);
  });

  it.each(['heartbeat', 'checkpoint', 'publication'] as const)(
    'rejects a %s delayed past expiry by a row lock',
    async (action) => {
      let now = 4000;
      const workers = new PostgresJobRepository(database, () => now);
      const pending = await workers.enqueue(job());
      const lease = (await workers.claim(now, 100))!;
      if (action === 'publication')
        await workers.savePreparation(
          pending.id,
          lease.token,
          {
            media: { namespace: 'http', sourceKey: pending.id },
            route: 'openai',
            fingerprint: null,
            details: {
              source: { source: pending.request.source, fileName: 'clip.mp3', metadata: {} },
              inspection: { durationMs: 1, hasAudio: true, hasVideo: false },
            },
          },
          now,
        );
      let outcome: Promise<unknown>;
      await database.transaction().execute(async (blocker) => {
        const row = await blocker
          .selectFrom(action === 'publication' ? 'media_v3.media' : 'media_v3.jobs')
          .select(sql<number>`pg_backend_pid()`.as('pid'))
          .where('owner_id', '=', pending.ownerId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const request =
          action === 'heartbeat'
            ? workers.heartbeat(pending.id, lease.token, now, 100)
            : action === 'publication'
              ? workers.publishEvidence(
                  pending.id,
                  lease.token,
                  'speech',
                  {
                    id: randomUUID(),
                    kind: 'transcript',
                    inputKey: 'a'.repeat(64),
                    outputDigest: 'b'.repeat(64),
                    manifest: {
                      version: 1,
                      blobs: [],
                      transcript: {
                        text: 'speech',
                        detectedLanguage: null,
                        segments: [],
                        timeRanges: [],
                      },
                    },
                    expiresAt: now + 1000,
                    reusable: true,
                  },
                  now,
                )
              : workers.savePlan(
                  pending.id,
                  lease.token,
                  [{ index: 0, startMs: 0, endMs: 1 }],
                  'bytes',
                  now,
                );
        outcome = request.catch((error: Error) => error);
        await vi.waitFor(async () => {
          const {
            rows: [state],
          } = await sql<{ blocked: boolean }>`SELECT EXISTS(
          SELECT FROM pg_stat_activity WHERE ${row.pid} = ANY(pg_blocking_pids(pid))
        ) AS blocked`.execute(database);
          expect(state!.blocked).toBe(true);
        });
        // The request already reached PostgreSQL. Advance past its lease before COMMIT releases the lock.
        now = 4120;
      });
      expect(await outcome!).toBeInstanceOf(LeaseLostError);
      const expired = await workers.get(pending.ownerId, pending.id);
      expect(expired?.leaseExpiresAt).toBe(4100);
      if (action === 'publication')
        expect(
          await database
            .selectFrom('media_v3.evidence')
            .select('id')
            .where('owner_id', '=', pending.ownerId)
            .execute(),
        ).toEqual([]);
      const {
        rows: [stored],
      } = await sql<{ planned: boolean }>`
        SELECT plan IS NOT NULL AS planned FROM media_v3.jobs WHERE id=${pending.id}`.execute(
        database,
      );
      expect(stored!.planned).toBe(false);
      const fresh = (await workers.claim(now, 100))!;
      expect(fresh.token).not.toBe(lease.token);
      await workers.fail(
        pending.id,
        fresh.token,
        { code: 'test', message: 'test', retryable: true },
        now,
      );
    },
  );

  it('reports a live lease only for the running attempt, judged by the repository clock', async () => {
    let now = 30_000;
    const workers = new PostgresJobRepository(database, () => now);
    const pending = await workers.enqueue(job());
    expect(await workers.holdsLease(pending.ownerId, pending.id, 1)).toBe(false);
    const lease = (await workers.claim(now, 100))!;
    expect(await workers.holdsLease(pending.ownerId, pending.id, 1)).toBe(true);
    expect(await workers.holdsLease(pending.ownerId, pending.id, 2)).toBe(false);
    expect(await workers.holdsLease('another-owner', pending.id, 1)).toBe(false);
    expect(await workers.holdsLease(pending.ownerId, 'not-a-job-id', 1)).toBe(false);
    now = 30_100;
    expect(await workers.holdsLease(pending.ownerId, pending.id, 1)).toBe(false);
    // Back inside the lease so the job ends terminal and later claims never pick it up.
    now = 30_050;
    await workers.fail(
      pending.id,
      lease.token,
      { code: 'test', message: 'test', retryable: true },
      now,
    );
  });

  it('reports the latest applied migration version', async () => {
    const {
      rows: [row],
    } = await sql<{ version: number }>`SELECT max(version) AS version
      FROM media_v3.migrations`.execute(database);
    expect(row!.version).toBe(LATEST_MIGRATION_VERSION);
  });

  it('renews leases in the column only and reads jobs without worker-only fields', async () => {
    let now = 10_000;
    const workers = new PostgresJobRepository(database, () => now);
    const pending = await workers.enqueue(job());
    const lease = (await workers.claim(now, 100))!;
    expect(lease.job.id).toBe(pending.id);
    const stored = async () => {
      const {
        rows: [row],
      } = await sql<{ data: Record<string, unknown>; lease: string }>`
        SELECT to_jsonb(j)-'lease_expires_at' AS data, lease_expires_at AS lease FROM media_v3.jobs j WHERE id=${pending.id}`.execute(
        database,
      );
      return { data: row!.data, lease: Number(row!.lease) };
    };
    const before = await stored();
    now = 10_050;
    await workers.heartbeat(pending.id, lease.token, now, 100);
    const renewed = await stored();
    expect(renewed.data).toEqual(before.data);
    expect(renewed.lease).toBe(10_150);
    expect((await workers.get(pending.ownerId, pending.id))?.leaseExpiresAt).toBe(10_150);
    now = 10_120;
    await workers.savePlan(pending.id, lease.token, [{ index: 0, startMs: 0, endMs: 1 }], 'f', now);
    expect((await stored()).lease).toBe(10_150);
    const output = { text: 'saved', segments: [], timeRanges: [], detectedLanguage: null };
    await workers.saveChunk(pending.id, lease.token, 0, output, now);
    await workers.saveFinalization(
      pending.id,
      lease.token,
      { translation: { sourceHash: 'h', pieces: ['one'] } },
      now,
    );
    expect((await stored()).data).toMatchObject({
      finalization: { translation: { sourceHash: 'h', pieces: ['one'] } },
    });
    for (const read of [
      await workers.get(pending.ownerId, pending.id),
      ...(await workers.list(pending.ownerId, { limit: 5 })),
    ]) {
      expect(read).not.toHaveProperty('chunks');
      expect(read).not.toHaveProperty('plan');
      expect(read).not.toHaveProperty('finalization');
      expect(read).toMatchObject({ id: pending.id, completedChunks: 1, totalChunks: 1 });
    }
    await expect(
      workers.saveFinalization(pending.id, randomUUID(), {}, now),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await workers.fail(
      pending.id,
      lease.token,
      { code: 'test', message: 'test', retryable: true },
      now,
    );
  });

  it('counts interrupted attempts until progress is saved or the job is retried', async () => {
    let now = 20_000;
    const workers = new PostgresJobRepository(database, () => now);
    const pending = await workers.enqueue(job());
    const first = (await workers.claim(now, 100))!;
    expect(first.job.interruptedAttempts).toBeUndefined();
    now += 200;
    const second = (await workers.claim(now, 100))!;
    expect(second.job).toMatchObject({ id: pending.id, attempt: 2, interruptedAttempts: 1 });
    now += 200;
    const third = (await workers.claim(now, 100))!;
    expect(third.job.interruptedAttempts).toBe(2);
    await workers.savePlan(pending.id, third.token, [{ index: 0, startMs: 0, endMs: 1 }], 'f', now);
    now += 200;
    const fourth = (await workers.claim(now, 100))!;
    expect(fourth.job.interruptedAttempts).toBe(1);
    await workers.fail(
      pending.id,
      fourth.token,
      { code: 'attempts_exhausted', message: 'interrupted', retryable: false },
      now,
    );
    expect(await workers.retry(pending.ownerId, pending.id, now)).toMatchObject({
      status: 'queued',
      interruptedAttempts: 0,
    });
    const fifth = (await workers.claim(now, 100))!;
    expect(fifth.job.interruptedAttempts).toBe(0);
    await workers.fail(
      pending.id,
      fifth.token,
      { code: 'test', message: 't', retryable: true },
      now,
    );
  });

  it('expires a job completed from a retained result once that result is archived', async () => {
    const retention = new PostgresJobRetention(database, {
      preserveExpiredInput: async () => {},
    });
    const original = job();
    await repository.enqueue(original);
    const lease = (await repository.claim(0, 60_000))!;
    expect(lease.job.id).toBe(original.id);
    const output = { text: 'cached words', segments: [], timeRanges: [], detectedLanguage: null };
    await repository.savePlan(
      original.id,
      lease.token,
      [{ index: 0, startMs: 0, endMs: 1 }],
      'c',
      0,
    );
    await repository.saveChunk(original.id, lease.token, 0, output, 0);
    await repository.complete(
      original.id,
      lease.token,
      { ...output, kind: 'transcription', provider: 'openai', model: 'fixture' },
      0,
    );
    const archived = await repository.getResult(original.ownerId, original.id);
    const cached = { ...job(), ownerId: original.ownerId };
    await repository.enqueue(cached);
    const cacheLease = (await repository.claim(0, 60_000))!;
    expect(cacheLease.job.id).toBe(cached.id);
    await repository.completeFromCache(cached.id, cacheLease.token, archived!, 0);
    await database.deleteFrom('media_v3.jobs').where('id', '=', original.id).execute();
    await sql`UPDATE media_v3.jobs SET expires_at=clock_timestamp()-interval '1 second'
      WHERE id=${cached.id}`.execute(database);
    expect(await retention.drain()).toBe(1);
    expect(await repository.get(cached.ownerId, cached.id)).toBeNull();
    expect(await repository.getResult(original.ownerId, original.id)).not.toBeNull();
  });

  it('retains completed chunks through failure, retry and finalization', async () => {
    const pending = await repository.enqueue(job());
    const lease = (await repository.claim(2000, 60_000))!;
    const plan = [
      { index: 0, startMs: 0, endMs: 1000 },
      { index: 1, startMs: 1000, endMs: 2000 },
    ];
    const output = { text: 'hello', segments: [], timeRanges: [], detectedLanguage: 'en' };
    const stage = async () => (await repository.get(pending.ownerId, pending.id))?.stage;
    expect(await stage()).toBe('resolving');
    await repository.saveStage(pending.id, lease.token, 'downloading', 2001);
    expect(await stage()).toBe('downloading');
    await expect(
      repository.saveStage(pending.id, randomUUID(), 'inspecting', 2001),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await repository.savePlan(pending.id, lease.token, plan, 'sha256:original', 2001);
    expect(await stage()).toBe('processing');
    await repository.saveChunk(pending.id, lease.token, 0, output, 2002);
    await repository.saveChunk(pending.id, lease.token, 0, output, 2003);
    expect((await repository.get(pending.ownerId, pending.id))?.completedChunks).toBe(1);
    const failure = {
      code: 'temporary',
      message: 'temporary',
      retryable: true,
      details: { provider: 'openai', chunkIndex: 1, httpStatus: 503 },
    };
    await repository.fail(pending.id, lease.token, failure, 2004);
    expect(await repository.get(pending.ownerId, pending.id)).toMatchObject({
      stage: 'failed',
      error: failure,
    });
    await expect(repository.retry('other', pending.id, 2005)).rejects.toMatchObject({
      code: 'not_found',
    });
    await repository.retry(pending.ownerId, pending.id, 2005);
    expect(await stage()).toBe('queued');
    const retry = (await repository.claim(2006, 60_000))!;
    expect(retry.job.chunks['0']).toEqual(output);
    // JSONB may return chunk properties in a different order from the submitted plan.
    await repository.savePlan(pending.id, retry.token, plan, 'sha256:original', 2007);
    await expect(
      repository.savePlan(pending.id, retry.token, plan, 'sha256:changed', 2007),
    ).rejects.toMatchObject({ code: 'source_changed' });
    await expect(
      repository.savePlan(pending.id, retry.token, plan.slice(0, 1), 'sha256:original', 2007),
    ).rejects.toMatchObject({ code: 'plan_changed' });
    const result = {
      ...output,
      kind: 'transcription' as const,
      provider: 'openai' as const,
      model: 'test',
    };
    await expect(repository.complete(pending.id, retry.token, result, 2007)).rejects.toMatchObject({
      code: 'incomplete_job',
    });
    await expect(
      repository.saveChunk(pending.id, retry.token, 99, output, 2007),
    ).rejects.toMatchObject({ code: 'invalid_chunk' });
    await repository.saveChunk(pending.id, retry.token, 1, output, 2008);
    await repository.complete(pending.id, retry.token, result, 2009);
    expect((await repository.get(pending.ownerId, pending.id))?.result).toEqual(result);
    expect(await stage()).toBe('completed');
    await expect(repository.retry(pending.ownerId, pending.id, 2010)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it('cancels queued and running jobs, fences the running attempt and keeps finished jobs', async () => {
    const canceled = { code: 'canceled', message: 'Canceled by the client', retryable: false };
    const queued = await repository.enqueue(job());
    await expect(repository.cancel('other', queued.id, canceled, 3000)).rejects.toMatchObject({
      code: 'not_found',
    });
    const { job: stopped, ended } = await repository.cancel(
      queued.ownerId,
      queued.id,
      canceled,
      3000,
    );
    expect(ended).toEqual({ attempt: 0, leaseToken: null });
    expect(stopped).toMatchObject({ status: 'failed', stage: 'failed', error: canceled });
    expect(stopped).toEqual(await repository.get(queued.ownerId, queued.id));
    expect(await repository.claim(3001, 60_000)).toBeNull();

    const running = await repository.enqueue(job());
    const lease = (await repository.claim(3002, 60_000))!;
    expect(lease.job.id).toBe(running.id);
    const plan = [{ index: 0, startMs: 0, endMs: 1000 }];
    await repository.savePlan(running.id, lease.token, plan, 'sha256:original', 3003);
    expect(await repository.cancel(running.ownerId, running.id, canceled, 3004)).toMatchObject({
      job: { status: 'failed', error: canceled, totalChunks: 1 },
      // The ended attempt and its lease, so the caller aborts that run and no newer one.
      ended: { attempt: 1, leaseToken: lease.token },
    });
    const output = { text: 'late', segments: [], timeRanges: [], detectedLanguage: 'en' };
    const result = {
      ...output,
      kind: 'transcription' as const,
      provider: 'openai' as const,
      model: 'test',
    };
    // The canceled attempt can neither renew, checkpoint nor finish.
    for (const write of [
      () => repository.heartbeat(running.id, lease.token, 3005, 60_000),
      () => repository.saveStage(running.id, lease.token, 'transcribing', 3005),
      () => repository.saveChunk(running.id, lease.token, 0, output, 3005),
      () => repository.complete(running.id, lease.token, result, 3005),
      () =>
        repository.fail(
          running.id,
          lease.token,
          { code: 'x', message: 'x', retryable: true },
          3005,
        ),
    ])
      await expect(write()).rejects.toBeInstanceOf(LeaseLostError);
    const after = await repository.get(running.ownerId, running.id);
    expect(after).toMatchObject({ status: 'failed', error: canceled, completedChunks: 0 });
    expect(await repository.cancel(running.ownerId, running.id, canceled, 3006)).toEqual({
      job: after,
      ended: null,
    });

    await repository.retry(running.ownerId, running.id, 3007);
    const again = (await repository.claim(3008, 60_000))!;
    expect(again.job).toMatchObject({ id: running.id, attempt: 2, error: null });
    await repository.saveChunk(running.id, again.token, 0, output, 3009);
    await repository.complete(running.id, again.token, result, 3010);
    const completed = await repository.get(running.ownerId, running.id);
    expect(completed?.status).toBe('completed');
    expect(await repository.cancel(running.ownerId, running.id, canceled, 3011)).toEqual({
      job: completed,
      ended: null,
    });
  });

  it('records the job timeline with each write, keeps the latest events and deletes them with the job', async () => {
    const record = await repository.enqueue(job());
    const lease = (await repository.claim(4000, 60_000))!;
    expect(lease.job.id).toBe(record.id);
    const { id, ownerId } = record;
    await repository.saveStage(id, lease.token, 'downloading', 4001);
    await repository.saveStage(id, lease.token, 'downloading', 4001);
    const plan = [
      { index: 0, startMs: 0, endMs: 1000 },
      { index: 1, startMs: 1000, endMs: 2000 },
    ];
    await repository.savePlan(id, lease.token, plan, 'sha256:timeline', 4002);
    const output = { text: 'saved', segments: [], timeRanges: [], detectedLanguage: 'en' };
    await repository.saveChunk(id, lease.token, 0, output, 4003);
    await repository.saveChunk(id, lease.token, 0, output, 4003);
    const failure = { code: 'provider_rejected', message: 'Rejected', retryable: true };
    await repository.fail(id, lease.token, failure, 4004);
    // A fenced write that loses its lease records nothing.
    await expect(repository.saveStage(id, lease.token, 'inspecting', 4004)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    // Retry stamps the caller's clock, like updatedAt; the other writes read the database clock.
    await repository.retry(ownerId, id, Date.now());
    const again = (await repository.claim(4006, 60_000))!;
    await repository.saveChunk(id, again.token, 1, output, 4007);
    await repository.complete(
      id,
      again.token,
      { ...output, kind: 'transcription', provider: 'openai', model: 'test' },
      4008,
    );
    const events = (await repository.events(ownerId, id))!;
    expect(
      events.map(({ type, stage, attempt, detail }) => [type, stage, attempt, detail]),
    ).toEqual([
      ['created', undefined, 0, undefined],
      ['started', 'resolving', 1, undefined],
      ['stage', 'downloading', 1, undefined],
      ['stage', 'processing', 1, '2 chunks'],
      ['progress', 'processing', 1, '1/2 chunks'],
      ['failed', 'processing', 1, 'provider_rejected: Rejected'],
      ['retried', 'queued', 1, undefined],
      ['started', 'resolving', 2, undefined],
      ['progress', 'resolving', 2, '2/2 chunks'],
      ['completed', 'completed', 2, undefined],
    ]);
    expect(events[0]!.at).toBe(record.createdAt);
    const times = events.slice(1).map((event) => Date.parse(event.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(await repository.events('other', id)).toBeNull();
    expect(await repository.events(ownerId, randomUUID())).toBeNull();

    const long = await repository.enqueue(job());
    const held = (await repository.claim(5000, 60_000))!;
    for (let index = 0; index < 205; index++)
      await repository.saveStage(
        long.id,
        held.token,
        index % 2 ? 'inspecting' : 'downloading',
        5001,
      );
    const kept = (await repository.events(long.ownerId, long.id))!;
    expect(kept).toHaveLength(200);
    expect(kept.at(-1)).toMatchObject({ type: 'stage', stage: 'downloading' });
    const { rows } = await sql<{
      first: number;
      last: number;
    }>`SELECT min(seq) AS first, max(seq) AS last FROM media_v3.job_events WHERE job_id = ${long.id}`.execute(
      database,
    );
    expect(rows[0]).toEqual({ first: 8, last: 207 });

    await database.deleteFrom('media_v3.jobs').where('id', 'in', [id, long.id]).execute();
    const left = await database
      .selectFrom('media_v3.job_events')
      .select('job_id')
      .where('job_id', 'in', [id, long.id])
      .execute();
    expect(left).toEqual([]);
  });

  describe('uploaded media retention', () => {
    const encoded = Buffer.from('original bytes').toString('base64');
    const result = {
      kind: 'transcription' as const,
      provider: 'openai' as const,
      model: 'test',
      text: 'saved transcript',
      detectedLanguage: 'en',
      segments: [],
      timeRanges: [],
    };

    async function fixture() {
      const disk = new NodeFiles({ workRoot });
      const retention = new PostgresUploadRetention(database, disk);
      const files = new NodeFiles({ workRoot, uploadLifecycle: retention });
      const first = job('initial');
      const { source } = await files.upload(first.ownerId, 'clip.mp3', encoded);
      first.request.source = source;
      let now = 1000;
      const jobs = new PostgresJobRepository(database, () => now, retention);
      const path = (await disk.uploadMetadata(first.ownerId, source.uri)).path;
      const claim = async () => {
        const lease = await jobs.claim(now, 100);
        if (!lease) throw new Error('Expected queued upload job');
        return lease;
      };
      const complete = async (lease: Lease) => {
        await jobs.savePlan(
          lease.job.id,
          lease.token,
          [{ index: 0, startMs: 0, endMs: 1 }],
          'source',
          now,
        );
        await jobs.saveChunk(
          lease.job.id,
          lease.token,
          0,
          {
            text: result.text,
            detectedLanguage: result.detectedLanguage,
            segments: [],
            timeRanges: [],
          },
          now,
        );
        await jobs.complete(lease.job.id, lease.token, result, now);
      };
      return {
        files,
        disk,
        retention,
        first,
        jobs,
        path,
        claim,
        complete,
        expire: () => {
          now += 101;
        },
      };
    }

    it('keeps shared bytes through queue, lease takeover and failed retry, then deletes only the completed input', async () => {
      const { disk, retention, first, jobs, path, claim, complete, expire } = await fixture();
      await jobs.enqueue(first);
      const earlier = await claim();
      const next = await jobs.enqueue({ ...first, id: randomUUID(), idempotencyKey: 'next' });
      await complete(earlier);
      await retention.drain();
      expect(await readFile(path, 'utf8')).toBe('original bytes');

      const stale = await claim();
      expect(stale.job.id).toBe(next.id);
      expire();
      const current = await claim();
      await expect(jobs.complete(next.id, stale.token, result, 1101)).rejects.toBeInstanceOf(
        LeaseLostError,
      );
      await retention.drain();
      expect(await readFile(path, 'utf8')).toBe('original bytes');
      await jobs.fail(
        next.id,
        current.token,
        { code: 'temporary', message: 'retry', retryable: true },
        1101,
      );
      await retention.drain();
      expect(await readFile(path, 'utf8')).toBe('original bytes');

      await jobs.retry(first.ownerId, next.id, 1101);
      await complete(await claim());
      const restarted = new PostgresUploadRetention(database, disk);
      await Promise.all([retention.drain(), restarted.drain()]);
      await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await jobs.get(first.ownerId, first.id))?.result).toEqual(result);
      expect((await jobs.get(first.ownerId, next.id))?.result).toEqual(result);
      expect((await jobs.enqueue({ ...first, id: randomUUID() })).id).toBe(first.id);
      await expect(
        jobs.enqueue({ ...first, id: randomUUID(), idempotencyKey: 'missing' }),
      ).rejects.toThrow();
    });

    it('deletes the upload after the last job completes from a retained result', async () => {
      const { retention, first, jobs, path, claim, complete } = await fixture();
      await jobs.enqueue(first);
      // Fixture jobs share createdAt, so claim the first one before queueing the next.
      const original = await claim();
      const reused = await jobs.enqueue({ ...first, id: randomUUID(), idempotencyKey: 'reused' });
      await complete(original);
      await retention.drain();
      expect(await readFile(path, 'utf8')).toBe('original bytes');
      const lease = await claim();
      expect(lease.job.id).toBe(reused.id);
      const cached = await jobs.getResult(first.ownerId, first.id);
      await jobs.completeFromCache(reused.id, lease.token, cached!, 1000);
      await retention.drain();
      await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await jobs.get(first.ownerId, reused.id))?.cachedFrom).toBe(first.id);
    });

    it('protects an identical reupload between submission and completion, and leaves unrelated files intact', async () => {
      const { files, disk, retention, first, jobs, path, claim, complete } = await fixture();
      const other = job();
      const untouched = await files.upload(other.ownerId, 'clip.mp3', encoded);
      const untouchedPath = (await disk.uploadMetadata(other.ownerId, untouched.source.uri)).path;
      const old = job();
      old.request.source = (await disk.upload(old.ownerId, 'legacy.mp3', encoded)).source;
      await repository.enqueue(old);
      const historicLease = (await repository.claim(1000, 60_000))!;
      await repository.savePlan(old.id, historicLease.token, [], 'source', 1000);
      await repository.complete(old.id, historicLease.token, result, 1000);
      const historicPath = (await disk.uploadMetadata(old.ownerId, old.request.source.uri)).path;

      await jobs.enqueue(first);
      const initialLease = await claim();
      const fresh = await files.upload(first.ownerId, 'clip.mp3', encoded);
      expect(fresh.source).toEqual(first.request.source);
      await complete(initialLease);
      await retention.drain();
      expect(await readFile(path, 'utf8')).toBe('original bytes');
      await jobs.enqueue({ ...first, id: randomUUID(), idempotencyKey: 'fresh' });
      await complete(await claim());
      await retention.drain();
      await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(untouchedPath, 'utf8')).toBe('original bytes');
      expect(await readFile(historicPath, 'utf8')).toBe('original bytes');
    });

    it('serializes deletion with an overlapping submission and rolls back the missing input', async () => {
      const { disk, first, jobs, path, claim, complete } = await fixture();
      await jobs.enqueue(first);
      await complete(await claim());
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const removeUpload = vi.fn(async (ownerId: string, id: string) => {
        await gate;
        await disk.removeUpload(ownerId, id);
      });
      const janitor = new PostgresUploadRetention(database, {
        uploadMetadata: disk.uploadMetadata.bind(disk),
        removeUpload,
      });
      const next = { ...first, id: randomUUID(), idempotencyKey: 'overlap' };
      const sweep = janitor.drain();
      let submission: Promise<JobRecord | Error> | undefined;
      try {
        await vi.waitFor(() => expect(removeUpload).toHaveBeenCalledOnce());
        submission = jobs.enqueue(next).catch((error: Error) => error);
        await vi.waitFor(async () => {
          // Observe the wait for this exact two-key upload lock on another connection.
          const {
            rows: [row],
          } = await sql<{ waiting: boolean }>`SELECT EXISTS (
            SELECT FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND classid = hashtext(${first.ownerId})::oid
            AND objid = hashtext(${first.request.source.uri})::oid AND objsubid = 2
          ) AS waiting`.execute(database);
          expect(row!.waiting).toBe(true);
        });
        expect(await readFile(path, 'utf8')).toBe('original bytes');
      } finally {
        release();
        await sweep;
        await submission;
      }
      expect(await submission).toMatchObject({ code: 'not_found' });
      expect(await jobs.get(first.ownerId, next.id)).toBeNull();
      await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('retries filesystem cleanup after restart without changing the completed result', async () => {
      const { disk, first, jobs, path, claim, complete } = await fixture();
      await jobs.enqueue(first);
      await complete(await claim());
      const broken = new PostgresUploadRetention(database, {
        uploadMetadata: disk.uploadMetadata.bind(disk),
        removeUpload: async () => {
          throw new Error('Volume unavailable');
        },
      });
      await expect(broken.drain()).rejects.toThrow();
      expect((await jobs.get(first.ownerId, first.id))?.result).toEqual(result);
      expect(await readFile(path, 'utf8')).toBe('original bytes');
      await sql`UPDATE media_v3.upload_retention SET next_attempt_at = now() WHERE owner_id = ${first.ownerId}`.execute(
        database,
      );
      const restarted = new PostgresUploadRetention(database, disk);
      expect(await restarted.drain()).toBe(1);
      expect(await restarted.drain()).toBe(0);
      await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('names stored documents this version cannot read', async () => {
    const input = job();
    await repository.enqueue(input);
    const lease = (await repository.claim(0, 60_000))!;
    expect(lease.job.id).toBe(input.id);
    const chunk = { text: 'kept', segments: [], timeRanges: [], detectedLanguage: null };
    await repository.savePlan(
      input.id,
      lease.token,
      [{ index: 0, startMs: 0, endMs: 1 }],
      'doc-check',
      0,
    );
    await repository.saveChunk(input.id, lease.token, 0, chunk, 0);
    await repository.complete(
      input.id,
      lease.token,
      { ...chunk, kind: 'transcription', provider: 'openai', model: 'fixture' },
      0,
    );
    const mine = async () =>
      (await findUnreadableDocuments(database)).filter((failure) => failure.includes(input.id));
    expect(await mine()).toEqual([]);
    await sql`UPDATE media_v3.jobs SET request = jsonb_set(request, '{kind}', '"bogus"') WHERE id = ${input.id}`.execute(
      database,
    );
    await sql`UPDATE media_v3.job_chunks SET output = jsonb_set(output, '{text}', '1') WHERE job_id = ${input.id}`.execute(
      database,
    );
    await sql`UPDATE media_v3.results SET output = jsonb_set(output, '{text}', '1') WHERE id = ${input.id}`.execute(
      database,
    );
    expect((await mine()).map((failure) => failure.slice(0, failure.indexOf(':')))).toEqual([
      `job ${input.id}`,
      `result ${input.id}`,
    ]);
    // A chunk is read again only while its job can still run.
    await sql`UPDATE media_v3.jobs SET status = 'queued', stage = 'queued' WHERE id = ${input.id}`.execute(
      database,
    );
    expect((await mine()).map((failure) => failure.slice(0, failure.indexOf(':')))).toContain(
      `job ${input.id} answer chunk 0`,
    );
    // A result that outlived its job is still checked.
    await database.deleteFrom('media_v3.jobs').where('id', '=', input.id).execute();
    expect((await mine()).map((failure) => failure.slice(0, failure.indexOf(':')))).toEqual([
      `result ${input.id}`,
    ]);
    await database.deleteFrom('media_v3.results').where('id', '=', input.id).execute();
  });
  it('checks every document once per document format, then only rows written since', async () => {
    const old = job();
    const recent = job();
    // Only a clean check is recorded, and other tests leave rows that are unreadable on purpose.
    await sql`TRUNCATE media_v3.jobs, media_v3.results, media_v3.evidence CASCADE`.execute(
      database,
    );
    for (const input of [old, recent]) await repository.enqueue(input);
    await sql`UPDATE media_v3.jobs SET updated_at = now() - interval '1 day' WHERE id = ${old.id}`.execute(
      database,
    );
    await sql`UPDATE media_v3.jobs SET updated_at = now() WHERE id = ${recent.id}`.execute(
      database,
    );
    const breakRequests = () =>
      database
        .updateTable('media_v3.jobs')
        .set({ request: sql`jsonb_set(request, '{kind}', '"bogus"')` })
        .where('id', 'in', [old.id, recent.id])
        .execute();
    const found = async () => {
      const { failures, since } = await checkStoredDocuments(database);
      return {
        full: since === null,
        old: failures.some((failure) => failure.includes(old.id)),
        recent: failures.some((failure) => failure.includes(recent.id)),
      };
    };
    await database.deleteFrom('media_v3.document_checks').execute();
    try {
      expect(await found()).toEqual({ full: true, old: false, recent: false });
      await breakRequests();
      expect(await found()).toEqual({ full: false, old: false, recent: true });
      // Another version checked last, so every row is read; a failed check is not recorded.
      await database.updateTable('media_v3.document_checks').set({ format: 'other' }).execute();
      expect(await found()).toEqual({ full: true, old: true, recent: true });
      expect(await found()).toEqual({ full: true, old: true, recent: true });
    } finally {
      await database.deleteFrom('media_v3.document_checks').execute();
      await database.deleteFrom('media_v3.jobs').where('id', 'in', [old.id, recent.id]).execute();
    }
  });
  it('transfers a job request once however often the job is read', async () => {
    const input = job();
    const prompt = 'p'.repeat(5000);
    input.request = {
      kind: 'understanding',
      source: { kind: 'http', uri: 'https://example.com/video.mp4' },
      provider: 'google-gemini',
      prompt,
    };
    await repository.enqueue(input);
    const rows: unknown[] = [];
    const reader = new PostgresJobRepository(
      database.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          rows.push(...result.rows);
          return result;
        },
      }),
    );
    const views = [
      await reader.get(input.ownerId, input.id),
      await reader.get(input.ownerId, input.id),
      ...(await reader.list(input.ownerId, { limit: 10 })),
    ];
    expect(views.map((view) => view?.request)).toEqual([
      input.request,
      input.request,
      input.request,
    ]);
    expect(rows.map((row) => JSON.stringify(row).includes(prompt))).toEqual([true, false, false]);
    // Knowing the request grants nothing to another owner.
    expect(await reader.get(`${input.ownerId}-other`, input.id)).toBeNull();
  });
  it('lists only unexpired auth entries', async () => {
    let now = 100;
    const auth = new PostgresAuthStore(database, () => now);
    await auth.put(`${prefix}-live`, { kept: true }, 200);
    await auth.put(`${prefix}-old`, {}, 100);
    const listed = (await auth.entries()).filter((entry) => entry.key.startsWith(prefix));
    expect(listed).toEqual([{ key: `${prefix}-live`, value: { kept: true } }]);
    now = 200;
    expect((await auth.entries()).filter((entry) => entry.key.startsWith(prefix))).toEqual([]);
    await auth.delete(`${prefix}-live`);
    await auth.delete(`${prefix}-old`);
  });
  it('consumes OAuth codes exactly once and enforces expiry', async () => {
    let now = 100;
    const auth = new PostgresAuthStore(database, () => now);
    const key = `${prefix}-code`;
    await auth.put(key, { clientId: 'a' }, 200);
    expect(await auth.get(key)).toEqual({ clientId: 'a' });
    const values = await Promise.all([auth.take(key), auth.take(key)]);
    expect(values.filter(Boolean)).toEqual([{ clientId: 'a' }]);
    await auth.put(key, { clientId: 'b' }, 200);
    now = 200;
    expect(await auth.get(key)).toBeNull();
    expect(await auth.take(key)).toBeNull();
    await auth.put(key, { clientId: 'c' }, 300);
    await auth.delete(key);
    expect(await auth.get(key)).toBeNull();
    await auth.put(key, {}, 199);
    expect(await auth.prune()).toBe(1);
  });
});
