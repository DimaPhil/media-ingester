import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import { expect, it } from 'vitest';
import type { Evidence, JobRecord } from '@media-ingest/sdk';
import {
  lockDatabase,
  testDatabaseUrl,
  verifyDisposableDatabase,
} from '../../../test/support/database.js';
import { createDatabase } from '../src/database.js';
import { findLiveEvidence, pinEvidence } from '../src/postgres-evidence.js';

const url = testDatabaseUrl();
it.skipIf(!url)(
  'migrates manifests and preserves ordered occurrences of shared artifacts',
  async () => {
    const database = createDatabase(url!);
    try {
      await verifyDisposableDatabase(database, url!);
      const unlock = await lockDatabase(database);
      const transaction = await database.startTransaction().execute();
      try {
        await sql`DROP SCHEMA IF EXISTS media_v2 CASCADE`.execute(transaction);
        await sql`CREATE SCHEMA media_v2`.execute(transaction);
        const migrate = async (file: string) => {
          const text = await readFile(new URL(`../migrations/v2/${file}`, import.meta.url), 'utf8');
          await sql.raw(text).execute(transaction);
        };
        await migrate('001_initial.sql');
        const mediaId = randomUUID();
        const media = { namespace: 'http', sourceKey: 'video' };
        const owner = 'fixture';
        const blob = { ref: 'shared', sha256: 'a'.repeat(64), sizeBytes: 42 };
        const frames: Evidence = {
          id: randomUUID(),
          kind: 'scenes',
          inputKey: 'b'.repeat(64),
          outputDigest: 'c'.repeat(64),
          expiresAt: 5000,
          reusable: true,
          manifest: {
            version: 1,
            blobs: [
              { ...blob, id: 'last', atMs: 99.25 },
              { ...blob, ref: 'other', id: 'first', atMs: 0 },
              { ...blob, id: 'again', atMs: 100 },
            ],
          },
        };
        const speech: Evidence = {
          ...frames,
          id: randomUUID(),
          kind: 'transcript',
          manifest: {
            version: 1,
            blobs: [],
            transcript: { text: 'hello', segments: [], timeRanges: [], detectedLanguage: null },
          },
        };
        await sql`INSERT INTO media_v2.media (id, owner_id, source_kind, namespace, source_key)
        VALUES (${mediaId}, ${owner}, 'http', 'http', 'video')`.execute(transaction);
        for (const item of [frames, speech])
          await sql`INSERT INTO media_v2.evidence
          (id, owner_id, media_id, kind, input_key, output_digest, manifest, is_current, reusable, expires_at)
          VALUES (${item.id}, ${owner}, ${mediaId}, ${item.kind}, ${item.inputKey}, ${item.outputDigest},
            ${JSON.stringify(item.manifest)}, true, true, to_timestamp(5))`.execute(transaction);
        for (const ref of ['other', 'shared'])
          await sql`WITH artifact AS (
          INSERT INTO media_v2.artifacts (owner_id, media_id, role, rendition, sha256, size_bytes, blob_ref, expires_at)
          VALUES (${owner}, ${mediaId}, 'preview', ${`scenes:${ref}`}, ${blob.sha256}, 42, ${ref}, to_timestamp(5)) RETURNING id
        ) INSERT INTO media_v2.evidence_artifacts SELECT ${owner}, ${mediaId}, ${frames.id}, id FROM artifact`.execute(
            transaction,
          );
        await migrate('002_plans.sql');
        await migrate('003_evidence.sql');
        const read = (item: Evidence) =>
          findLiveEvidence(transaction, owner, media, item.kind, item.inputKey, sql<string>`1000`);
        expect(await read(frames)).toStrictEqual(frames);
        expect(await read(speech)).toStrictEqual(speech);

        const source = { kind: 'http', uri: 'https://example.com/video' } as const;
        const job: JobRecord = {
          id: randomUUID(),
          ownerId: owner,
          status: 'running',
          request: { kind: 'transcription', provider: 'openai', source },
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
          completedChunks: 0,
          totalChunks: 0,
          attempt: 1,
          result: null,
          error: null,
          plan: null,
          chunks: {},
          leaseToken: randomUUID(),
          leaseExpiresAt: 2000,
          sourceFingerprint: null,
          preparation: {
            media,
            fingerprint: null,
            route: 'openai',
            details: {
              source: { source, fileName: 'video', metadata: {} },
              inspection: { durationMs: 100, hasAudio: true, hasVideo: true },
            },
          },
        };
        await sql`INSERT INTO media_v2.jobs (id, owner_id, media_id, request, status, created_at)
        VALUES (${job.id}, ${owner}, ${mediaId}, '{}', 'queued', now())`.execute(transaction);
        const next = { ...frames, id: randomUUID(), inputKey: 'd'.repeat(64), expiresAt: 6000 };
        await pinEvidence(transaction, job, mediaId, 'frames', next, async () => 1000);
        expect(await read(next)).toStrictEqual(next);
        expect(
          await transaction.selectFrom('media_v2.artifacts').select('expires_at').execute(),
        ).toEqual([{ expires_at: new Date(6000) }, { expires_at: new Date(6000) }]);
      } finally {
        await transaction.rollback().execute();
        await unlock();
      }
    } finally {
      await database.destroy();
    }
  },
  600_000,
);
