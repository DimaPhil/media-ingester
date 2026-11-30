import { Readable } from 'node:stream';
import { MediaError } from '@media-ingest/sdk';
import { retryAfterMs } from '../retry-after.js';
import { saveStream } from '../safe-fetch.js';
import { sourceHttpError, sourceNetworkError } from '../source-errors.js';
import type { DownloadTarget } from './download.js';

export function sourceUrl(uri: string): URL {
  try {
    return new URL(uri);
  } catch {
    throw new MediaError('invalid_input', 'Source URL must be absolute');
  }
}

/**
 * Classifies a service's own error answer from its status and RFC 9457 problem `type`; returns
 * undefined to fall back to the generic status mapping.
 */
export type ProblemClassifier = (
  status: number,
  type: string | undefined,
) => MediaError | undefined;

/** The problem `type` of an error answer, if it is JSON; the body is never kept otherwise. */
async function problemType(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    const type = body && typeof body === 'object' && 'type' in body ? body.type : undefined;
    return typeof type === 'string' ? type : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetches from a fixed service endpoint; `service` names it in service-written messages. With
 * `classify`, an error answer's problem type can select a more specific failure.
 */
export async function checkedFetch(
  url: string,
  init: RequestInit & { signal: AbortSignal },
  service = 'Source service',
  classify?: ProblemClassifier,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: 'error' });
  } catch (error) {
    throw sourceNetworkError(error, init.signal, service);
  }
  if (!response.ok) {
    const classified = classify?.(response.status, await problemType(response));
    await response.body?.cancel().catch(() => undefined);
    init.signal.throwIfAborted();
    if (classified) throw classified;
    throw sourceHttpError(
      response.status,
      service,
      retryAfterMs(response.headers.get('retry-after')),
    );
  }
  return response;
}

/**
 * Parses a service's JSON answer; a malformed body is a source failure, not a code bug. A body
 * read cut short by `signal` (cancellation, deadline, lost lease) propagates unchanged.
 */
export async function serviceJson<T>(
  response: Response,
  service: string,
  signal: AbortSignal,
): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch (error) {
    if (signal.aborted) throw error;
    throw new MediaError('source_unavailable', `${service} returned malformed JSON`, true, {
      reason: 'invalid_response',
    });
  }
}

export async function saveResponse(
  response: Response,
  { path, maxBytes }: DownloadTarget,
  signal: AbortSignal,
  service = 'Source service',
) {
  if (!response.body)
    throw new MediaError('source_unavailable', `${service} returned an empty body`, true, {
      reason: 'empty_body',
    });
  const reader = response.body.getReader();
  async function* chunks() {
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        yield next.value;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  await saveStream(Readable.from(chunks()), path, maxBytes, signal);
  return path;
}
