import { isDeepStrictEqual } from 'node:util';
import { jobSchema, processedMediaDetailsSchema } from '@media-ingest/contracts';
import { z } from 'zod';
import {
  chunkOutputSchema,
  chunkSchema,
  evidenceManifestSchema,
  finalizationSchema,
  planSettingsSchema,
  preparationSchema,
  type Preparation,
} from './documents.js';
import { MediaError } from './errors.js';
import type { Chunk, JobRecord, Evidence } from './ports.js';

const terminalOrQueuedStages = new Set(['queued', 'completed', 'failed']);
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const evidenceSchema = z
  .strictObject({
    id: z.uuid(),
    kind: z.enum(['transcript', 'scenes', 'periodic']),
    inputKey: digestSchema,
    outputDigest: digestSchema,
    manifest: evidenceManifestSchema,
    expiresAt: z.int(),
    reusable: z.boolean(),
  })
  .refine((value) => (value.kind === 'transcript') === (value.manifest.transcript !== undefined));
const detailsSchema = processedMediaDetailsSchema.strict();

function invariant(condition: boolean, message: string): asserts condition {
  if (!condition) throw new MediaError('invalid_state', message);
}

export function assertSamePreparation(prior: Preparation | undefined, next: Preparation): void {
  invariant(preparationSchema.safeParse(next).success, 'Invalid preparation');
  if (!prior) return;
  if (!isDeepStrictEqual(prior.media, next.media) || prior.fingerprint !== next.fingerprint)
    throw new MediaError('source_changed', 'Source changed since preparation');
  if (
    prior.route !== next.route ||
    prior.captionKey !== next.captionKey ||
    prior.fallbackReason !== next.fallbackReason ||
    (prior.speechPlan && !isDeepStrictEqual(prior.speechPlan, next.speechPlan)) ||
    (prior.resultKey && prior.resultKey !== next.resultKey)
  )
    throw new MediaError('plan_changed', 'Preparation changed since it was saved');
}

export function selectEvidence(
  candidate: Evidence,
  current: Evidence | undefined,
  pinned: Evidence | undefined,
  force: boolean,
  now: number,
  replaceId?: string,
  retired?: Evidence,
): Evidence {
  invariant(evidenceSchema.safeParse(candidate).success, 'Invalid evidence');
  if (pinned) {
    if (
      pinned.kind !== candidate.kind ||
      pinned.inputKey !== candidate.inputKey ||
      pinned.outputDigest !== candidate.outputDigest
    )
      throw new MediaError('source_changed', 'Evidence differs from the pinned version');
    if (pinned.id !== replaceId) return pinned;
  }
  const bytes =
    Buffer.byteLength(JSON.stringify(candidate.manifest)) +
    candidate.manifest.blobs.reduce((size, blob) => size + blob.sizeBytes, 0);
  const reusable = candidate.reusable && bytes <= 32 * 1024 * 1024;
  if (reusable && !force) {
    for (const version of [current, retired]) {
      if (
        version &&
        version.id !== replaceId &&
        version.expiresAt > now &&
        version.outputDigest === candidate.outputDigest
      )
        return version;
    }
  }
  if (candidate.expiresAt <= now)
    throw new MediaError('evidence_expired', 'Evidence expired before publication', true);
  return { ...candidate, reusable, expiresAt: Math.min(candidate.expiresAt, now + 86_400_000) };
}

/**
 * Verifies chunk-plan geometry: contiguous indices starting at 0, positive bounded spans,
 * and keep ranges that partition `[0, durationMs]` with no gaps or overlaps.
 */
export function assertChunkPlanInvariants(
  plan: readonly Chunk[],
  durationMs?: number,
  chunkDurationMs?: number,
): void {
  invariant(plan.length > 0, 'Chunk plan must contain at least one chunk');
  let coveredUntil = 0;
  for (let i = 0; i < plan.length; i++) {
    const chunk = plan[i]!;
    invariant(chunkSchema.safeParse(chunk).success, `Invalid chunk ${i}`);
    invariant(chunk.index === i, `Chunk index ${chunk.index} does not match position ${i}`);
    invariant(
      Number.isFinite(chunk.startMs) &&
        Number.isFinite(chunk.endMs) &&
        chunk.startMs >= 0 &&
        chunk.endMs > chunk.startMs,
      `Chunk ${i} has invalid span [${chunk.startMs}, ${chunk.endMs}]`,
    );
    if (durationMs !== undefined) {
      invariant(
        chunk.endMs <= durationMs,
        `Chunk ${i} end ${chunk.endMs} exceeds media duration ${durationMs}`,
      );
    }
    if (chunkDurationMs !== undefined) {
      invariant(
        chunk.endMs - chunk.startMs <= chunkDurationMs,
        `Chunk ${i} duration ${chunk.endMs - chunk.startMs} exceeds limit ${chunkDurationMs}`,
      );
    }
    const keepStart = chunk.keepStartMs ?? chunk.startMs;
    const keepEnd = chunk.keepEndMs ?? chunk.endMs;
    invariant(
      keepStart >= chunk.startMs && keepEnd <= chunk.endMs && keepEnd > keepStart,
      `Chunk ${i} keep range [${keepStart}, ${keepEnd}] lies outside [${chunk.startMs}, ${chunk.endMs}]`,
    );
    invariant(
      keepStart === coveredUntil,
      `Chunk ${i} keepStartMs ${keepStart} does not match previous keepEndMs ${coveredUntil}`,
    );
    coveredUntil = keepEnd;
  }
  if (durationMs !== undefined) {
    invariant(
      plan[0]!.startMs === 0 && plan.at(-1)!.endMs === durationMs && coveredUntil === durationMs,
      `Chunk plan keep ranges end at ${coveredUntil} instead of duration ${durationMs}`,
    );
  }
}

/**
 * Runtime state-machine invariants for a durable `JobRecord`. Mirrors and extends the database
 * `CHECK` constraints so illegal status/lease/result/error/chunk combinations fail loudly in both
 * memory and PostgreSQL repositories.
 */
export function assertJobRecordInvariants(job: JobRecord): void {
  assertJobHeaderInvariants(job);
  invariant(
    job.completedChunks === Object.keys(job.chunks).length,
    `Job ${job.id} completedChunks ${job.completedChunks} disagrees with stored chunks`,
  );
  for (const [plan, outputs] of [
    [job.plan, job.chunks],
    [job.preparation?.speechPlan, job.speechChunks ?? {}],
  ] as const) {
    for (const [index, output] of Object.entries(outputs)) {
      invariant(
        plan?.[Number(index)]?.index.toString() === index &&
          chunkOutputSchema.safeParse(output).success,
        `Invalid checkpoint ${index}`,
      );
    }
  }
  for (const [slot, pin] of Object.entries(job.pins ?? {})) {
    invariant(
      job.preparation !== undefined &&
        job.status !== 'completed' &&
        slot.length > 0 &&
        evidenceSchema.safeParse(pin).success,
      `Invalid evidence pin ${slot}`,
    );
  }
}

export function assertJobHeaderInvariants(job: Omit<JobRecord, 'chunks'>): void {
  invariant(jobSchema.safeParse(job).success, `Invalid job ${job.id}`);
  if (job.submittedHash !== undefined)
    invariant(digestSchema.safeParse(job.submittedHash).success, 'Invalid submission hash');
  if (job.settings !== undefined)
    invariant(planSettingsSchema.safeParse(job.settings).success, 'Invalid plan settings');
  if (job.plannedMedia !== undefined)
    invariant(detailsSchema.safeParse(job.plannedMedia).success, 'Invalid media details');
  if (job.finalization !== undefined)
    invariant(finalizationSchema.safeParse(job.finalization).success, 'Invalid finalization');
  if (job.preparation !== undefined) {
    invariant(preparationSchema.safeParse(job.preparation).success, 'Invalid preparation');
    if (job.preparation.speechPlan) assertChunkPlanInvariants(job.preparation.speechPlan);
  }
  const hasLease =
    job.leaseToken !== null && job.leaseExpiresAt !== null && Number.isFinite(job.leaseExpiresAt);
  const noLease = job.leaseToken === null && job.leaseExpiresAt === null;
  invariant(
    job.status === 'running' ? hasLease : noLease,
    `Job ${job.id} lease state disagrees with status ${job.status}`,
  );
  invariant(
    Number.isInteger(job.attempt) && job.attempt >= 0,
    `Job ${job.id} attempt must be a non-negative integer`,
  );
  invariant(
    Number.isInteger(job.completedChunks) &&
      job.completedChunks >= 0 &&
      Number.isInteger(job.totalChunks) &&
      job.totalChunks >= 0 &&
      job.completedChunks <= job.totalChunks,
    `Job ${job.id} chunk counters (${job.completedChunks}/${job.totalChunks}) are inconsistent`,
  );
  if (job.interruptedAttempts !== undefined) {
    invariant(
      Number.isInteger(job.interruptedAttempts) && job.interruptedAttempts >= 0,
      `Job ${job.id} interruptedAttempts must be a non-negative integer`,
    );
  }
  if (job.plan !== null) {
    invariant(
      job.totalChunks === job.plan.length,
      `Job ${job.id} totalChunks ${job.totalChunks} disagrees with plan length ${job.plan.length}`,
    );
    if (job.plan.length > 0 || job.request.kind === 'understanding')
      assertChunkPlanInvariants(job.plan);
  } else invariant(job.totalChunks === 0, 'Missing chunk plan');
  invariant(
    job.cachedFrom === undefined || job.status === 'completed',
    'Only completed jobs may reference cached results',
  );
  switch (job.status) {
    case 'queued':
      invariant(
        job.result === null && job.error === null,
        `Queued job ${job.id} cannot carry a result or error`,
      );
      invariant(
        job.stage === undefined || job.stage === 'queued',
        `Queued job ${job.id} has illegal stage ${job.stage}`,
      );
      break;
    case 'running':
      invariant(
        job.result === null && job.error === null,
        'Running jobs cannot carry results or errors',
      );
      invariant(job.attempt >= 1, `Running job ${job.id} must have attempt >= 1`);
      invariant(
        job.stage === undefined || !terminalOrQueuedStages.has(job.stage),
        `Running job ${job.id} has non-running stage ${job.stage}`,
      );
      break;
    case 'completed':
      invariant(
        job.result !== null && job.error === null,
        `Completed job ${job.id} must have a result and no error`,
      );
      invariant(
        job.stage === undefined || job.stage === 'completed',
        `Completed job ${job.id} has illegal stage ${job.stage}`,
      );
      break;
    case 'failed':
      invariant(
        job.error !== null && job.result === null,
        `Failed job ${job.id} must carry only an error`,
      );
      invariant(
        job.stage === undefined || job.stage === 'failed',
        `Failed job ${job.id} has illegal stage ${job.stage}`,
      );
      break;
    default:
      invariant(false, `Unknown job status: ${job.status satisfies never}`);
  }
}
