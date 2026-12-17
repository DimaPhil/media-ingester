import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runCommand } from '../src/run-command.js';
import { youtubeCaptions } from '../src/sources/youtube-captions.js';

vi.mock('../src/run-command.js', () => ({ runCommand: vi.fn() }));
const run = vi.mocked(runCommand);
afterEach(() => {
  run.mockReset();
});

async function read(
  streams: object[],
  ids: string[],
  hint?: string,
  status: object = { live_status: 'not_live' },
) {
  const workspace = await mkdtemp(join(tmpdir(), 'youtube-selection-'));
  const info = { id: 'abcdefghijk', duration: 6, ...status };
  const table = ['Language Name Formats', ...ids.map((id) => `${id} Name vtt`)].join('\n');
  run
    .mockResolvedValueOnce(
      `${JSON.stringify({ ...info, automatic_captions_table: table })}\n${JSON.stringify(streams)}`,
    )
    .mockImplementationOnce(async (_, args) => {
      const id = args[args.indexOf('--sub-langs') + 1]!.slice(1, -1);
      await writeFile(
        args[args.indexOf('-o') + 1]!.replace('%(ext)s', `${id}.vtt`),
        'WEBVTT\n\n00:00:00.400 --> 00:00:06.000\nHello\n',
      );
      const url = `https://www.youtube.com/api/timedtext?lang=${id.replace(/-orig$/, '')}`;
      return `${JSON.stringify(info)}\n${JSON.stringify([{ ext: 'vtt', url }])}`;
    });
  try {
    return await youtubeCaptions(
      { mediaId: info.id, durationMs: 6000, live: false },
      'yt-dlp',
      { input: ['--', `https://youtu.be/${info.id}`], args: [] },
      workspace,
      new AbortController().signal,
      30000,
      hint,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

const us = { language: 'en-US', language_preference: 10 };
const unknown = { language: 'und' };
it.each([
  { streams: [us], hint: undefined },
  { streams: [{ language: 'en-US' }], hint: 'en' },
  { streams: [unknown], hint: 'en' },
  { streams: [unknown, us], hint: 'EN' },
])('prefers the original selector for $streams and hint $hint', async ({ streams, hint }) => {
  expect(
    await read(streams, ['en', 'en-orig'], hint, { live_status: null, is_live: false }),
  ).toMatchObject({
    trackId: 'en-orig',
    language: 'en',
    segments: [{ startMs: 400, endMs: 6000, text: 'Hello' }],
  });
  expect(run).toHaveBeenCalledTimes(2);
});

it.each([
  { streams: [unknown], ids: ['en'] },
  { streams: [us], ids: ['en-orig'], hint: 'en-US' },
  { streams: [us], ids: ['en-GB-orig'] },
  { streams: [us, { ...us, language: 'en-GB' }], ids: ['en-orig'] },
  {
    streams: [{ language: 'en' }, { language: 'en-US', format_note: 'dubbed' }],
    ids: ['en-US-orig'],
  },
])(
  'rejects uncertain or incompatible originals: $streams / $ids',
  async ({ streams, ids, hint }) => {
    expect(await read(streams, ids, hint)).toEqual({ reason: 'language' });
    expect(run).toHaveBeenCalledTimes(1);
  },
);

it.each([null, true])(
  'requires explicit non-live evidence when live_status is null: %s',
  async (is_live) => {
    expect(await read([us], ['en-orig'], undefined, { live_status: null, is_live })).toEqual({
      reason: 'duration',
    });
    expect(run).toHaveBeenCalledTimes(1);
  },
);
