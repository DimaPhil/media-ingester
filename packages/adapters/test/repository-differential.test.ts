import { createHash, randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { sql } from 'kysely';
import { createDatabase } from '../src/database.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { JobResult, MediaRequest } from '@media-ingest/contracts';
import {
  LeaseLostError,
  MediaError,
  MediaSdk,
  MemoryJobRepository,
  outputDigest,
  type Chunk,
  type ChunkOutput,
  type Evidence,
  type Preparation,
  type JobRecord,
  type JobRepository,
  type JobSnapshot,
  type RunningStage,
} from '@media-ingest/sdk';
import { applyMigrations, PostgresJobRepository } from '../src/postgres.js';
import {
  lockDatabase,
  testDatabaseUrl,
  verifyDisposableDatabase,
} from '../../../test/support/database.js';

const url = testDatabaseUrl();

const sampleRequest = {
  kind: 'transcription',
  provider: 'openai',
  model: 'gpt-4o-transcribe',
  source: { kind: 'http', uri: 'https://example.test/diff.mp3' },
} satisfies MediaRequest;
const sampleChunkOutput: ChunkOutput = {
  text: 'diff chunk',
  segments: [{ startMs: 0, endMs: 500, text: 'diff chunk' }],
  timeRanges: [],
  detectedLanguage: 'en',
};
const sampleResult: JobResult = {
  ...sampleChunkOutput,
  kind: 'transcription',
  provider: 'openai',
  model: 'gpt-4o-transcribe',
};
const twoChunkPlan: Chunk[] = [
  { index: 0, startMs: 0, endMs: 1000 },
  { index: 1, startMs: 1000, endMs: 2000 },
];

function queuedJob(ownerId: string, now: number, model: string, key?: string): JobRecord {
  const iso = new Date(now).toISOString();
  return {
    id: randomUUID(),
    ownerId,
    ...(key ? { idempotencyKey: key } : {}),
    submittedHash: createHash('sha256').update(model).digest('hex'),
    request: { ...sampleRequest, model },
    status: 'queued',
    stage: 'queued',
    createdAt: iso,
    updatedAt: iso,
    completedChunks: 0,
    totalChunks: 0,
    attempt: 0,
    result: null,
    error: null,
    plan: null,
    sourceFingerprint: null,
    chunks: {},
    leaseToken: null,
    leaseExpiresAt: null,
  };
}

type Outcome<T> = { ok: true; value: T } | { ok: false; code: string; leaseLost: boolean };

async function capture<T>(fn: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    if (error instanceof LeaseLostError) return { ok: false, code: error.code, leaseLost: true };
    if (error instanceof MediaError) return { ok: false, code: error.code, leaseLost: false };
    throw error;
  }
}

/** Normalizes fields that intentionally differ (random lease tokens, timestamps formatting). */
function normalizeSnapshot(job: JobSnapshot | null) {
  if (!job) return null;
  return {
    id: job.id,
    ownerId: job.ownerId,
    status: job.status,
    stage: job.stage,
    attempt: job.attempt,
    completedChunks: job.completedChunks,
    totalChunks: job.totalChunks,
    interruptedAttempts: job.interruptedAttempts ?? 0,
    hasLease: job.leaseToken !== null,
    leaseExpiresAt: job.leaseExpiresAt,
    sourceFingerprint: job.sourceFingerprint,
    result: job.result,
    error: job.error,
    cachedFrom: job.cachedFrom,
  };
}

interface DiffState {
  now: number;
  ownerPrefix: string;
  jobIds: string[];
  owners: Map<string, string>;
  /** Lease token pairs (memory token vs postgres token) per job, newest last. */
  tokens: Map<string, Array<{ mem: string; pg: string }>>;
  completedIds: Array<{ id: string; ownerId: string }>;
}

interface DiffPair {
  mem: MemoryJobRepository;
  pg: PostgresJobRepository;
}

describe.skipIf(!url)('differential testing: MemoryJobRepository vs PostgresJobRepository', () => {
  const database = createDatabase(url ?? 'postgres://localhost/media_ingest_test', 4);
  let unlock: (() => Promise<void>) | undefined;
  const reset = () => sql`TRUNCATE media_v3.jobs, media_v3.media CASCADE`.execute(database);

  beforeAll(async () => {
    await verifyDisposableDatabase(database, url!);
    unlock = await lockDatabase(database);
    await applyMigrations(database);
  }, 600_000);

  afterAll(async () => {
    if (!unlock) return database.destroy();
    try {
      await reset();
    } finally {
      await unlock?.();
      await database.destroy();
    }
  });

  it.each(['memory', 'postgres'])('%s rebuilds a hit expiring before pinning', async (backend) => {
    await reset();
    let now = 50_000;
    const clock = () => now;
    const repository =
      backend === 'memory' ? new MemoryJobRepository() : new PostgresJobRepository(database, clock);
    const process = vi.fn(async () => sampleChunkOutput);
    const sdk = new MediaSdk({
      repository,
      clock,
      sources: {
        resolve: async (source) => ({ source, fileName: 'diff.mp3', metadata: {} }),
        materialize: async () => ({
          uri: '/diff.mp3',
          fileName: 'diff.mp3',
          sizeBytes: 42,
          fingerprint: 'a'.repeat(64),
        }),
      },
      media: {
        inspect: async () => ({ durationMs: 1000, hasAudio: true, hasVideo: false }),
        chunk: async (artifact) => ({ ...artifact, durationMs: 1000 }),
        cleanup: async () => {},
      },
      provider: { resolveModel: () => sampleRequest.model, chunkDurationMs: () => 60_000, process },
    });
    const run = async () => {
      const job = await sdk.submit('viewer', sampleRequest);
      await sdk.runNext();
      expect(await sdk.get('viewer', job.id)).toMatchObject({
        status: 'completed',
        error: null,
        attempt: 1,
      });
    };
    await run();
    now += 86_400_000 - 1;
    const lookup = repository.findEvidence.bind(repository);
    const find = vi.spyOn(repository, 'findEvidence').mockImplementationOnce(async (...args) => {
      const hit = await lookup(...args);
      expect(hit).not.toBeNull();
      now = hit!.expiresAt;
      return hit;
    });
    await run();
    expect(find).toHaveBeenCalled();
    expect(process).toHaveBeenCalledTimes(2);
  });

  it.each(['memory', 'postgres'])(
    '%s preserves distinct pins and stage outputs across expiry and reclaim',
    async (backend) => {
      await reset();
      let now = 50_000;
      const repo: JobRepository =
        backend === 'memory'
          ? new MemoryJobRepository()
          : new PostgresJobRepository(database, () => now);
      const owner = 'viewer';
      const media = { namespace: 'http', sourceKey: 'diff' };
      const preparation: Preparation = {
        media,
        route: 'local',
        fingerprint: 'a'.repeat(64),
        speechPlan: twoChunkPlan,
        details: {
          source: { source: sampleRequest.source, fileName: 'diff.mp3', metadata: {} },
          inspection: { durationMs: 2000, hasAudio: true, hasVideo: false },
          sizeBytes: 42,
        },
      };
      const inputKey = 'b'.repeat(64);
      const evidence = (text: string): Evidence => {
        const manifest: Evidence['manifest'] = {
          version: 1,
          transcript: { ...sampleChunkOutput, text },
          blobs: [],
        };
        return {
          id: randomUUID(),
          kind: 'transcript',
          inputKey,
          outputDigest: outputDigest(manifest),
          expiresAt: now + 100,
          reusable: true,
          manifest,
        };
      };
      const start = async (key: string, force = false) => {
        const record = queuedJob(owner, now, sampleRequest.model, key);
        record.request.force = force;
        const job = await repo.enqueue(record);
        const lease = await repo.claim(now, 100);
        expect(lease?.job.id).toBe(job.id);
        await repo.savePreparation(job.id, lease!.token, preparation, now);
        return { id: job.id, token: lease!.token };
      };
      const first = await start('first');
      const second = await start('second');
      const third = await start('third', true);
      const reader = await start('reader');
      const publish = ({ id, token }: typeof first, text: string) =>
        repo.publishEvidence(id, token, 'transcript', evidence(text), now);
      const [winner, duplicate] = await Promise.all([
        publish(first, 'same'),
        publish(second, 'same'),
      ]);
      expect(duplicate.id).toBe(winner.id);
      const observed = await repo.findEvidence(owner, media, 'transcript', inputKey, now);
      expect(observed).toEqual(winner);
      expect(await repo.findEvidence('other', media, 'transcript', inputKey, now)).toBeNull();
      const different = await publish(third, 'different');
      expect(different.id).not.toBe(winner.id);
      expect(different.manifest.transcript?.text).toBe('different');
      expect(
        await repo.publishEvidence(reader.id, reader.token, 'transcript', observed!, now),
      ).toEqual(winner);
      expect(await repo.findEvidence(owner, media, 'transcript', inputKey, now)).toEqual(different);
      await repo.saveChunk(reader.id, reader.token, 0, sampleChunkOutput, now, 'speech');
      await repo.fail(
        reader.id,
        reader.token,
        { code: 'fixture', message: 'retry', retryable: true },
        now,
      );
      expect(await repo.retry(owner, reader.id, now)).toMatchObject({
        completedChunks: 1,
        totalChunks: 2,
      });
      await repo.saveChunk(first.id, first.token, 0, sampleChunkOutput, now, 'speech');
      const progress = { id: first.id, completedChunks: 1, totalChunks: 2 };
      expect(await repo.get(owner, first.id)).toMatchObject(progress);
      expect(await repo.findSubmission(owner, 'first')).toMatchObject(progress);
      expect(await repo.list(owner, { limit: 10 })).toContainEqual(
        expect.objectContaining(progress),
      );
      await repo.savePlan(
        first.id,
        first.token,
        twoChunkPlan,
        preparation.fingerprint,
        now,
        preparation.details,
      );
      const answer = { ...sampleChunkOutput, text: 'answer' };
      await repo.saveChunk(first.id, first.token, 0, answer, now, 'answer');
      now += 100;
      expect(await repo.findEvidence(owner, media, 'transcript', inputKey, now)).toBeNull();
      await expect(publish(first, 'stale')).rejects.toBeInstanceOf(LeaseLostError);
      const pins = new Map([
        [first.id, winner],
        [second.id, winner],
        [third.id, different],
        [reader.id, winner],
      ]);
      while (pins.size) {
        const lease = await repo.claim(now, 100);
        const job = lease!.job;
        expect(job.pins?.transcript).toEqual(pins.get(job.id));
        expect(pins.delete(job.id)).toBe(true);
        if (job.id === first.id) {
          expect(job.speechChunks).toEqual({ 0: sampleChunkOutput });
          expect(job.chunks).toEqual({ 0: answer });
          expect(job.completedChunks).toBe(1);
          expect(job.totalChunks).toBe(2);
        }
      }
      const replacement = await publish(await start('fourth'), 'same');
      expect(replacement.id).not.toBe(winner.id);
      expect(await repo.findEvidence(owner, media, 'transcript', inputKey, now)).toEqual(
        replacement,
      );
    },
  );

  function pairTokens(
    state: DiffState,
    jobId: string,
    stale: boolean,
  ): { mem: string; pg: string } {
    const history = state.tokens.get(jobId) ?? [];
    if (history.length === 0) {
      const fake = randomUUID();
      return { mem: fake, pg: fake };
    }
    return stale && history.length > 1 ? history[0]! : history.at(-1)!;
  }

  it('produces identical outcomes and observable state across randomized command sequences', async () => {
    const stepArb = fc.oneof(
      fc.record({
        op: fc.constant('enqueue' as const),
        owner: fc.integer({ min: 0, max: 1 }),
        key: fc.option(fc.constantFrom('k1', 'k2'), { nil: undefined }),
        hash: fc.constantFrom('hash-a', 'hash-b'),
      }),
      fc.record({
        op: fc.constant('tick' as const),
        deltaMs: fc.integer({ min: 1, max: 120 }),
      }),
      fc.record({
        op: fc.constant('claim' as const),
        leaseMs: fc.integer({ min: 30, max: 100 }),
      }),
      fc.record({
        op: fc.constant('heartbeat' as const),
        jobIdx: fc.integer({ min: 0, max: 4 }),
        stale: fc.boolean(),
        leaseMs: fc.integer({ min: 30, max: 100 }),
      }),
      fc.record({
        op: fc.constant('saveStage' as const),
        jobIdx: fc.integer({ min: 0, max: 4 }),
        stage: fc.constantFrom<RunningStage>('downloading', 'inspecting', 'translating'),
      }),
      fc.record({
        op: fc.constant('savePlan' as const),
        jobIdx: fc.integer({ min: 0, max: 4 }),
        fp: fc.constantFrom('fp-1', 'fp-2'),
        stale: fc.boolean(),
      }),
      fc.record({
        op: fc.constant('saveChunk' as const),
        jobIdx: fc.integer({ min: 0, max: 4 }),
        chunkIdx: fc.integer({ min: 0, max: 2 }),
      }),
      fc.record({
        op: fc.constant('saveFinalization' as const),
        jobIdx: fc.integer({ min: 0, max: 4 }),
      }),
      fc.record({
        op: fc.constant('complete' as const),
        jobIdx: fc.integer({ min: 0, max: 4 }),
      }),
      fc.record({
        op: fc.constant('completeFromCache' as const),
        jobIdx: fc.integer({ min: 0, max: 4 }),
        cacheIdx: fc.integer({ min: 0, max: 3 }),
      }),
      fc.record({
        op: fc.constant('fail' as const),
        jobIdx: fc.integer({ min: 0, max: 4 }),
      }),
      fc.record({
        op: fc.constant('retry' as const),
        jobIdx: fc.integer({ min: 0, max: 4 }),
        wrongOwner: fc.boolean(),
      }),
      fc.record({
        op: fc.constant('cancel' as const),
        jobIdx: fc.integer({ min: 0, max: 4 }),
        wrongOwner: fc.boolean(),
      }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 5, maxLength: 25 }), async (steps) => {
        await reset();
        const state: DiffState = {
          now: 50_000,
          ownerPrefix: `diff-${randomUUID().slice(0, 8)}`,
          jobIds: [],
          owners: new Map(),
          tokens: new Map(),
          completedIds: [],
        };
        const pair: DiffPair = {
          mem: new MemoryJobRepository(),
          pg: new PostgresJobRepository(database, () => state.now),
        };
        const runBoth = async <T>(
          action: (repo: JobRepository, tokenPick: 'mem' | 'pg') => Promise<T>,
        ) => {
          const [memRes, pgRes] = await Promise.all([
            capture(() => action(pair.mem, 'mem')),
            capture(() => action(pair.pg, 'pg')),
          ]);
          expect(pgRes.ok).toBe(memRes.ok);
          if (!memRes.ok && !pgRes.ok) {
            expect(pgRes.code).toBe(memRes.code);
            expect(pgRes.leaseLost).toBe(memRes.leaseLost);
          }
          return { memRes, pgRes };
        };

        for (const step of steps) {
          switch (step.op) {
            case 'enqueue': {
              const ownerId = `${state.ownerPrefix}-${step.owner}`;
              const record = queuedJob(ownerId, state.now, step.hash, step.key);
              const { memRes, pgRes } = await runBoth((repo) => repo.enqueue(record));
              if (memRes.ok && pgRes.ok) {
                expect(pgRes.value.id).toBe(memRes.value.id);
                if (!state.owners.has(memRes.value.id)) {
                  state.jobIds.push(memRes.value.id);
                  state.owners.set(memRes.value.id, ownerId);
                }
              }
              break;
            }
            case 'tick':
              state.now += step.deltaMs;
              break;
            case 'claim': {
              const { memRes, pgRes } = await runBoth((repo) =>
                repo.claim(state.now, step.leaseMs),
              );
              if (memRes.ok && pgRes.ok) {
                if (memRes.value === null) {
                  expect(pgRes.value).toBeNull();
                } else {
                  expect(pgRes.value).not.toBeNull();
                  expect(pgRes.value!.job.id).toBe(memRes.value.job.id);
                  expect(pgRes.value!.job.attempt).toBe(memRes.value.job.attempt);
                  expect(pgRes.value!.job.interruptedAttempts ?? 0).toBe(
                    memRes.value.job.interruptedAttempts ?? 0,
                  );
                  const history = state.tokens.get(memRes.value.job.id) ?? [];
                  history.push({ mem: memRes.value.token, pg: pgRes.value!.token });
                  state.tokens.set(memRes.value.job.id, history);
                }
              }
              break;
            }
            case 'heartbeat': {
              if (!state.jobIds.length) break;
              const jobId = state.jobIds[step.jobIdx % state.jobIds.length]!;
              const tokens = pairTokens(state, jobId, step.stale);
              await runBoth((repo, which) =>
                repo.heartbeat(jobId, tokens[which], state.now, step.leaseMs),
              );
              break;
            }
            case 'saveStage': {
              if (!state.jobIds.length) break;
              const jobId = state.jobIds[step.jobIdx % state.jobIds.length]!;
              const tokens = pairTokens(state, jobId, false);
              await runBoth((repo, which) =>
                repo.saveStage!(jobId, tokens[which], step.stage, state.now),
              );
              break;
            }
            case 'savePlan': {
              if (!state.jobIds.length) break;
              const jobId = state.jobIds[step.jobIdx % state.jobIds.length]!;
              const tokens = pairTokens(state, jobId, step.stale);
              await runBoth((repo, which) =>
                repo.savePlan(jobId, tokens[which], twoChunkPlan, step.fp, state.now),
              );
              break;
            }
            case 'saveChunk': {
              if (!state.jobIds.length) break;
              const jobId = state.jobIds[step.jobIdx % state.jobIds.length]!;
              const tokens = pairTokens(state, jobId, false);
              await runBoth((repo, which) =>
                repo.saveChunk(jobId, tokens[which], step.chunkIdx, sampleChunkOutput, state.now),
              );
              break;
            }
            case 'saveFinalization': {
              if (!state.jobIds.length) break;
              const jobId = state.jobIds[step.jobIdx % state.jobIds.length]!;
              const tokens = pairTokens(state, jobId, false);
              await runBoth((repo, which) =>
                repo.saveFinalization!(
                  jobId,
                  tokens[which],
                  { translation: { sourceHash: 'h1', pieces: ['p1'] } },
                  state.now,
                ),
              );
              break;
            }
            case 'complete': {
              if (!state.jobIds.length) break;
              const jobId = state.jobIds[step.jobIdx % state.jobIds.length]!;
              const tokens = pairTokens(state, jobId, false);
              const { memRes } = await runBoth((repo, which) =>
                repo.complete(jobId, tokens[which], sampleResult, state.now),
              );
              if (memRes.ok) {
                state.completedIds.push({ id: jobId, ownerId: state.owners.get(jobId)! });
              }
              break;
            }
            case 'completeFromCache': {
              if (!state.jobIds.length || !state.completedIds.length) break;
              const jobId = state.jobIds[step.jobIdx % state.jobIds.length]!;
              const cachedRef = state.completedIds[step.cacheIdx % state.completedIds.length]!;
              const cached = (await pair.mem.getResult(cachedRef.ownerId, cachedRef.id))!;
              const tokens = pairTokens(state, jobId, false);
              await runBoth((repo, which) =>
                repo.completeFromCache!(jobId, tokens[which], cached, state.now),
              );
              break;
            }
            case 'fail': {
              if (!state.jobIds.length) break;
              const jobId = state.jobIds[step.jobIdx % state.jobIds.length]!;
              const tokens = pairTokens(state, jobId, false);
              const err = { code: 'provider_timeout', message: 'timeout', retryable: true };
              await runBoth((repo, which) => repo.fail(jobId, tokens[which], err, state.now));
              break;
            }
            case 'retry': {
              if (!state.jobIds.length) break;
              const jobId = state.jobIds[step.jobIdx % state.jobIds.length]!;
              const ownerId = step.wrongOwner ? 'intruder' : state.owners.get(jobId)!;
              await runBoth((repo) => repo.retry(ownerId, jobId, state.now));
              break;
            }
            case 'cancel': {
              if (!state.jobIds.length) break;
              const jobId = state.jobIds[step.jobIdx % state.jobIds.length]!;
              const ownerId = step.wrongOwner ? 'intruder' : state.owners.get(jobId)!;
              const err = { code: 'canceled', message: 'Canceled by the client', retryable: false };
              const { memRes, pgRes } = await runBoth((repo) =>
                repo.cancel(ownerId, jobId, err, state.now),
              );
              if (memRes.ok && pgRes.ok) {
                expect(normalizeSnapshot(pgRes.value.job)).toEqual(
                  normalizeSnapshot(memRes.value.job),
                );
                // Lease tokens differ between the stores; whether and which attempt ended do not.
                expect(pgRes.value.ended?.attempt).toBe(memRes.value.ended?.attempt);
                expect(pgRes.value.ended?.leaseToken === null).toBe(
                  memRes.value.ended?.leaseToken === null,
                );
              }
              break;
            }
          }
        }

        // End-of-sequence full observable state comparison across every owner and job.
        for (const jobId of state.jobIds) {
          const ownerId = state.owners.get(jobId)!;
          const [memSnap, pgSnap] = await Promise.all([
            pair.mem.get(ownerId, jobId),
            pair.pg.get(ownerId, jobId),
          ]);
          expect(normalizeSnapshot(pgSnap)).toEqual(normalizeSnapshot(memSnap));
          const [memEvents, pgEvents] = await Promise.all([
            pair.mem.events(ownerId, jobId),
            pair.pg.events(ownerId, jobId),
          ]);
          expect(pgEvents).toEqual(memEvents);
        }
        for (const idx of [0, 1]) {
          const ownerId = `${state.ownerPrefix}-${idx}`;
          const [memList, pgList] = await Promise.all([
            pair.mem.list(ownerId, { limit: 50 }),
            pair.pg.list(ownerId, { limit: 50 }),
          ]);
          expect(pgList.map(normalizeSnapshot)).toEqual(memList.map(normalizeSnapshot));
          const [memHist, pgHist] = await Promise.all([
            pair.mem.history(ownerId, { limit: 50 }),
            pair.pg.history(ownerId, { limit: 50 }),
          ]);
          expect(pgHist.items.map((i) => i.id)).toEqual(memHist.items.map((i) => i.id));
          expect(pgHist.nextBefore).toBe(memHist.nextBefore);
        }
      }),
      { numRuns: 20 },
    );
  });
});
