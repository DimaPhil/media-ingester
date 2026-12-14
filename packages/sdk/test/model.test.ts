import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { JobResult, MediaRequest } from '@media-ingest/contracts';
import {
  LeaseLostError,
  MediaError,
  MemoryJobRepository,
  type Chunk,
  type ChunkOutput,
  type JobRecord,
  type RunningStage,
} from '../src/index.js';

interface ModelJob {
  id: string;
  ownerId: string;
  idempotencyKey?: string;
  inputLanguage: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  stage: string;
  attempt: number;
  interruptedAttempts: number;
  leaseToken: string | null;
  leaseExpiresAt: number | null;
  plan: Chunk[] | null;
  sourceFingerprint: string | null;
  savedChunks: Set<number>;
  result: JobResult | null;
  cachedFrom?: string;
  createdAt: string;
}

interface RepoModel {
  now: number;
  jobs: Map<string, ModelJob>;
  results: Map<string, { ownerId: string; result: JobResult }>;
  tokens: Map<string, string[]>;
  owners: string[];
}

const sampleRequest: MediaRequest = {
  kind: 'transcription',
  provider: 'openai',
  model: 'gpt-4o-transcribe',
  source: { kind: 'http', uri: 'https://example.test/audio.mp3' },
};
const sampleChunkOutput: ChunkOutput = {
  text: 'hello',
  segments: [{ startMs: 0, endMs: 500, text: 'hello' }],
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

function isLeaseLive(job: ModelJob | undefined, token: string, now: number): job is ModelJob {
  return (
    job !== undefined &&
    job.status === 'running' &&
    job.leaseToken === token &&
    job.leaseExpiresAt !== null &&
    job.leaseExpiresAt > now
  );
}

function makeJob(
  ownerId: string,
  now: number,
  inputLanguage: string,
  idempotencyKey?: string,
): JobRecord {
  const iso = new Date(now).toISOString();
  return {
    id: randomUUID(),
    ownerId,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    request: { ...sampleRequest, inputLanguage },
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

class EnqueueCommand implements fc.AsyncCommand<RepoModel, MemoryJobRepository> {
  constructor(
    readonly ownerIndex: number,
    readonly key: string | undefined,
    readonly inputLanguage: string,
  ) {}
  check = () => true;
  async run(model: RepoModel, real: MemoryJobRepository) {
    const ownerId = model.owners[this.ownerIndex]!;
    const job = makeJob(ownerId, model.now, this.inputLanguage, this.key);
    const prior = this.key
      ? [...model.jobs.values()].find((j) => j.ownerId === ownerId && j.idempotencyKey === this.key)
      : undefined;
    if (prior && prior.inputLanguage !== this.inputLanguage) {
      await expect(real.enqueue(job)).rejects.toMatchObject({ code: 'idempotency_conflict' });
      return;
    }
    const stored = await real.enqueue(job);
    if (prior) {
      expect(stored.id).toBe(prior.id);
      return;
    }
    expect(stored.id).toBe(job.id);
    model.jobs.set(job.id, {
      id: job.id,
      ownerId,
      ...(this.key ? { idempotencyKey: this.key } : {}),
      inputLanguage: this.inputLanguage,
      status: 'queued',
      stage: 'queued',
      attempt: 0,
      interruptedAttempts: 0,
      leaseToken: null,
      leaseExpiresAt: null,
      plan: null,
      sourceFingerprint: null,
      savedChunks: new Set(),
      result: null,
      createdAt: job.createdAt,
    });
  }
  toString = () =>
    `enqueue(owner=${this.ownerIndex}, key=${this.key ?? 'none'}, inputLanguage=${this.inputLanguage})`;
}

class AdvanceClockCommand implements fc.AsyncCommand<RepoModel, MemoryJobRepository> {
  constructor(readonly deltaMs: number) {}
  check = () => true;
  async run(model: RepoModel) {
    model.now += this.deltaMs;
  }
  toString = () => `advanceClock(+${this.deltaMs}ms)`;
}

class ClaimCommand implements fc.AsyncCommand<RepoModel, MemoryJobRepository> {
  constructor(readonly leaseMs: number) {}
  check = () => true;
  async run(model: RepoModel, real: MemoryJobRepository) {
    const candidate = [...model.jobs.values()]
      .filter(
        (j) =>
          j.status === 'queued' || (j.status === 'running' && (j.leaseExpiresAt ?? 0) <= model.now),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
    const lease = await real.claim(model.now, this.leaseMs);
    if (!candidate) {
      expect(lease).toBeNull();
      return;
    }
    expect(lease).not.toBeNull();
    expect(lease!.job.id).toBe(candidate.id);
    if (candidate.status === 'running') candidate.interruptedAttempts += 1;
    candidate.status = 'running';
    candidate.stage = 'resolving';
    candidate.attempt += 1;
    candidate.leaseToken = lease!.token;
    candidate.leaseExpiresAt = model.now + this.leaseMs;
    const history = model.tokens.get(candidate.id) ?? [];
    history.push(lease!.token);
    model.tokens.set(candidate.id, history);
    expect(lease!.job.attempt).toBe(candidate.attempt);
    expect(lease!.job.interruptedAttempts ?? 0).toBe(candidate.interruptedAttempts);
  }
  toString = () => `claim(leaseMs=${this.leaseMs})`;
}

class HeartbeatCommand implements fc.AsyncCommand<RepoModel, MemoryJobRepository> {
  constructor(
    readonly jobIndex: number,
    readonly useStaleToken: boolean,
    readonly leaseMs: number,
  ) {}
  check = (model: Readonly<RepoModel>) => model.jobs.size > 0;
  async run(model: RepoModel, real: MemoryJobRepository) {
    const jobs = [...model.jobs.values()];
    const job = jobs[this.jobIndex % jobs.length]!;
    const tokens = model.tokens.get(job.id) ?? [];
    const token =
      this.useStaleToken && tokens.length > 1
        ? tokens[0]!
        : (job.leaseToken ?? tokens.at(-1) ?? randomUUID());
    if (!isLeaseLive(job, token, model.now)) {
      await expect(real.heartbeat(job.id, token, model.now, this.leaseMs)).rejects.toBeInstanceOf(
        LeaseLostError,
      );
      return;
    }
    await real.heartbeat(job.id, token, model.now, this.leaseMs);
    job.leaseExpiresAt = model.now + this.leaseMs;
  }
  toString = () => `heartbeat(job=${this.jobIndex}, stale=${this.useStaleToken})`;
}

class SaveStageCommand implements fc.AsyncCommand<RepoModel, MemoryJobRepository> {
  constructor(
    readonly jobIndex: number,
    readonly stage: RunningStage,
  ) {}
  check = (model: Readonly<RepoModel>) => model.jobs.size > 0;
  async run(model: RepoModel, real: MemoryJobRepository) {
    const jobs = [...model.jobs.values()];
    const job = jobs[this.jobIndex % jobs.length]!;
    const token = job.leaseToken ?? randomUUID();
    if (!isLeaseLive(job, token, model.now)) {
      await expect(real.saveStage(job.id, token, this.stage, model.now)).rejects.toBeInstanceOf(
        LeaseLostError,
      );
      return;
    }
    await real.saveStage(job.id, token, this.stage, model.now);
    job.stage = this.stage;
  }
  toString = () => `saveStage(job=${this.jobIndex}, stage=${this.stage})`;
}

class SavePlanCommand implements fc.AsyncCommand<RepoModel, MemoryJobRepository> {
  constructor(
    readonly jobIndex: number,
    readonly fingerprint: string,
    readonly useStaleToken: boolean,
  ) {}
  check = (model: Readonly<RepoModel>) => model.jobs.size > 0;
  async run(model: RepoModel, real: MemoryJobRepository) {
    const jobs = [...model.jobs.values()];
    const job = jobs[this.jobIndex % jobs.length]!;
    const tokens = model.tokens.get(job.id) ?? [];
    const token =
      this.useStaleToken && tokens.length > 1
        ? tokens[0]!
        : (job.leaseToken ?? tokens.at(-1) ?? randomUUID());
    if (!isLeaseLive(job, token, model.now)) {
      await expect(
        real.savePlan(job.id, token, twoChunkPlan, this.fingerprint, model.now),
      ).rejects.toBeInstanceOf(LeaseLostError);
      return;
    }
    if (job.sourceFingerprint !== null && job.sourceFingerprint !== this.fingerprint) {
      await expect(
        real.savePlan(job.id, token, twoChunkPlan, this.fingerprint, model.now),
      ).rejects.toMatchObject({ code: 'source_changed' });
      return;
    }
    await real.savePlan(job.id, token, twoChunkPlan, this.fingerprint, model.now);
    if (job.plan === null) job.interruptedAttempts = 0;
    job.plan = twoChunkPlan;
    job.sourceFingerprint = this.fingerprint;
    job.stage = 'processing';
  }
  toString = () =>
    `savePlan(job=${this.jobIndex}, fp=${this.fingerprint}, stale=${this.useStaleToken})`;
}

class SaveChunkCommand implements fc.AsyncCommand<RepoModel, MemoryJobRepository> {
  constructor(
    readonly jobIndex: number,
    readonly chunkIndex: number,
  ) {}
  check = (model: Readonly<RepoModel>) => model.jobs.size > 0;
  async run(model: RepoModel, real: MemoryJobRepository) {
    const jobs = [...model.jobs.values()];
    const job = jobs[this.jobIndex % jobs.length]!;
    const token = job.leaseToken ?? randomUUID();
    if (!isLeaseLive(job, token, model.now)) {
      await expect(
        real.saveChunk(job.id, token, this.chunkIndex, sampleChunkOutput, model.now),
      ).rejects.toBeInstanceOf(LeaseLostError);
      return;
    }
    if (!job.plan?.some((c) => c.index === this.chunkIndex)) {
      await expect(
        real.saveChunk(job.id, token, this.chunkIndex, sampleChunkOutput, model.now),
      ).rejects.toMatchObject({ code: 'invalid_chunk' });
      return;
    }
    await real.saveChunk(job.id, token, this.chunkIndex, sampleChunkOutput, model.now);
    if (!job.savedChunks.has(this.chunkIndex)) job.interruptedAttempts = 0;
    job.savedChunks.add(this.chunkIndex);
  }
  toString = () => `saveChunk(job=${this.jobIndex}, chunk=${this.chunkIndex})`;
}

class CompleteCommand implements fc.AsyncCommand<RepoModel, MemoryJobRepository> {
  constructor(readonly jobIndex: number) {}
  check = (model: Readonly<RepoModel>) => model.jobs.size > 0;
  async run(model: RepoModel, real: MemoryJobRepository) {
    const jobs = [...model.jobs.values()];
    const job = jobs[this.jobIndex % jobs.length]!;
    const token = job.leaseToken ?? randomUUID();
    if (!isLeaseLive(job, token, model.now)) {
      await expect(real.complete(job.id, token, sampleResult, model.now)).rejects.toBeInstanceOf(
        LeaseLostError,
      );
      return;
    }
    if (!job.plan || job.savedChunks.size !== job.plan.length) {
      await expect(real.complete(job.id, token, sampleResult, model.now)).rejects.toMatchObject({
        code: 'incomplete_job',
      });
      return;
    }
    await real.complete(job.id, token, sampleResult, model.now);
    job.status = 'completed';
    job.stage = 'completed';
    job.result = sampleResult;
    job.leaseToken = null;
    job.leaseExpiresAt = null;
    model.results.set(job.id, { ownerId: job.ownerId, result: sampleResult });
  }
  toString = () => `complete(job=${this.jobIndex})`;
}

class FailCommand implements fc.AsyncCommand<RepoModel, MemoryJobRepository> {
  constructor(readonly jobIndex: number) {}
  check = (model: Readonly<RepoModel>) => model.jobs.size > 0;
  async run(model: RepoModel, real: MemoryJobRepository) {
    const jobs = [...model.jobs.values()];
    const job = jobs[this.jobIndex % jobs.length]!;
    const token = job.leaseToken ?? randomUUID();
    const error = { code: 'provider_timeout', message: 'timeout', retryable: true };
    if (!isLeaseLive(job, token, model.now)) {
      await expect(real.fail(job.id, token, error, model.now)).rejects.toBeInstanceOf(
        LeaseLostError,
      );
      return;
    }
    await real.fail(job.id, token, error, model.now);
    job.status = 'failed';
    job.stage = 'failed';
    job.leaseToken = null;
    job.leaseExpiresAt = null;
  }
  toString = () => `fail(job=${this.jobIndex})`;
}

class RetryCommand implements fc.AsyncCommand<RepoModel, MemoryJobRepository> {
  constructor(
    readonly jobIndex: number,
    readonly wrongOwner: boolean,
  ) {}
  check = (model: Readonly<RepoModel>) => model.jobs.size > 0;
  async run(model: RepoModel, real: MemoryJobRepository) {
    const jobs = [...model.jobs.values()];
    const job = jobs[this.jobIndex % jobs.length]!;
    const owner = this.wrongOwner ? 'intruder' : job.ownerId;
    if (owner !== job.ownerId) {
      await expect(real.retry(owner, job.id, model.now)).rejects.toThrow(MediaError);
      return;
    }
    if (job.status !== 'failed') {
      await expect(real.retry(owner, job.id, model.now)).rejects.toMatchObject({
        code: 'conflict',
      });
      return;
    }
    const snapshot = await real.retry(owner, job.id, model.now);
    job.status = 'queued';
    job.stage = 'queued';
    job.interruptedAttempts = 0;
    job.leaseToken = null;
    job.leaseExpiresAt = null;
    job.result = null;
    expect(snapshot.status).toBe('queued');
  }
  toString = () => `retry(job=${this.jobIndex}, wrongOwner=${this.wrongOwner})`;
}

class VerifyStateCommand implements fc.AsyncCommand<RepoModel, MemoryJobRepository> {
  check = () => true;
  async run(model: RepoModel, real: MemoryJobRepository) {
    for (const job of model.jobs.values()) {
      const snap = await real.get(job.ownerId, job.id);
      expect(snap).not.toBeNull();
      expect(snap!.status).toBe(job.status);
      expect(snap!.stage).toBe(job.stage);
      expect(snap!.attempt).toBe(job.attempt);
      expect(snap!.completedChunks).toBe(job.savedChunks.size);
      expect(snap!.totalChunks).toBe(job.plan?.length ?? 0);
      expect(snap!.leaseToken).toBe(job.leaseToken);
      expect(snap!.leaseExpiresAt).toBe(job.leaseExpiresAt);
      expect(await real.get('other-owner', job.id)).toBeNull();
    }
    for (const [id, entry] of model.results) {
      const stored = await real.getResult(entry.ownerId, id);
      expect(stored?.result).toEqual(entry.result);
    }
  }
  toString = () => 'verifyState()';
}

describe('model-based testing: MemoryJobRepository state machine', () => {
  it('matches the reference state machine across arbitrary interleaved job, lease, and retry sequences', async () => {
    const commandsArb = fc.commands(
      [
        fc
          .tuple(
            fc.integer({ min: 0, max: 1 }),
            fc.option(fc.constantFrom('k1', 'k2'), { nil: undefined }),
            fc.constantFrom('en', 'fr'),
          )
          .map(([owner, key, language]) => new EnqueueCommand(owner, key, language)),
        fc.integer({ min: 1, max: 150 }).map((d) => new AdvanceClockCommand(d)),
        fc.integer({ min: 20, max: 100 }).map((l) => new ClaimCommand(l)),
        fc
          .tuple(fc.integer({ min: 0, max: 5 }), fc.boolean(), fc.integer({ min: 20, max: 100 }))
          .map(([j, s, l]) => new HeartbeatCommand(j, s, l)),
        fc
          .tuple(
            fc.integer({ min: 0, max: 5 }),
            fc.constantFrom<RunningStage>('downloading', 'inspecting', 'processing', 'translating'),
          )
          .map(([j, stage]) => new SaveStageCommand(j, stage)),
        fc
          .tuple(fc.integer({ min: 0, max: 5 }), fc.constantFrom('fp-1', 'fp-2'), fc.boolean())
          .map(([j, fp, s]) => new SavePlanCommand(j, fp, s)),
        fc
          .tuple(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 2 }))
          .map(([j, c]) => new SaveChunkCommand(j, c)),
        fc.integer({ min: 0, max: 5 }).map((j) => new CompleteCommand(j)),
        fc.integer({ min: 0, max: 5 }).map((j) => new FailCommand(j)),
        fc
          .tuple(fc.integer({ min: 0, max: 5 }), fc.boolean())
          .map(([j, w]) => new RetryCommand(j, w)),
        fc.constant(new VerifyStateCommand()),
      ],
      { maxCommands: 40 },
    );

    await fc.assert(
      fc.asyncProperty(commandsArb, async (commands) => {
        const setup = () => ({
          model: {
            now: 10_000,
            jobs: new Map<string, ModelJob>(),
            results: new Map<string, { ownerId: string; result: JobResult }>(),
            tokens: new Map<string, string[]>(),
            owners: ['alice', 'bob'],
          },
          real: new MemoryJobRepository(),
        });
        await fc.asyncModelRun(setup, commands);
      }),
      { numRuns: 75 },
    );
  });
});
