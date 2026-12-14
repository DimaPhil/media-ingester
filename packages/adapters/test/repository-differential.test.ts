import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { sql } from 'kysely';
import { createDatabase } from '../src/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobResult, MediaRequest } from '@media-ingest/contracts';
import {
  LeaseLostError,
  MediaError,
  MemoryJobRepository,
  type Chunk,
  type ChunkOutput,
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

const sampleRequest: MediaRequest = {
  kind: 'transcription',
  provider: 'openai',
  model: 'gpt-4o-transcribe',
  source: { kind: 'http', uri: 'https://example.test/diff.mp3' },
};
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
  let verified = false;
  let unlock: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    await verifyDisposableDatabase(database, url!);
    verified = true;
    unlock = await lockDatabase(database);
    await applyMigrations(database);
  }, 600_000);

  afterAll(async () => {
    if (!verified) return database.destroy();
    try {
      await sql`TRUNCATE media_v1.jobs, media_v1.job_chunks, media_v1.processed_media`.execute(
        database,
      );
    } finally {
      await unlock?.();
      await database.destroy();
    }
  });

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
    );

    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 5, maxLength: 25 }), async (steps) => {
        await sql`TRUNCATE media_v1.jobs, media_v1.job_chunks, media_v1.processed_media`.execute(
          database,
        );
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
              const id = randomUUID();
              const iso = new Date(state.now).toISOString();
              const record: JobRecord = {
                id,
                ownerId,
                ...(step.key ? { idempotencyKey: step.key } : {}),
                request: { ...sampleRequest, prompt: step.hash },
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
