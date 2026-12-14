import { z } from 'zod';
import { MediaError } from '@media-ingest/sdk';

export interface PublicError {
  code: string;
  message: string;
  retryable: boolean;
  issues?: Array<{ path: PropertyKey[]; message: string }>;
}

export type ErrorStatus = 400 | 403 | 404 | 409 | 413 | 500 | 501 | 502 | 503 | 504;

/** HTTP status for a service error code; the body's `code` carries the precise cause. */
function mediaErrorStatus(code: string): ErrorStatus {
  if (code === 'not_found' || code === 'source_not_found') return 404;
  if (code === 'forbidden') return 403;
  if (code === 'payload_too_large' || code === 'media_too_large') return 413;
  if (code.includes('conflict')) return 409;
  if (code.endsWith('_timeout')) return 504;
  // The server lacks a setting or capability the request needs; the caller cannot fix it.
  if (code.endsWith('_not_configured') || code.endsWith('_configuration')) return 503;
  if (code.startsWith('unsupported_')) return 501;
  // A source or provider failed upstream of this service.
  if (code.endsWith('_unavailable') || code.endsWith('_auth_required')) return 502;
  return 400;
}

/**
 * The public form of any failure, shared by REST and MCP. Only `MediaError` messages, which this
 * service writes, and schema issue paths reach the caller. `report` marks failures that are not
 * service-classified and therefore belong in the server log.
 */
export function publicError(error: unknown): {
  status: ErrorStatus;
  error: PublicError;
  report: boolean;
} {
  if (error instanceof z.ZodError)
    return {
      status: 400,
      error: {
        code: error.issues.some(
          (issue) => issue.path[0] === 'request' && issue.code === 'invalid_union',
        )
          ? 'invalid_request'
          : 'invalid_input',
        message: 'Input did not match the operation schema',
        retryable: false,
        issues: error.issues.map(({ path, message }) => ({ path, message })),
      },
      report: false,
    };
  if (error instanceof MediaError)
    return {
      status: mediaErrorStatus(error.code),
      error: { code: error.code, message: error.message, retryable: error.retryable },
      report: false,
    };
  return {
    status: 500,
    error: { code: 'internal_error', message: 'Unexpected server error', retryable: true },
    report: true,
  };
}
