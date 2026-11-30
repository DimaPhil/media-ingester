import { Readable } from 'node:stream';
import { MediaError } from '@media-ingest/sdk';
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

/** Fetches from a fixed service endpoint; `service` names it in service-written messages. */
export async function checkedFetch(
  url: string,
  init: RequestInit & { signal: AbortSignal },
  service = 'Source service',
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: 'error' });
  } catch (error) {
    throw sourceNetworkError(error, init.signal, service);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw sourceHttpError(response.status, service);
  }
  return response;
}

/** Parses a service's JSON answer; a malformed body is a source failure, not a code bug. */
export async function serviceJson<T>(response: Response, service: string): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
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
