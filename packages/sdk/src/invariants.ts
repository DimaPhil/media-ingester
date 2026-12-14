import { MediaError } from './errors.js';
import type { Chunk, JobRecord } from './ports.js';

const terminalOrQueuedStages = new Set(['queued', 'completed', 'failed']);

function invariant(condition: boolean, message: string): asserts condition {
  if (!condition) throw new MediaError('invalid_state', message);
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
  if (job.plan !== null)
    invariant(
      job.completedChunks === Object.keys(job.chunks).length,
      `Job ${job.id} completedChunks ${job.completedChunks} disagrees with stored chunks`,
    );
}

export function assertJobHeaderInvariants(job: Omit<JobRecord, 'chunks'>): void {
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
    if (job.plan.length > 0) assertChunkPlanInvariants(job.plan);
  }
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
      invariant(job.error !== null, `Failed job ${job.id} must carry an error`);
      invariant(
        job.stage === undefined || job.stage === 'failed',
        `Failed job ${job.id} has illegal stage ${job.stage}`,
      );
      break;
    default:
      invariant(false, `Unknown job status: ${job.status satisfies never}`);
  }
}
