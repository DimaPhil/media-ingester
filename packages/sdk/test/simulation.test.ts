import { describe, expect, it } from 'vitest';
import type { MediaRequest } from '@media-ingest/contracts';
import {
  MediaError,
  MediaSdk,
  MemoryJobRepository,
  type AdapterContext,
  type Chunk,
  type ChunkOutput,
  type Finalization,
  type JobRecord,
  type JobRepository,
  type MediaAdapter,
  type ProviderAdapter,
  type SourceAdapter,
} from '../src/index.js';

/** Deterministic Mulberry32 PRNG for reproducible FoundationDB-style simulation runs. */
function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SimulationOutcome {
  seed: number;
  trace: string[];
  completedJobs: number;
  failedJobs: number;
  duplicateChunkWrites: number;
  totalProviderCalls: number;
}

/**
 * Runs a full seeded deterministic simulation of `MediaSdk` + `JobWorker` + `MemoryJobRepository`
 * under injected repository outages, transient provider 503/429 failures, lease expirations,
 * worker aborts, duplicate idempotent submissions, and retries.
 */
async function runDeterministicSimulation(seed: number): Promise<SimulationOutcome> {
  const rng = createRng(seed);
  let virtualNow = 1_000_000;
  const trace: string[] = [];
  let faultsEnabled = true;

  const baseRepo = new MemoryJobRepository();
  const maybeDropDb = (op: string) => {
    if (faultsEnabled && rng() < 0.22) {
      trace.push(`db_drop:${op}`);
      throw new Error(`simulated db drop on ${op}`);
    }
  };

  // Fault-injecting repository proxy that preserves fencing semantics while injecting transient drops.
  const repo: JobRepository = {
    enqueue: (job: JobRecord) => baseRepo.enqueue(job),
    get: (ownerId, id) => baseRepo.get(ownerId, id),
    list: (ownerId, input) => baseRepo.list(ownerId, input),
    history: (ownerId, input) => baseRepo.history(ownerId, input),
    getResult: (ownerId, id) => baseRepo.getResult(ownerId, id),
    findSubmission: (...args) => baseRepo.findSubmission(...args),
    findEvidence: (...args) => baseRepo.findEvidence(...args),
    findResult: (...args) => baseRepo.findResult(...args),
    savePreparation: async (...args) => {
      maybeDropDb('savePreparation');
      return baseRepo.savePreparation(...args);
    },
    publishEvidence: async (...args) => {
      maybeDropDb('publishEvidence');
      return baseRepo.publishEvidence(...args);
    },
    claim: async (now, leaseMs) => {
      const lease = await baseRepo.claim(now, leaseMs);
      if (lease) trace.push(`claim:${lease.job.attempt}`);
      return lease;
    },
    heartbeat: async (id, token, now, leaseMs) => {
      maybeDropDb('heartbeat');
      return baseRepo.heartbeat(id, token, now, leaseMs);
    },
    saveStage: async (id, token, stage, now) => {
      maybeDropDb('saveStage');
      trace.push(`stage:${stage}`);
      return baseRepo.saveStage(id, token, stage, now);
    },
    savePlan: async (id, token, plan, fp, now, media) => {
      maybeDropDb('savePlan');
      trace.push(`savePlan:${plan.length}`);
      return baseRepo.savePlan(id, token, plan, fp, now, media);
    },
    saveChunk: async (id, token, index, output, now, stage) => {
      maybeDropDb('saveChunk');
      trace.push(`saveChunk:${index}`);
      return baseRepo.saveChunk(id, token, index, output, now, stage);
    },
    saveFinalization: async (id, token, finalization: Finalization, now) => {
      maybeDropDb('saveFinalization');
      trace.push(`saveFinalization:${Object.keys(finalization).sort().join(',')}`);
      return baseRepo.saveFinalization(id, token, finalization, now);
    },
    complete: async (id, token, result, now, media) => {
      maybeDropDb('complete');
      trace.push(`complete:${result.kind}`);
      return baseRepo.complete(id, token, result, now, media);
    },
    completeFromCache: async (id, token, cached, now) => {
      maybeDropDb('completeFromCache');
      trace.push('completeFromCache');
      return baseRepo.completeFromCache(id, token, cached, now);
    },
    fail: async (id, token, error, now) => {
      maybeDropDb('fail');
      trace.push(`fail:${error.code}`);
      return baseRepo.fail(id, token, error, now);
    },
    retry: async (ownerId, id, now) => {
      trace.push('retry');
      return baseRepo.retry(ownerId, id, now);
    },
  };

  let totalProviderCalls = 0;
  const succeededChunkCalls = new Map<string, number>();

  const sources: SourceAdapter = {
    resolve: async (source) => {
      virtualNow += 5;
      if (faultsEnabled && rng() < 0.15) {
        trace.push('source_resolve_transient');
        throw new MediaError('source_unavailable', 'simulated transient resolve failure', true);
      }
      return {
        source,
        fileName: 'sim.mp4',
        metadata: { mediaId: `sim-${source.uri}` },
      };
    },
    materialize: async (resolved) => {
      virtualNow += 10;
      if (faultsEnabled && rng() < 0.15) {
        trace.push('source_materialize_transient');
        throw new MediaError('source_unavailable', 'simulated transient download failure', true);
      }
      return {
        uri: `/sim/${resolved.source.uri}`,
        fileName: 'sim.mp4',
        fingerprint: `fp:${resolved.source.uri}`,
        sizeBytes: 1024,
      };
    },
  };

  const media: MediaAdapter = {
    inspect: async () => ({ durationMs: 3_000, hasAudio: true, hasVideo: true }),
    chunk: async (artifact, chunk: Chunk) => ({
      uri: `${artifact.uri}#${chunk.index}`,
      fileName: `chunk-${chunk.index}.wav`,
      fingerprint: `${artifact.fingerprint}#${chunk.index}`,
      durationMs: chunk.endMs - chunk.startMs,
    }),
    cleanup: async () => {
      trace.push('cleanup');
    },
  };

  const provider: ProviderAdapter = {
    resolveModel: () => 'sim-model',
    chunkDurationMs: () => 1_000,
    process: async (artifact, _request, context: AdapterContext): Promise<ChunkOutput> => {
      totalProviderCalls++;
      virtualNow += 15;
      context.signal.throwIfAborted();
      if (faultsEnabled) {
        const roll = rng();
        if (roll < 0.25) {
          trace.push('provider_503');
          throw new MediaError('provider_http_error', 'HTTP 503', true, { httpStatus: 503 });
        }
        if (roll < 0.32) {
          trace.push('provider_invalid_output');
          throw new MediaError('provider_invalid_output', 'malformed JSON', true);
        }
      }
      const chunkKey = `${context.jobId}:${artifact.fileName}`;
      succeededChunkCalls.set(chunkKey, (succeededChunkCalls.get(chunkKey) ?? 0) + 1);
      return {
        text: `text(${artifact.fileName})`,
        segments: [{ startMs: 0, endMs: 500, text: artifact.fileName }],
        timeRanges: [{ startMs: 0, endMs: 500, label: artifact.fileName }],
        detectedLanguage: 'en',
      };
    },
    synthesize: async () => {
      virtualNow += 10;
      if (faultsEnabled && rng() < 0.2) {
        trace.push('synth_503');
        throw new MediaError('provider_http_error', 'HTTP 503', true, { httpStatus: 503 });
      }
      return { text: 'synthesized answer', timeRanges: [{ startMs: 0, endMs: 3_000 }] };
    },
    translate: async (text) => {
      virtualNow += 10;
      if (faultsEnabled && rng() < 0.2) {
        trace.push('translate_503');
        throw new MediaError('provider_http_error', 'HTTP 503', true, { httpStatus: 503 });
      }
      return `tr(${text})`;
    },
  };

  const sdk = new MediaSdk({
    repository: repo,
    sources,
    media,
    provider,
    chunkConcurrency: 2,
    leaseMs: 500,
    heartbeatMs: 150,
    providerAttempts: 2,
    retryDelayMs: 0,
    clock: () => virtualNow,
  });

  // Submit 3 distinct jobs + 1 idempotent duplicate + 1 cache-reusable request.
  const requests: Array<{ req: MediaRequest; key?: string }> = [
    {
      req: {
        kind: 'transcription',
        provider: 'openai',
        source: { kind: 'http', uri: 'https://example.test/one.mp3' },
        targetLanguage: 'fr',
      },
      key: 'idem-1',
    },
    {
      // Exact idempotent duplicate of job 0 -> must return same job ID
      req: {
        kind: 'transcription',
        provider: 'openai',
        source: { kind: 'http', uri: 'https://example.test/one.mp3' },
        targetLanguage: 'fr',
      },
      key: 'idem-1',
    },
    {
      req: {
        kind: 'understanding',
        provider: 'google-gemini',
        prompt: 'Summarize',
        source: { kind: 'http', uri: 'https://example.test/two.mp4' },
      },
    },
    {
      // Equivalent to job 0 (without idempotency key): can reuse retained result once job 0 finishes
      req: {
        kind: 'transcription',
        provider: 'openai',
        source: { kind: 'http', uri: 'https://example.test/one.mp3' },
        targetLanguage: 'fr',
      },
    },
  ];

  const submittedIds = new Set<string>();
  const jobIds: string[] = [];
  for (const item of requests) {
    // Distinct virtual timestamps give deterministic queue order independent of random UUIDs.
    virtualNow += 1;
    const view = await sdk.submit('alice', item.req, item.key);
    submittedIds.add(view.id);
    jobIds.push(view.id);
  }
  // Idempotency invariant: duplicate key merged into one job (3 distinct jobs total).
  expect(jobIds[0]).toBe(jobIds[1]);
  expect(submittedIds.size).toBe(3);

  // Phase 1: run workers under active fault injection, including simulated crashes / lease expiry.
  for (let step = 0; step < 18; step++) {
    // Occasionally simulate a worker aborting mid-flight (lease left to expire).
    const crashAbort = new AbortController();
    const shouldCrash = rng() < 0.15;
    if (shouldCrash) crashAbort.abort(new Error('simulated crash'));
    try {
      const ran = await sdk.runNext(crashAbort.signal);
      if (!ran) virtualNow += 600; // advance past any expired lease
    } catch {
      // Repository terminal write failure leaves lease to expire; advance virtual clock to recover.
      virtualNow += 600;
    }
    // Retry any failed retryable job during fault injection.
    for (const id of submittedIds) {
      const snap = await sdk.get('alice', id);
      if (snap.status === 'failed' && snap.error?.retryable && rng() < 0.5) {
        await sdk.retry('alice', id);
      }
    }
  }

  // Phase 2: heal transient faults and drain every remaining/failed job to completion.
  faultsEnabled = false;
  virtualNow += 1_000;
  for (const id of submittedIds) {
    const snap = await sdk.get('alice', id);
    if (snap.status === 'failed') await sdk.retry('alice', id);
  }
  for (let drain = 0; drain < 20; drain++) {
    const ran = await sdk.runNext();
    if (!ran) {
      virtualNow += 1_000;
      const again = await sdk.runNext();
      if (!again) break;
    }
  }

  let completedJobs = 0;
  let failedJobs = 0;
  for (const id of submittedIds) {
    const final = await sdk.get('alice', id);
    if (final.status === 'completed') {
      completedJobs++;
      expect(final.result).not.toBeNull();
      expect(final.error).toBeNull();
      if (final.request.kind === 'transcription') {
        expect(final.result!.text).toContain('chunk-0.wav');
        expect(final.result!.text).toContain('chunk-1.wav');
        expect(final.result!.text).toContain('chunk-2.wav');
        expect(final.result!.translatedText).toContain('tr(');
      } else if (final.request.kind === 'understanding') {
        expect(final.result!.text).toBe('synthesized answer');
      }
    } else {
      failedJobs++;
    }
  }

  // Checkpoint reuse check: count how many times a chunk succeeded more than once (possible only
  // when saveChunk dropped right after provider succeeded, bounded by fault rate).
  let duplicateChunkWrites = 0;
  for (const count of succeededChunkCalls.values()) {
    if (count > 1) duplicateChunkWrites += count - 1;
  }

  return {
    seed,
    trace,
    completedJobs,
    failedJobs,
    duplicateChunkWrites,
    totalProviderCalls,
  };
}

describe('deterministic simulation testing (DST) & record-and-replay', () => {
  it('converges every job cleanly across 25 fault-injected seeds without violating invariants', async () => {
    const singleSeed = process.env.SIM_SEED ? Number(process.env.SIM_SEED) : undefined;
    const seeds =
      singleSeed !== undefined && Number.isInteger(singleSeed)
        ? [singleSeed]
        : Array.from({ length: 25 }, (_, i) => 1001 + i);

    for (const seed of seeds) {
      const outcome = await runDeterministicSimulation(seed);
      expect(outcome.completedJobs, `seed ${seed} failed to converge`).toBe(3);
      expect(outcome.failedJobs, `seed ${seed} left failed jobs`).toBe(0);
    }
  });

  it('replays the exact same event trace deterministically for a given seed', async () => {
    const first = await runDeterministicSimulation(424242);
    const second = await runDeterministicSimulation(424242);
    expect(second.trace).toEqual(first.trace);
    expect(second.totalProviderCalls).toBe(first.totalProviderCalls);
    expect(second.completedJobs).toBe(first.completedJobs);
  });
});
