import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeFiles } from '../src/files.js';
import { NodeSources } from '../src/sources.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function telegram(listener: RequestListener, signal = new AbortController().signal) {
  const server: Server = createServer(listener).listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    server.closeAllConnections();
    server.close();
  });
  const root = await mkdtemp(join(tmpdir(), 'service-http-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  // The five-minute header limit belongs to fetch, so the download must never go through it.
  const fetcher = vi.fn().mockRejectedValue(new Error('fetch must not carry the download'));
  vi.stubGlobal('fetch', fetcher);
  const sources = new NodeSources({
    files: new NodeFiles({ workRoot: root }),
    telegramBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    telegramToken: 'proxy-token',
  });
  const download = () =>
    sources.materialize(
      {
        source: { kind: 'telegram', uri: 'tg://chat/-100123/10' },
        fileName: 'clip.mp4',
        metadata: { chatId: '-100123', message: 10, itemId: '10:0' },
      },
      { ownerId: 'owner', jobId: 'job', attempt: 1, signal },
    );
  return { download, fetcher };
}

describe('Telegram proxy downloads', () => {
  it('waits for a queued download to start instead of using fetch', async () => {
    const seen: unknown[] = [];
    const { download, fetcher } = await telegram((request, response) => {
      seen.push([request.method, request.url, request.headers.authorization]);
      setTimeout(() => response.end('telegram bytes'), 50);
    });
    const artifact = await download();
    expect(await readFile(artifact.uri, 'utf8')).toBe('telegram bytes');
    expect(seen).toEqual([
      ['GET', '/chats/-100123/messages/10/media/10%3A0', 'Bearer proxy-token'],
    ]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('leaves the queue when the job is canceled', async () => {
    const controller = new AbortController();
    const reason = new Error('canceled');
    let closed: Promise<unknown> | undefined;
    const { download } = await telegram((request) => {
      closed = once(request.socket, 'close');
      controller.abort(reason);
    }, controller.signal);
    await expect(download()).rejects.toSatisfy(() => controller.signal.aborted);
    await closed;
  });

  it.each([
    [
      'a flood wait',
      429,
      { 'retry-after': '7' },
      { code: 'source_unavailable', retryable: true, details: { retryAfterMs: 7000 } },
    ],
    [
      'a rejected token',
      401,
      {},
      { code: 'source_not_configured', details: { setting: 'TELEGRAM_PROXY_TOKEN' } },
    ],
    ['an empty answer', 204, {}, { details: { reason: 'empty_body' } }],
    [
      'a redirect, without following it',
      302,
      { location: '/elsewhere' },
      { code: 'source_unavailable', retryable: false, details: { httpStatus: 302 } },
    ],
  ])('classifies %s', async (_name, status, headers, expected) => {
    const seen: unknown[] = [];
    const { download } = await telegram((request, response) => {
      seen.push(request.url);
      response.writeHead(status, headers).end();
    });
    await expect(download()).rejects.toMatchObject(expected);
    expect(seen).toHaveLength(1);
  });

  it('reports a download dropped midway as retryable', async () => {
    const { download } = await telegram((_request, response) => {
      response.writeHead(200, { 'content-length': '100' });
      response.write('part', () => response.destroy());
    });
    await expect(download()).rejects.toMatchObject({
      code: 'source_unavailable',
      retryable: true,
      details: { errorCode: 'ECONNRESET' },
    });
  });
});
