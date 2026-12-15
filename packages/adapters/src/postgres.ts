import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sql, type Selectable, type ExpressionBuilder } from 'kysely';
import {
  inputColumns,
  requestFields,
  readRequest,
  detailFields,
  readDetails,
} from './postgres-inputs.js';
import { workflowFields, readWorkflow } from './postgres-state.js';
import { saveReceipt, receiptProjection } from './postgres-receipts.js';
import {
  jobSchema,
  processedMediaSchema,
  processedMediaSummarySchema,
} from '@media-ingest/contracts';
import type { DB, MediaV2Jobs, MediaV2Results } from './database.generated.js';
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
  type Preparation,
  type Evidence,
  type EvidenceKind,
  type MediaIdentity,
  assertChunkPlanInvariants,
  assertSamePreparation,
  chunkOutputSchema,
  type RunningStage,
} from '@media-ingest/sdk';
import type { Database, DatabaseTransaction } from './database.js';
import type { PostgresUploadRetention } from './upload-retention.js';

export { applyMigrations, LATEST_MIGRATION_VERSION } from './migrations.js';
export { PostgresAuthStore } from './postgres-auth-store.js';

type Header = Omit<JobRecord, 'chunks'>;

type ResultRow = Selectable<MediaV2Results> & { provenance: JobResult['provenance'] | null };
type PlanRow = Pick<
  Selectable<DB['media_v2.job_chunks']>,
  'chunk_index' | 'stage' | 'start_ms' | 'end_ms' | 'keep_start_ms' | 'keep_end_ms'
>;
type JobRow = Selectable<MediaV2Jobs> &
  Partial<Pick<ResultRow, 'provenance' | 'reused_from'>> & { output?: ResultRow['output'] | null };

/**
 * Reads plan rows in a statement after the parent row lock, so READ COMMITTED sees the plan
 * committed by the previous lock holder instead of the snapshot taken before the lock wait.
 */
function readPlans(tx: DatabaseTransaction, id: string): Promise<PlanRow[]> {
  return tx
    .selectFrom('media_v2.job_chunks')
    .select(['chunk_index', 'stage', 'start_ms', 'end_ms', 'keep_start_ms', 'keep_end_ms'])
    .where('job_id', '=', id)
    .orderBy('stage')
    .orderBy('chunk_index')
    .execute();
}

function readPlan(rows: PlanRow[], stage: PlanRow['stage']): Chunk[] {
  return rows
    .filter((row) => row.stage === stage)
    .map((row) => ({
      index: row.chunk_index,
      startMs: row.start_ms,
      endMs: row.end_ms,
      ...(row.keep_start_ms === null ? {} : { keepStartMs: row.keep_start_ms }),
      ...(row.keep_end_ms === null ? {} : { keepEndMs: row.keep_end_ms }),
    }));
}

// 8 bound parameters per row stays far below PostgreSQL's 65535-parameter limit.
const PLAN_BATCH = 1000;

async function insertPlan(
  tx: DatabaseTransaction,
  id: string,
  stage: PlanRow['stage'],
  plan: Chunk[],
) {
  if (plan.length) assertChunkPlanInvariants(plan);
  for (let offset = 0; offset < plan.length; offset += PLAN_BATCH) {
    await tx
      .insertInto('media_v2.job_chunks')
      .values(
        plan.slice(offset, offset + PLAN_BATCH).map((chunk) => ({
          job_id: id,
          stage,
          chunk_index: chunk.index,
          start_ms: chunk.startMs,
          end_ms: chunk.endMs,
          keep_start_ms: chunk.keepStartMs ?? null,
          keep_end_ms: chunk.keepEndMs ?? null,
          output: null,
        })),
      )
      .execute();
  }
}

function speechCount(
  eb: ExpressionBuilder<DB & { jobs: MediaV2Jobs }, 'jobs'>,
  completed: boolean,
  name: 'completedSpeechChunks' | 'totalSpeechChunks',
) {
  let query = eb
    .selectFrom('media_v2.job_chunks')
    .select(sql<number>`count(*)::integer`.as('count'))
    .whereRef('job_id', '=', 'jobs.id')
    .where('stage', '=', 'speech');
  if (completed) query = query.where('output', 'is not', null);
  return query.as(name);
}

function jobReads(db: Database, ownerId: string) {
  return db
    .selectFrom('media_v2.jobs as jobs')
    .leftJoin('media_v2.results as results', (join) =>
      join.onRef('jobs.id', '=', 'results.id').onRef('jobs.owner_id', '=', 'results.owner_id'),
    )
    .selectAll('jobs')
    .select((eb) => speechCount(eb, true, 'completedSpeechChunks'))
    .select((eb) => speechCount(eb, false, 'totalSpeechChunks'))
    .select(['results.output', 'results.reused_from'])
    .select(receiptProjection)
    .where('jobs.owner_id', '=', ownerId);
}

function jobFields(row: JobRow, error: JobError | null) {
  return {
    ...jobSchema.parse({
      id: row.id,
      status: row.status,
      ...(row.stage === null ? {} : { stage: row.stage }),
      request: readRequest(row),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      completedChunks: row.completed_chunks,
      totalChunks: row.total_chunks,
      attempt: row.attempt,
      error,
      result: row.output
        ? { ...row.output, ...(row.provenance ? { provenance: row.provenance } : {}) }
        : null,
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

function readHeader(row: JobRow, plans: PlanRow[]): Header {
  const details = readDetails(row);
  const workflow = readWorkflow(row, details, readPlan(plans, 'speech'));
  const header: Header = {
    ...jobFields(row, workflow.error),
    plan: row.has_answer_plan ? readPlan(plans, 'answer') : null,
    ...workflow,
    ...(row.has_planned_media && details ? { plannedMedia: details } : {}),
  };
  assertJobHeaderInvariants(header);
  return header;
}

async function loadHeader(tx: DatabaseTransaction, row: JobRow): Promise<Header> {
  return readHeader(row, await readPlans(tx, row.id));
}

/** Reads need only plan counts, never the plan rows themselves. */
function readSnapshot(
  row: JobRow & { completedSpeechChunks: number | null; totalSpeechChunks: number | null },
): JobSnapshot {
  const { settings, error } = readWorkflow(row, readDetails(row), []);
  const snapshot: JobSnapshot = {
    ...jobFields(row, error),
    ...(settings ? { settings } : {}),
  };
  // Plan rows are not loaded here; plan_required and the counter checks guard them in PostgreSQL.
  assertJobHeaderInvariants({ ...snapshot, plan: null, totalChunks: 0, completedChunks: 0 });
  if (snapshot.request.kind === 'transcription' && row.has_speech_plan) {
    snapshot.totalChunks = row.totalSpeechChunks ?? 0;
    snapshot.completedChunks = row.completedSpeechChunks ?? 0;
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
    ...workflowFields(job),
    ...detailFields(job.plannedMedia ?? job.preparation?.details),
    has_planned_media: job.plannedMedia !== undefined,
    source_fingerprint: job.sourceFingerprint,
    has_answer_plan: job.plan !== null,
    completed_chunks: job.completedChunks,
    total_chunks: job.totalChunks,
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
      .selectFrom('media_v2.job_chunks')
      .selectAll()
      .where('job_id', '=', job.id)
      .where('output', 'is not', null)
      .execute();
    for (const row of rows) {
      if (row.output === null) continue;
      const outputs = row.stage === 'speech' ? (job.speechChunks ??= {}) : job.chunks;
      outputs[row.chunk_index] = row.output;
    }
  }
  if (header.preparation) {
    const pins = await transaction
      .selectFrom('media_v2.job_evidence as pin')
      .innerJoin('media_v2.evidence as evidence', 'pin.evidence_id', 'evidence.id')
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

async function putChunk(
  transaction: DatabaseTransaction,
  id: string,
  index: number,
  output: ChunkOutput,
  stage: 'speech' | 'answer',
) {
  const value = JSON.stringify(chunkOutputSchema.parse(output));
  const inserted = await transaction
    .updateTable('media_v2.job_chunks')
    .set({ output: value })
    .where('job_id', '=', id)
    .where('stage', '=', stage)
    .where('chunk_index', '=', index)
    .where('output', 'is', null)
    .executeTakeFirstOrThrow();
  if (inserted.numUpdatedRows) return true;
  const replaced = await transaction
    .updateTable('media_v2.job_chunks')
    .set({ output: value })
    .where('job_id', '=', id)
    .where('stage', '=', stage)
    .where('chunk_index', '=', index)
    .executeTakeFirstOrThrow();
  if (!replaced.numUpdatedRows)
    throw new MediaError('invalid_chunk', 'Chunk is absent from the saved plan');
  return false;
}

function resultFields(
  row: Pick<
    ResultRow,
    | 'id'
    | 'external_id'
    | (typeof inputColumns)[number]
    | 'fingerprint'
    | 'created_at'
    | 'completed_at'
    | 'reused_from'
  >,
) {
  return {
    id: row.id,
    mediaId: row.external_id,
    request: readRequest(row),
    media: readDetails(row),
    fingerprint: row.fingerprint,
    createdAt: row.created_at.toISOString(),
    completedAt: row.completed_at.toISOString(),
    ...(row.reused_from ? { cachedFrom: row.reused_from } : {}),
  };
}
function resultDocument(row: ResultRow) {
  return {
    ...resultFields(row),
    result: { ...row.output, ...(row.provenance ? { provenance: row.provenance } : {}) },
  };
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
  const { provenance, ...output } = record.result;
  await tx
    .insertInto('media_v2.results')
    .values({
      id: job.id,
      owner_id: job.ownerId,
      media_id,
      external_id: record.mediaId,
      ...requestFields(record.request),
      ...detailFields(record.media),
      fingerprint: record.fingerprint,
      created_at: record.createdAt,
      completed_at: record.completedAt,
      reused_from: cachedFrom ?? null,
      result_key: job.preparation?.resultKey ?? null,
      output: JSON.stringify(output),
    })
    .execute();
  await saveReceipt(tx, job.id, provenance);
  await tx
    .deleteFrom('media_v2.job_evidence')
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
  let query = transaction.updateTable('media_v2.jobs').set(state(job)).where('id', '=', job.id);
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
    return this.db.transaction().execute(async (transaction) => {
      const inserted = await transaction
        .insertInto('media_v2.jobs')
        .values({
          id: job.id,
          owner_id: job.ownerId,
          idempotency_key: job.idempotencyKey ?? null,
          submitted_hash: job.submittedHash ?? null,
          ...requestFields(job.request),
          created_at: job.createdAt,
          ...state(job),
        })
        .onConflict((conflict) => conflict.columns(['owner_id', 'idempotency_key']).doNothing())
        .returning('id')
        .executeTakeFirst();
      const row = inserted
        ? undefined
        : await jobReads(transaction, job.ownerId)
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
        if (job.plan) await insertPlan(transaction, job.id, 'answer', job.plan);
        if (job.preparation?.speechPlan)
          await insertPlan(transaction, job.id, 'speech', job.preparation.speechPlan);
        for (const stage of ['speech', 'answer'] as const) {
          for (const [index, output] of Object.entries(
            stage === 'speech' ? (job.speechChunks ?? {}) : job.chunks,
          ))
            await putChunk(transaction, job.id, Number(index), output, stage);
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
      .selectFrom('media_v2.jobs')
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
    const row = await jobReads(this.db, ownerId).where('jobs.id', '=', id).executeTakeFirst();
    return row ? readSnapshot(row) : null;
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
    let query = jobReads(this.db, ownerId);
    if (input.status) query = query.where('jobs.status', '=', input.status);
    const rows = await query
      .orderBy('jobs.created_at', 'desc')
      .orderBy('jobs.id', 'desc')
      .limit(Math.max(1, Math.min(100, Math.floor(input.limit))))
      .execute();
    return rows.map(readSnapshot);
  }

  async claim(_now: number, leaseMs: number): Promise<Lease | null> {
    return this.db.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom('media_v2.jobs as jobs')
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
      const job = await loadHeader(transaction, row);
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
      .selectFrom('media_v2.results as results')
      .selectAll()
      .select(receiptProjection)
      .where('owner_id', '=', ownerId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? processedMediaSchema.parse(resultDocument(row)) : null;
  }
  async history(ownerId: string, input: ListHistory): Promise<HistoryPage> {
    let query = this.db
      .selectFrom('media_v2.results as results')
      .select(receiptProjection)
      .select([
        'id',
        'external_id',
        ...inputColumns,
        'fingerprint',
        'created_at',
        'completed_at',
        'reused_from',
        sql<string>`left(output->>'text',240)`.as('preview'),
      ])
      .where('owner_id', '=', ownerId);
    if (input.before) {
      const cursor = this.db
        .selectFrom('media_v2.results')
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
      .selectFrom('media_v2.results as results')
      .innerJoin('media_v2.media as media', 'media.id', 'results.media_id')
      .selectAll('results')
      .select(receiptProjection)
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
        .selectFrom('media_v2.results')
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
          .updateTable('media_v2.jobs')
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
      await this.uploads?.completed(transaction, job);
    });
  }

  async savePreparation(
    id: string,
    token: string,
    preparation: Preparation,
    _now: number,
  ): Promise<void> {
    await this.fenced(id, token, async (job, _time, tx) => {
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
      if (!prior?.speechPlan && preparation.speechPlan)
        await insertPlan(tx, id, 'speech', preparation.speechPlan);
      job.preparation = preparation;
      job.sourceFingerprint = preparation.fingerprint;
      job.plannedMedia = preparation.details;
      await ensureMedia(tx, job, preparation.media);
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
        .selectFrom('media_v2.jobs as jobs')
        .selectAll()
        .where('id', '=', id)
        .where('status', '=', 'running')
        .where('lease_token', '=', token)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw new LeaseLostError();
      const job = await loadHeader(transaction, row);
      const now = await readClock(transaction, this.clock);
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
        .selectFrom('media_v2.jobs')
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
        .updateTable('media_v2.jobs')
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
    sourceFingerprint: string | null,
    _now: number,
    media?: ProcessedMediaDetails,
  ): Promise<void> {
    await this.fenced(id, token, async (job, _time, tx) => {
      if (
        (job.preparation || job.plan || job.sourceFingerprint !== null) &&
        job.sourceFingerprint !== sourceFingerprint
      ) {
        throw new MediaError('source_changed', 'Source changed since the previous attempt');
      }
      // One set of detail columns holds both, so the plan must describe the prepared media.
      if (job.preparation && media && !isDeepStrictEqual(media, job.preparation.details))
        throw new MediaError('source_changed', 'Planned media differs from the saved preparation');
      if (job.plan !== null && !isDeepStrictEqual(job.plan, plan)) {
        throw new MediaError('plan_changed', 'Chunk plan changed since the previous attempt');
      }
      if (job.plan === null) {
        await insertPlan(tx, id, 'answer', plan);
        job.interruptedAttempts = 0;
      }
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
    stage: 'speech' | 'answer' = 'answer',
  ): Promise<void> {
    // A checkpoint touches one indexed chunk row, so it locks the parent without reloading the plan.
    await this.db.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom('media_v2.jobs')
        .select('lease_expires_at')
        .where('id', '=', id)
        .where('status', '=', 'running')
        .where('lease_token', '=', token)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw new LeaseLostError();
      const now = await readClock(transaction, this.clock);
      if (Number(row.lease_expires_at) <= now) throw new LeaseLostError();
      const fresh = await putChunk(transaction, id, index, output, stage);
      const written = await transaction
        .updateTable('media_v2.jobs')
        .set({
          updated_at: new Date(now).toISOString(),
          ...(fresh ? { interrupted_attempts: 0 } : {}),
          ...(fresh && stage === 'answer'
            ? { completed_chunks: sql<number>`completed_chunks + 1` }
            : {}),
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
      const row = await jobReads(transaction, ownerId)
        .where('jobs.id', '=', id)
        .forUpdate('jobs')
        .executeTakeFirst();
      if (!row) throw new MediaError('not_found', 'Job not found');
      if (row.status !== 'failed')
        throw new MediaError('conflict', 'Only failed jobs can be retried');
      const job = await loadHeader(transaction, row);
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
      return jobSnapshot({ ...job, completedSpeechChunks: row.completedSpeechChunks ?? 0 });
    });
  }
}
