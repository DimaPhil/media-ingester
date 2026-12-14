import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sql } from 'kysely';
import type {
  JobError,
  JobResult,
  ProcessedMedia,
  ProcessedMediaSummary,
  ProcessedMediaDetails,
  ListHistory,
  HistoryPage,
} from '@media-ingest/contracts';
import {
  assertJobHeaderInvariants,
  assertJobRecordInvariants,
  jobSnapshot,
  LeaseLostError,
  MediaError,
  makeProcessedMedia,
  type Chunk,
  type ChunkOutput,
  type Finalization,
  type JobRecord,
  type JobRepository,
  type JobSnapshot,
  type Lease,
  type ListJobs,
  type ResultLookup,
  type RunningStage,
} from '@media-ingest/sdk';
import type { Database, DatabaseTransaction } from './database.js';
import type { PostgresUploadRetention } from './upload-retention.js';

export { applyMigrations, LATEST_MIGRATION_VERSION } from './migrations.js';
export { PostgresAuthStore } from './postgres-auth-store.js';

type Header = Omit<JobRecord, 'chunks'>;

async function hydrate(transaction: DatabaseTransaction, header: Header): Promise<JobRecord> {
  const job: JobRecord = { ...header, chunks: {} };
  if (header.completedChunks) {
    const rows = await transaction
      .selectFrom('media_v1.job_chunks')
      .select([
        'chunk_index',
        'output_text',
        'detected_language',
        'segments',
        'time_ranges',
        'provenance',
      ])
      .where('job_id', '=', header.id)
      .execute();
    for (const row of rows) {
      job.chunks[row.chunk_index] = {
        text: row.output_text,
        detectedLanguage: row.detected_language,
        segments: row.segments,
        timeRanges: row.time_ranges,
        ...(row.provenance === null ? {} : { provenance: row.provenance }),
      };
    }
  }
  assertJobRecordInvariants(job);
  return job;
}

async function putChunk(
  transaction: DatabaseTransaction,
  id: string,
  index: number,
  output: ChunkOutput,
) {
  const values = {
    output_text: output.text,
    detected_language: output.detectedLanguage,
    segments: JSON.stringify(output.segments),
    time_ranges: JSON.stringify(output.timeRanges),
    provenance: output.provenance ? JSON.stringify(output.provenance) : null,
  };
  const inserted = await transaction
    .insertInto('media_v1.job_chunks')
    .values({ job_id: id, chunk_index: index, ...values })
    .onConflict((conflict) => conflict.columns(['job_id', 'chunk_index']).doNothing())
    .executeTakeFirstOrThrow();
  if (inserted.numInsertedOrUpdatedRows) return true;
  await transaction
    .updateTable('media_v1.job_chunks')
    .set(values)
    .where('job_id', '=', id)
    .where('chunk_index', '=', index)
    .execute();
  return false;
}

/**
 * Reads return the job without worker-only fields. Heartbeats renew only the lease column, so
 * the column is the current lease expiry.
 */
const snapshotColumn = sql<JobSnapshot>`(data - 'plan' - 'plannedMedia' - 'finalization')
    || jsonb_build_object('leaseExpiresAt', lease_expires_at)`.as('data');

// clock_timestamp() advances while waiting for locks. PostgreSQL now() is fixed at BEGIN.
function clockExpression(clock?: () => number) {
  return clock
    ? sql<string>`${clock()}::bigint`
    : sql<string>`floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint`;
}

async function readClock(transaction: DatabaseTransaction, clock?: () => number): Promise<number> {
  const row = await transaction
    .selectNoFrom(clockExpression(clock).as('ms'))
    .executeTakeFirstOrThrow();
  return Number(row.ms);
}

async function writeJob(
  transaction: DatabaseTransaction,
  job: Header,
  fence?: { token: string; clock?: () => number },
): Promise<void> {
  assertJobHeaderInvariants(job);
  let query = transaction
    .updateTable('media_v1.jobs')
    .set({
      status: job.status,
      lease_token: job.leaseToken,
      lease_expires_at: job.leaseExpiresAt,
      expires_at:
        job.status === 'completed' || job.status === 'failed'
          ? sql<Date>`coalesce(expires_at, clock_timestamp() + interval '30 days')`
          : null,
      data: JSON.stringify(job),
    })
    .where('id', '=', job.id);
  if (fence)
    query = query
      .where('lease_token', '=', fence.token)
      .where('lease_expires_at', '>', clockExpression(fence.clock));
  const result = await query.executeTakeFirstOrThrow();
  if (fence && !result.numUpdatedRows) throw new LeaseLostError();
}

/** Row locks serialize checkpoints, while lease tokens fence out superseded workers. */
export class PostgresJobRepository implements JobRepository {
  constructor(
    private readonly db: Database,
    private readonly clock?: () => number,
    private readonly uploads?: Pick<PostgresUploadRetention, 'submitted' | 'completed'>,
  ) {}

  async enqueue(job: JobRecord): Promise<JobRecord> {
    assertJobRecordInvariants(job);
    const { chunks, ...header } = job;
    const document = JSON.stringify(header);
    return this.db.transaction().execute(async (transaction) => {
      const inserted = await transaction
        .insertInto('media_v1.jobs')
        .values({
          id: job.id,
          owner_id: job.ownerId,
          idempotency_key: job.idempotencyKey ?? null,
          status: job.status,
          lease_token: job.leaseToken,
          lease_expires_at: job.leaseExpiresAt,
          created_at: job.createdAt,
          data: document,
        })
        .onConflict((conflict) => conflict.columns(['owner_id', 'idempotency_key']).doNothing())
        .returning('data')
        .executeTakeFirst();
      const accepted =
        inserted?.data ??
        (
          await transaction
            .selectFrom('media_v1.jobs')
            .select('data')
            .where('owner_id', '=', job.ownerId)
            .where('idempotency_key', '=', job.idempotencyKey ?? null)
            .forShare()
            .executeTakeFirst()
        )?.data;
      if (
        !accepted ||
        (!inserted && !isDeepStrictEqual(accepted.request, JSON.parse(document).request))
      ) {
        throw new MediaError(
          'idempotency_conflict',
          'Idempotency key was already used with a different request',
        );
      }
      await this.uploads?.submitted(transaction, accepted, !!inserted);
      if (inserted) {
        for (const [index, output] of Object.entries(chunks))
          await putChunk(transaction, job.id, Number(index), output);
        return { ...accepted, chunks };
      }
      return hydrate(transaction, accepted);
    });
  }

  /**
   * True while `attempt` of the job is running under an unexpired lease, judged by the same
   * clock as claims and renewals. A name that is not a job ID holds no lease.
   */
  async holdsLease(ownerId: string, id: string, attempt: number): Promise<boolean> {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return false;
    const row = await this.db
      .selectFrom('media_v1.jobs')
      .select('id')
      .where('owner_id', '=', ownerId)
      .where('id', '=', id)
      .where('status', '=', 'running')
      .where(sql<number>`(data->>'attempt')::int`, '=', attempt)
      .where('lease_expires_at', '>', clockExpression(this.clock))
      .executeTakeFirst();
    return row !== undefined;
  }

  async get(ownerId: string, id: string): Promise<JobSnapshot | null> {
    const row = await this.db
      .selectFrom('media_v1.jobs')
      .select(snapshotColumn)
      .where('owner_id', '=', ownerId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row?.data ?? null;
  }

  async list(ownerId: string, input: ListJobs): Promise<JobSnapshot[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit)));
    let query = this.db
      .selectFrom('media_v1.jobs')
      .select(snapshotColumn)
      .where('owner_id', '=', ownerId);
    if (input.status) query = query.where('status', '=', input.status);
    const rows = await query
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .execute();
    return rows.map((row) => row.data);
  }

  async claim(_now: number, leaseMs: number): Promise<Lease | null> {
    return this.db.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom('media_v1.jobs')
        .select(['data', 'status'])
        .where((eb) =>
          eb.or([
            eb('status', '=', 'queued'),
            eb.and([
              eb('status', '=', 'running'),
              eb('lease_expires_at', '<=', clockExpression(this.clock)),
            ]),
          ]),
        )
        .orderBy('created_at')
        .orderBy('id')
        .forUpdate()
        .skipLocked()
        .limit(1)
        .executeTakeFirst();
      if (!row) return null;
      const job = row.data;
      const now = await readClock(transaction, this.clock);
      const token = randomUUID();
      // Reclaiming a running job means its previous attempt ended without a terminal write.
      if (row.status === 'running') job.interruptedAttempts = (job.interruptedAttempts ?? 0) + 1;
      Object.assign(job, {
        status: 'running',
        stage: 'resolving',
        leaseToken: token,
        leaseExpiresAt: now + leaseMs,
        updatedAt: new Date(now).toISOString(),
        attempt: job.attempt + 1,
        error: null,
      });
      await writeJob(transaction, job);
      return { job: await hydrate(transaction, job), token };
    });
  }

  async getResult(ownerId: string, id: string): Promise<ProcessedMedia | null> {
    const row = await this.db
      .selectFrom('media_v1.processed_media')
      .select('data')
      .where('owner_id', '=', ownerId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row?.data ?? null;
  }

  async history(ownerId: string, input: ListHistory): Promise<HistoryPage> {
    let query = this.db
      .selectFrom('media_v1.processed_media')
      .select(
        sql<ProcessedMediaSummary>`(data - 'result') || jsonb_build_object('preview',left(data #>> '{result,text}',240))`.as(
          'data',
        ),
      )
      .where('owner_id', '=', ownerId);
    if (input.before) {
      const cursor = this.db
        .selectFrom('media_v1.processed_media')
        .select(['completed_at', 'id'])
        .where('owner_id', '=', ownerId)
        .where('id', '=', input.before)
        .$asTuple('completed_at', 'id');
      query = query.where((eb) => eb(eb.refTuple('completed_at', 'id'), '<', cursor));
    }
    if (input.mediaId) query = query.where('media_id', '=', input.mediaId);
    const rows = await query
      .orderBy('completed_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit + 1)
      .execute();
    return {
      // PostgreSQL counts characters; enforce the wire schema's UTF-16 length as well.
      items: rows.slice(0, input.limit).map(({ data }) => ({
        ...data,
        preview: data.preview.slice(0, 240),
      })),
      nextBefore: rows.length > input.limit ? rows[input.limit - 1]!.data.id : null,
    };
  }

  async findResults(
    ownerId: string,
    lookup: ResultLookup,
    limit: number,
  ): Promise<ProcessedMedia[]> {
    const query = this.db
      .selectFrom('media_v1.processed_media')
      .select('data')
      .where('owner_id', '=', ownerId);
    const matches =
      'mediaId' in lookup
        ? query.where('media_id', '=', lookup.mediaId)
        : query.where(sql<string>`data->>'fingerprint'`, '=', lookup.fingerprint);
    const rows = await matches
      .orderBy('completed_at', 'desc')
      .orderBy('id', 'desc')
      .limit(Math.max(1, Math.min(1000, Math.floor(limit))))
      .execute();
    return rows.map((row) => row.data);
  }

  async completeFromCache(
    id: string,
    token: string,
    cached: ProcessedMedia,
    _now: number,
  ): Promise<void> {
    await this.fenced(id, token, async (job, _now, transaction) => {
      const row = await transaction
        .selectFrom('media_v1.processed_media')
        .select((eb) => eb.ref('data', '->').key('result').as('result'))
        .where('owner_id', '=', job.ownerId)
        .where('id', '=', cached.id)
        .executeTakeFirst();
      if (!row) throw new MediaError('not_found', 'Cached result not found');
      Object.assign(job, {
        status: 'completed',
        stage: 'completed',
        result: row.result,
        cachedFrom: cached.id,
        error: null,
        leaseToken: null,
        leaseExpiresAt: null,
      });
      await this.uploads?.completed(transaction, job);
    });
  }

  private async fenced(
    id: string,
    token: string,
    update: (job: Header, now: number, transaction: DatabaseTransaction) => void | Promise<void>,
  ): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom('media_v1.jobs')
        .select(['data', 'lease_expires_at'])
        .where('id', '=', id)
        .where('status', '=', 'running')
        .where('lease_token', '=', token)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw new LeaseLostError();
      const job = row.data;
      // Heartbeats renew only the column; carry its value into the rewritten document.
      job.leaseExpiresAt = row.lease_expires_at === null ? null : Number(row.lease_expires_at);
      const now = await readClock(transaction, this.clock);
      if (job.leaseExpiresAt === null || job.leaseExpiresAt <= now) throw new LeaseLostError();
      await update(job, now, transaction);
      job.updatedAt = new Date(now).toISOString();
      await writeJob(transaction, job, { token, clock: this.clock });
    });
  }

  async heartbeat(id: string, token: string, _now: number, leaseMs: number): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom('media_v1.jobs')
        .select('lease_expires_at')
        .where('id', '=', id)
        .where('status', '=', 'running')
        .where('lease_token', '=', token)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw new LeaseLostError();
      // Read the clock after the row lock: a renewal delayed past expiry must fail.
      const now = await readClock(transaction, this.clock);
      if (Number(row.lease_expires_at) <= now) throw new LeaseLostError();
      await transaction
        .updateTable('media_v1.jobs')
        .set({ lease_expires_at: now + leaseMs })
        .where('id', '=', id)
        .execute();
    });
  }

  async saveStage(id: string, token: string, stage: RunningStage, _now: number): Promise<void> {
    await this.fenced(id, token, (job) => {
      job.stage = stage;
    });
  }

  async savePlan(
    id: string,
    token: string,
    plan: Chunk[],
    sourceFingerprint: string,
    _now: number,
    media?: ProcessedMediaDetails,
  ): Promise<void> {
    await this.fenced(id, token, (job) => {
      if (job.sourceFingerprint !== null && job.sourceFingerprint !== sourceFingerprint) {
        throw new MediaError('source_changed', 'Source changed since the previous attempt');
      }
      if (job.plan !== null && !isDeepStrictEqual(job.plan, plan)) {
        throw new MediaError('plan_changed', 'Chunk plan changed since the previous attempt');
      }
      if (job.plan === null) job.interruptedAttempts = 0;
      job.plan = plan;
      if (media) job.plannedMedia = media;
      job.sourceFingerprint = sourceFingerprint;
      job.totalChunks = plan.length;
      job.stage = 'processing';
    });
  }

  async saveChunk(
    id: string,
    token: string,
    index: number,
    output: ChunkOutput,
    _now: number,
  ): Promise<void> {
    await this.fenced(id, token, async (job, _time, transaction) => {
      if (!job.plan?.some((chunk) => chunk.index === index))
        throw new MediaError('invalid_chunk', 'Chunk is absent from the saved plan');
      if (await putChunk(transaction, id, index, output)) {
        job.interruptedAttempts = 0;
        job.completedChunks++;
      }
    });
  }

  async saveFinalization(
    id: string,
    token: string,
    finalization: Finalization,
    _now: number,
  ): Promise<void> {
    await this.fenced(id, token, (job) => {
      job.finalization = finalization;
      job.interruptedAttempts = 0;
    });
  }

  async complete(
    id: string,
    token: string,
    result: JobResult,
    _now: number,
    media?: ProcessedMediaDetails,
  ): Promise<void> {
    await this.fenced(id, token, async (job, now, transaction) => {
      if (!job.plan || job.plan.length !== job.completedChunks)
        throw new MediaError('incomplete_job', 'Cannot complete a job with missing chunks');
      const record = makeProcessedMedia(job, result, now, media);
      await transaction
        .insertInto('media_v1.processed_media')
        .values({
          id: job.id,
          owner_id: job.ownerId,
          media_id: record.mediaId,
          completed_at: record.completedAt,
          data: JSON.stringify(record),
        })
        .execute();
      Object.assign(job, {
        status: 'completed',
        stage: 'completed',
        result,
        error: null,
        leaseToken: null,
        leaseExpiresAt: null,
      });
      // The final fenced write also rolls back this intent if the lease expired while waiting.
      await this.uploads?.completed(transaction, job);
    });
  }

  async fail(id: string, token: string, error: JobError, _now: number): Promise<void> {
    await this.fenced(id, token, (job) => {
      Object.assign(job, {
        status: 'failed',
        stage: 'failed',
        error,
        leaseToken: null,
        leaseExpiresAt: null,
      });
    });
  }

  async retry(ownerId: string, id: string, now: number): Promise<JobSnapshot> {
    return this.db.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom('media_v1.jobs')
        .select('data')
        .where('owner_id', '=', ownerId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      const job = row?.data;
      if (!job) throw new MediaError('not_found', 'Job not found');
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
      await writeJob(transaction, job);
      return jobSnapshot(job);
    });
  }
}
