import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  JobResult,
  JobError,
  ProcessedMedia,
  ProcessedMediaDetails,
  ListHistory,
  HistoryPage,
} from '@media-ingest/contracts';
import { LeaseLostError, MediaError } from './errors.js';
import { assertJobRecordInvariants } from './invariants.js';
import type {
  Chunk,
  ChunkOutput,
  Finalization,
  JobRecord,
  JobRepository,
  JobSnapshot,
  Lease,
  ListJobs,
  ResultLookup,
} from './ports.js';
import { makeProcessedMedia, summarizeProcessedMedia } from './history.js';
import { jobSnapshot, type RunningStage } from './job-view.js';

/** Reference implementation: mutations run synchronously before their promises resolve. */
export class MemoryJobRepository implements JobRepository {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly results = new Map<string, { ownerId: string; record: ProcessedMedia }>();

  async enqueue(job: JobRecord): Promise<JobRecord> {
    if (job.idempotencyKey !== undefined) {
      const prior = [...this.jobs.values()].find(
        (value) => value.ownerId === job.ownerId && value.idempotencyKey === job.idempotencyKey,
      );
      if (prior) {
        if (
          !isDeepStrictEqual(
            JSON.parse(JSON.stringify(prior.request)),
            JSON.parse(JSON.stringify(job.request)),
          )
        )
          throw new MediaError(
            'idempotency_conflict',
            'Idempotency key was already used for a different request',
          );
        return structuredClone(prior);
      }
    }
    if (this.jobs.has(job.id)) throw new MediaError('conflict', 'Job ID already exists');
    const copy = structuredClone(job);
    assertJobRecordInvariants(copy);
    this.jobs.set(job.id, copy);
    return structuredClone(copy);
  }

  async get(ownerId: string, id: string): Promise<JobSnapshot | null> {
    const job = this.jobs.get(id);
    return job?.ownerId === ownerId ? structuredClone(jobSnapshot(job)) : null;
  }

  async list(ownerId: string, input: ListJobs): Promise<JobSnapshot[]> {
    return structuredClone(
      [...this.jobs.values()]
        .filter((job) => job.ownerId === ownerId && (!input.status || job.status === input.status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .slice(0, input.limit)
        .map(jobSnapshot),
    );
  }

  async claim(now: number, leaseMs: number): Promise<Lease | null> {
    const job = [...this.jobs.values()]
      .filter(
        (value) =>
          value.status === 'queued' ||
          (value.status === 'running' && (value.leaseExpiresAt ?? 0) <= now),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
    if (!job) return null;
    const token = randomUUID();
    // Reclaiming a running job means its previous attempt ended without a terminal write.
    if (job.status === 'running') job.interruptedAttempts = (job.interruptedAttempts ?? 0) + 1;
    Object.assign(job, {
      status: 'running',
      stage: 'resolving',
      leaseToken: token,
      leaseExpiresAt: now + leaseMs,
      attempt: job.attempt + 1,
      updatedAt: new Date(now).toISOString(),
      error: null,
    });
    assertJobRecordInvariants(job);
    return { job: structuredClone(job), token };
  }

  async getResult(ownerId: string, id: string): Promise<ProcessedMedia | null> {
    const result = this.results.get(id);
    return result?.ownerId === ownerId ? structuredClone(result.record) : null;
  }

  async history(ownerId: string, input: ListHistory): Promise<HistoryPage> {
    const records = [...this.results.values()]
      .filter((entry) => entry.ownerId === ownerId)
      .map((entry) => entry.record)
      .sort((a, b) => b.completedAt.localeCompare(a.completedAt) || b.id.localeCompare(a.id));
    const start = input.before ? records.findIndex((entry) => entry.id === input.before) + 1 : 0;
    if (input.before && start === 0) return { items: [], nextBefore: null };
    const page = records
      .slice(start)
      .filter((entry) => !input.mediaId || entry.mediaId === input.mediaId)
      .slice(0, input.limit + 1);
    return structuredClone({
      items: page.slice(0, input.limit).map(summarizeProcessedMedia),
      nextBefore: page.length > input.limit ? page[input.limit - 1]!.id : null,
    });
  }

  async findResults(
    ownerId: string,
    lookup: ResultLookup,
    limit: number,
  ): Promise<ProcessedMedia[]> {
    return structuredClone(
      [...this.results.values()]
        .filter(
          ({ ownerId: owner, record }) =>
            owner === ownerId &&
            ('mediaId' in lookup
              ? record.mediaId === lookup.mediaId
              : record.fingerprint === lookup.fingerprint),
        )
        .map((entry) => entry.record)
        .sort((a, b) => b.completedAt.localeCompare(a.completedAt) || b.id.localeCompare(a.id))
        .slice(0, limit),
    );
  }

  async completeFromCache(
    id: string,
    token: string,
    cached: ProcessedMedia,
    now: number,
  ): Promise<void> {
    const job = this.fenced(id, token, now);
    if (this.results.get(cached.id)?.ownerId !== job.ownerId)
      throw new MediaError('not_found', 'Cached result not found');
    Object.assign(job, {
      status: 'completed',
      stage: 'completed',
      result: structuredClone(cached.result),
      cachedFrom: cached.id,
      error: null,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    assertJobRecordInvariants(job);
  }

  private leased(id: string, token: string, now: number): JobRecord {
    const job = this.jobs.get(id);
    if (
      !job ||
      job.status !== 'running' ||
      job.leaseToken !== token ||
      (job.leaseExpiresAt ?? 0) <= now
    )
      throw new LeaseLostError();
    return job;
  }

  private fenced(id: string, token: string, now: number): JobRecord {
    const job = this.leased(id, token, now);
    job.updatedAt = new Date(now).toISOString();
    return job;
  }

  async heartbeat(id: string, token: string, now: number, leaseMs: number): Promise<void> {
    this.leased(id, token, now).leaseExpiresAt = now + leaseMs;
  }

  async saveStage(id: string, token: string, stage: RunningStage, now: number): Promise<void> {
    this.fenced(id, token, now).stage = stage;
  }

  async savePlan(
    id: string,
    token: string,
    plan: Chunk[],
    sourceFingerprint: string,
    now: number,
    media?: ProcessedMediaDetails,
  ): Promise<void> {
    const job = this.fenced(id, token, now);
    if (job.sourceFingerprint !== null && job.sourceFingerprint !== sourceFingerprint)
      throw new MediaError(
        'source_changed',
        'Source bytes changed since the saved chunks; submit a new job',
      );
    if (job.plan !== null && !isDeepStrictEqual(job.plan, plan))
      throw new MediaError('plan_changed', 'Chunk plan changed since it was saved');
    if (job.plan === null) job.interruptedAttempts = 0;
    job.plan = structuredClone(plan);
    if (media) job.plannedMedia = structuredClone(media);
    job.sourceFingerprint = sourceFingerprint;
    job.totalChunks = plan.length;
    job.stage = 'processing';
    assertJobRecordInvariants(job);
  }

  async saveChunk(
    id: string,
    token: string,
    index: number,
    output: ChunkOutput,
    now: number,
  ): Promise<void> {
    const job = this.fenced(id, token, now);
    if (!job.plan?.some((chunk) => chunk.index === index))
      throw new MediaError('invalid_chunk', 'Chunk does not belong to the saved plan');
    if (!job.chunks[String(index)]) job.interruptedAttempts = 0;
    job.chunks[String(index)] = structuredClone(output);
    job.completedChunks = Object.keys(job.chunks).length;
    assertJobRecordInvariants(job);
  }

  async saveFinalization(
    id: string,
    token: string,
    finalization: Finalization,
    now: number,
  ): Promise<void> {
    const job = this.fenced(id, token, now);
    job.finalization = structuredClone(finalization);
    job.interruptedAttempts = 0;
    assertJobRecordInvariants(job);
  }

  async complete(
    id: string,
    token: string,
    result: JobResult,
    now: number,
    media?: ProcessedMediaDetails,
  ): Promise<void> {
    const job = this.fenced(id, token, now);
    if (!job.plan || job.completedChunks !== job.totalChunks)
      throw new MediaError('incomplete_job', 'Cannot complete a job with missing chunks');
    const record = makeProcessedMedia(job, result, now, media);
    Object.assign(job, {
      status: 'completed',
      stage: 'completed',
      result: structuredClone(result),
      error: null,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    assertJobRecordInvariants(job);
    this.results.set(id, { ownerId: job.ownerId, record });
  }

  async fail(id: string, token: string, error: JobError, now: number): Promise<void> {
    const job = this.fenced(id, token, now);
    Object.assign(job, {
      status: 'failed',
      stage: 'failed',
      error: structuredClone(error),
      leaseToken: null,
      leaseExpiresAt: null,
    });
    assertJobRecordInvariants(job);
  }

  async retry(ownerId: string, id: string, now: number): Promise<JobSnapshot> {
    const job = this.jobs.get(id);
    if (!job || job.ownerId !== ownerId) throw new MediaError('not_found', 'Job not found');
    if (job.status !== 'failed')
      throw new MediaError('conflict', 'Only failed jobs can be retried');
    Object.assign(job, {
      status: 'queued',
      stage: 'queued',
      error: null,
      result: null,
      interruptedAttempts: 0,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date(now).toISOString(),
    });
    assertJobRecordInvariants(job);
    return structuredClone(jobSnapshot(job));
  }
}
