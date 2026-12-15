import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ProcessedMediaDetails } from '@media-ingest/contracts';
import {
  lockDatabase,
  testDatabaseUrl,
  verifyDisposableDatabase,
} from '../../../test/support/database.js';
import { createDatabase } from '../src/database.js';
import {
  applyMigrations,
  LATEST_MIGRATION_VERSION,
  PostgresJobRepository,
} from '../src/postgres.js';

const url = testDatabaseUrl();
const database = url ? createDatabase(url) : undefined;
const owner = 'legacy-owner';
const json = (value: unknown) => JSON.stringify(value);
const details = (uri: string): ProcessedMediaDetails => ({
  source: { source: { kind: 'http', uri }, fileName: 'video.mp4', metadata: { title: 'Fixture' } },
  sizeBytes: 2048,
  inspection: { basis: 'media', durationMs: 1000, hasAudio: true, hasVideo: false },
});
const output = (text: string) => ({
  text,
  segments: [],
  timeRanges: [],
  detectedLanguage: 'en',
});

let unlock: (() => Promise<void>) | undefined;
let saved = false;

/** Rebuilds media_v2 at the released baseline (version 1) so legacy rows can be seeded. */
async function baseline() {
  const db = database!;
  await sql`DROP SCHEMA IF EXISTS media_v2 CASCADE; CREATE SCHEMA media_v2`.execute(db);
  const text = await readFile(new URL('../migrations/v2/001_initial.sql', import.meta.url), 'utf8');
  await sql.raw(text).execute(db);
  await sql`CREATE TABLE media_v2.migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
    INSERT INTO media_v2.migrations (version) VALUES (1)`.execute(db);
  const {
    rows: [media],
  } = await sql<{
    id: string;
  }>`INSERT INTO media_v2.media (owner_id, source_kind, namespace, source_key)
    VALUES (${owner}, 'http', 'http', 'a') RETURNING id`.execute(db);
  return media!.id;
}

async function ledger() {
  const { rows } = await sql<{
    version: number;
  }>`SELECT version FROM media_v2.migrations ORDER BY version`.execute(database!);
  return rows.map((row) => row.version);
}

beforeAll(async () => {
  if (!database) return;
  await verifyDisposableDatabase(database, url!);
  unlock = await lockDatabase(database);
  const {
    rows: [row],
  } = await sql<{
    active: boolean;
  }>`SELECT to_regnamespace('media_v2') IS NOT NULL AS active`.execute(database);
  if (row?.active) {
    await sql`DROP SCHEMA IF EXISTS media_v2_before_legacy CASCADE;
      ALTER SCHEMA media_v2 RENAME TO media_v2_before_legacy`.execute(database);
    saved = true;
  }
}, 600_000);

afterAll(async () => {
  if (!database) return;
  try {
    await sql`DROP SCHEMA IF EXISTS media_v2 CASCADE`.execute(database);
    if (saved) await sql`ALTER SCHEMA media_v2_before_legacy RENAME TO media_v2`.execute(database);
  } finally {
    await unlock?.();
    await database.destroy();
  }
});

it.skipIf(!url)(
  'migrates seeded baseline jobs, checkpoints and receipts to the latest schema',
  async () => {
    const db = database!;
    const mediaId = await baseline();
    const running = randomUUID();
    const failed = randomUUID();
    const result = randomUUID();
    const fingerprint = 'f'.repeat(64);
    const preparation = {
      media: { namespace: 'http', sourceKey: 'a' },
      details: details('https://example.com/a'),
      fingerprint,
      route: 'openai',
      speechPlan: [
        { index: 0, startMs: 0, endMs: 600, keepEndMs: 500 },
        { index: 1, startMs: 400, endMs: 1000, keepStartMs: 500 },
      ],
      resultKey: 'e'.repeat(64),
    };
    const plan = [
      { index: 0, startMs: 0, endMs: 600 },
      { index: 1, startMs: 600, endMs: 1000 },
    ];
    const settings = {
      localModel: null,
      localChecksum: null,
      parser: 'parser-1',
      selector: 'selector-1',
      sampler: 'sampler-1',
      decoder: 'decoder-1',
      segmenter: 'segmenter-1',
      renderer: 'renderer-1',
      template: 'template-1',
      interval: null,
    };
    const request = {
      kind: 'transcription',
      provider: 'openai',
      source: { kind: 'http', uri: 'https://example.com/a' },
    };
    // A running job whose lease expired, saved before planned media existed (NULL).
    await sql`INSERT INTO media_v2.jobs (id, owner_id, media_id, request, settings, status, stage, attempt,
        lease_token, lease_expires_at, created_at, preparation, planned_media, source_fingerprint, plan,
        completed_chunks, total_chunks)
      VALUES (${running}, ${owner}, ${mediaId}, ${json(request)}, ${json(settings)}, 'running', 'transcribing', 1,
        ${randomUUID()}, 0, '2026-01-01T00:00:00Z', ${json(preparation)}, NULL, ${fingerprint}, ${json(plan)}, 1, 2)`.execute(
      db,
    );
    await sql`INSERT INTO media_v2.job_chunks (job_id, stage, chunk_index, output) VALUES
      (${running}, 'answer', 0, ${json(output('answer zero'))}),
      (${running}, 'speech', 0, ${json(output('speech zero'))})`.execute(db);
    const error = {
      code: 'provider_failed',
      message: 'Provider failed',
      retryable: true,
      details: { attempt: 1 },
    };
    const finalization = {
      captionFallback: 'missing',
      translation: { sourceHash: 'source', pieces: ['one', 'two'] },
    };
    const planned = details('https://example.com/b');
    await sql`INSERT INTO media_v2.jobs (id, owner_id, request, status, stage, attempt, created_at,
        planned_media, finalization, error)
      VALUES (${failed}, ${owner}, ${json({ ...request, provider: 'auto' })}, 'failed', 'failed', 1,
        '2026-01-02T00:00:00Z', ${json(planned)}, ${json(finalization)}, ${json(error)})`.execute(
      db,
    );
    const caption = {
      provider: 'youtube',
      trackKind: 'manual',
      language: 'en',
      format: 'json3',
      sha256: 'a'.repeat(64),
      parserVersion: 'json3-1',
    };
    const provenance = {
      reused: false,
      evidenceDigests: ['b'.repeat(64), 'c'.repeat(64)],
      transcription: caption,
    };
    const answer = {
      ...output('caption text'),
      kind: 'transcription',
      provider: 'youtube',
      model: null,
    };
    const youtube = {
      kind: 'transcription',
      provider: 'auto',
      source: { kind: 'youtube', uri: 'https://youtu.be/x' },
    };
    await sql`INSERT INTO media_v2.results (id, owner_id, media_id, external_id, evidence_digests, request,
        fingerprint, details, output, provenance, created_at, completed_at)
      VALUES (${result}, ${owner}, ${mediaId}, 'youtube:x', ${json({ transcript: 'b'.repeat(64) })},
        ${json(youtube)}, NULL, ${json(details('https://youtu.be/x'))}, ${json(answer)}, ${json(provenance)},
        '2026-01-03T00:00:00Z', '2026-01-03T00:01:00Z')`.execute(db);

    await applyMigrations(db);
    expect(await ledger()).toEqual(
      Array.from({ length: LATEST_MIGRATION_VERSION }, (_, i) => i + 1),
    );

    let now = 1000;
    const repository = new PostgresJobRepository(db, () => now);
    // Reads count speech checkpoints without loading plan rows.
    expect(await repository.get(owner, running)).toMatchObject({
      totalChunks: 2,
      completedChunks: 1,
    });
    expect((await repository.get(owner, failed))?.error).toEqual(error);
    expect(await repository.getResult(owner, result)).toMatchObject({
      request: youtube,
      media: details('https://youtu.be/x'),
      result: { ...answer, provenance },
    });

    const lease = (await repository.claim(now, 500))!;
    expect(lease.job.id).toBe(running);
    expect(lease.job.plan).toEqual(plan);
    expect(lease.job.preparation).toEqual(preparation);
    expect(lease.job.plannedMedia).toBeUndefined();
    expect(lease.job.settings).toEqual(settings);
    expect(lease.job.chunks).toEqual({ 0: output('answer zero') });
    expect(lease.job.speechChunks).toEqual({ 0: output('speech zero') });
    expect(lease.job.interruptedAttempts).toBe(1);
    await expect(
      repository.savePlan(running, lease.token, plan, fingerprint, now, {
        ...preparation.details,
        sizeBytes: 1,
      }),
    ).rejects.toMatchObject({ code: 'source_changed' });
    await expect(
      repository.saveChunk(running, lease.token, 7, output('missing'), now),
    ).rejects.toMatchObject({ code: 'invalid_chunk' });
    await repository.saveChunk(running, lease.token, 1, output('answer one'), now);
    await repository.saveChunk(running, lease.token, 1, output('answer one again'), now);
    const {
      rows: [counters],
    } = await sql<{ completed_chunks: number; interrupted_attempts: number }>`
      SELECT completed_chunks, interrupted_attempts FROM media_v2.jobs WHERE id = ${running}`.execute(
      db,
    );
    expect(counters).toEqual({ completed_chunks: 2, interrupted_attempts: 0 });

    await repository.retry(owner, failed, now);
    now = 1001;
    const retried = (await repository.claim(now, 500))!;
    expect(retried.job.id).toBe(failed);
    expect(retried.job.plannedMedia).toEqual(planned);
    expect(retried.job.finalization).toEqual(finalization);
    expect(retried.job.plan).toBeNull();
    expect(retried.job.error).toBeNull();
  },
);

it.skipIf(!url)('refuses legacy rows the latest schema cannot represent', async () => {
  const db = database!;
  const request = json({
    kind: 'transcription',
    provider: 'openai',
    source: { kind: 'http', uri: 'https://example.com/a' },
  });
  const preparation = json({
    media: { namespace: 'http', sourceKey: 'a' },
    details: details('https://example.com/a'),
    fingerprint: null,
    route: 'openai',
  });
  const cases = [
    {
      message: /planned media or fingerprint disagrees/,
      seed: (id: string) =>
        sql`INSERT INTO media_v2.jobs (id, owner_id, request, status, created_at, preparation, planned_media)
          VALUES (${id}, ${owner}, ${request}, 'queued', now(), ${preparation},
            ${json(details('https://example.com/other'))})`,
    },
    {
      message: /checkpoint has no matching plan entry/,
      seed: (id: string) => [
        sql`INSERT INTO media_v2.jobs (id, owner_id, request, status, created_at)
          VALUES (${id}, ${owner}, ${request}, 'queued', now())`,
        sql`INSERT INTO media_v2.job_chunks (job_id, stage, chunk_index, output)
          VALUES (${id}, 'answer', 3, ${json(output('orphan'))})`,
      ],
    },
    {
      message: /plan index does not match its position/,
      seed: (id: string) =>
        sql`INSERT INTO media_v2.jobs (id, owner_id, request, status, created_at, plan, total_chunks)
          VALUES (${id}, ${owner}, ${request}, 'queued', now(),
            ${json([{ index: 1, startMs: 0, endMs: 10 }])}, 1)`,
    },
  ];
  for (const { message, seed } of cases) {
    await baseline();
    for (const query of [seed(randomUUID())].flat()) await query.execute(db);
    await expect(applyMigrations(db)).rejects.toThrow(message);
    expect(await ledger()).toEqual([1]);
  }
});
