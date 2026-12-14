import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { MediaError } from '@media-ingest/sdk';
import { isPublicAddress } from './address-policy.js';
import { retryAfterMs } from './retry-after.js';
import {
  isNetworkFailure,
  mediaTooLarge,
  sourceHttpError,
  sourceNetworkError,
} from './source-errors.js';

export { isPublicAddress } from './address-policy.js';

export async function publicUrl(
  uri: string,
): Promise<{ url: URL; address: string; family: number }> {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new MediaError('invalid_input', 'Source URL must be absolute');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new MediaError('invalid_input', 'Source requires an HTTP(S) URL without credentials');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: { address: string; family: number }[];
  try {
    addresses = isIP(hostname)
      ? [{ address: hostname, family: isIP(hostname) }]
      : await lookup(hostname, { all: true });
  } catch (error) {
    throw sourceNetworkError(error);
  }
  if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address)))
    throw new MediaError(
      'invalid_input',
      'Private and reserved network destinations are forbidden',
    );
  return { url, ...addresses[0]! };
}
export async function safeRequest(
  uri: string,
  options: { signal: AbortSignal; method?: 'GET' | 'HEAD'; maxRedirects?: number },
): Promise<IncomingMessage> {
  let current = uri;
  for (let redirects = 0; redirects <= (options.maxRedirects ?? 5); redirects++) {
    options.signal.throwIfAborted();
    const { url, address, family } = await publicUrl(current);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        url,
        {
          method: options.method ?? 'GET',
          signal: options.signal,
          family,
          lookup: (_hostname, _options, callback) => callback(null, address, family),
          headers: { 'user-agent': 'media-ingest/1' },
        },
        resolve,
      );
      request.on('error', (error) => reject(sourceNetworkError(error, options.signal)));
      request.end();
    });
    if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && response.headers.location) {
      response.resume();
      current = new URL(response.headers.location, url).href;
      continue;
    }
    if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
      response.resume();
      const retryAfter = response.headers['retry-after'];
      throw sourceHttpError(response.statusCode ?? 0, undefined, retryAfterMs(retryAfter));
    }
    return response;
  }
  throw new MediaError('source_unavailable', 'Source redirected too many times', false, {
    reason: 'too_many_redirects',
  });
}
export async function saveStream(
  stream: NodeJS.ReadableStream,
  destination: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ path: string; fingerprint: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) return callback(mediaTooLarge(maxBytes));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(stream, limit, createWriteStream(destination, { mode: 0o600 }), { signal });
    return { path: destination, fingerprint: hash.digest('hex') };
  } catch (error) {
    // A dropped connection mid-body is a source failure; local write errors stay as they are.
    throw isNetworkFailure(error) ? sourceNetworkError(error, signal) : error;
  }
}
