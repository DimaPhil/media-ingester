import { resolve4 } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { isPublicAddress } from '@media-ingest/adapters';

/** Client metadata is fetched over IPv4 only, with the shared special-purpose address policy. */
export function isPublicIpv4(address: string): boolean {
  return isIP(address) === 4 && isPublicAddress(address);
}

export function metadataUrl(clientId: string): URL {
  const url = new URL(clientId);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname === '/' ||
    (url.port && url.port !== '443') ||
    isIP(url.hostname) ||
    url.hostname === 'localhost' ||
    url.hostname.endsWith('.local')
  ) {
    throw new Error('Client metadata must be an HTTPS URL with a path on a public host');
  }
  return url;
}

/** Public IPv4-only, DNS-pinned, no redirects, bounded response and timeout. */
export async function fetchClientMetadata(clientId: string): Promise<unknown> {
  const url = metadataUrl(clientId);
  const addresses = await resolve4(url.hostname);
  if (addresses.length === 0 || !addresses.every(isPublicIpv4)) {
    throw new Error('Client metadata host is not public');
  }
  const address = addresses[0]!;
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        headers: { accept: 'application/json' },
        family: 4,
        lookup: (_hostname, _options, callback) => callback(null, address, 4),
      },
      (res) => {
        if (
          res.statusCode !== 200 ||
          !res.headers['content-type']?.toLowerCase().includes('application/json')
        ) {
          res.resume();
          reject(new Error('Client metadata must return JSON with status 200'));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 65536) {
            req.destroy(new Error('Client metadata exceeds 64 KiB'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error('Invalid client metadata JSON'));
          }
        });
        res.on('error', reject);
      },
    );
    const timer = setTimeout(
      () => req.destroy(new Error('Client metadata request timed out')),
      5000,
    );
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end();
  });
}
