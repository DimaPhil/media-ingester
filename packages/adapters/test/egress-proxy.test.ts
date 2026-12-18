import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveYtDlpMedia, downloadYtDlpMedia } from '../src/sources/yt-dlp-runner.js';
import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { createConnection, Socket, type AddressInfo, type TcpNetConnectOpts } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { egressProxyEnv, withEgressProxy, type EgressProxyOptions } from '../src/egress-proxy.js';
import { runCommand } from '../src/run-command.js';

const dial = vi.hoisted(() => vi.fn());
vi.mock('node:net', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:net')>()),
  connect: dial,
}));
const signal = new AbortController().signal;
const v4 = { address: '1.1.1.1', family: 4 };
const v6 = { address: '2606:4700:4700::1111', family: 6 };
const lookup: EgressProxyOptions['lookup'] = async () => [v4, v6];

async function get(proxy: string, path: string, headers: IncomingHttpHeaders = {}) {
  const req = request(proxy, { path, headers, agent: false });
  req.end();
  const [result] = await once(req, 'response');
  let body = '';
  for await (const chunk of result) body += chunk;
  return { body, status: result.statusCode, headers: result.headers };
}
async function tunnel(proxy: string, host: string) {
  const socket = createConnection(Number(new URL(proxy).port), '127.0.0.1');
  socket.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\nhello`);
  let reply = '';
  for await (const chunk of socket) reply += chunk;
  return reply;
}

const servers: ReturnType<typeof createServer>[] = [];
async function fixture() {
  let received: IncomingHttpHeaders = {};
  const server = createServer((req, res) => {
    received = req.headers;
    if (req.url === '/redirect') res.writeHead(302, { location: 'http://127.0.0.1/blocked' }).end();
    else
      res
        .writeHead(200, { connection: 'x-hidden', 'x-hidden': 'secret', 'x-visible': 'ok' })
        .end('payload');
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  // Only substitute the final dial, after URL parsing, address policy and DNS pinning.
  dial.mockImplementation(() => createConnection(port, '127.0.0.1'));
  return { server, received: () => received };
}
afterEach(() => {
  dial.mockReset();
  for (const server of servers.splice(0)) server.close();
});

it('refuses private addresses, mixed DNS and invalid authorities before connecting', async () => {
  await withEgressProxy(
    signal,
    async (session) => {
      for (const host of [
        '127.0.0.1',
        '10.0.0.1',
        '192.168.0.1',
        '169.254.169.254',
        '[::1]',
        '[fe80::1]',
        '[fc00::1]',
        'mixed.test',
        '[::ffff:127.0.0.1]',
      ]) {
        expect((await get(session.url, 'http://' + host + '/')).status).toBe(403);
        expect(await tunnel(session.url, host + ':443')).toContain('403 Forbidden');
      }
      expect((await get(session.url, 'http://public.test:1234/')).status).toBe(403);
      expect((await get(session.url, 'https://public.test/')).status).toBe(403);
      expect(await tunnel(session.url, 'public.test:22')).toContain('403 Forbidden');
      expect(session.policyDenied).toBe(true);
      expect(dial).not.toHaveBeenCalled();
    },
    { lookup: async () => [v4, { address: '172.16.0.1', family: 4 }] },
  );
});

it('retries pinned addresses in order, reconstructs Host and strips connection headers both ways', async () => {
  const { received } = await fixture();
  // The first address never connects. Only the second dial reaches the fixture.
  dial.mockImplementationOnce(() => new Socket());
  await withEgressProxy(
    signal,
    async (session) => {
      const response = await get(session.url, 'http://example.test:443/path?value=1', {
        host: 'evil.test',
        'proxy-authorization': 'blocked',
        'proxy-connection': 'close',
        connection: 'x-drop',
        'x-drop': 'blocked',
        'x-safe': 'yes',
      });
      expect(response).toMatchObject({
        status: 200,
        body: 'payload',
        headers: { 'x-visible': 'ok' },
      });
      expect(response.headers['x-hidden']).toBeUndefined();
      expect(received()).toMatchObject({ host: 'example.test:443', 'x-safe': 'yes' });
      for (const name of ['x-drop', 'proxy-authorization', 'proxy-connection'])
        expect(received()[name]).toBeUndefined();
      expect(session.bytesRelayed).toBe(7);
      expect(dial).toHaveBeenCalledTimes(2);
      for (const [index, addr] of [v4, v6].entries()) {
        const opts: TcpNetConnectOpts = dial.mock.calls[index]![0];
        expect(opts.family).toBe(addr.family);
        const callback = vi.fn();
        opts.lookup!('example.test', { all: true }, callback);
        expect(callback).toHaveBeenCalledWith(null, [addr]);
        opts.lookup!('example.test', {}, callback);
        expect(callback).toHaveBeenCalledWith(null, addr.address, addr.family);
      }
    },
    { lookup, connectTimeoutMs: 100 },
  );
});

it('forwards buffered CONNECT payload and counts tunnel traffic for IPv4 and IPv6', async () => {
  const { server } = await fixture();
  server.removeAllListeners('connection');
  server.on('connection', (socket) => socket.once('data', (chunk) => socket.end(chunk)));
  await withEgressProxy(signal, async (session) => {
    for (const host of ['1.1.1.1:443', '[2606:4700:4700::1111]:443'])
      expect(await tunnel(session.url, host)).toBe(
        'HTTP/1.1 200 Connection Established\r\n\r\nhello',
      );
    expect(dial.mock.calls.map((call) => call[0].host)).toEqual([v4.address, v6.address]);
    expect(session.bytesRelayed).toBe(10);
  });
});

it('aborts the child signal and closes all sockets on aggregate overflow', async () => {
  await fixture();
  await expect(
    withEgressProxy(
      signal,
      async (session) => {
        await get(session.url, 'http://example.test/one');
        expect(session.transferExceeded).toBe(false);
        await get(session.url, 'http://example.test/two').catch(() => undefined);
        expect(session.bytesRelayed).toBe(14);
        expect(session.transferExceeded).toBe(true);
        expect(session.signal.aborted).toBe(true);
      },
      { lookup, maxTransferBytes: 10 },
    ),
  ).rejects.toMatchObject({ code: 'media_too_large', retryable: false });
});

const hasYtDlp = await runCommand('yt-dlp', ['--ignore-config', '--version'], signal, 5000).then(
  () => true,
  () => false,
);
it.skipIf(!hasYtDlp)(
  'blocks a private redirect through the real yt-dlp proxy path',
  async () => {
    await fixture();
    await expect(
      withEgressProxy(
        signal,
        async (session) => {
          const envOverrides = egressProxyEnv(session.url);
          expect(envOverrides).toMatchObject({
            NO_PROXY: '',
            no_proxy: '',
            ALL_PROXY: session.url,
          });
          await runCommand(
            'yt-dlp',
            [
              '--ignore-config',
              '--proxy',
              session.url,
              '--skip-download',
              '--no-playlist',
              '--retries',
              '0',
              '--',
              'http://media.invalid/redirect',
            ],
            signal,
            8000,
            { envOverrides },
          );
        },
        { lookup },
      ),
    ).rejects.toMatchObject({ code: 'invalid_input', retryable: false });
    expect(dial).toHaveBeenCalled();
  },
  10000,
);

it.skipIf(!hasYtDlp)(
  'resolves and remuxes a local VOD HLS fixture twice with identical bytes',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hls-proxy-'));
    try {
      await runCommand(
        'ffmpeg',
        [
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=s=64x64:r=10:d=1',
          '-f',
          'lavfi',
          '-i',
          'sine=duration=1',
          '-c:v',
          'libx264',
          '-c:a',
          'aac',
          '-f',
          'hls',
          '-hls_playlist_type',
          'vod',
          join(directory, 'index.m3u8'),
        ],
        signal,
      );
      const manifest = await readFile(join(directory, 'index.m3u8'));
      const segment = await readFile(join(directory, 'index0.ts'));
      const { server } = await fixture();
      server.removeAllListeners('request');
      server.on('request', (req, res) => {
        if (req.url === '/index.m3u8')
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(manifest);
        else if (req.url === '/index0.ts')
          res.writeHead(200, { 'content-type': 'video/mp2t' }).end(segment);
        else res.writeHead(404).end();
      });
      await withEgressProxy(
        signal,
        async (session) => {
          const invocation = {
            binary: 'yt-dlp',
            uri: 'http://media.invalid/index.m3u8',
            signal,
            timeoutMs: 10000,
            extraArgs: [
              '--use-extractors',
              'default',
              '--downloader',
              'native',
              '--no-exec',
              '--js-runtimes',
              'node',
              '--proxy',
              session.url,
            ],
            envOverrides: egressProxyEnv(session.url),
          };
          await resolveYtDlpMedia({ ...invocation, workspace: directory, rejectLive: true });
          const info = JSON.parse(await readFile(join(directory, 'source.info.json'), 'utf8'));
          expect(info.id).toBe('index');
          const download = async () =>
            readFile(
              await downloadYtDlpMedia({
                ...invocation,
                directory,
                concurrentFragments: 4,
                maxBytes: 1024 ** 2,
                preferredMaxBytes: 1024 ** 2,
                audioOnly: false,
              }),
            );
          const first = await download();
          expect(first.length).toBeGreaterThan(1000);
          expect((await download()).equals(first)).toBe(true);
        },
        { lookup },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  30000,
);
