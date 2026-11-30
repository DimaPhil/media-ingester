import { MediaError } from '@media-ingest/sdk';

/**
 * Source failures with stable codes. Messages are written here and never include URLs, process
 * output or response bodies; `details` carries only statuses, system codes and fixed reasons. A
 * `Retry-After` hint on a retryable status becomes `details.retryAfterMs` for the worker's backoff.
 */
export function sourceHttpError(
  status: number,
  service = 'Source',
  retryAfterMs?: number,
): MediaError {
  const details = { httpStatus: status };
  if (status === 404 || status === 410)
    return new MediaError('source_not_found', `${service} returned HTTP ${status}`, false, details);
  if (status === 401 || status === 403)
    return new MediaError(
      'source_auth_required',
      `${service} returned HTTP ${status}; the media needs access the server does not have`,
      false,
      details,
    );
  const retryable = status === 408 || status === 429 || status >= 500;
  return new MediaError('source_unavailable', `${service} returned HTTP ${status}`, retryable, {
    ...details,
    ...(retryable && retryAfterMs ? { retryAfterMs } : {}),
  });
}

const transientNetwork = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/** The system or undici code of an error; fetch wraps it in `cause`. */
function networkCode(error: unknown): string | undefined {
  for (let current = error, depth = 0; current && depth < 3; depth++) {
    if (typeof current === 'object' && 'code' in current && typeof current.code === 'string')
      return current.code;
    current = current instanceof Error ? current.cause : undefined;
  }
  return undefined;
}

/** True for a connection that dropped or never opened, as opposed to a local file error. */
export function isNetworkFailure(error: unknown): boolean {
  const code = networkCode(error);
  return code !== undefined && transientNetwork.has(code);
}

/** A connection failure before or during a response. Cancellation propagates unchanged. */
export function sourceNetworkError(
  error: unknown,
  signal?: AbortSignal,
  service = 'Source',
): unknown {
  if (signal?.aborted || error instanceof MediaError) return error;
  const code = networkCode(error);
  if (code === 'ENOTFOUND')
    return new MediaError('source_not_found', `${service} host does not exist`, false, {
      errorCode: code,
    });
  return new MediaError(
    'source_unavailable',
    `${service} connection failed`,
    code === undefined || transientNetwork.has(code),
    {
      errorName: error instanceof Error ? error.name : 'UnknownError',
      ...(code ? { errorCode: code } : {}),
    },
  );
}

export function mediaTooLarge(maxBytes: number): MediaError {
  return new MediaError(
    'media_too_large',
    `Media exceeds the ${maxBytes}-byte download limit`,
    false,
    {
      maxBytes,
    },
  );
}
