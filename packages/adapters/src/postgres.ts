import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Sql, TransactionSql } from 'postgres';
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
import type { PostgresUploadRetention } from './upload-retention.js';

export { applyMigrations, LATEST_MIGRATION_VERSION } from './migrations.js';
export { PostgresAuthStore } from './postgres-auth-store.js';

type Db = Sql | TransactionSql;
type Header = Omit<JobRecord, 'chunks'>;
type JobRow = { data: Header };
function data(rows: JobRow[]): Header | null {
  return rows[0]?.data ?? null;
}

async function hydrate(sql: Db, header: Header): Promise<JobRecord> {
  const job: JobRecord = { ...header, chunks: {} };
  if (header.completedChunks) {
    const rows = await sql<{ chunk_index: number; output: ChunkOutput }[]>`
      SELECT chunk_index, jsonb_build_object('text',output_text,'detectedLanguage',detected_language,
        'segments',segments,'timeRanges',time_ranges) || CASE WHEN provenance IS NULL THEN '{}'::jsonb
        ELSE jsonb_build_object('provenance',provenance) END AS output
      FROM media_v1.job_chunks WHERE job_id=${header.id}`;
    for (const row of rows) job.chunks[row.chunk_index] = row.output;
  }
  assertJobRecordInvariants(job);
  return job;
}

async function putChunk(sql: Db, id: string, index: number, output: ChunkOutput) {
  const json = (value: unknown) => sql.json(JSON.parse(JSON.stringify(value)));
  const inserted = await sql`INSERT INTO media_v1.job_chunks
    (job_id,chunk_index,output_text,detected_language,segments,time_ranges,provenance)
    VALUES (${id},${index},${output.text},${output.detectedLanguage},${json(output.segments)},
      ${json(output.timeRanges)},${output.provenance ? json(output.provenance) : null})
    ON CONFLICT (job_id,chunk_index) DO NOTHING`;
  if (inserted.count) return true;
  await sql`UPDATE media_v1.job_chunks SET output_text=${output.text}, detected_language=${output.detectedLanguage},
    segments=${json(output.segments)}, time_ranges=${json(output.timeRanges)},
    provenance=${output.provenance ? json(output.provenance) : null} WHERE job_id=${id} AND chunk_index=${index}`;
  return false;
}

/**
 * Reads return the job without worker-only fields. Heartbeats renew only the lease column, so
 * the column is the current lease expiry.
 */
function snapshotColumn(sql: Db) {
  return sql`(data - 'plan' - 'plannedMedia' - 'finalization')
    || jsonb_build_object('leaseExpiresAt', lease_expires_at) AS data`;
}

// clock_timestamp() advances while waiting for locks. PostgreSQL now() is fixed at BEGIN.
function clockExpression(sql: Db, clock?: () => number) {
  return clock
    ? sql`${clock()}::bigint`
    : sql`floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint`;
}

async function readClock(sql: Db, clock?: () => number): Promise<number> {
  const [row] = await sql<{ ms: string }[]>`SELECT ${clockExpression(sql, clock)} AS ms`;
  return Number(row!.ms);
}

async function writeJob(
  sql: Db,
  job: Header,
  fence?: { token: string; clock?: () => number },
): Promise<void> {
  assertJobHeaderInvariants(job);
  const guard = fence
    ? sql`AND lease_token=${fence.token} AND lease_expires_at > ${clockExpression(sql, fence.clock)}`
    : sql``;
  const result =
    await sql`UPDATE media_v1.jobs SET status=${job.status}, lease_token=${job.leaseToken},
    lease_expires_at=${job.leaseExpiresAt},
    expires_at=CASE WHEN ${job.status} IN ('completed','failed')
      THEN COALESCE(expires_at, clock_timestamp() + interval '30 days') ELSE NULL END,
    data=${sql.json(JSON.parse(JSON.stringify(job)))} WHERE id=${job.id} ${guard}`;
  if (fence && !result.count) throw new LeaseLostError();
}

/** Row locks serialize checkpoints, while lease tokens fence out superseded workers. */
export class PostgresJobRepository implements JobRepository {
  constructor(
    private readonly sql: Sql,
    private readonly clock?: () => number,
    private readonly uploads?: Pick<PostgresUploadRetention, 'submitted' | 'completed'>,
  ) {}

  async enqueue(job: JobRecord): Promise<JobRecord> {
    assertJobRecordInvariants(job);
    const { chunks, ...header } = job;
    const document = JSON.parse(JSON.stringify(header));
    return this.sql.begin(async (transaction) => {
      const inserted = await transaction<JobRow[]>`INSERT INTO media_v1.jobs
        (id, owner_id, idempotency_key, status, lease_token, lease_expires_at, created_at, data)
        VALUES (${job.id}, ${job.ownerId}, ${job.idempotencyKey ?? null}, ${job.status},
          ${job.leaseToken}, ${job.leaseExpiresAt}, ${job.createdAt}, ${transaction.json(document)})
        ON CONFLICT (owner_id, idempotency_key) DO NOTHING RETURNING data`;
      const accepted =
        data(inserted) ??
        data(
          await transaction<JobRow[]>`SELECT data FROM media_v1.jobs
          WHERE owner_id=${job.ownerId} AND idempotency_key=${job.idempotencyKey ?? null} FOR SHARE`,
        );
      if (
        !accepted ||
        (!inserted.length && !isDeepStrictEqual(accepted.request, document.request))
      ) {
        throw new MediaError(
          'idempotency_conflict',
          'Idempotency key was already used with a different request',
        );
      }
      await this.uploads?.submitted(transaction, accepted, inserted.length > 0);
      if (inserted.length) {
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
    const [row] = await this.sql`SELECT 1 FROM media_v1.jobs
      WHERE owner_id=${ownerId} AND id=${id} AND status='running'
      AND (data->>'attempt')::int=${attempt}
      AND lease_expires_at > ${clockExpression(this.sql, this.clock)}`;
    return row !== undefined;
  }

  async get(ownerId: string, id: string): Promise<JobSnapshot | null> {
    const [row] = await this.sql<{ data: JobSnapshot }[]>`SELECT ${snapshotColumn(this.sql)}
      FROM media_v1.jobs WHERE owner_id=${ownerId} AND id=${id}`;
    return row?.data ?? null;
  }

  async list(ownerId: string, input: ListJobs): Promise<JobSnapshot[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit)));
    const status = input.status ? this.sql`AND status=${input.status}` : this.sql``;
    const rows = await this.sql<{ data: JobSnapshot }[]>`SELECT ${snapshotColumn(this.sql)}
      FROM media_v1.jobs WHERE owner_id=${ownerId} ${status}
      ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
    return rows.map((row) => row.data);
  }

  async claim(_now: number, leaseMs: number): Promise<Lease | null> {
    return this.sql.begin(async (transaction) => {
      const [row] = await transaction<{ data: Header; status: JobRecord['status'] }[]>`
        SELECT data, status FROM media_v1.jobs
        WHERE status='queued' OR (status='running' AND lease_expires_at <= ${clockExpression(transaction, this.clock)})
        ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1`;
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
    const [row] = await this.sql<{ data: ProcessedMedia }[]>`
      SELECT data FROM media_v1.processed_media WHERE owner_id=${ownerId} AND id=${id}`;
    return row?.data ?? null;
  }

  async history(ownerId: string, input: ListHistory): Promise<HistoryPage> {
    const before = input.before
      ? this.sql`AND (completed_at,id) < (
          SELECT completed_at,id FROM media_v1.processed_media
          WHERE owner_id=${ownerId} AND id=${input.before}
        )`
      : this.sql``;
    const media = input.mediaId ? this.sql`AND media_id=${input.mediaId}` : this.sql``;
    const rows = await this.sql<{ data: ProcessedMediaSummary }[]>`
      SELECT (data - 'result') || jsonb_build_object('preview',left(data #>> '{result,text}',240)) AS data
      FROM media_v1.processed_media WHERE owner_id=${ownerId} ${before} ${media}
      ORDER BY completed_at DESC,id DESC LIMIT ${input.limit + 1}`;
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
    const identity =
      'mediaId' in lookup
        ? this.sql`media_id=${lookup.mediaId}`
        : this.sql`data->>'fingerprint'=${lookup.fingerprint}`;
    const rows = await this.sql<{ data: ProcessedMedia }[]>`
      SELECT data FROM media_v1.processed_media WHERE owner_id=${ownerId} AND ${identity}
      ORDER BY completed_at DESC, id DESC LIMIT ${Math.max(1, Math.min(1000, Math.floor(limit)))}`;
    return rows.map((row) => row.data);
  }

  async completeFromCache(
    id: string,
    token: string,
    cached: ProcessedMedia,
    _now: number,
  ): Promise<void> {
    await this.fenced(id, token, async (job, _now, transaction) => {
      const [row] = await transaction<{ result: JobResult }[]>`
        SELECT data->'result' AS result FROM media_v1.processed_media
        WHERE owner_id=${job.ownerId} AND id=${cached.id}`;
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
    update: (job: Header, now: number, transaction: TransactionSql) => void | Promise<void>,
  ): Promise<void> {
    await this.sql.begin(async (transaction) => {
      const [row] = await transaction<(JobRow & { lease_expires_at: string | null })[]>`
        SELECT data, lease_expires_at FROM media_v1.jobs
        WHERE id=${id} AND status='running' AND lease_token=${token} FOR UPDATE`;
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
    await this.sql.begin(async (transaction) => {
      const [row] = await transaction<{ lease_expires_at: string }[]>`
        SELECT lease_expires_at FROM media_v1.jobs
        WHERE id=${id} AND status='running' AND lease_token=${token} FOR UPDATE`;
      if (!row) throw new LeaseLostError();
      // Read the clock after the row lock: a renewal delayed past expiry must fail.
      const now = await readClock(transaction, this.clock);
      if (Number(row.lease_expires_at) <= now) throw new LeaseLostError();
      await transaction`UPDATE media_v1.jobs SET lease_expires_at=${now + leaseMs} WHERE id=${id}`;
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
      await transaction`INSERT INTO media_v1.processed_media
        (id,owner_id,media_id,completed_at,data)
        VALUES (${job.id},${job.ownerId},${record.mediaId},${record.completedAt},
          ${transaction.json(JSON.parse(JSON.stringify(record)))})`;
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
    return this.sql.begin(async (transaction) => {
      const job = data(
        await transaction<
          JobRow[]
        >`SELECT data FROM media_v1.jobs WHERE owner_id=${ownerId} AND id=${id} FOR UPDATE`,
      );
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
