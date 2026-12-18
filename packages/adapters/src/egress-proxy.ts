import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { connect, type Socket } from 'node:net';
import { MediaError } from '@media-ingest/sdk';
import { pinnedLookup, resolvePublicAddresses } from './address-policy.js';
import { mediaTooLarge } from './source-errors.js';

export interface EgressProxyOptions {
  maxTransferBytes?: number;
  connectTimeoutMs?: number;
  lookup?: (hostname: string) => Promise<readonly LookupAddress[]>;
}

export interface EgressProxySession {
  readonly url: string;
  readonly policyDenied: boolean;
  readonly transferExceeded: boolean;
  readonly bytesRelayed: number;
  readonly signal: AbortSignal;
}

export function egressProxyEnv(url: string) {
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    NO_PROXY: '',
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
    no_proxy: '',
  };
}

function endToEnd(headers: IncomingHttpHeaders) {
  const copy = { ...headers };
  for (const name of [
    'proxy-connection',
    'proxy-authenticate',
    'proxy-authorization',
    'connection',
    'keep-alive',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    ...(headers.connection ?? '').split(','),
  ])
    delete copy[name.trim().toLowerCase()];
  return copy;
}

/** Only the validated IPs are tried, before any request body is sent. */
export async function withEgressProxy<T>(
  signal: AbortSignal,
  run: (session: EgressProxySession) => Promise<T>,
  { lookup, maxTransferBytes = Infinity, connectTimeoutMs = 15_000 }: EgressProxyOptions = {},
): Promise<T> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const sockets = new Set<Socket>();
  let policyDenied = false;
  let bytesRelayed = 0;
  let closed = false;
  function track(socket: Socket) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  }
  function count(chunk: Buffer) {
    bytesRelayed += chunk.length;
    if (bytesRelayed > maxTransferBytes) {
      controller.abort();
      close();
    }
  }
  async function open(raw: string, tunnel: boolean, client: Socket) {
    const url = URL.parse(tunnel ? 'https://' + raw : raw);
    if (
      !url ||
      url.username ||
      url.password ||
      (tunnel ? !/^(?:\[[\da-f:]+\]|[^:/?#@\\]+):\d+$/i.test(raw) : url.protocol !== 'http:') ||
      (url.port && !['80', '443'].includes(url.port))
    )
      throw new MediaError('invalid_input', 'Forbidden proxy destination');
    const addresses = await resolvePublicAddresses(url.hostname, lookup);
    const port = Number(url.port || (tunnel ? 443 : 80));
    for (const address of addresses) {
      if (closed || client.destroyed) break;
      const socket = connect({
        host: tunnel ? address.address : url.hostname.replace(/^\[|\]$/g, ''),
        port,
        family: address.family,
        lookup: pinnedLookup(address),
      });
      track(socket);
      const timer = setTimeout(
        () => socket.destroy(new Error('Connect timeout')),
        connectTimeoutMs,
      ).unref();
      try {
        await Promise.race([once(socket, 'connect'), once(socket, 'close')]);
        if (!socket.destroyed && !closed && !client.destroyed) return { url, socket };
      } catch {
        // A failed connection leaves the next validated address available.
      } finally {
        clearTimeout(timer);
      }
      socket.destroy();
    }
    throw new Error('No upstream connection');
  }
  function status(error: unknown) {
    if (error instanceof MediaError && error.code === 'invalid_input') {
      policyDenied = true;
      return 403;
    }
    return 502;
  }
  const server = createServer((req, res) => {
    open(req.url ?? '', false, req.socket)
      .then(({ url, socket }) => {
        const upstream = request(
          url,
          {
            method: req.method,
            headers: { ...endToEnd(req.headers), host: url.host },
            createConnection: () => socket,
          },
          (response) => {
            res.writeHead(response.statusCode ?? 502, endToEnd(response.headers));
            response.on('error', () => res.destroy());
            response.on('data', count);
            response.pipe(res);
          },
        );
        res.once('close', () => upstream.destroy());
        upstream.on('error', () => {
          if (res.headersSent) res.destroy();
          else res.writeHead(502).end();
        });
        req.pipe(upstream);
      })
      .catch((error) => {
        if (!res.destroyed) res.writeHead(status(error)).end();
      });
  });
  server.on('connection', track);
  server.on('connect', (req, client, head) => {
    open(req.url ?? '', true, req.socket)
      .then(({ socket }) => {
        client.once('close', () => socket.destroy());
        socket.once('close', () => client.destroy());
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) socket.write(head);
        socket.on('data', count);
        socket.pipe(client).pipe(socket);
      })
      .catch((error) => {
        if (!client.destroyed)
          client.end(
            'HTTP/1.1 ' +
              (status(error) === 403 ? '403 Forbidden' : '502 Bad Gateway') +
              '\r\n\r\n',
          );
      });
  });
  function close() {
    if (closed) return;
    closed = true;
    server.close();
    for (const socket of sockets) socket.destroy();
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const result = await run({
      url: `http://127.0.0.1:${address.port}`,
      signal: controller.signal,
      get policyDenied() {
        return policyDenied;
      },
      get transferExceeded() {
        return controller.signal.aborted;
      },
      get bytesRelayed() {
        return bytesRelayed;
      },
    });
    if (controller.signal.aborted) throw mediaTooLarge(maxTransferBytes);
    return result;
  } catch (error) {
    if (!signal.aborted) {
      if (controller.signal.aborted) throw mediaTooLarge(maxTransferBytes);
      if (policyDenied)
        throw new MediaError(
          'invalid_input',
          'Private and reserved network destinations are forbidden',
        );
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
