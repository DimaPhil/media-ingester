import type { JobError } from '@media-ingest/contracts';
import { MediaError, type JobLifecycleEvent } from '@media-ingest/sdk';

/** System, driver and SQLSTATE codes such as ECONNRESET, ENOSPC, CONNECT_TIMEOUT or 57P01. */
const systemCode = /^[A-Z0-9_]{2,40}$/u;

function codeOf(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('code' in value)) return undefined;
  return typeof value.code === 'string' && systemCode.test(value.code) ? value.code : undefined;
}

/**
 * How a child process ended, from the adapters' `CommandError`, which keeps arguments and output
 * out of its fields. Matched by name so the log format does not depend on the adapter build.
 */
function commandFields(error: unknown): Record<string, string | boolean> {
  if (!(error instanceof Error) || error.name !== 'CommandError') return {};
  const { tool, exitCode, timedOut, missing } = error as Error & Record<string, unknown>;
  return {
    ...(typeof tool === 'string' && /^[\w.-]{1,40}$/u.test(tool) ? { tool } : {}),
    ...(typeof exitCode === 'number' ? { exitCode: String(exitCode) } : {}),
    ...(typeof timedOut === 'boolean' ? { timedOut } : {}),
    ...(typeof missing === 'boolean' ? { missing } : {}),
  };
}

/**
 * Loggable fields of any failure. `MediaError` codes and messages are written by this service and
 * are kept. Other errors contribute only their class name and a system or driver error code (from
 * the error or its cause), never their message, which can carry URLs, stderr, tokens or provider
 * bodies.
 */
export function errorFields(error: unknown): Record<string, string | boolean> {
  const errorName = error instanceof Error ? error.name : 'UnknownError';
  if (error instanceof MediaError)
    return { errorName, code: error.code, message: error.message, retryable: error.retryable };
  const errorCode = codeOf(error) ?? (error instanceof Error ? codeOf(error.cause) : undefined);
  return { errorName, ...(errorCode ? { errorCode } : {}), ...commandFields(error) };
}

/** One JSON line for an operational failure outside a job: worker loop, maintenance, request. */
export function operationalErrorLog(
  event: string,
  error: unknown,
  context: Record<string, string> = {},
): string {
  return JSON.stringify({ level: 'error', event, ...context, ...errorFields(error) });
}

/**
 * One JSON line per failed attempt. `failure` is the recorded public error: code, retryable and
 * sanitized details (stage, attempt, provider, model, chunk range, finish reason, HTTP status,
 * token usage, parse position). Only `MediaError` messages, which this service writes, are
 * included; other errors contribute their class name and system error code. No content, tokens or
 * source URLs.
 */
export function jobFailureLog(jobId: string, error: unknown, failure: JobError): string {
  const { errorName, errorCode, message } = errorFields(error);
  return JSON.stringify({
    level: 'error',
    event: 'job_failed',
    jobId,
    code: failure.code,
    retryable: failure.retryable,
    errorName,
    ...(errorCode ? { errorCode } : {}),
    ...(message ? { message } : {}),
    ...failure.details,
  });
}

/** One JSON line for a content-free job lifecycle milestone (claimed, stage, completed, lease_lost, canceled). */
export function jobEventLog(event: JobLifecycleEvent): string {
  const { type, ...fields } = event;
  return JSON.stringify({
    level: type === 'lease_lost' ? 'warn' : 'info',
    event: `job_${type}`,
    ...fields,
  });
}
