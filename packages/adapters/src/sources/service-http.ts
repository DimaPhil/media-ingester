import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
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

type ServiceRequest = Omit<RequestInit, 'headers'> & {
  signal: AbortSignal;
  headers?: Record<string, string>;
};

const STALLED_BODY_MS = 5 * 60_000;
const bodiless = new Set([204, 205, 304]);

/**
 * A GET for a service that queues requests before answering. Built-in `fetch` gives up after five
 * minutes without headers, and asking again joins the back of the queue; here only `signal` limits
 * that wait. A body that stalls still fails after five minutes. Redirects are returned, never
 * followed, so credentials stay with the service.
 */
export function queuedFetch(
  url: string,
  { signal, headers = {} }: ServiceRequest,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
    request(target, { signal, headers }, (response) => {
      response.setTimeout(STALLED_BODY_MS, () =>
        response.destroy(Object.assign(new Error('Response stalled'), { code: 'ETIMEDOUT' })),
      );
      const status = response.statusCode ?? 502;
      const retryAfter = response.headers['retry-after'];
      if (bodiless.has(status)) response.resume();
      resolve(
        new Response(
          bodiless.has(status) ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>),
          { status, headers: retryAfter ? { 'retry-after': retryAfter } : {} },
        ),
      );
    })
      .on('error', reject)
      .end();
  });
}

/**
 * Fetches from a fixed service endpoint; `service` names it in service-written messages. With
 * `classify`, an error answer's problem type can select a more specific failure.
 * `transport` replaces `fetch`, e.g. with `queuedFetch`.
 */
export async function checkedFetch(
  url: string,
  init: ServiceRequest,
  service = 'Source service',
  classify?: ProblemClassifier,
  transport: (url: string, init: ServiceRequest) => Promise<Response> = fetch,
): Promise<Response> {
  let response: Response;
  try {
    response = await transport(url, { ...init, redirect: 'error' });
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
  return saveStream(Readable.from(chunks()), path, maxBytes, signal);
}
