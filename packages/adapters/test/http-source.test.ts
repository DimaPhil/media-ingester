import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { createConnection, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { digest, mediaIdentity } from '@media-ingest/sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { NodeFiles } from '../src/files.js';
import { NodeSources } from '../src/sources.js';
import { CommandError } from '../src/command-error.js';
import { sourceHttpError } from '../src/source-errors.js';

const { run, fetchResponse, dial } = vi.hoisted(() => ({
  run: vi.fn(),
  fetchResponse: vi.fn(),
  dial: vi.fn(),
}));
vi.mock('node:net', async (original) => ({
  ...(await original<typeof import('node:net')>()),
  connect: dial,
}));
vi.mock('../src/run-command.js', () => ({ runCommand: run }));
vi.mock('../src/safe-fetch.js', async (original) => ({
  ...(await original<typeof import('../src/safe-fetch.js')>()),
  safeFetchResponse: fetchResponse,
  publicUrl: async (uri: string) => ({ url: new URL(uri) }),
}));

const source = { kind: 'http', uri: 'https://school.example/day1?token=private#time' } as const;
const context = {
  ownerId: 'owner',
  jobId: 'job',
  attempt: 1,
  signal: new AbortController().signal,
};
const page = 'https://cdn.example/lesson?sig=signed#chapter';
const iframe = '<iframe src="https://kinescope.io/embed/video?sig=value#hash"></iframe>';
const failure = (message: string) =>
  new CommandError('yt-dlp', 1, null, false, false, { stderr: 'ERROR: ' + message });
let directory: string;
let root: string;
async function setup(allowWebExtraction = true) {
  root = await mkdtemp(join(tmpdir(), 'web-source-'));
  const files = new NodeFiles({ workRoot: root });
  directory = files.workspace(context);
  return new NodeSources({
    files,
    allowWebExtraction,
    ytDlpPath: 'custom-dlp',
    ytDlpCookiesPath: '/private/cookies',
    ytDlpSites: [{ id: 'custom', hosts: ['custom.example'], extractors: ['Custom'] }],
  });
}
afterEach(async () => {
  vi.resetAllMocks();
  await rm(root, { recursive: true, force: true });
});

function response(mime = 'text/html', body = '', finalUrl = page) {
  const stream = Object.assign(Readable.from([body]), { headers: { 'content-type': mime } });
  fetchResponse.mockResolvedValueOnce({ response: stream, finalUrl });
  return stream;
}
function extract(
  data: object = {},
  formats: object[] = [{ format_id: 'rendition', filesize: 12 }],
) {
  run.mockImplementationOnce(async () => {
    await writeFile(join(directory, 'source.info.json'), JSON.stringify({ formats }));
    return JSON.stringify({
      title: ' Lesson  1 ',
      id: 'master?token=private',
      duration: 12.4,
      ...data,
    });
  });
}
function download() {
  run.mockImplementationOnce(async () => {
    await writeFile(join(directory, 'download-00001.mp4'), 'movie');
    return '';
  });
}
const identity = { namespace: '["http",null]', sourceKey: digest(['locator', source.uri]) };

it('keeps direct and presigned GETs streaming, and honors the extraction kill switch', async () => {
  const sources = await setup();
  response('audio/mpeg');
  response('audio/mpeg', 'audio');
  const direct = await sources.resolve(source, context);
  expect(direct).toEqual({ source, fileName: 'day1', mimeType: 'audio/mpeg', metadata: {} });
  expect((await sources.materialize(direct, context)).sizeBytes).toBe(5);
  fetchResponse.mockRejectedValueOnce(sourceHttpError(403));
  response('video/mp4', 'bytes');
  const signed = await sources.resolve(source, context);
  expect(mediaIdentity(signed, null)).toEqual(identity);
  expect((await sources.materialize(signed, context)).sizeBytes).toBe(5);
  const disabled = new NodeSources({
    files: new NodeFiles({ workRoot: root }),
    allowWebExtraction: false,
  });
  response();
  response('text/html', 'raw');
  const html = await disabled.resolve(source, context);
  expect((await disabled.materialize(html, context)).sizeBytes).toBe(3);
  expect(run).not.toHaveBeenCalled();
});

it.each([200, 403, 405, 501])(
  'preserves HTTP identity and uses one HTML GET after HEAD %i',
  async (status) => {
    const sources = await setup();
    if (status === 200) response();
    else fetchResponse.mockRejectedValueOnce(sourceHttpError(status));
    const stream = response('text/html', iframe);
    extract();
    download();
    const resolved = await sources.resolve(source, context);
    expect(resolved.metadata).toEqual(
      status === 403 ? {} : { title: 'Lesson 1', durationMs: 12400 },
    );
    expect(mediaIdentity(resolved, null)).toEqual(identity);
    const file = await sources.materialize(resolved, context);
    expect(file.fileName).toBe('day1.mp4');
    expect(stream.destroyed).toBe(true);
    expect(fetchResponse).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(2);
    const [binary, args, signal, timeout, options] = run.mock.calls[0]!;
    expect([binary, timeout, signal.aborted]).toEqual(['custom-dlp', 45000, false]);
    expect(args.at(-1)).toBe(page.split('#')[0]);
    expect(args).toEqual(
      expect.arrayContaining([
        '--no-progress',
        '--downloader',
        'native',
        '--proxy',
        options.envOverrides.HTTP_PROXY,
        '--no-exec',
        'default',
        'manifest-filesize-approx',
      ]),
    );
    expect(args).not.toContain('--cookies');
    expect(options.envOverrides.no_proxy).toBe('');
    const downloadArgs = run.mock.calls[1]![1];
    expect(downloadArgs).toEqual(
      expect.arrayContaining([
        '--load-info-json',
        '-N',
        '4',
        '-f',
        'rendition',
        '--abort-on-unavailable-fragments',
        '--no-progress',
      ]),
    );
    expect(downloadArgs).not.toContain('--add-headers');
    expect(mediaIdentity(resolved, file.fingerprint!)).toEqual(identity);
  },
);

it('falls back to one player with only the final origin as Referer and keeps signed URLs private', async () => {
  const sources = await setup();
  response();
  response('text/html', iframe);
  run.mockRejectedValueOnce(failure('Unsupported URL'));
  extract({ title: 'https://cdn.example/lesson?sig=signed' });
  download();
  const resolved = await sources.resolve(source, context);
  expect(resolved.metadata).toEqual({ durationMs: 12400 });
  expect(mediaIdentity(resolved, null)).toEqual(identity);
  const path = join(directory, 'web-target.json');
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
    sourceUri: source.uri,
    targetUrl: 'https://kinescope.io/embed/video?sig=value',
    refererOrigin: 'https://cdn.example/',
    durationMs: 12400,
  });
  await sources.materialize(resolved, context);
  for (const [, args] of run.mock.calls.slice(1)) {
    expect(args).toContain('Referer:https://cdn.example/');
    expect(args.join(' ')).not.toMatch(/sig=signed|#hash|--cookies/);
  }
});

it('rejects registered hosts, multi-video pages, playlists and live streams before downloading', async () => {
  const sources = await setup();
  for (const host of [
    'www.youtube.com',
    'youtube.com.',
    'instagram.com',
    'x.com',
    'custom.example',
  ]) {
    const named = { ...source, uri: 'https://' + host + '/video' };
    await expect(sources.resolve(named, context)).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      sources.materialize({ source: named, metadata: {} }, context),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  }
  expect(fetchResponse).not.toHaveBeenCalled();
  response();
  response('text/html', iframe + '<iframe src="//youtube.com/embed/other"></iframe>');
  await expect(sources.resolve(source, context)).rejects.toThrow('multiple embedded videos');
  expect(run).not.toHaveBeenCalled();
  for (const data of [{ is_live: true }, { live_status: 'is_upcoming' }]) {
    response();
    response('text/html', iframe);
    extract(data);
    await expect(sources.resolve(source, context)).rejects.toMatchObject({
      code: 'invalid_source',
      details: { reason: 'live_stream' },
    });
    expect(await readdir(directory)).toEqual([]);
  }
  response();
  response('text/html', iframe);
  run.mockResolvedValueOnce('{}\n{"_type":"playlist"}');
  await expect(sources.resolve(source, context)).rejects.toMatchObject({ code: 'invalid_input' });
  expect(run).toHaveBeenCalledTimes(3);
});

it('retains a page 403 when the only generic embed contains no media', async () => {
  const sources = await setup();
  response();
  response('text/html', '<iframe src="/player/1"></iframe>');
  run
    .mockRejectedValueOnce(failure('HTTP Error 403'))
    .mockRejectedValueOnce(failure('No media found'));
  await expect(sources.resolve(source, context)).rejects.toMatchObject({
    code: 'source_unavailable',
    details: { httpStatus: 403 },
  });
  expect(run.mock.calls[1]![1].at(-1)).toBe('https://cdn.example/player/1');
});

it('refreshes an expired signed manifest once from the source and reselects from fresh info', async () => {
  const sources = await setup();
  response('application/dash+xml');
  extract();
  const resolved = await sources.resolve(source, context);
  run.mockRejectedValueOnce(failure('HTTP Error 403'));
  const manifest = response('text/plain', '', 'https://new.example/new.m3u8?signature=x');
  extract({}, [{ format_id: 'new', filesize: 7 }]);
  download();
  await sources.materialize(resolved, context);
  expect(manifest.destroyed).toBe(true);
  expect(fetchResponse.mock.calls[1]![0]).toBe(source.uri);
  expect(run.mock.calls[2]![1].at(-1)).toBe('https://new.example/new.m3u8?signature=x');
  expect(run.mock.calls[3]![1]).toContain('new');
  await expect(sources.materialize(resolved, context, { maxBytes: 6 })).rejects.toMatchObject({
    code: 'media_too_large',
    details: { maxBytes: 6 },
  });
  expect(run).toHaveBeenCalledTimes(4);
});

it.each(['denied', 'overflow'])(
  'maps proxy %s to a terminal error without refreshing',
  async (reason) => {
    const sources = await setup();
    response('application/dash+xml');
    extract();
    const resolved = await sources.resolve(source, context);
    const server = createServer((_req, res) => res.end(Buffer.alloc(5 * 1024 ** 2)));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    dial.mockImplementation(() =>
      createConnection((server.address() as AddressInfo).port, '127.0.0.1'),
    );
    try {
      run.mockImplementationOnce(async (_binary, args, signal) => {
        const req = request(args[args.indexOf('--proxy') + 1], {
          path: reason === 'denied' ? 'http://127.0.0.1/' : 'http://1.1.1.1/',
        });
        req.end();
        const [res] = await once(req, 'response');
        res.resume();
        await once(res, 'close').catch(() => undefined);
        expect(signal.aborted).toBe(reason === 'overflow');
        throw failure('HTTP Error 403');
      });
      await expect(sources.materialize(resolved, context, { maxBytes: 16 })).rejects.toMatchObject({
        code: reason === 'denied' ? 'invalid_input' : 'media_too_large',
        retryable: false,
      });
      expect(fetchResponse).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      server.close();
    }
  },
);

it('rechecks missing workspace info and never downloads a refreshed live stream', async () => {
  const sources = await setup();
  response('application/dash+xml');
  extract();
  const resolved = await sources.resolve(source, context);
  await rm(join(directory, 'source.info.json'));
  response('application/dash+xml');
  extract({ is_live: true });
  await expect(sources.materialize(resolved, context)).rejects.toMatchObject({
    details: { reason: 'live_stream' },
  });
  expect(run).toHaveBeenCalledTimes(2);
  expect(await readdir(directory)).toEqual([]);
});
