import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sql, type Selectable } from 'kysely';
import {
  jobEventSchema,
  jobSchema,
  stageSchema,
  processedMediaSchema,
  processedMediaSummarySchema,
} from '@media-ingest/contracts';
import type { MediaV3Jobs, MediaV3Results } from './database.generated.js';
import {
  evidenceBlobs,
  ensureMedia,
  findLiveEvidence,
  pinEvidence,
  readEvidence,
  sweepExpired,
} from './postgres-evidence.js';
import type {
  JobError,
  JobResult,
  ProcessedMedia,
  ProcessedMediaDetails,
  ListHistory,
  HistoryPage,
  JobEvent,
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
  type CanceledJob,
  type JobSnapshot,
  type Lease,
  type ListJobs,
  type Preparation,
  type Evidence,
  type EvidenceKind,
  type MediaIdentity,
  assertChunkPlanInvariants,
  assertSamePreparation,
  chunkOutputSchema,
  failureDetail,
  jobEvent,
  MAX_JOB_EVENTS,
  progressDetail,
  progressMilestone,
  type RunningStage,
} from '@media-ingest/sdk';
import type { Database, DatabaseTransaction } from './database.js';
import type { PostgresUploadRetention } from './upload-retention.js';

export { applyMigrations, LATEST_MIGRATION_VERSION } from './migrations.js';
export { PostgresAuthStore } from './postgres-auth-store.js';

type Header = Omit<JobRecord, 'chunks'>;

type JobRow = Selectable<MediaV3Jobs> & {
  output?: ResultRow['output'] | null;
  reused_from?: string | null;
};
type ResultRow = Selectable<MediaV3Results>;
type ChunkCounts = { answer: number; speech: number };
type JobColumns = Pick<
  JobRow,
  | 'id'
  | 'owner_id'
  | 'idempotency_key'
  | 'submitted_hash'
  | 'request'
  | 'status'
  | 'stage'
  | 'attempt'
  | 'interrupted_attempts'
  | 'lease_token'
  | 'lease_expires_at'
  | 'settings'
  | 'source_fingerprint'
  | 'error'
  | 'created_at'
  | 'updated_at'
>;
type SnapshotRow = Omit<JobColumns, 'request'> & {
  /** Null when the caller already holds the request of this job. */
  request: JobRow['request'] | null;
  output: ResultRow['output'] | null;
  reused_from: string | null;
  totalChunks: number;
  completedChunks: number;
  totalSpeechChunks: number | null;
  completedSpeechChunks: number;
};

const json = (value: unknown) =>
  value === undefined || value === null ? null : JSON.stringify(value);

/**
 * Counts saved chunk outputs in a statement after the parent row lock, so READ COMMITTED sees
 * checkpoints committed by the previous lock holder instead of the snapshot taken before the wait.
 */
async function countChunks(tx: DatabaseTransaction, id: string): Promise<ChunkCounts> {
  const row = await tx
    .selectFrom('media_v3.job_chunks')
    .select([
      sql<number>`count(*) FILTER (WHERE stage = 'answer')::integer`.as('answer'),
      sql<number>`count(*) FILTER (WHERE stage = 'speech')::integer`.as('speech'),
    ])
    .where('job_id', '=', id)
    .executeTakeFirstOrThrow();
  return row;
}

type KnownRequests = ReadonlyMap<string, JobRow['request']>;

const MAX_KNOWN_REQUESTS = 256;

/**
 * Requests this process has read, most recently used last. No statement updates a stored request,
 * so an entry never goes stale. Clients poll a job every few seconds while it runs, and its prompt
 * is most of the row: without this each poll would transfer it from the database again.
 */
class RequestMemory {
  private readonly requests = new Map<string, JobRow['request']>();

  /** The remembered requests of these jobs, or of every remembered job. */
  known(id?: string): KnownRequests {
    if (id === undefined) return new Map(this.requests);
    const request = this.requests.get(id);
    return new Map(request ? [[id, request]] : []);
  }

  remember(id: string, request: JobRow['request']): void {
    this.requests.delete(id);
    this.requests.set(id, request);
    if (this.requests.size > MAX_KNOWN_REQUESTS)
      this.requests.delete(this.requests.keys().next().value!);
  }
}

/**
 * Job views need documents only for request, settings and error, never plans or drafts. A request
 * the caller already knows is left in the database.
 */
function jobReads(db: Database, ownerId: string, known: KnownRequests = new Map()) {
  const saved = (stage: 'answer' | 'speech') =>
    sql<number>`(SELECT count(*)::integer FROM media_v3.job_chunks AS chunk WHERE chunk.job_id = jobs.id AND chunk.stage = ${stage})`;
  return db
    .selectFrom('media_v3.jobs as jobs')
    .leftJoin('media_v3.results as results', (join) =>
      join.onRef('jobs.id', '=', 'results.id').onRef('jobs.owner_id', '=', 'results.owner_id'),
    )
    .select([
      'jobs.id',
      'jobs.owner_id',
      'jobs.idempotency_key',
      'jobs.submitted_hash',
      sql<
        JobRow['request'] | null
      >`CASE WHEN jobs.id = ANY(${[...known.keys()]}::uuid[]) THEN NULL ELSE jobs.request END`.as(
        'request',
      ),
      'jobs.status',
      'jobs.stage',
      'jobs.attempt',
      'jobs.interrupted_attempts',
      'jobs.lease_token',
      'jobs.lease_expires_at',
      'jobs.settings',
      'jobs.source_fingerprint',
      'jobs.error',
      'jobs.created_at',
      'jobs.updated_at',
      'results.output',
      'results.reused_from',
      sql<number>`coalesce(jsonb_array_length(jobs.plan), 0)`.as('totalChunks'),
      saved('answer').as('completedChunks'),
      sql<number | null>`jsonb_array_length(jobs.preparation -> 'speechPlan')`.as(
        'totalSpeechChunks',
      ),
      saved('speech').as('completedSpeechChunks'),
    ])
    .where('jobs.owner_id', '=', ownerId);
}

function jobFields(
  row: JobColumns & Partial<Pick<SnapshotRow, 'output' | 'reused_from'>>,
  counts: { totalChunks: number; completedChunks: number },
) {
  return {
    ...jobSchema.parse({
      id: row.id,
      status: row.status,
      ...(row.stage === null ? {} : { stage: row.stage }),
      request: row.request,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      completedChunks: counts.completedChunks,
      totalChunks: counts.totalChunks,
      attempt: row.attempt,
      error: row.error,
      result: row.output ?? null,
      ...(row.reused_from ? { cachedFrom: row.reused_from } : {}),
    }),
    ownerId: row.owner_id,
    sourceFingerprint: row.source_fingerprint,
    leaseToken: row.lease_token,
    leaseExpiresAt: row.lease_expires_at === null ? null : Number(row.lease_expires_at),
    ...(row.idempotency_key !== null ? { idempotencyKey: row.idempotency_key } : {}),
    ...(row.interrupted_attempts !== null ? { interruptedAttempts: row.interrupted_attempts } : {}),
    ...(row.submitted_hash !== null ? { submittedHash: row.submitted_hash } : {}),
  };
}

/** Replays and retries load the whole row, with the result of a completed job. */
function fullRows(db: Database) {
  return db
    .selectFrom('media_v3.jobs as jobs')
    .leftJoin('media_v3.results as results', (join) =>
      join.onRef('jobs.id', '=', 'results.id').onRef('jobs.owner_id', '=', 'results.owner_id'),
    )
    .selectAll('jobs')
    .select(['results.output', 'results.reused_from']);
}

function readHeader(row: JobRow, counts: ChunkCounts): Header {
  const header: Header = {
    ...jobFields(row, { totalChunks: row.plan?.length ?? 0, completedChunks: counts.answer }),
    plan: row.plan,
    ...(row.settings ? { settings: row.settings } : {}),
    ...(row.preparation ? { preparation: row.preparation } : {}),
    ...(row.planned_media ? { plannedMedia: row.planned_media } : {}),
    ...(row.finalization ? { finalization: row.finalization } : {}),
  };
  assertJobHeaderInvariants(header);
  return header;
}

async function loadHeader(tx: DatabaseTransaction, row: JobRow): Promise<Header> {
  return readHeader(row, await countChunks(tx, row.id));
}

function readSnapshot(row: SnapshotRow, known: KnownRequests = new Map()): JobSnapshot {
  const request = row.request ?? known.get(row.id);
  if (!request) throw new MediaError('invalid_state', `Job ${row.id} has no request`);
  const snapshot: JobSnapshot = {
    ...jobFields({ ...row, request }, row),
    ...(row.settings ? { settings: row.settings } : {}),
  };
  assertJobHeaderInvariants({ ...snapshot, plan: null, totalChunks: 0, completedChunks: 0 });
  if (snapshot.request.kind === 'transcription' && row.totalSpeechChunks !== null) {
    snapshot.totalChunks = row.totalSpeechChunks;
    snapshot.completedChunks = row.completedSpeechChunks;
  }
  return snapshot;
}

function state(job: Header) {
  if (
    job.plannedMedia &&
    job.preparation &&
    !isDeepStrictEqual(job.plannedMedia, job.preparation.details)
  )
    throw new MediaError('invalid_state', 'Planned media disagrees with the saved preparation');
  return {
    status: job.status,
    stage: job.stage ?? null,
    attempt: job.attempt,
    interrupted_attempts: job.interruptedAttempts ?? null,
    lease_token: job.leaseToken,
    lease_expires_at: job.leaseExpiresAt,
    updated_at: job.updatedAt,
    settings: json(job.settings),
    preparation: json(job.preparation),
    planned_media: json(job.plannedMedia),
    source_fingerprint: job.sourceFingerprint,
    plan: json(job.plan),
    finalization: json(job.finalization),
    error: json(job.error),
    expires_at:
      job.status === 'completed' || job.status === 'failed'
        ? sql<Date>`clock_timestamp() + interval '30 days'`
        : null,
  };
}

async function hydrate(transaction: DatabaseTransaction, header: Header): Promise<JobRecord> {
  const job: JobRecord = { ...header, chunks: {} };
  if (header.completedChunks || header.preparation?.speechPlan) {
    const rows = await transaction
      .selectFrom('media_v3.job_chunks')
      .selectAll()
      .where('job_id', '=', job.id)
      .execute();
    for (const row of rows) {
      const outputs = row.stage === 'speech' ? (job.speechChunks ??= {}) : job.chunks;
      outputs[row.chunk_index] = row.output;
    }
  }
  if (header.preparation) {
    const pins = await transaction
      .selectFrom('media_v3.job_evidence as pin')
      .innerJoin('media_v3.evidence as evidence', 'pin.evidence_id', 'evidence.id')
      .selectAll('evidence')
      .select(evidenceBlobs)
      .select('pin.slot')
      .where('pin.job_id', '=', job.id)
      .where('pin.owner_id', '=', job.ownerId)
      .execute();
    if (pins.length)
      job.pins = Object.fromEntries(pins.map((row) => [row.slot, readEvidence(row)]));
  }
  assertJobRecordInvariants(job);
  return job;
}

/** Saves one chunk output for a planned chunk. Returns true when the chunk had no output yet. */
async function putChunk(
  transaction: DatabaseTransaction,
  id: string,
  index: number,
  output: ChunkOutput,
  stage: 'speech' | 'answer',
  planned: number,
) {
  if (!Number.isInteger(index) || index < 0 || index >= planned)
    throw new MediaError('invalid_chunk', 'Chunk is absent from the saved plan');
  const row = await transaction
    .insertInto('media_v3.job_chunks')
    .values({
      job_id: id,
      stage,
      chunk_index: index,
      output: JSON.stringify(chunkOutputSchema.parse(output)),
    })
    .onConflict((conflict) =>
      conflict
        .columns(['job_id', 'stage', 'chunk_index'])
        .doUpdateSet({ output: (eb) => eb.ref('excluded.output') }),
    )
    // xmax is 0 only for a newly inserted row version.
    .returning(sql<boolean>`xmax = 0`.as('inserted'))
    .executeTakeFirstOrThrow();
  return row.inserted;
}

function resultFields(
  row: Pick<
    ResultRow,
    | 'id'
    | 'external_id'
    | 'request'
    | 'details'
    | 'fingerprint'
    | 'created_at'
    | 'completed_at'
    | 'reused_from'
  >,
) {
  return {
    id: row.id,
    mediaId: row.external_id,
    request: row.request,
    media: row.details,
    fingerprint: row.fingerprint,
    createdAt: row.created_at.toISOString(),
    completedAt: row.completed_at.toISOString(),
    ...(row.reused_from ? { cachedFrom: row.reused_from } : {}),
  };
}
function resultDocument(row: ResultRow) {
  return { ...resultFields(row), result: row.output };
}

const VERIFY_PAGE = 500;

/** Loads rows after the last ID of the previous page until a short page ends the table. */
async function eachPage<Row extends { id: string }>(
  load: (after: string | undefined) => Promise<Row[]>,
  visit: (rows: Row[]) => Promise<void> | void,
) {
  for (let after: string | undefined; ;) {
    const rows = await load(after);
    if (rows.length) await visit(rows);
    if (rows.length < VERIFY_PAGE) return;
    after = rows.at(-1)!.id;
  }
}

/**
 * Reads the stored job, chunk, evidence and result documents with the schemas and invariants the
 * service reads them with, and describes each row this version cannot read. `since` leaves out
 * rows last written before it. Each result is read once, with its job while that exists. Saved
 * chunks of a completed job are left out: nothing reads them again.
 */
export async function findUnreadableDocuments(db: Database, since?: Date): Promise<string[]> {
  const failures: string[] = [];
  const check = (row: string, read: () => unknown) => {
    try {
      read();
    } catch (error) {
      failures.push(`${row}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  await db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (tx) => {
      await eachPage(
        (after) => {
          let query = fullRows(tx)
            .select([
              sql<number>`(SELECT count(*)::integer FROM media_v3.job_chunks AS chunk WHERE chunk.job_id = jobs.id AND chunk.stage = 'answer')`.as(
                'answer_chunks',
              ),
              'results.external_id as result_external_id',
              'results.request as result_request',
              'results.details as result_details',
              'results.fingerprint as result_fingerprint',
              'results.created_at as result_created_at',
              'results.completed_at as result_completed_at',
            ])
            .orderBy('jobs.id')
            .limit(VERIFY_PAGE);
          if (since) query = query.where('jobs.updated_at', '>', since);
          if (after) query = query.where('jobs.id', '>', after);
          return query.execute();
        },
        async (rows) => {
          for (const row of rows) {
            check(`job ${row.id}`, () => readHeader(row, { answer: row.answer_chunks, speech: 0 }));
            if (row.output !== null)
              check(`result ${row.id}`, () =>
                processedMediaSchema.parse({
                  ...resultFields({
                    id: row.id,
                    external_id: row.result_external_id!,
                    request: row.result_request!,
                    details: row.result_details,
                    fingerprint: row.result_fingerprint,
                    created_at: row.result_created_at!,
                    completed_at: row.result_completed_at!,
                    reused_from: row.reused_from,
                  }),
                  result: row.output,
                }),
              );
          }
          const unfinished = rows.filter((row) => row.status !== 'completed').map((row) => row.id);
          if (!unfinished.length) return;
          const chunks = await tx
            .selectFrom('media_v3.job_chunks')
            .select(['job_id', 'stage', 'chunk_index', 'output'])
            .where('job_id', 'in', unfinished)
            .execute();
          for (const chunk of chunks)
            check(`job ${chunk.job_id} ${chunk.stage} chunk ${chunk.chunk_index}`, () =>
              chunkOutputSchema.parse(chunk.output),
            );
        },
      );
      await eachPage(
        (after) => {
          let query = tx
            .selectFrom('media_v3.evidence as evidence')
            .selectAll('evidence')
            .select(evidenceBlobs)
            .orderBy('evidence.id')
            .limit(VERIFY_PAGE);
          // Evidence has no write time, but it always expires after it was written.
          if (since) query = query.where('evidence.expires_at', '>', since);
          if (after) query = query.where('evidence.id', '>', after);
          return query.execute();
        },
        (rows) => {
          for (const row of rows) check(`evidence ${row.id}`, () => readEvidence(row));
        },
      );
      // Results that outlived their job.
      await eachPage(
        (after) => {
          let query = tx
            .selectFrom('media_v3.results as results')
            .selectAll('results')
            .where(({ not, exists, selectFrom }) =>
              not(
                exists(
                  selectFrom('media_v3.jobs as job')
                    .select('job.id')
                    .whereRef('job.id', '=', 'results.id')
                    .whereRef('job.owner_id', '=', 'results.owner_id'),
                ),
              ),
            )
            .orderBy('results.id')
            .limit(VERIFY_PAGE);
          if (since) query = query.where('results.completed_at', '>', since);
          if (after) query = query.where('results.id', '>', after);
          return query.execute();
        },
        (rows) => {
          for (const row of rows)
            check(`result ${row.id}`, () => processedMediaSchema.parse(resultDocument(row)));
        },
      );
    });
  return failures;
}

async function snapshot(
  tx: DatabaseTransaction,
  job: Header,
  result: JobResult,
  now: number,
  mediaId: string | null,
  details?: ProcessedMediaDetails,
  cachedFrom?: string,
) {
  const record = makeProcessedMedia(job, result, now, details, cachedFrom);
  const media_id = mediaId ?? (await ensureMedia(tx, job, { namespace: 'job', sourceKey: job.id }));
  await tx
    .insertInto('media_v3.results')
    .values({
      id: job.id,
      owner_id: job.ownerId,
      media_id,
      external_id: record.mediaId,
      request: JSON.stringify(record.request),
      details: json(record.media),
      fingerprint: record.fingerprint,
      created_at: record.createdAt,
      completed_at: record.completedAt,
      reused_from: cachedFrom ?? null,
      result_key: job.preparation?.resultKey ?? null,
      output: JSON.stringify(record.result),
    })
    .execute();
  await tx
    .deleteFrom('media_v3.job_evidence')
    .where('job_id', '=', job.id)
    .where('owner_id', '=', job.ownerId)
    .execute();
  Object.assign(job, {
    status: 'completed',
    stage: 'completed',
    result: record.result,
    ...(cachedFrom ? { cachedFrom } : {}),
    error: null,
    leaseToken: null,
    leaseExpiresAt: null,
  });
}

/**
 * Appends one timeline event and drops those beyond the latest `MAX_JOB_EVENTS`, in one
 * statement. Callers hold the job's row lock, which orders `seq`.
 */
async function appendEvent(tx: DatabaseTransaction, jobId: string, event: JobEvent) {
  await sql`WITH next AS (
      SELECT coalesce(max(seq), 0) + 1 AS seq FROM media_v3.job_events WHERE job_id = ${jobId}::uuid
    ), inserted AS (
      INSERT INTO media_v3.job_events (job_id, seq, at, attempt, type, stage, detail)
      SELECT ${jobId}::uuid, next.seq, ${event.at}::timestamptz, ${event.attempt}::integer,
        ${event.type}::media_v3.job_event_type, ${event.stage ?? null}::text, ${event.detail ?? null}::text
      FROM next
      RETURNING seq
    )
    DELETE FROM media_v3.job_events
    WHERE job_id = ${jobId}::uuid AND seq <= (SELECT seq FROM inserted) - ${MAX_JOB_EVENTS}::integer`.execute(
    tx,
  );
}

// clock_timestamp() advances while waiting for locks. PostgreSQL now() is fixed at BEGIN.
function clockExpression(clock?: () => number) {
  return clock
    ? sql<string>`${clock()}::bigint`
    : sql<string>`floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint`;
}

/**
 * A locked job row as a header with the clock, in one round trip. Run after the row lock: both
 * the saved chunk counts and the clock must be read once the previous holder has committed.
 */
async function loadLocked(
  transaction: DatabaseTransaction,
  row: JobRow,
  clock?: () => number,
): Promise<{ job: Header; now: number }> {
  const saved = (stage: 'answer' | 'speech') =>
    sql<number>`(SELECT count(*)::integer FROM media_v3.job_chunks WHERE job_id = ${row.id}::uuid AND stage = ${stage})`;
  const read = await transaction
    .selectNoFrom([
      saved('answer').as('answer'),
      saved('speech').as('speech'),
      clockExpression(clock).as('ms'),
    ])
    .executeTakeFirstOrThrow();
  return { job: readHeader(row, read), now: Number(read.ms) };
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
  let query = transaction.updateTable('media_v3.jobs').set(state(job)).where('id', '=', job.id);
  if (fence)
    query = query
      .where('lease_token', '=', fence.token)
      .where('lease_expires_at', '>', clockExpression(fence.clock));
  const result = await query.executeTakeFirstOrThrow();
  if (fence && !result.numUpdatedRows) throw new LeaseLostError();
}

/** Row locks serialize checkpoints, while lease tokens fence out superseded workers. */
export class PostgresJobRepository implements JobRepository {
  private readonly requests = new RequestMemory();

  constructor(
    private readonly db: Database,
    private readonly clock?: () => number,
    private readonly uploads?: Pick<PostgresUploadRetention, 'submitted' | 'completed'>,
  ) {}

  async enqueue(job: JobRecord): Promise<JobRecord> {
    assertJobRecordInvariants(job);
    if (job.plan?.length) assertChunkPlanInvariants(job.plan);
    return this.db.transaction().execute(async (transaction) => {
      const inserted = await transaction
        .insertInto('media_v3.jobs')
        .values({
          id: job.id,
          owner_id: job.ownerId,
          idempotency_key: job.idempotencyKey ?? null,
          submitted_hash: job.submittedHash ?? null,
          request: JSON.stringify(job.request),
          created_at: job.createdAt,
          ...state(job),
        })
        .onConflict((conflict) => conflict.columns(['owner_id', 'idempotency_key']).doNothing())
        .returning('id')
        .executeTakeFirst();
      const row = inserted
        ? undefined
        : await fullRows(transaction)
            .where('jobs.owner_id', '=', job.ownerId)
            .where('jobs.idempotency_key', '=', job.idempotencyKey ?? null)
            .forShare('jobs')
            .executeTakeFirst();
      const accepted = inserted ? job : row && (await loadHeader(transaction, row));
      if (
        !accepted ||
        (!inserted &&
          (accepted.submittedHash || job.submittedHash
            ? accepted.submittedHash !== job.submittedHash
            : !isDeepStrictEqual(accepted.request, JSON.parse(JSON.stringify(job.request)))))
      ) {
        throw new MediaError(
          'idempotency_conflict',
          'Idempotency key was already used with a different request',
        );
      }
      await this.uploads?.submitted(transaction, accepted, !!inserted);
      if (inserted) {
        await appendEvent(
          transaction,
          job.id,
          jobEvent(job.createdAt, job.attempt, 'created', job.stage),
        );
        for (const stage of ['speech', 'answer'] as const) {
          const planned =
            stage === 'speech'
              ? (job.preparation?.speechPlan?.length ?? 0)
              : (job.plan?.length ?? 0);
          for (const [index, output] of Object.entries(
            stage === 'speech' ? (job.speechChunks ?? {}) : job.chunks,
          ))
            await putChunk(transaction, job.id, Number(index), output, stage, planned);
        }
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
      .selectFrom('media_v3.jobs')
      .select('id')
      .where('owner_id', '=', ownerId)
      .where('id', '=', id)
      .where('status', '=', 'running')
      .where('attempt', '=', attempt)
      .where('lease_expires_at', '>', clockExpression(this.clock))
      .executeTakeFirst();
    return row !== undefined;
  }

  async get(ownerId: string, id: string): Promise<JobSnapshot | null> {
    const known = this.requests.known(id);
    const row = await jobReads(this.db, ownerId, known)
      .where('jobs.id', '=', id)
      .executeTakeFirst();
    return row ? this.readRow(row, known) : null;
  }
  async findSubmission(
    ownerId: string,
    key: string,
    submittedHash?: string,
  ): Promise<JobSnapshot | null> {
    return this.db.transaction().execute(async (transaction) => {
      const row = await jobReads(transaction, ownerId)
        .where('jobs.idempotency_key', '=', key)
        .forShare('jobs')
        .executeTakeFirst();
      if (!row) return null;
      const accepted = readSnapshot(row);
      if (submittedHash && accepted.submittedHash === submittedHash)
        await this.uploads?.submitted(transaction, accepted, false);
      return accepted;
    });
  }
  async list(ownerId: string, input: ListJobs): Promise<JobSnapshot[]> {
    const known = this.requests.known();
    let query = jobReads(this.db, ownerId, known);
    if (input.status) query = query.where('jobs.status', '=', input.status);
    const rows = await query
      .orderBy('jobs.created_at', 'desc')
      .orderBy('jobs.id', 'desc')
      .limit(Math.max(1, Math.min(100, Math.floor(input.limit))))
      .execute();
    return rows.map((row) => this.readRow(row, known));
  }
  private readRow(row: SnapshotRow, known: KnownRequests): JobSnapshot {
    const snapshot = readSnapshot(row, known);
    this.requests.remember(row.id, row.request ?? known.get(row.id)!);
    return snapshot;
  }

  async claim(_now: number, leaseMs: number): Promise<Lease | null> {
    return this.db.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom('media_v3.jobs as jobs')
        .selectAll()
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
      const { job, now } = await loadLocked(transaction, row, this.clock);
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
      await appendEvent(
        transaction,
        job.id,
        jobEvent(now, job.attempt, row.status === 'running' ? 'reclaimed' : 'started', job.stage),
      );
      return { job: await hydrate(transaction, job), token };
    });
  }

  async getResult(ownerId: string, id: string): Promise<ProcessedMedia | null> {
    const row = await this.db
      .selectFrom('media_v3.results as results')
      .selectAll()
      .where('owner_id', '=', ownerId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? processedMediaSchema.parse(resultDocument(row)) : null;
  }
  async history(ownerId: string, input: ListHistory): Promise<HistoryPage> {
    let query = this.db
      .selectFrom('media_v3.results as results')
      .select([
        'id',
        'external_id',
        'request',
        'details',
        'fingerprint',
        'created_at',
        'completed_at',
        'reused_from',
        sql<string>`left(output->>'text',240)`.as('preview'),
        sql<JobResult['provenance'] | null>`output->'provenance'`.as('provenance'),
      ])
      .where('owner_id', '=', ownerId);
    if (input.before) {
      const cursor = this.db
        .selectFrom('media_v3.results')
        .select(['completed_at', 'id'])
        .where('owner_id', '=', ownerId)
        .where('id', '=', input.before)
        .$asTuple('completed_at', 'id');
      query = query.where((eb) => eb(eb.refTuple('completed_at', 'id'), '<', cursor));
    }
    if (input.mediaId) query = query.where('external_id', '=', input.mediaId);
    const rows = await query
      .orderBy('completed_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit + 1)
      .execute();
    return {
      // PostgreSQL counts characters; enforce the wire schema's UTF-16 length as well.
      items: rows.slice(0, input.limit).map((row) =>
        processedMediaSummarySchema.parse({
          ...resultFields(row),
          preview: row.preview.slice(0, 240),
          ...(row.provenance ? { provenance: row.provenance } : {}),
        }),
      ),
      nextBefore: rows.length > input.limit ? rows[input.limit - 1]!.id : null,
    };
  }

  async findResult(
    ownerId: string,
    media: MediaIdentity,
    resultKey: string,
  ): Promise<ProcessedMedia | null> {
    const base = this.db
      .selectFrom('media_v3.results as results')
      .innerJoin('media_v3.media as media', 'media.id', 'results.media_id')
      .selectAll('results')
      .where('results.owner_id', '=', ownerId)
      .where('media.owner_id', '=', ownerId)
      .where('media.namespace', '=', media.namespace)
      .where('media.source_key', '=', media.sourceKey)
      .where('results.result_key', '=', resultKey)
      .orderBy('results.completed_at', 'desc')
      .orderBy('results.id', 'desc')
      .limit(1);
    let query = base;
    for (;;) {
      const row = await query.executeTakeFirst();
      if (!row) return null;
      const parsed = processedMediaSchema.safeParse(resultDocument(row));
      if (parsed.success) return parsed.data;
      query = base.where((eb) =>
        eb(
          eb.refTuple('results.completed_at', 'results.id'),
          '<',
          eb.tuple(row.completed_at, row.id),
        ),
      );
    }
  }

  async completeFromCache(
    id: string,
    token: string,
    cached: ProcessedMedia,
    _now: number,
  ): Promise<void> {
    await this.fenced(id, token, async (job, now, transaction, mediaId) => {
      const row = await transaction
        .selectFrom('media_v3.results')
        .select(['media_id', 'result_key'])
        .where('owner_id', '=', job.ownerId)
        .where('id', '=', cached.id)
        .executeTakeFirst();
      if (
        !row ||
        (job.preparation &&
          (row.media_id !== mediaId || row.result_key !== job.preparation.resultKey))
      )
        throw new MediaError('not_found', 'Cached result not found');
      if (!mediaId)
        await transaction
          .updateTable('media_v3.jobs')
          .set({ media_id: row.media_id })
          .where('id', '=', id)
          .execute();
      await snapshot(
        transaction,
        job,
        cached.result,
        now,
        row.media_id,
        job.preparation?.details ?? cached.media ?? undefined,
        cached.id,
      );
      await appendEvent(
        transaction,
        id,
        jobEvent(now, job.attempt, 'cached', 'completed', `reused result ${cached.id}`),
      );
      await this.uploads?.completed(transaction, job);
    });
  }

  async savePreparation(
    id: string,
    token: string,
    preparation: Preparation,
    _now: number,
  ): Promise<void> {
    await this.fenced(id, token, async (job, _time, tx, mediaId) => {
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
      job.preparation = preparation;
      job.sourceFingerprint = preparation.fingerprint;
      job.plannedMedia = preparation.details;
      // A later save of the same preparation names the media the first one linked.
      if (!prior || mediaId === null) await ensureMedia(tx, job, preparation.media);
    });
  }
  async findEvidence(
    ownerId: string,
    media: MediaIdentity,
    kind: EvidenceKind,
    inputKey: string,
    _now: number,
  ) {
    return findLiveEvidence(this.db, ownerId, media, kind, inputKey, clockExpression(this.clock));
  }
  async publishEvidence(
    id: string,
    token: string,
    slot: string,
    evidence: Evidence,
    _now: number,
    replaceId?: string,
  ) {
    return this.fenced(id, token, (job, _now, tx, mediaId) =>
      pinEvidence(tx, job, mediaId, slot, evidence, () => readClock(tx, this.clock), replaceId),
    );
  }
  async sweepEvidence() {
    let total = 0;
    for (;;) {
      const removed = await sweepExpired(this.db, clockExpression(this.clock));
      if (!removed) return total;
      total += removed;
    }
  }

  private async fenced<Value>(
    id: string,
    token: string,
    update: (
      job: Header,
      now: number,
      transaction: DatabaseTransaction,
      mediaId: string | null,
    ) => Value | Promise<Value>,
  ): Promise<Value> {
    return this.db.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom('media_v3.jobs as jobs')
        .selectAll()
        .where('id', '=', id)
        .where('status', '=', 'running')
        .where('lease_token', '=', token)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw new LeaseLostError();
      const { job, now } = await loadLocked(transaction, row, this.clock);
      if (job.leaseExpiresAt === null || job.leaseExpiresAt <= now) throw new LeaseLostError();
      const value = await update(job, now, transaction, row.media_id);
      job.updatedAt = new Date(now).toISOString();
      await writeJob(transaction, job, { token, clock: this.clock });
      return value;
    });
  }

  async heartbeat(id: string, token: string, _now: number, leaseMs: number): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom('media_v3.jobs')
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
        .updateTable('media_v3.jobs')
        .set({ lease_expires_at: now + leaseMs })
        .where('id', '=', id)
        .execute();
    });
  }

  async saveStage(id: string, token: string, stage: RunningStage, _now: number): Promise<void> {
    await this.fenced(id, token, async (job, now, transaction) => {
      if (job.stage !== stage)
        await appendEvent(transaction, id, jobEvent(now, job.attempt, 'stage', stage));
      job.stage = stage;
    });
  }

  async savePlan(
    id: string,
    token: string,
    plan: Chunk[],
    sourceFingerprint: string | null,
    _now: number,
    media?: ProcessedMediaDetails,
  ): Promise<void> {
    await this.fenced(id, token, async (job, now, transaction) => {
      if (
        (job.preparation || job.plan || job.sourceFingerprint !== null) &&
        job.sourceFingerprint !== sourceFingerprint
      ) {
        throw new MediaError('source_changed', 'Source changed since the previous attempt');
      }
      // The plan must describe the prepared media.
      if (job.preparation && media && !isDeepStrictEqual(media, job.preparation.details))
        throw new MediaError('source_changed', 'Planned media differs from the saved preparation');
      if (job.plan !== null && !isDeepStrictEqual(job.plan, plan)) {
        throw new MediaError('plan_changed', 'Chunk plan changed since the previous attempt');
      }
      if (job.plan === null) {
        if (plan.length) assertChunkPlanInvariants(plan);
        job.interruptedAttempts = 0;
      }
      job.plan = plan;
      if (media) job.plannedMedia = media;
      job.sourceFingerprint = sourceFingerprint;
      job.totalChunks = plan.length;
      if (job.stage !== 'processing')
        await appendEvent(
          transaction,
          id,
          jobEvent(
            now,
            job.attempt,
            'stage',
            'processing',
            plan.length ? `${plan.length} chunks` : undefined,
          ),
        );
      job.stage = 'processing';
    });
  }

  async saveChunk(
    id: string,
    token: string,
    index: number,
    output: ChunkOutput,
    _now: number,
    stage: 'speech' | 'answer' = 'answer',
  ): Promise<void> {
    // A checkpoint touches one indexed chunk row, so it locks the parent without reloading the plan.
    await this.db.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom('media_v3.jobs')
        .select([
          'lease_expires_at',
          'attempt',
          'stage',
          (stage === 'speech'
            ? sql<number>`coalesce(jsonb_array_length(preparation -> 'speechPlan'), 0)`
            : sql<number>`coalesce(jsonb_array_length(plan), 0)`
          ).as('planned'),
        ])
        .where('id', '=', id)
        .where('status', '=', 'running')
        .where('lease_token', '=', token)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw new LeaseLostError();
      const now = await readClock(transaction, this.clock);
      if (Number(row.lease_expires_at) <= now) throw new LeaseLostError();
      const fresh = await putChunk(transaction, id, index, output, stage, row.planned);
      if (fresh) {
        const done = (await countChunks(transaction, id))[stage];
        if (progressMilestone(done, row.planned))
          await appendEvent(
            transaction,
            id,
            jobEvent(
              now,
              row.attempt,
              'progress',
              stageSchema.safeParse(row.stage).data,
              progressDetail(done, row.planned, stage === 'speech'),
            ),
          );
      }
      const written = await transaction
        .updateTable('media_v3.jobs')
        .set({
          updated_at: new Date(now).toISOString(),
          ...(fresh ? { interrupted_attempts: 0 } : {}),
        })
        .where('id', '=', id)
        .where('lease_token', '=', token)
        .where('lease_expires_at', '>', clockExpression(this.clock))
        .executeTakeFirstOrThrow();
      if (!written.numUpdatedRows) throw new LeaseLostError();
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
    await this.fenced(id, token, async (job, now, transaction, mediaId) => {
      if (!job.plan || job.plan.length !== job.completedChunks)
        throw new MediaError('incomplete_job', 'Cannot complete a job with missing chunks');
      await snapshot(transaction, job, result, now, mediaId, media ?? job.preparation?.details);
      await appendEvent(transaction, id, jobEvent(now, job.attempt, 'completed', 'completed'));
      // The final fenced write also rolls back this intent if the lease expired while waiting.
      await this.uploads?.completed(transaction, job);
    });
  }

  async fail(id: string, token: string, error: JobError, _now: number): Promise<void> {
    await this.fenced(id, token, async (job, now, transaction) => {
      await appendEvent(
        transaction,
        id,
        jobEvent(now, job.attempt, 'failed', job.stage, failureDetail(error)),
      );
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
      const row = await fullRows(transaction)
        .where('jobs.owner_id', '=', ownerId)
        .where('jobs.id', '=', id)
        .forUpdate('jobs')
        .executeTakeFirst();
      if (!row) throw new MediaError('not_found', 'Job not found');
      if (row.status !== 'failed')
        throw new MediaError('conflict', 'Only failed jobs can be retried');
      const counts = await countChunks(transaction, id);
      const job = readHeader(row, counts);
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
      await appendEvent(transaction, id, jobEvent(now, job.attempt, 'retried', 'queued'));
      return jobSnapshot({ ...job, completedSpeechChunks: counts.speech });
    });
  }

  async cancel(ownerId: string, id: string, error: JobError, _now: number): Promise<CanceledJob> {
    return this.db.transaction().execute(async (transaction) => {
      // The row lock orders the cancel against a claim, renewal or fenced write of the same job.
      const row = await fullRows(transaction)
        .where('jobs.owner_id', '=', ownerId)
        .where('jobs.id', '=', id)
        .forUpdate('jobs')
        .executeTakeFirst();
      if (!row) throw new MediaError('not_found', 'Job not found');
      const counts = await countChunks(transaction, id);
      const job = readHeader(row, counts);
      let ended: CanceledJob['ended'] = null;
      if (row.status === 'queued' || row.status === 'running') {
        ended = { attempt: job.attempt, leaseToken: job.leaseToken };
        const now = await readClock(transaction, this.clock);
        await appendEvent(transaction, id, jobEvent(now, job.attempt, 'canceled', job.stage));
        Object.assign(job, {
          status: 'failed',
          stage: 'failed',
          error,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: new Date(now).toISOString(),
        });
        await writeJob(transaction, job);
      }
      return { job: jobSnapshot({ ...job, completedSpeechChunks: counts.speech }), ended };
    });
  }

  async events(ownerId: string, id: string): Promise<JobEvent[] | null> {
    const rows = await this.db
      .selectFrom('media_v3.jobs as jobs')
      .leftJoin('media_v3.job_events as events', 'events.job_id', 'jobs.id')
      .select([
        'events.seq',
        'events.at',
        'events.attempt',
        'events.type',
        'events.stage',
        'events.detail',
      ])
      .where('jobs.owner_id', '=', ownerId)
      .where('jobs.id', '=', id)
      .orderBy('events.seq')
      .execute();
    if (!rows.length) return null;
    // A diagnostic timeline: a row this version cannot read (written by a newer one) is left out.
    return rows.flatMap((row) => {
      if (row.seq === null || !row.at || row.attempt === null || !row.type) return [];
      const parsed = jobEventSchema.safeParse(
        jobEvent(
          row.at.toISOString(),
          row.attempt,
          row.type,
          row.stage as JobEvent['stage'],
          row.detail ?? undefined,
        ),
      );
      return parsed.success ? [parsed.data] : [];
    });
  }
}
