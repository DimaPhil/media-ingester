import {
  jobSchema,
  requestSchema,
  type ErrorDetails,
  type JobError,
  type JobStage,
  type JobView,
  type MediaRequest,
  type NextStep,
} from '@media-ingest/contracts';
import { MediaError } from './errors.js';
import type { JobRecord, JobSnapshot } from './ports.js';
export type { RunningStage } from './ports.js';

/** Drops the worker-only fields that reads do not return. */
export function jobSnapshot(
  job: Omit<JobRecord, 'chunks'> &
    Partial<Pick<JobRecord, 'chunks'>> & {
      completedSpeechChunks?: number;
    },
): JobSnapshot {
  const {
    chunks: _chunks,
    speechChunks,
    completedSpeechChunks,
    pins: _pins,
    preparation,
    plan: _plan,
    plannedMedia: _media,
    finalization: _finalization,
    ...snapshot
  } = job;
  if (snapshot.request.kind === 'transcription' && preparation?.speechPlan) {
    snapshot.totalChunks = preparation.speechPlan.length;
    snapshot.completedChunks = completedSpeechChunks ?? Object.keys(speechChunks ?? {}).length;
  }
  return snapshot;
}

const MAX_DETAILS = 24;
const MAX_DETAIL_STRING = 200;
const detailKey = /^[A-Za-z][\w.]{0,63}$/;
// Defense in depth: a detail never carries an address, which could hold a token or private path.
const looksLikeUrl = /[a-z][a-z\d+.-]*:\/\//i;

/** Keeps flat primitive diagnostics only; drops URLs and truncates long strings. */
export function sanitizeDetails(details: Record<string, unknown>): ErrorDetails | undefined {
  const clean: ErrorDetails = {};
  let count = 0;
  for (const [key, value] of Object.entries(details)) {
    if (count >= MAX_DETAILS || !detailKey.test(key) || value === undefined) continue;
    if (typeof value === 'string') {
      if (looksLikeUrl.test(value)) continue;
      clean[key] = value.slice(0, MAX_DETAIL_STRING);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) continue;
      clean[key] = value;
    } else if (typeof value === 'boolean' || value === null) clean[key] = value;
    else continue;
    count++;
  }
  return count ? clean : undefined;
}

/**
 * How a child process ended, from the adapters' `CommandError`, matched by name like the logs do
 * so the SDK does not depend on the adapters. Arguments are never kept; `stderrTail` is the
 * adapter's sanitized end of stderr, without addresses, paths or tokens.
 */
function commandDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error) || error.name !== 'CommandError') return {};
  const { tool, exitCode, signal, timedOut, missing, errorCode, stderrTail } = error as Error &
    Record<string, unknown>;
  return {
    tool: typeof tool === 'string' && /^[\w.-]{1,40}$/u.test(tool) ? tool : undefined,
    exitCode: typeof exitCode === 'number' ? exitCode : undefined,
    signal: typeof signal === 'string' ? signal : undefined,
    timedOut: typeof timedOut === 'boolean' ? timedOut : undefined,
    missing: missing === true ? true : undefined,
    errorCode: typeof errorCode === 'string' ? errorCode : undefined,
    stderr: typeof stderrTail === 'string' && stderrTail ? stderrTail : undefined,
  };
}

/** Error classes that mean a programming or validation error: the same input fails again. */
const deterministicNames = new Set([
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'ZodError',
]);
/** Node codes for an invalid call rather than a failing system. */
const deterministicCodes = /^ERR_(?:OUT_OF_RANGE|INVALID_|CHILD_PROCESS_STDIO_MAXBUFFER)/;
const resourceExhausted =
  /No space left on device|Cannot allocate memory|Resource temporarily unavailable|Too many open files/i;

/**
 * Whether a tool's stderr says the machine ran out of disk, memory or file handles: the input may
 * be fine and another attempt may succeed.
 */
export function ranOutOfResources(stderr: string): boolean {
  return resourceExhausted.test(stderr);
}

/**
 * Whether an unclassified failure may pass on another attempt. Deterministic for the input, and
 * so not retryable: a tool that exited with a non-zero code (unless it ran out of disk or memory),
 * a tool that could not be started or rejected its options, and validation or programming errors.
 * Still retryable: a tool killed by a signal or its time limit (memory pressure, load), system
 * and driver errors (connection resets, pool timeouts) and anything unrecognized.
 */
function transientFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  const code = (error as { code?: unknown }).code;
  if (error.name === 'CommandError') {
    const failure = error as Error & {
      exitCode?: unknown;
      missing?: unknown;
      timedOut?: unknown;
      errorCode?: unknown;
      stderr?: unknown;
    };
    if (failure.missing === true) return false;
    if (failure.timedOut === true) return true;
    if (typeof failure.exitCode === 'number')
      return typeof failure.stderr === 'string' && ranOutOfResources(failure.stderr);
    return !(typeof failure.errorCode === 'string' && deterministicCodes.test(failure.errorCode));
  }
  if (typeof code === 'string' && deterministicCodes.test(code)) return false;
  return !deterministicNames.has(error.name);
}

/**
 * Durable failure for a job: a `MediaError` keeps its code and gains the worker's context; any
 * other error is `processing_failed` with its class name, how a child process ended and whether
 * another attempt can help.
 */
export function describeFailure(error: unknown, context: Record<string, unknown>): JobError {
  if (error instanceof MediaError) {
    const details = sanitizeDetails({ ...context, ...error.details });
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(details ? { details } : {}),
    };
  }
  const errorName =
    error instanceof Error ? error.name : typeof error === 'object' ? 'UnknownError' : typeof error;
  const command = commandDetails(error);
  const details = sanitizeDetails({ ...context, errorName, ...command });
  return {
    code: 'processing_failed',
    // A CommandError message names only the tool and how it ended, never arguments or output.
    message: command.tool
      ? `Media processing failed: ${(error as Error).message}`
      : 'Media processing failed; check server logs',
    retryable: transientFailure(error),
    ...(details ? { details } : {}),
  };
}

/** Suggested seconds between `get` calls for an active job. */
const pollAfterSeconds: Record<Exclude<JobStage, 'completed' | 'failed'>, number> = {
  queued: 5,
  resolving: 10,
  downloading: 15,
  inspecting: 10,
  planning: 15,
  processing: 30,
  transcribing: 20,
  framing: 10,
  writing: 20,
  rendering: 5,
  synthesizing: 20,
  translating: 15,
};

/** Codes that point at the selected model provider rather than the source or the service. */
function providerFailure(error: JobError): boolean {
  const { code, details } = error;
  return (
    code.startsWith('provider_') ||
    code.startsWith('subscription_') ||
    code === 'invalid_provider_output' ||
    (code === 'processing_failed' &&
      ['processing', 'writing', 'synthesizing', 'translating'].includes(String(details?.stage)))
  );
}
/**
 * Non-retryable failures caused by the input, with why the same source fails again. Retryable
 * source failures (`source_unavailable` for 429/5xx or a network error, `source_timeout`) get
 * a retry step instead. `source_not_configured` names a server setting, so no call can fix it.
 */
const sourceFailures: Readonly<Record<string, string>> = {
  invalid_input: 'Check or replace the input; the same source fails the same way',
  invalid_source: 'Check or replace the input; the same source fails the same way',
  invalid_media: 'Check or replace the input; the same media fails the same way',
  unsupported_source: 'Use a supported source; this address is not accepted',
  media_too_large: 'Use shorter or smaller media; this source exceeds the size or chunk limit',
  source_not_found: 'The media was not found or was removed; check the address',
  source_auth_required:
    'The source requires sign-in or permission the server lacks; use a public source',
  source_unavailable: 'The source refused the request; check the address or replace the input',
};

function stageOf(job: JobView): JobStage {
  if (job.status !== 'running') return job.status;
  return job.stage && !['queued', 'completed', 'failed'].includes(job.stage)
    ? job.stage
    : job.totalChunks > 0
      ? 'processing'
      : 'resolving';
}

function activeSteps(job: JobView, stage: JobStage): NextStep[] {
  if (stage === 'completed' || stage === 'failed') return [];
  const progress =
    (stage === 'processing' || stage === 'transcribing') && job.totalChunks
      ? ` (${job.completedChunks}/${job.totalChunks} chunks done)`
      : '';
  return [
    {
      operation: 'get',
      input: { id: job.id },
      reason: `Job is ${stage}${progress}; poll until it completes or fails`,
      pollAfterSeconds: pollAfterSeconds[stage],
    },
  ];
}

function failedSteps(
  job: JobView,
  error: JobError,
  alternatives: readonly MediaRequest['provider'][],
): NextStep[] {
  const steps: NextStep[] = [];
  if (error.retryable)
    steps.push({
      operation: 'retry',
      input: { id: job.id },
      reason: job.completedChunks
        ? `Failure may be transient; retry reuses ${job.completedChunks} completed chunk${job.completedChunks === 1 ? '' : 's'}`
        : 'Failure may be transient; retry the job',
    });
  else if (error.code === 'attempts_exhausted')
    steps.push({
      operation: 'retry',
      input: { id: job.id },
      reason:
        'The job was interrupted repeatedly, for example by restarts or a crash; check server health, then retry, which resets the count and reuses completed chunks',
    });
  const { model, ...withoutModel } = job.request;
  if (error.code === 'subscription_model_unavailable' && model)
    steps.push({
      operation: 'submit',
      input: { request: withoutModel },
      reason: `Model ${model} is not in this subscription account's catalog; submit without a model to use the server default`,
    });
  const alternative = alternatives.find(
    (provider) =>
      provider !== job.request.provider &&
      requestSchema.safeParse({ ...withoutModel, provider }).success,
  );
  if (providerFailure(error) && alternative) {
    steps.push({
      operation: 'submit',
      input: { request: { ...withoutModel, provider: alternative } },
      reason: `Process with ${alternative} instead; uses that provider's quota`,
    });
  }
  if (!error.retryable && error.code === 'source_changed')
    steps.push({
      operation: 'submit',
      input: { request: job.request },
      reason: 'Source changed since the saved chunks; submit a new job',
    });
  else if (!error.retryable && Object.hasOwn(sourceFailures, error.code))
    steps.push({
      operation: 'resolve',
      input: { source: job.request.source },
      reason: sourceFailures[error.code]!,
    });
  return steps;
}

/**
 * Public job view: strips persistence fields, derives the stage and attaches suggested next
 * calls. Completed jobs carry none; their result is self-contained.
 */
export function jobView(
  job: JobSnapshot | JobView,
  alternatives: readonly MediaRequest['provider'][] = [],
): JobView {
  const view = jobSchema.parse(job);
  const stage = stageOf(view);
  delete view.nextSteps;
  const steps = activeSteps(view, stage);
  if (view.error) {
    delete view.error.nextSteps;
    if (view.status === 'failed') {
      const next = failedSteps(view, view.error, alternatives);
      if (next.length) view.error.nextSteps = next;
    }
  }
  return { ...view, stage, ...(steps.length ? { nextSteps: steps } : {}) };
}
