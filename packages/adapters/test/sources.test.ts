import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeFiles } from '../src/files.js';
import { NodeSources, YouTubeSource } from '../src/sources.js';
import { YtDlpSourceRegistry } from '../src/source-registry.js';
import { CommandError } from '../src/command-error.js';
import { DownloadSource } from '../src/sources/download.js';
import { parseCaptions } from '../src/sources/caption-parser.js';
import { sourceHttpError } from '../src/source-errors.js';

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  safe: vi.fn(),
  token: vi.fn().mockResolvedValue('google-token'),
}));
vi.mock('../src/run-command.js', () => ({ runCommand: mocks.run }));
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    getAccessToken = mocks.token;
  },
}));
vi.mock('../src/safe-fetch.js', async () => {
  const actual =
    await vi.importActual<typeof import('../src/safe-fetch.js')>('../src/safe-fetch.js');
  return {
    ...actual,
    safeRequest: mocks.safe,
    safeFetchResponse: async (uri: string, options: unknown) => ({
      response: await mocks.safe(uri, options),
      finalUrl: uri,
    }),
    publicUrl: async (uri: string) => ({ url: new URL(uri), address: '1.1.1.1', family: 4 }),
  };
});
const roots: string[] = [];
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'sources-'));
  roots.push(root);
  return {
    files: new NodeFiles({ workRoot: root }),
    context: { ownerId: 'owner', jobId: 'job', attempt: 1, signal: new AbortController().signal },
  };
}
afterEach(async () => {
  vi.unstubAllGlobals();
  mocks.run.mockReset();
  mocks.safe.mockReset();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
describe('original YouTube captions', () => {
  const resolved = {
    fileName: 'video.mp4',
    source: { kind: 'youtube', uri: 'https://youtu.be/abcdefghijk' },
    metadata: { mediaId: 'abcdefghijk', durationMs: 6000, live: false },
  } as const;
  const video = { id: 'abcdefghijk', duration: 6, live_status: 'not_live' };
  const table = (...ids: string[]) =>
    ['Language Name Formats', ...ids.map((id) => `${id} Name json3, vtt`)].join('\n');
  const listing = (manual: string[], automatic: string[], streams: object[] = []) =>
    `${JSON.stringify({ ...video, subtitles_table: table(...manual), automatic_captions_table: table(...automatic) })}\n${JSON.stringify(streams)}`;
  const json = JSON.stringify({
    events: [
      { id: 1 },
      {
        tStartMs: 300,
        dDurationMs: 5900,
        segs: [
          { utf8: 'Привет', tOffsetMs: 100 },
          { utf8: ' &amp; &#x41;', tOffsetMs: 1500 },
        ],
      },
    ],
  });
  const fetchTrack =
    (id: string, params: string, payload?: string | Buffer, info = video) =>
    async (_binary: string, args: string[]) => {
      if (payload !== undefined)
        await writeFile(args[args.indexOf('-o') + 1]!.replace('%(ext)s', `${id}.json3`), payload);
      return `${JSON.stringify(info)}\n${JSON.stringify([{ ext: 'json3', url: `https://www.youtube.com/api/timedtext?${params}` }])}`;
    };
  it('prefers manual original over automatic and ignores dubbed audio', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files, ytDlpCookiesPath: '/config/cookies.txt' });
    mocks.run
      .mockResolvedValueOnce(
        listing(
          ['en', 'ru', 'live_chat'],
          ['ru-orig'],
          [
            { language: 'en', format_note: 'dubbed' },
            { language: 'ru', language_preference: 10 },
          ],
        ),
      )
      .mockImplementationOnce(fetchTrack('ru', 'lang=ru', json));
    expect(await sources.captions(resolved, context, 'RU')).toEqual({
      trackKind: 'manual',
      trackId: 'ru',
      language: 'ru',
      format: 'json3',
      durationMs: 6000,
      bytes: Buffer.from(json),
      segments: [
        { startMs: 400, endMs: 1800, text: 'Привет' },
        { startMs: 1800, endMs: 6000, text: '& A' },
      ],
    });
    expect(mocks.run).toHaveBeenCalledTimes(2);
    for (const [, args, signal, timeout] of mocks.run.mock.calls) {
      expect(args).toEqual(
        expect.arrayContaining([
          '--skip-download',
          '--no-playlist',
          '--cookies',
          '/config/cookies.txt',
          '^youtube$',
        ]),
      );
      expect(args).not.toContain('--dump-single-json');
      expect(signal).toBe(mocks.run.mock.calls[0]![2]);
      expect(timeout).toBe(30000);
    }
    const args = mocks.run.mock.calls[1]![1];
    expect(args).toEqual(
      expect.arrayContaining([
        '--no-simulate',
        '--write-subs',
        '--sub-langs',
        '^ru$',
        '--sub-format',
        'json3/vtt',
        '8388608',
      ]),
    );
    expect(args).not.toContain('--write-auto-subs');
  });
  it('uses a unique regional automatic original and rejects translated results', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files });
    for (const translated of [false, true]) {
      mocks.run
        .mockResolvedValueOnce(listing([], ['EN-us-orig', 'ru']))
        .mockImplementationOnce(
          fetchTrack('EN-us-orig', translated ? 'lang=ru&tlang=en-US' : 'lang=en-US', json),
        );
      expect(await sources.captions(resolved, context, 'en')).toMatchObject(
        translated ? { reason: 'language' } : { language: 'en-US', trackKind: 'automatic' },
      );
      expect(mocks.run.mock.calls.at(-1)![1]).toEqual(
        expect.arrayContaining(['--write-auto-subs', '^EN-us-orig$']),
      );
    }
    expect(mocks.run).toHaveBeenCalledTimes(4);
  });
  it('narrows a base language with an exact regional constraint', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files });
    mocks.run
      .mockResolvedValueOnce(listing(['en-US', 'en-GB'], [], [{ language: 'en' }]))
      .mockImplementationOnce(fetchTrack('en-US', 'lang=en-US', json));
    expect(await sources.captions(resolved, context, 'en-us')).toMatchObject({ language: 'en-US' });
    mocks.run
      .mockResolvedValueOnce(listing(['en'], ['en-US-orig']))
      .mockImplementationOnce(fetchTrack('en-US-orig', 'lang=en-US', json));
    expect(await sources.captions(resolved, context, 'en')).toMatchObject({
      language: 'en-US',
      trackKind: 'automatic',
    });
  });
  it('rejects ambiguous or mismatched languages before fetching', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files });
    for (const response of [
      listing(['en'], ['ru-orig']),
      listing([], ['ru-orig', 'en-orig']),
      listing(['en-US', 'en-GB'], [], [{ language: 'en' }]),
      listing(['en'], [], [{ language: 'en', format_note: 'dubbed' }]),
      listing([], ['en-orig'], [{ language: 'en', format_note: 'dubbed' }]),
      listing(['en'], []),
    ]) {
      mocks.run.mockResolvedValueOnce(response);
      expect(await sources.captions(resolved, context, 'en')).toEqual({ reason: 'language' });
    }
    expect(mocks.run).toHaveBeenCalledTimes(6);
  });
  it('skips unsupported, unfinished or unknown-duration sources and rejects unsafe hosts', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files });
    expect(
      await sources.captions(
        { ...resolved, source: { kind: 'x', uri: 'https://x.com/person/status/123' } },
        context,
      ),
    ).toEqual({ reason: 'unavailable' });
    for (const change of [{ live: true }, { durationMs: 0 }, { durationMs: Infinity }])
      expect(
        await sources.captions(
          { ...resolved, metadata: { ...resolved.metadata, ...change } },
          context,
        ),
      ).toEqual({ reason: 'duration' });
    await expect(
      sources.captions(
        {
          ...resolved,
          source: { kind: 'youtube', uri: 'https://evil.example/watch?v=abcdefghijk' },
        },
        context,
      ),
    ).rejects.toThrow();
    expect(mocks.run).not.toHaveBeenCalled();
    mocks.run.mockResolvedValueOnce(JSON.stringify({ ...video, live_status: 'post_live' }));
    expect(await sources.captions(resolved, context)).toEqual({ reason: 'duration' });
  });
  it('rejects changed identities when materializing video for visuals', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files });
    mocks.run.mockImplementationOnce(async () => {
      await writeFile(join(files.workspace(context), 'download-different.mp4'), 'wrong video');
      return '';
    });
    await expect(sources.materialize(resolved, context)).rejects.toMatchObject({
      code: 'source_changed',
    });
  });
  it('rejects absent, wrong, malformed or oversized files on successful exit', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files });
    for (const [id, payload, reason] of [
      ['ru', undefined, 'missing'],
      ['en', json, 'invalid'],
      ['ru', '{}', 'invalid'],
      ['ru', Buffer.alloc(8388609), 'limit'],
    ] as const) {
      mocks.run
        .mockResolvedValueOnce(listing(['ru'], [], [{ language: 'ru' }]))
        .mockImplementationOnce(fetchTrack(id, 'lang=ru', payload));
      expect(await sources.captions(resolved, context)).toEqual({ reason });
    }
    expect(mocks.run).toHaveBeenCalledTimes(8);
  });
  it('propagates denial, identity changes and cancellation but allows timeout and throttling fallback', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files });
    mocks.run.mockRejectedValueOnce(
      new CommandError('yt-dlp', 1, null, false, false, {
        stderr: 'ERROR: Sign in to confirm your age',
      }),
    );
    await expect(sources.captions(resolved, context)).rejects.toMatchObject({
      code: 'source_auth_required',
    });
    mocks.run.mockRejectedValueOnce(
      new CommandError('yt-dlp', 1, null, false, false, {
        stderr: 'ERROR: [youtube] HTTP Error 403',
      }),
    );
    await expect(sources.captions(resolved, context)).rejects.toMatchObject({
      code: 'source_unavailable',
      retryable: true,
    });
    mocks.run
      .mockResolvedValueOnce(listing([], ['ru-orig']))
      .mockImplementationOnce(fetchTrack('ru-orig', 'lang=ru', json, { ...video, id: 'changed' }));
    await expect(sources.captions(resolved, context)).rejects.toMatchObject({
      code: 'source_changed',
    });
    mocks.run.mockRejectedValueOnce(new CommandError('yt-dlp', null, null, true, false));
    expect(await sources.captions(resolved, context)).toEqual({ reason: 'timeout' });
    mocks.run.mockRejectedValueOnce(
      new CommandError('yt-dlp', 1, null, false, false, {
        stderr: 'ERROR: subtitles HTTP Error 429',
      }),
    );
    expect(await sources.captions(resolved, context)).toEqual({ reason: 'unavailable' });
    const controller = new AbortController();
    mocks.run.mockImplementationOnce(async () => {
      controller.abort(new Error('lease lost'));
      return listing([], ['ru-orig']);
    });
    await expect(
      sources.captions(resolved, { ...context, signal: controller.signal }),
    ).rejects.toThrow('lease lost');
    expect(mocks.run).toHaveBeenCalledTimes(7);
  });
  it('keeps the earliest rolling words, whitespace payload and later deliberate repeat', () => {
    const vtt = `WEBVTT\n\n00:00:00.400 --> 00:00:02.800 align:start\n  \nHello<00:00:01.200><c> world</c>\n\n00:02.790 --> 00:04.000\nHello world\n<i>Again</i> &amp; again\n\n00:04.000 --> 00:06.000\nAgain &amp; again`;
    expect(parseCaptions(Buffer.from(vtt), 'vtt', 6000)).toEqual([
      { startMs: 400, endMs: 1200, text: 'Hello' },
      { startMs: 1200, endMs: 2790, text: 'world' },
      { startMs: 2790, endMs: 4000, text: 'Again & again' },
      { startMs: 4000, endMs: 6000, text: 'Again & again' },
    ]);
  });
  it('collapses rolling display bridges without losing boundary words', () => {
    const vtt = `WEBVTT\n\n00:00.400 --> 00:02.790\n \nHello<00:01.200> world<00:02.800> here\n\n00:02.790 --> 00:02.800\nHello world here\n \n\n00:02.800 --> 00:05.000\nHello world here\nnow<00:02.800> again`;
    expect(parseCaptions(Buffer.from(vtt), 'vtt', 5000)).toEqual([
      { startMs: 400, endMs: 1200, text: 'Hello' },
      { startMs: 1200, endMs: 2800, text: 'world' },
      { startMs: 2800, endMs: 5000, text: 'here now again' },
    ]);
  });
  it('handles overlapping long JSON3 tracks, line breaks and repeated words', () => {
    const events = Array.from({ length: 1900 }, (_, index) => [
      {
        tStartMs: index * 1000,
        dDurationMs: 2000,
        segs: [
          { utf8: 'yes' },
          { utf8: ' &AMP;', tOffsetMs: 300 },
          { utf8: ' yes', tOffsetMs: 600 },
          { utf8: '!' },
        ],
      },
      { tStartMs: index * 1000 + 900, segs: [{ utf8: '\n' }] },
    ]).flat();
    const parsed = parseCaptions(Buffer.from(JSON.stringify({ events })), 'json3', 1900000)!;
    expect(parsed).toHaveLength(5700);
    expect(parsed[2]).toEqual({ text: 'yes!', startMs: 600, endMs: 1000 });
    expect(
      parsed.every((segment, index) => !index || parsed[index - 1]!.endMs === segment.startMs),
    ).toBe(true);
  });
  it('rejects incomplete, reversed and malformed timed text', () => {
    for (const offset of [-1, 500, 6000, 1.5]) {
      const payload = JSON.stringify({
        events: [
          {
            tStartMs: 0,
            dDurationMs: 6000,
            segs: [
              { utf8: 'one', tOffsetMs: 1000 },
              { utf8: 'two', tOffsetMs: offset },
            ],
          },
        ],
      });
      expect(parseCaptions(Buffer.from(payload), 'json3', 6000)).toBeNull();
    }
    for (const [duration, cues] of [
      [100000, '00:00.000 --> 00:30.000\nstart\n\n01:10.000 --> 01:40.000\nend'],
      [100000, '00:31.000 --> 01:40.000\nlate'],
      [100000, '00:00.000 --> 00:40.000\nearly'],
      [6000, '00:00.000 --> 00:02.999\nshort'],
      [6000, '00:00.000 --> 00:07.001\nlong'],
      [6000, '00:01.000 --> 00:06.000\nhello<00:00.500> world'],
      [6000, '00:00.000 --> 00:00.000\nzero'],
      [6000, 'bad'],
      [6000, '00:00.000 --> 00:06.000\ninvalid &#0;'],
      [6000, '00:00.000 --> 00:06.000\ninvalid &#xd800;'],
    ] as const)
      expect(parseCaptions(Buffer.from(`WEBVTT\n\n${cues}`), 'vtt', duration)).toBeNull();
  });
});
describe('source adapters', () => {
  it('restricts standalone named adapters to their source in both phases', async () => {
    const { files, context } = await setup();
    const youtube = new YouTubeSource({ files }, new YtDlpSourceRegistry());
    const source = { kind: 'x', uri: 'https://x.com/person/status/123' } as const;
    await expect(youtube.resolve(source, context)).rejects.toThrow('Expected a youtube source');
    await expect(
      youtube.materialize({ source, fileName: 'post.mp4', metadata: {} }, context),
    ).rejects.toThrow('Expected a youtube source');
    expect(mocks.run).not.toHaveBeenCalled();
  });
  it('inspects HTTP metadata and downloads bounded streams', async () => {
    const { files, context } = await setup();
    const stream = Object.assign(Readable.from(['bytes']), {
      headers: { 'content-type': 'audio/mpeg' },
    });
    mocks.safe.mockResolvedValueOnce(stream).mockResolvedValueOnce(Readable.from(['media']));
    const sources = new NodeSources({ files });
    const resolved = await sources.resolve(
      { kind: 'http', uri: 'https://example.com/audio.mp3' },
      context,
    );
    expect(resolved.mimeType).toBe('audio/mpeg');
    expect((await sources.materialize(resolved, context)).fingerprint).toHaveLength(64);
  });
  it('constrains yt-dlp hosts, uses explicit argv and preserves cookie configuration', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({
      files,
      ytDlpCookiesPath: '/config/cookies.txt',
      ytDlpCookiesFromBrowser: 'firefox',
    });
    await expect(
      sources.resolve({ kind: 'youtube', uri: 'https://evil.example/x' }, context),
    ).rejects.toThrow('not allowed');
    await expect(
      sources.resolve({ kind: 'youtube', uri: 'https://youtube.com/watch?v=x&list=y' }, context),
    ).rejects.toThrow('playlist');
    mocks.run.mockResolvedValueOnce(
      JSON.stringify({
        id: 'abcdefghijk',
        title: 'Title',
        ext: 'mp4',
        duration: 275.4,
        availability: 'public',
        age_limit: 0,
        live_status: 'not_live',
      }),
    );
    const resolved = await sources.resolve(
      { kind: 'youtube', uri: 'https://youtube.com/watch?v=x' },
      context,
    );
    expect(resolved.fileName).toBe('Title.mp4');
    expect(resolved.metadata).toMatchObject({
      mediaId: 'abcdefghijk',
      durationMs: 275_400,
      availability: 'public',
      ageLimit: 0,
      live: false,
    });
    for (const [data, live] of [
      [{ is_live: true }, true],
      [{ live_status: 'is_upcoming' }, true],
      [{ live_status: 'was_live' }, false],
      [{}, undefined],
    ] as const) {
      mocks.run.mockResolvedValueOnce(JSON.stringify({ title: 'T', ...data }));
      const site = await sources.resolve(
        { kind: 'youtube', uri: 'https://youtube.com/watch?v=x' },
        context,
      );
      expect(site.metadata.live).toBe(live);
    }
    expect(mocks.run.mock.calls[0]![1]).toEqual(
      expect.arrayContaining([
        '--cookies',
        '/config/cookies.txt',
        '--cookies-from-browser',
        'firefox',
        '--use-extractors',
        '^youtube$',
      ]),
    );
    mocks.run.mockImplementationOnce(async (_binary: string, args: string[]) => {
      const template = args[args.indexOf('-o') + 1]!;
      await writeFile(template.replace('%(id)s', 'abcdefghijk').replace('%(ext)s', 'mp4'), 'video');
      return '';
    });
    expect((await sources.materialize(resolved, context)).fileName).toBe('Title.mp4');
    expect(mocks.run.mock.calls.at(-1)![1]).toEqual(
      expect.arrayContaining(['-f', 'best[ext=mp4]/best/bv*+ba/b']),
    );
    mocks.run.mockImplementationOnce(async (_binary: string, args: string[]) => {
      const template = args[args.indexOf('-o') + 1]!;
      await writeFile(
        template.replace('%(id)s', 'abcdefghijk').replace('%(ext)s', 'webm'),
        'audio',
      );
      return '';
    });
    // Audio-only downloads keep the resolved title with the delivered container.
    const audio = await sources.materialize(
      resolved,
      { ...context, attempt: 2 },
      { audioOnly: true },
    );
    expect(audio.fileName).toBe('Title.webm');
    expect(mocks.run.mock.calls.at(-1)![1]).toEqual(
      expect.arrayContaining([
        '-f',
        'bestaudio/worst[vcodec!=none][acodec!=none]/best[ext=mp4]/best',
      ]),
    );
    // Resolution prints only the fields it reads; a full dump can exceed the output buffer.
    expect(mocks.run.mock.calls[0]![1]).toContain('--print');
    expect(mocks.run.mock.calls[0]![1]).not.toContain('--dump-single-json');
    // yt-dlp prints a playlist line after its videos; either shape is rejected.
    for (const output of [
      `${JSON.stringify({ _type: 'playlist' })}\n`,
      `${JSON.stringify({ id: 'a' })}\n${JSON.stringify({ id: 'b' })}\n${JSON.stringify({ _type: 'multi_video' })}\n`,
    ]) {
      mocks.run.mockResolvedValueOnce(output);
      await expect(
        sources.resolve({ kind: 'youtube', uri: 'https://youtu.be/x' }, context),
      ).rejects.toThrow('Playlists');
    }
  });
  it('extracts once: captions and the download load the extraction resolve saved', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files });
    const source = { kind: 'youtube', uri: 'https://youtube.com/watch?v=abcdefghijk' } as const;
    const info = join(files.workspace(context), 'source.info.json');
    const video = { id: 'abcdefghijk', duration: 6, live_status: 'not_live' };
    const input = (call: number) => mocks.run.mock.calls[call]![1].slice(-2);
    mocks.run.mockImplementationOnce(async (_binary: string, args: string[]) => {
      expect(args).toEqual(
        expect.arrayContaining(['--no-simulate', '--write-info-json', '--skip-download']),
      );
      // yt-dlp appends `.info.json` to the template it is given.
      await writeFile(`${args[args.indexOf('-o') + 1]!.replace(/^infojson:/, '')}.info.json`, '{}');
      return JSON.stringify({ ...video, title: 'Title', ext: 'mp4' });
    });
    const resolved = await sources.resolve(source, context);
    expect(input(0)).toEqual(['--', source.uri]);
    mocks.run.mockResolvedValueOnce(
      `${JSON.stringify({ ...video, subtitles_table: '', automatic_captions_table: '' })}\n[]`,
    );
    expect(await sources.captions(resolved, context)).toEqual({ reason: 'missing' });
    expect(input(1)).toEqual(['--load-info-json', info]);
    const download = async (_binary: string, args: string[]) => {
      const template = args[args.indexOf('-o') + 1]!;
      await writeFile(template.replace('%(id)s', video.id).replace('%(ext)s', 'mp4'), 'video');
      return '';
    };
    mocks.run.mockImplementationOnce(download);
    await sources.materialize(resolved, context);
    expect(input(2)).toEqual(['--load-info-json', info]);
    // Saved media URLs expire: a failed run drops the extraction and reads the page again.
    mocks.run
      .mockRejectedValueOnce(ytDlpFailure('ERROR: unable to download video data: HTTP Error 403'))
      .mockImplementationOnce(download);
    await sources.materialize(resolved, context);
    expect(input(3)).toEqual(['--load-info-json', info]);
    expect(input(4)).toEqual(['--', source.uri]);
    expect(await readdir(files.workspace(context))).not.toContain('source.info.json');
    mocks.run.mockImplementationOnce(download);
    await sources.materialize(resolved, context);
    expect(input(5)).toEqual(['--', source.uri]);
    // A cancelled run on the saved extraction is not repeated.
    await writeFile(info, '{}');
    const abort = new AbortController();
    mocks.run.mockImplementationOnce(async () => {
      abort.abort();
      throw new CommandError('yt-dlp', null, 'SIGTERM', false, false);
    });
    await expect(
      sources.materialize(resolved, { ...context, signal: abort.signal }),
    ).rejects.toBeDefined();
    expect(mocks.run).toHaveBeenCalledTimes(7);
  });
  it('supports operator-approved yt-dlp hosts and rejects missing downloads', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({
      files,
      ytDlpSites: [{ id: 'custom', hosts: ['videos.example'], extractors: ['Example'] }],
    });
    mocks.run.mockResolvedValueOnce('{}');
    const resolved = await sources.resolve(
      { kind: 'yt_dlp', uri: 'https://videos.example/a' },
      context,
    );
    expect(mocks.run.mock.calls[0]![1]).toEqual(
      expect.arrayContaining(['--use-extractors', '^Example$']),
    );
    mocks.run.mockResolvedValueOnce('');
    await expect(sources.materialize(resolved, context)).rejects.toThrow('exactly one');
    // A failed earlier try left a partial file under its final name (`--no-part`).
    const directory = files.workspace(context);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'download-00001.webm'), 'partial');
    mocks.run.mockImplementationOnce(async (_binary: string, args: string[]) => {
      expect(args).toContain('--no-continue');
      expect(await readdir(directory)).not.toContain('download-00001.webm');
      await writeFile(join(directory, 'download-00001.m4a'), 'complete');
      return '';
    });
    expect((await sources.materialize(resolved, context)).uri).toBe(
      join(directory, 'download-00001.m4a'),
    );
    // An oversized video format is skipped with exit 0 while its audio format still downloads.
    mocks.run.mockImplementationOnce(async () => {
      await writeFile(join(directory, 'download-00001.f140.m4a'), 'audio only');
      return '[download] File is larger than max-filesize (2000 bytes > 10 bytes). Aborting.';
    });
    await expect(sources.materialize(resolved, context)).rejects.toMatchObject({
      code: 'media_too_large',
    });
  });
  it('routes named Instagram/X and generic known hosts with provider-scoped cookies', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({
      files,
      ytDlpCookiesPath: '/youtube.txt',
      ytDlpAuth: {
        instagram: { cookiesPath: '/instagram.txt' },
        x: { cookiesFromBrowser: 'firefox:x-profile' },
      },
    });
    mocks.run.mockResolvedValue('{}');
    const instagram = await sources.resolve(
      { kind: 'instagram', uri: 'https://www.instagram.com/reel/ABC123/' },
      context,
    );
    expect(instagram.metadata.downloadProvider).toBe('instagram');
    expect(mocks.run.mock.calls[0]![1]).toEqual(
      expect.arrayContaining(['^Instagram$', '/instagram.txt']),
    );
    expect(mocks.run.mock.calls[0]![1]).not.toContain('/youtube.txt');
    await sources.resolve({ kind: 'yt_dlp', uri: 'https://x.com/user/status/123' }, context);
    expect(mocks.run.mock.calls[1]![1]).toEqual(
      expect.arrayContaining(['^twitter$', 'firefox:x-profile']),
    );
    await sources.resolve({ kind: 'x', uri: 'https://twitter.com/user/status/123' }, context);
    mocks.run.mockResolvedValueOnce(JSON.stringify({ _type: 'multi_video', entries: [] }));
    await expect(
      sources.resolve({ kind: 'instagram', uri: 'https://instagram.com/p/ABC/' }, context),
    ).rejects.toThrow('multi-item');
    await expect(
      sources.resolve({ kind: 'yt_dlp', uri: 'https://threads.com/@person/post/ABC' }, context),
    ).rejects.toMatchObject({ code: 'unsupported_source' });
  });
  it('resolves and downloads Google Drive files through fixed Google endpoints', async () => {
    const { files, context } = await setup();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ name: 'drive.mp3', mimeType: 'audio/mpeg' }))
      .mockResolvedValueOnce(new Response('drive bytes'));
    vi.stubGlobal('fetch', fetcher);
    const sources = new NodeSources({ files });
    const resolved = await sources.resolve(
      { kind: 'google_drive', uri: 'https://drive.google.com/file/d/abc/view' },
      context,
    );
    expect(resolved.fileName).toBe('drive.mp3');
    expect((await sources.materialize(resolved, context)).fingerprint).toHaveLength(64);
    expect(fetcher.mock.calls[1]![0]).toContain('/drive/v3/files/abc?alt=media');
    fetcher.mockResolvedValueOnce(Response.json({}));
    await expect(
      sources.resolve(
        { kind: 'google_drive', uri: 'https://drive.google.com/open?id=abc' },
        context,
      ),
    ).rejects.toThrow('name');
  });
  it('resolves single Telegram media, prevents bearer redirects and rejects ambiguity', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({
      files,
      telegramBaseUrl: 'http://127.0.0.1:8080',
      telegramToken: 'proxy-token',
    });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: { peer: { id: '-100123' } }, meta: {} }))
      .mockResolvedValueOnce(
        Response.json({
          data: [
            {
              media_id: '10:0',
              message_id: '10',
              kind: 'video',
              file_name: 'clip.mp4',
              mime_type: 'video/mp4',
              access_path: 'https://untrusted.invalid',
              telegram_raw: { private: 'never return' },
            },
          ],
          meta: { include_album: false },
        }),
      )
      .mockResolvedValueOnce(new Response('telegram bytes'));
    vi.stubGlobal('fetch', fetcher);
    const source = { kind: 'telegram' as const, uri: 'https://t.me/channel/10' };
    const resolved = await sources.resolve(source, context);
    expect(resolved.fileName).toBe('clip.mp4');
    expect((await sources.materialize(resolved, context)).fingerprint).toHaveLength(64);
    expect(fetcher.mock.calls[0]![1].redirect).toBe('error');
    expect(resolved.metadata).toEqual({
      chatId: '-100123',
      message: 10,
      itemId: '10:0',
      mediaId: '-100123:10:0',
    });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:8080/resolve?value=%40channel',
      'http://127.0.0.1:8080/chats/-100123/messages/10/media?include_album=false',
      'http://127.0.0.1:8080/chats/-100123/messages/10/media/10%3A0',
    ]);
    for (const [, init] of fetcher.mock.calls)
      expect(init).toMatchObject({
        headers: { Authorization: 'Bearer proxy-token' },
        redirect: 'error',
      });
    fetcher
      .mockResolvedValueOnce(Response.json({ data: { peer: { id: '-100123' } } }))
      .mockResolvedValueOnce(Response.json({ data: [] }));
    await expect(sources.resolve(source, context)).rejects.toThrow('exactly one');
    await expect(new NodeSources({ files }).resolve(source, context)).rejects.toMatchObject({
      code: 'source_not_configured',
      retryable: false,
      details: { setting: 'TELEGRAM_PROXY_URL' },
    });
    await expect(
      new NodeSources({ files, telegramBaseUrl: 'ftp://proxy' }).resolve(source, context),
    ).rejects.toMatchObject({ code: 'source_not_configured' });
    fetcher.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(sources.resolve(source, context)).rejects.toMatchObject({
      code: 'source_unavailable',
      retryable: true,
      details: { httpStatus: 500 },
    });
    fetcher.mockResolvedValueOnce(Response.json({ data: { peer: {} } }));
    await expect(sources.resolve(source, context)).rejects.toMatchObject({
      code: 'source_not_found',
    });
    fetcher
      .mockResolvedValueOnce(Response.json({ data: { peer: { id: '-100123' } } }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(sources.resolve(source, context)).rejects.toMatchObject({
      code: 'source_not_found',
      details: { httpStatus: 404 },
    });
    fetcher.mockResolvedValueOnce(new Response('not json'));
    await expect(sources.resolve(source, context)).rejects.toMatchObject({
      code: 'source_unavailable',
      details: { reason: 'invalid_response' },
    });
    fetcher.mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) }),
    );
    await expect(sources.resolve(source, context)).rejects.toMatchObject({
      code: 'source_unavailable',
      retryable: true,
      details: { errorCode: 'ECONNRESET' },
    });
    await expect(
      sources.materialize(
        { ...resolved, metadata: { ...resolved.metadata, itemId: '9:0' } },
        context,
      ),
    ).rejects.toMatchObject({ code: 'invalid_source' });
  });
  it.each([
    ['voice', null, 'audio/ogg'],
    ['audio', 'audio/mpeg', 'audio/mpeg'],
    ['video_note', null, 'video/mp4'],
    ['photo', null, 'image/jpeg'],
    ['document', 'video/webm', 'video/webm'],
  ])(
    'selects exact private message %s media without peer lookup',
    async (kind, mime_type, mimeType) => {
      const { files, context } = await setup();
      const sources = new NodeSources({ files, telegramBaseUrl: 'https://proxy.test' });
      const fetcher = vi.fn().mockResolvedValueOnce(
        Response.json({
          data: [
            { message_id: '40', media_id: '40:0', kind: 'audio' },
            { message_id: '42', media_id: '42:0', kind, mime_type },
          ],
        }),
      );
      vi.stubGlobal('fetch', fetcher);
      const resolved = await sources.resolve(
        { kind: 'telegram', uri: 'tg://chat/123456/42' },
        context,
      );
      expect(resolved).toMatchObject({
        mimeType,
        metadata: { chatId: '123456', message: 42, itemId: '42:0', mediaId: '123456:42:0' },
      });
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
        'https://proxy.test/chats/123456/messages/42/media?include_album=false',
      ]);
    },
  );
  it('rejects unsupported documents, ambiguous manifests and wrong-message locators', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files, telegramBaseUrl: 'https://proxy.test' });
    const item = { kind: 'voice', media_id: '42:0', message_id: '42' };
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    for (const data of [
      [{ ...item, kind: 'document', mime_type: 'application/pdf' }],
      [item, { ...item, media_id: '42:1' }],
      [{ ...item, media_id: '41:0' }],
    ]) {
      fetcher.mockResolvedValueOnce(Response.json({ data }));
      await expect(
        sources.resolve({ kind: 'telegram', uri: 'https://t.me/c/123/42' }, context),
      ).rejects.toMatchObject({ code: 'invalid_source', retryable: false });
    }
  });
  it('names the fix for proxy failures only the owner can resolve and honours Retry-After', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files, telegramBaseUrl: 'https://proxy.test' });
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const problem = (status: number, type: string, headers: Record<string, string> = {}) =>
      new Response(
        JSON.stringify({ type: `https://telegram-proxy/errors/${type}`, detail: 'private text' }),
        { status, headers: { 'content-type': 'application/problem+json', ...headers } },
      );
    const source = { kind: 'telegram' as const, uri: 'tg://chat/-100123/42' };
    for (const [response, expected] of [
      [
        problem(401, 'unauthorized'),
        { code: 'source_not_configured', details: { setting: 'TELEGRAM_PROXY_TOKEN' } },
      ],
      [
        problem(503, 'telegram-auth-required'),
        { code: 'source_not_configured', details: { reason: 'telegram-auth-required' } },
      ],
      [
        problem(403, 'account-frozen'),
        { code: 'source_not_configured', details: { reason: 'account-frozen' } },
      ],
      [
        problem(503, 'telegram-connection'),
        { code: 'source_unavailable', retryable: true, details: { httpStatus: 503 } },
      ],
      [
        problem(429, 'local-rate-limit', { 'retry-after': '30' }),
        { code: 'source_unavailable', retryable: true, details: { retryAfterMs: 30_000 } },
      ],
      [new Response('not json', { status: 404 }), { code: 'source_not_found' }],
    ] as const) {
      fetcher.mockResolvedValueOnce(response);
      const failure = await sources.resolve(source, context).catch((error: unknown) => error);
      expect(failure).toMatchObject(expected);
      // Problem details are read for their type only; the body never reaches the error.
      expect(JSON.stringify(failure)).not.toContain('private text');
    }
  });
  it('qualifies Telegram media IDs by chat so equal message numbers never share a result', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files, telegramBaseUrl: 'https://proxy.test' });
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const ids: unknown[] = [];
    for (const chat of ['111', '222']) {
      fetcher.mockResolvedValueOnce(
        Response.json({ data: [{ message_id: '42', media_id: '42:0', kind: 'voice' }] }),
      );
      const resolved = await sources.resolve(
        { kind: 'telegram', uri: `tg://chat/${chat}/42` },
        context,
      );
      ids.push(resolved.metadata.mediaId);
      expect(resolved.metadata.itemId).toBe('42:0');
    }
    // A result saved before this change under the bare item ID cannot match either lookup.
    expect(ids).toEqual(['111:42:0', '222:42:0']);
    expect(ids).not.toContain('42:0');
  });
  it('routes both phases to the selected source override while preserving other defaults', async () => {
    const { files, context } = await setup();
    const source = { kind: 'telegram' as const, uri: 'tg://chat/123/42' };
    const resolved = { source, fileName: 'custom', metadata: {} };
    const artifact = { uri: '/tmp/custom', fileName: 'custom', fingerprint: 'override' };
    const override = {
      resolve: vi.fn().mockResolvedValue(resolved),
      materialize: vi.fn().mockResolvedValue(artifact),
    };
    const sources = new NodeSources({ files, overrides: { telegram: override } });
    expect(
      await sources.materialize(await sources.resolve(source, context), context, {
        audioOnly: true,
      }),
    ).toEqual(artifact);
    expect(override.resolve).toHaveBeenCalledWith(source, context);
    expect(override.materialize).toHaveBeenCalledWith(resolved, context, { audioOnly: true });
    await expect(
      sources.resolve({ kind: 'google_drive', uri: 'invalid' }, context),
    ).rejects.toThrow('absolute');
  });
});

function ytDlpFailure(
  stderr: string,
  exitCode: number | null = 1,
  extra: Partial<CommandError> = {},
) {
  return new CommandError(
    'yt-dlp',
    exitCode,
    null,
    extra.timedOut ?? false,
    extra.missing ?? false,
    {
      stderr,
    },
  );
}

describe('source failure classification', () => {
  const youtube = { kind: 'youtube', uri: 'https://youtube.com/watch?v=private-id' } as const;
  it.each([
    [
      "ERROR: [youtube] private-id: Sign in to confirm you're not a bot. Use --cookies",
      { code: 'source_auth_required', retryable: false, details: { reason: 'auth_required' } },
    ],
    [
      'ERROR: [youtube] private-id: Video unavailable. This video has been removed by the uploader',
      { code: 'source_not_found', retryable: false },
    ],
    [
      'ERROR: [twitter] 1: No video could be found in this tweet',
      { code: 'invalid_source', retryable: false, details: { reason: 'no_media' } },
    ],
    [
      'WARNING: retrying\nERROR: Unable to download webpage: HTTP Error 429: Too Many Requests',
      { code: 'source_unavailable', retryable: true, details: { httpStatus: 429 } },
    ],
    [
      'ERROR: Unable to download webpage: HTTP Error 403: Forbidden',
      { code: 'source_unavailable', retryable: true, details: { httpStatus: 403, tool: 'yt-dlp' } },
    ],
    [
      'ERROR: Unable to download webpage: HTTP Error 401: Unauthorized',
      { code: 'source_auth_required', retryable: false, details: { httpStatus: 401 } },
    ],
    [
      'ERROR: [youtube] private-id: Unable to extract player response',
      { code: 'source_unavailable', retryable: true, details: { reason: 'site_error' } },
    ],
    ['', { code: 'source_unavailable', details: { reason: 'no_error_line', exitCode: 1 } }],
  ])('classifies yt-dlp output %#', async (stderr, expected) => {
    const { files, context } = await setup();
    mocks.run.mockRejectedValueOnce(ytDlpFailure(stderr));
    const failure = new NodeSources({ files }).resolve(youtube, context);
    await expect(failure).rejects.toMatchObject(expected);
    // The service writes the message; yt-dlp output and the URL never reach it.
    const error = await failure.catch((caught: Error) => caught);
    expect(JSON.stringify({ ...error, message: error.message })).not.toMatch(/private-id|ERROR/);
  });
  it('maps missing, timed-out, unreadable and oversized yt-dlp runs', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files, maxDownloadBytes: 10 });
    mocks.run.mockRejectedValueOnce(ytDlpFailure('', null, { missing: true }));
    await expect(sources.resolve(youtube, context)).rejects.toMatchObject({
      code: 'source_not_configured',
    });
    mocks.run.mockRejectedValueOnce(ytDlpFailure('', null, { timedOut: true }));
    await expect(sources.resolve(youtube, context)).rejects.toMatchObject({
      code: 'source_timeout',
      retryable: true,
    });
    mocks.run.mockResolvedValueOnce('not json');
    await expect(sources.resolve(youtube, context)).rejects.toMatchObject({
      code: 'source_unavailable',
      details: { reason: 'invalid_output' },
    });
    const resolved = { source: youtube, fileName: 'v.mp4', metadata: {} };
    mocks.run.mockResolvedValueOnce(
      '[download] File is larger than max-filesize (2000 bytes > 10 bytes). Aborting.',
    );
    await expect(sources.materialize(resolved, context)).rejects.toMatchObject({
      code: 'media_too_large',
      details: { maxBytes: 10 },
    });
    expect(mocks.run.mock.calls.at(-1)![1]).toEqual(
      expect.arrayContaining(['--max-filesize', '10']),
    );
    mocks.run.mockRejectedValueOnce(
      ytDlpFailure('ERROR: File is larger than max-filesize (2000 bytes > 10 bytes)'),
    );
    await expect(sources.materialize(resolved, { ...context, attempt: 3 })).rejects.toMatchObject({
      code: 'media_too_large',
      details: { maxBytes: 10 },
    });
    mocks.run.mockResolvedValueOnce('');
    await expect(
      sources.materialize(resolved, { ...context, attempt: 2 }, { maxBytes: 4 }),
    ).rejects.toMatchObject({ code: 'source_unavailable', details: { reason: 'no_output' } });
    // A caller's smaller limit reaches the downloader.
    expect(mocks.run.mock.calls.at(-1)![1]).toEqual(
      expect.arrayContaining(['--max-filesize', '4']),
    );
    // Resolve keeps its short metadata timeout under a longer source deadline.
    mocks.run.mockResolvedValueOnce('{}');
    await new NodeSources({ files, timeoutMs: 30 * 60_000 }).resolve(youtube, context);
    expect(mocks.run.mock.calls.at(-1)![3]).toBe(60_000);
  });
  it('turns a missed source deadline into a retryable source_timeout, not cancellation', async () => {
    const { files, context } = await setup();
    class StalledSource extends DownloadSource {
      readonly kind = 'http';
      protected resolveSource(): never {
        throw new Error('unused');
      }
      protected download(_resolved: unknown, { signal }: { signal: AbortSignal }) {
        return new Promise<string>((_resolve, reject) =>
          signal.aborted
            ? reject(signal.reason)
            : signal.addEventListener('abort', () => reject(signal.reason)),
        );
      }
    }
    const resolved = {
      source: { kind: 'http', uri: 'https://example.com/a' },
      metadata: {},
    } as const;
    await expect(
      new StalledSource({ files, timeoutMs: 20 }).materialize(resolved, context),
    ).rejects.toMatchObject({
      code: 'source_timeout',
      retryable: true,
      details: { timeoutMs: 20 },
    });
    const controller = new AbortController();
    const cancelled = new StalledSource({ files, timeoutMs: 60_000 }).materialize(resolved, {
      ...context,
      signal: controller.signal,
    });
    controller.abort(new Error('shutdown'));
    await expect(cancelled).rejects.toThrow('shutdown');
  });
  it('lets the GET decide when HEAD is refused, and caps HTTP downloads by the caller limit', async () => {
    const { files, context } = await setup();
    const sources = new NodeSources({ files });
    const source = {
      kind: 'http',
      uri: 'https://bucket.example/a.mp3?X-Signature=secret',
    } as const;
    mocks.safe
      .mockRejectedValueOnce(sourceHttpError(403))
      .mockResolvedValueOnce(Readable.from(['presigned bytes']));
    const resolved = await sources.resolve(source, context);
    expect(resolved).toEqual({ source, fileName: 'a.mp3', metadata: {} });
    expect((await sources.materialize(resolved, context)).sizeBytes).toBe(15);
    mocks.safe.mockRejectedValueOnce(new Error('dns failure'));
    await expect(sources.resolve(source, context)).rejects.toThrow('dns failure');
    mocks.safe.mockResolvedValueOnce(Readable.from(['0123456789']));
    await expect(
      sources.materialize(resolved, { ...context, attempt: 2 }, { maxBytes: 4 }),
    ).rejects.toMatchObject({ code: 'media_too_large', details: { maxBytes: 4 } });
    mocks.safe.mockResolvedValueOnce(Readable.from([]));
    await expect(sources.materialize(resolved, { ...context, attempt: 3 })).rejects.toMatchObject({
      code: 'invalid_media',
      details: { reason: 'empty_file' },
    });
  });
  it('classifies Google Drive and local file failures', async () => {
    const { files, context } = await setup();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const sources = new NodeSources({ files });
    const drive = {
      kind: 'google_drive',
      uri: 'https://drive.google.com/file/d/abc/view',
    } as const;
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(sources.resolve(drive, context)).rejects.toMatchObject({
      code: 'source_not_found',
      message: 'Google Drive returned HTTP 404',
    });
    fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(sources.resolve(drive, context)).rejects.toMatchObject({
      code: 'source_auth_required',
    });
    mocks.token.mockResolvedValueOnce(null);
    await expect(sources.resolve(drive, context)).rejects.toMatchObject({
      code: 'source_not_configured',
      details: { setting: 'GOOGLE_SERVICE_ACCOUNT_JSON' },
    });
    await expect(
      sources.resolve({ kind: 'local_file', uri: join(tmpdir(), 'missing-media-file') }, context),
    ).rejects.toMatchObject({ code: 'source_not_found' });
    await expect(
      sources.resolve({ kind: 'local_file', uri: tmpdir() }, context),
    ).rejects.toMatchObject({ code: 'invalid_source' });
    const big = join(tmpdir(), `local-${process.pid}.bin`);
    await writeFile(big, '0123456789');
    try {
      const resolved = await sources.resolve({ kind: 'local_file', uri: big }, context);
      await expect(sources.materialize(resolved, context, { maxBytes: 4 })).rejects.toMatchObject({
        code: 'media_too_large',
      });
    } finally {
      await rm(big, { force: true });
    }
  });
});
