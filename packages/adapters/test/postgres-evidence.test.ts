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
  'publishes and reads manifests with ordered, repeated blobs',
  async () => {
    const database = createDatabase(url!);
    try {
      await verifyDisposableDatabase(database, url!);
      const unlock = await lockDatabase(database);
      const transaction = await database.startTransaction().execute();
      try {
        await sql`DROP SCHEMA IF EXISTS media_v3 CASCADE`.execute(transaction);
        await sql`CREATE SCHEMA media_v3`.execute(transaction);
        const text = await readFile(
          new URL('../migrations/v3/001_initial.sql', import.meta.url),
          'utf8',
        );
        await sql.raw(text).execute(transaction);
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
        await sql`INSERT INTO media_v3.media (id, owner_id, namespace, source_key)
        VALUES (${mediaId}, ${owner}, 'http', 'video')`.execute(transaction);
        const read = (item: Evidence) =>
          findLiveEvidence(transaction, owner, media, item.kind, item.inputKey, sql<string>`1000`);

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
        await sql`INSERT INTO media_v3.jobs (id, owner_id, media_id, request, status, created_at)
        VALUES (${job.id}, ${owner}, ${mediaId}, '{}', 'queued', now())`.execute(transaction);
        for (const [slot, item] of [
          ['frames', frames],
          ['speech', speech],
        ] as const) {
          await pinEvidence(transaction, job, mediaId, slot, item, async () => 1000);
          expect(await read(item)).toStrictEqual(item);
        }
        const next = { ...frames, id: randomUUID(), inputKey: 'd'.repeat(64), expiresAt: 6000 };
        await pinEvidence(transaction, job, mediaId, 'later', next, async () => 1000);
        expect(await read(next)).toStrictEqual(next);
        expect(
          await transaction
            .selectFrom('media_v3.evidence_blobs')
            .select(['evidence_id', 'ordinal', 'blob_ref'])
            .where('evidence_id', '=', frames.id)
            .orderBy('ordinal')
            .execute(),
        ).toEqual([
          { evidence_id: frames.id, ordinal: 0, blob_ref: 'shared' },
          { evidence_id: frames.id, ordinal: 1, blob_ref: 'other' },
          { evidence_id: frames.id, ordinal: 2, blob_ref: 'shared' },
        ]);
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
