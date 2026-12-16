import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  JobResult,
  JobError,
  ProcessedMedia,
  ProcessedMediaDetails,
  ListHistory,
  HistoryPage,
  JobEvent,
} from '@media-ingest/contracts';
import { LeaseLostError, MediaError } from './errors.js';
import { digest } from './cache.js';
import {
  assertJobHeaderInvariants,
  assertJobRecordInvariants,
  assertSamePreparation,
  evidenceSchema,
  selectEvidence,
} from './invariants.js';
import { chunkOutputSchema, type Preparation } from './documents.js';
import type {
  CanceledJob,
  Chunk,
  ChunkOutput,
  Finalization,
  JobRecord,
  JobRepository,
  JobSnapshot,
  Lease,
  ListJobs,
  Evidence,
  EvidenceKind,
  MediaIdentity,
} from './ports.js';
import { makeProcessedMedia, summarizeProcessedMedia } from './history.js';
import { jobSnapshot, type RunningStage } from './job-view.js';
import {
  appendEvent,
  failureDetail,
  jobEvent,
  progressDetail,
  progressMilestone,
} from './job-events.js';

/** Reference implementation: mutations run synchronously before their promises resolve. */
export class MemoryJobRepository implements JobRepository {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly results = new Map<
    string,
    { ownerId: string; media: MediaIdentity; resultKey?: string; record: ProcessedMedia }
  >();
  private readonly current = new Map<string, Evidence>();
  private readonly published = new Map<string, string | null>();
  private readonly timelines = new Map<string, JobEvent[]>();

  private record(id: string, event: JobEvent): void {
    this.timelines.set(id, appendEvent(this.timelines.get(id) ?? [], event));
  }

  private commit(job: JobRecord): void {
    assertJobHeaderInvariants(job);
    this.jobs.set(job.id, job);
  }

  private submission(ownerId: string, key: string) {
    return [...this.jobs.values()].find(
      (job) => job.ownerId === ownerId && job.idempotencyKey === key,
    );
  }

  async findSubmission(ownerId: string, key: string): Promise<JobSnapshot | null> {
    const prior = this.submission(ownerId, key);
    return prior ? structuredClone(jobSnapshot(prior)) : null;
  }

  async enqueue(job: JobRecord): Promise<JobRecord> {
    if (job.idempotencyKey !== undefined) {
      const prior = this.submission(job.ownerId, job.idempotencyKey);
      if (prior) {
        if (
          prior.submittedHash !== undefined || job.submittedHash !== undefined
            ? prior.submittedHash !== job.submittedHash
            : !isDeepStrictEqual(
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
    this.jobs.set(copy.id, copy);
    this.record(copy.id, jobEvent(copy.createdAt, copy.attempt, 'created', copy.stage));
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
    const next = [...this.jobs.values()]
      .filter(
        (value) =>
          value.status === 'queued' ||
          (value.status === 'running' && (value.leaseExpiresAt ?? 0) <= now),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
    if (!next) return null;
    const job = { ...next };
    const reclaimed = job.status === 'running';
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
    this.jobs.set(job.id, job);
    this.record(job.id, jobEvent(now, job.attempt, reclaimed ? 'reclaimed' : 'started', job.stage));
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

  async findResult(
    ownerId: string,
    media: MediaIdentity,
    resultKey: string,
  ): Promise<ProcessedMedia | null> {
    const latest = [...this.results.values()]
      .filter(
        (entry) =>
          entry.ownerId === ownerId &&
          entry.resultKey === resultKey &&
          isDeepStrictEqual(entry.media, media),
      )
      .map((entry) => entry.record)
      .sort(
        (left, right) =>
          right.completedAt.localeCompare(left.completedAt) || right.id.localeCompare(left.id),
      )[0];
    return structuredClone(latest ?? null);
  }

  async savePreparation(
    id: string,
    token: string,
    preparation: Preparation,
    now: number,
  ): Promise<void> {
    const job = this.fenced(id, token, now);
    const prior = job.preparation;
    assertSamePreparation(prior, preparation);
    if (
      (job.plan || job.sourceFingerprint !== null) &&
      job.sourceFingerprint !== preparation.fingerprint
    )
      throw new MediaError('source_changed', 'Source changed since the saved plan');
    if (
      !prior ||
      (!prior.speechPlan && preparation.speechPlan) ||
      (!prior.resultKey && preparation.resultKey)
    )
      job.interruptedAttempts = 0;
    job.preparation = structuredClone(preparation);
    job.sourceFingerprint = preparation.fingerprint;
    job.plannedMedia = job.preparation.details;
    this.commit(job);
  }

  private evidenceKey(ownerId: string, media: MediaIdentity, kind: EvidenceKind, inputKey: string) {
    return JSON.stringify([ownerId, media.namespace, media.sourceKey, kind, inputKey]);
  }

  async findEvidence(
    ownerId: string,
    media: MediaIdentity,
    kind: EvidenceKind,
    inputKey: string,
    now: number,
  ): Promise<Evidence | null> {
    const current = this.current.get(this.evidenceKey(ownerId, media, kind, inputKey));
    return current && current.expiresAt > now ? evidenceSchema.parse(current) : null;
  }

  async publishEvidence(
    id: string,
    token: string,
    slot: string,
    evidence: Evidence,
    now: number,
    replaceId?: string,
  ): Promise<Evidence> {
    const job = this.fenced(id, token, now);
    if (!job.preparation) throw new MediaError('invalid_state', 'Evidence requires preparation');
    if (!slot) throw new MediaError('invalid_state', 'Evidence requires a slot');
    const key = this.evidenceKey(
      job.ownerId,
      job.preparation.media,
      evidence.kind,
      evidence.inputKey,
    );
    const current = this.current.get(key);
    const observed = this.published.get(evidence.id);
    const retired =
      current?.id !== evidence.id && observed && observed === digest([key, evidence])
        ? structuredClone(evidence)
        : undefined;
    const pinned = job.pins && Object.hasOwn(job.pins, slot) ? job.pins[slot] : undefined;
    const selected = selectEvidence(
      evidence,
      current,
      pinned,
      job.request.force ?? false,
      now,
      replaceId,
      retired,
    );
    const fresh = selected !== pinned && selected !== current && selected !== retired;
    if (fresh && this.published.has(selected.id))
      throw new MediaError('conflict', 'Evidence ID already exists');
    const pin = fresh ? structuredClone(selected) : selected;
    if (pin.id !== pinned?.id) job.interruptedAttempts = 0;
    job.pins = { ...job.pins, [slot]: pin };
    this.commit(job);
    if (fresh) {
      this.published.set(pin.id, pin.reusable ? digest([key, pin]) : null);
      if (pin.reusable) this.current.set(key, pin);
    }
    return structuredClone(pin);
  }

  async completeFromCache(
    id: string,
    token: string,
    cached: ProcessedMedia,
    now: number,
  ): Promise<void> {
    const job = this.fenced(id, token, now);
    const original = this.results.get(cached.id);
    if (
      original?.ownerId !== job.ownerId ||
      (job.preparation &&
        (!job.preparation.resultKey ||
          original.resultKey !== job.preparation.resultKey ||
          !isDeepStrictEqual(original.media, job.preparation.media)))
    )
      throw new MediaError('not_found', 'Cached result not found');
    this.finish(
      job,
      cached.result,
      now,
      job.preparation?.details ?? cached.media ?? undefined,
      cached.id,
      original.media,
    );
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
    return { ...this.leased(id, token, now), updatedAt: new Date(now).toISOString() };
  }

  async heartbeat(id: string, token: string, now: number, leaseMs: number): Promise<void> {
    this.leased(id, token, now).leaseExpiresAt = now + leaseMs;
  }

  async saveStage(id: string, token: string, stage: RunningStage, now: number): Promise<void> {
    const job = this.fenced(id, token, now);
    const prior = job.stage;
    this.commit({ ...job, stage });
    if (prior !== stage) this.record(id, jobEvent(now, job.attempt, 'stage', stage));
  }

  async savePlan(
    id: string,
    token: string,
    plan: Chunk[],
    sourceFingerprint: string | null,
    now: number,
    media?: ProcessedMediaDetails,
  ): Promise<void> {
    const job = this.fenced(id, token, now);
    if (
      (job.preparation || job.plan || job.sourceFingerprint !== null) &&
      job.sourceFingerprint !== sourceFingerprint
    )
      throw new MediaError(
        'source_changed',
        'Source bytes changed since the saved chunks; submit a new job',
      );
    if (job.preparation && media && !isDeepStrictEqual(media, job.preparation.details))
      throw new MediaError('source_changed', 'Planned media differs from the saved preparation');
    if (job.plan !== null && !isDeepStrictEqual(job.plan, plan))
      throw new MediaError('plan_changed', 'Chunk plan changed since it was saved');
    if (job.plan === null) job.interruptedAttempts = 0;
    job.plan = structuredClone(plan);
    if (media) job.plannedMedia = structuredClone(media);
    job.sourceFingerprint = sourceFingerprint;
    job.totalChunks = plan.length;
    const prior = job.stage;
    job.stage = 'processing';
    this.commit(job);
    if (prior !== 'processing')
      this.record(
        id,
        jobEvent(
          now,
          job.attempt,
          'stage',
          'processing',
          plan.length ? `${plan.length} chunks` : undefined,
        ),
      );
  }

  async saveChunk(
    id: string,
    token: string,
    index: number,
    output: ChunkOutput,
    now: number,
    stage: 'speech' | 'answer' = 'answer',
  ): Promise<void> {
    const job = this.fenced(id, token, now);
    const plan = stage === 'speech' ? job.preparation?.speechPlan : job.plan;
    if (plan?.[index]?.index !== index)
      throw new MediaError('invalid_chunk', 'Chunk does not belong to the saved plan');
    const field = stage === 'speech' ? 'speechChunks' : 'chunks';
    const fresh = !job[field]?.[index];
    if (fresh) job.interruptedAttempts = 0;
    job[field] = { ...job[field], [index]: chunkOutputSchema.parse(output) };
    job.completedChunks = Object.keys(job.chunks).length;
    this.commit(job);
    const done = Object.keys(job[field] ?? {}).length;
    if (fresh && progressMilestone(done, plan.length))
      this.record(
        id,
        jobEvent(
          now,
          job.attempt,
          'progress',
          job.stage,
          progressDetail(done, plan.length, stage === 'speech'),
        ),
      );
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
    this.commit(job);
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
    this.finish(job, result, now, media ?? job.preparation?.details);
  }

  private finish(
    job: JobRecord,
    result: JobResult,
    now: number,
    details?: ProcessedMediaDetails,
    cachedFrom?: string,
    originalMedia?: MediaIdentity,
  ): void {
    const media = job.preparation?.media ??
      originalMedia ?? { namespace: 'job', sourceKey: job.id };
    const record = structuredClone(makeProcessedMedia(job, result, now, details, cachedFrom));
    if (cachedFrom) job.cachedFrom = cachedFrom;
    delete job.pins;
    Object.assign(job, {
      status: 'completed',
      stage: 'completed',
      result: record.result,
      error: null,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    this.commit(job);
    this.record(
      job.id,
      cachedFrom
        ? jobEvent(now, job.attempt, 'cached', 'completed', `reused result ${cachedFrom}`)
        : jobEvent(now, job.attempt, 'completed', 'completed'),
    );
    this.results.set(job.id, {
      ownerId: job.ownerId,
      media,
      resultKey: job.preparation?.resultKey,
      record,
    });
  }

  async fail(id: string, token: string, error: JobError, now: number): Promise<void> {
    const job = this.fenced(id, token, now);
    const prior = job.stage;
    Object.assign(job, {
      status: 'failed',
      stage: 'failed',
      error: structuredClone(error),
      leaseToken: null,
      leaseExpiresAt: null,
    });
    this.commit(job);
    this.record(id, jobEvent(now, job.attempt, 'failed', prior, failureDetail(error)));
  }

  async retry(ownerId: string, id: string, now: number): Promise<JobSnapshot> {
    const job = this.jobs.get(id);
    if (!job || job.ownerId !== ownerId) throw new MediaError('not_found', 'Job not found');
    if (job.status !== 'failed')
      throw new MediaError('conflict', 'Only failed jobs can be retried');
    const queued: JobRecord = {
      ...job,
      status: 'queued',
      stage: 'queued',
      error: null,
      result: null,
      interruptedAttempts: 0,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date(now).toISOString(),
    };
    this.commit(queued);
    this.record(id, jobEvent(now, queued.attempt, 'retried', 'queued'));
    return structuredClone(jobSnapshot(queued));
  }

  async cancel(ownerId: string, id: string, error: JobError, now: number): Promise<CanceledJob> {
    const job = this.jobs.get(id);
    if (!job || job.ownerId !== ownerId) throw new MediaError('not_found', 'Job not found');
    if (job.status !== 'queued' && job.status !== 'running')
      return { job: structuredClone(jobSnapshot(job)), ended: null };
    const canceled: JobRecord = {
      ...job,
      status: 'failed',
      stage: 'failed',
      error: structuredClone(error),
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date(now).toISOString(),
    };
    this.commit(canceled);
    this.record(id, jobEvent(now, job.attempt, 'canceled', job.stage));
    return {
      job: structuredClone(jobSnapshot(canceled)),
      ended: { attempt: job.attempt, leaseToken: job.leaseToken },
    };
  }

  async events(ownerId: string, id: string): Promise<JobEvent[] | null> {
    const job = this.jobs.get(id);
    return job?.ownerId === ownerId ? structuredClone(this.timelines.get(id) ?? []) : null;
  }
}
