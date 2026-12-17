import { mkdir, mkdtemp, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResolvedSource } from '@media-ingest/contracts';
import { MediaError, type CaptionOutcome } from '@media-ingest/sdk';
import { z } from 'zod';
import { runCommand } from '../run-command.js';
import { parseCaptions } from './caption-parser.js';

const maxBytes = 8 * 1024 * 1024;
const video = z.object({
  id: z.string(),
  duration: z.number().nullish(),
  live_status: z.string().nullish(),
  is_live: z.boolean().nullish(),
  language: z.string().nullish(),
  subtitles_table: z.string().nullish(),
  automatic_captions_table: z.string().nullish(),
});
const formats = z.array(
  z.object({
    acodec: z.string().nullish(),
    language: z.string().nullish(),
    language_preference: z.number().nullish(),
    format_note: z.string().nullish(),
  }),
);
const requested = z.tuple([z.object({ ext: z.enum(['json3', 'vtt']), url: z.string() })]);

function normalize(id?: string | null) {
  if (!id || !/^[a-zA-Z][a-zA-Z0-9-]{0,62}$/.test(id)) return;
  try {
    const language = Intl.getCanonicalLocales(id.replace(/-orig$/i, ''))[0];
    return language === 'und' ? undefined : language;
  } catch {
    return;
  }
}

function tracks(table: string | null | undefined, trackKind: 'manual' | 'automatic') {
  return (table ?? '')
    .split('\n')
    .slice(1)
    .flatMap((row) => {
      const trackId = row.trim().split(/\s+/, 1)[0]!;
      const language = normalize(trackId);
      if (!language || !/\b(?:json3|vtt)\b/.test(row)) return [];
      return [{ trackId, language, trackKind }];
    });
}

function compatible(left: string, right: string) {
  return left === right || left === right.split('-')[0] || right === left.split('-')[0];
}

function select(data: z.infer<typeof video>, streams: z.infer<typeof formats>, hint?: string) {
  const available = [
    ...tracks(data.subtitles_table, 'manual'),
    ...tracks(data.automatic_captions_table, 'automatic'),
  ];
  if (!available.length) return { reason: 'missing' } as const;
  const audio = streams.flatMap((stream) => {
    const language = normalize(stream.language);
    return stream.acodec !== 'none' && language
      ? [{ ...stream, language, dubbed: /\bdub(?:bed)?\b/i.test(stream.format_note ?? '') }]
      : [];
  });
  const native = audio.filter((stream) => !stream.dubbed);
  const originals = native.filter(
    (stream) => stream.language_preference === 10 || /\boriginal\b/i.test(stream.format_note ?? ''),
  );
  const markers = available.filter((track) => /-orig$/i.test(track.trackId));
  const mismatch = { reason: 'language' } as const;
  const marked = new Set(markers.map((track) => track.language));
  const [marker] = marked;
  if (marked.size > 1) return mismatch;
  const evidence = originals.length
    ? originals
    : native.filter((stream) => !marker || compatible(stream.language, marker));
  const languages = new Set(evidence.map((stream) => stream.language));
  const [spoken] = languages;
  if (languages.size > 1 || (audio.length && !spoken)) return mismatch;
  const original = spoken ?? marker ?? normalize(data.language);
  const constraint = hint === undefined ? (marker ?? original) : normalize(hint);
  if (!original || !constraint || !compatible(original, constraint)) return mismatch;
  if (marker && (!compatible(marker, original) || !compatible(marker, constraint))) return mismatch;
  const target =
    [constraint, marker, original].find((language) => language?.includes('-')) ?? original;
  let matches = available.filter((track) => track.language === target);
  if (!matches.length && marker && !constraint.includes('-'))
    matches = available.filter((track) => track.language === marker);
  if (!matches.length && !target.includes('-'))
    matches = available.filter((track) => track.language.startsWith(`${target}-`));
  if (new Set(matches.map((track) => track.language)).size !== 1) return mismatch;
  const selected = matches[0]!.language;
  if (
    audio.some((stream) => stream.dubbed && stream.language === selected) &&
    !evidence.some((stream) => stream.language === selected)
  )
    return mismatch;
  const manual = matches.filter((track) => track.trackKind === 'manual');
  const markedMatches = matches.filter((track) => markers.includes(track));
  const candidates = manual.length ? manual : markedMatches.length ? markedMatches : matches;
  return candidates.sort((left, right) =>
    left.trackId < right.trackId ? -1 : left.trackId > right.trackId ? 1 : 0,
  )[0]!;
}

function verifyId(id: unknown, expected: string) {
  if (id !== expected)
    throw new MediaError('source_changed', 'YouTube video changed after resolution');
}

export async function youtubeCaptions(
  metadata: ResolvedSource['metadata'],
  binary: string,
  /** `input` names the video: `--` and its URL, or a saved extraction to load. */
  source: { input: string[]; args: string[] },
  workspace: string,
  signal: AbortSignal,
  timeoutMs: number,
  hint?: string,
): Promise<CaptionOutcome> {
  const { mediaId, durationMs } = metadata;
  if (typeof mediaId !== 'string' || !mediaId) return { reason: 'unavailable' };
  const expectedId = mediaId;
  if (
    metadata.live !== false ||
    typeof durationMs !== 'number' ||
    !Number.isSafeInteger(durationMs) ||
    durationMs <= 0
  )
    return { reason: 'duration' };
  async function run(...args: string[]) {
    signal.throwIfAborted();
    const raw = await runCommand(
      binary,
      [
        '--ignore-config',
        '--no-playlist',
        '--skip-download',
        '--retries',
        '0',
        '--extractor-retries',
        '0',
        '--extractor-args',
        'youtube:skip=translated_subs',
        '--print',
        'playlist:%(.{_type})j',
        ...source.args,
        ...args,
        ...source.input,
      ],
      signal,
      timeoutMs,
    );
    signal.throwIfAborted();
    if (/larger than max-filesize/i.test(raw))
      throw new MediaError('media_too_large', 'Caption exceeds size limit');
    const lines = raw.trim().split('\n');
    if (lines.length > 2) throw new MediaError('invalid_input', 'Expected a single YouTube video');
    const info = video.parse(JSON.parse(lines[0]!));
    verifyId(info.id, expectedId);
    if (
      info.is_live ||
      (typeof info.live_status !== 'string'
        ? info.is_live !== false
        : !['not_live', 'was_live'].includes(info.live_status)) ||
      !info.duration ||
      Math.round(info.duration * 1000) !== durationMs
    )
      return null;
    return { info, details: lines[1] === 'NA' ? [] : (JSON.parse(lines[1] ?? '[]') as unknown) };
  }
  const listing = await run(
    '--print',
    '%(.{id,duration,is_live,live_status,language,subtitles_table,automatic_captions_table})j',
    '--print',
    '%(formats.:.{acodec,language,language_preference,format_note})j',
  );
  if (!listing) return { reason: 'duration' };
  const chosen = select(listing.info, formats.parse(listing.details), hint);
  if ('reason' in chosen) return chosen;
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const folder = await mkdtemp(join(workspace, 'captions-'));
  const result = await run(
    '--print',
    '%(.{id,duration,is_live,live_status})j',
    '--print',
    '%(requested_subtitles.:.{ext,url})j',
    '--no-simulate',
    '--no-progress',
    '--max-filesize',
    String(maxBytes),
    chosen.trackKind === 'manual' ? '--write-subs' : '--write-auto-subs',
    '--sub-langs',
    `^${chosen.trackId}$`,
    '--sub-format',
    'json3/vtt',
    '-o',
    join(folder, 'caption.%(ext)s'),
  );
  if (!result) return { reason: 'duration' };
  const files = await readdir(folder, { withFileTypes: true });
  if (!files.length) return { reason: 'missing' };
  const [{ ext: format, url }] = requested.parse(result.details);
  const endpoint = URL.parse(url);
  if (
    !endpoint ||
    endpoint.protocol !== 'https:' ||
    !/^(?:www\.)?youtube\.com$/.test(endpoint.hostname) ||
    endpoint.port ||
    endpoint.username ||
    endpoint.password
  )
    throw new MediaError('invalid_input', 'Unsafe YouTube caption URL');
  const params = endpoint.searchParams;
  if (params.has('v')) verifyId(params.get('v'), mediaId);
  if (
    params.has('tlang') ||
    (params.has('lang') && normalize(params.get('lang')) !== chosen.language)
  )
    return { reason: 'language' };
  const name = `caption.${chosen.trackId}.${format}`;
  if (files.length !== 1 || files[0]?.name !== name || !files[0].isFile())
    return { reason: 'invalid' };
  const path = join(folder, name);
  if ((await stat(path)).size > maxBytes) return { reason: 'limit' };
  const bytes = await readFile(path, { signal });
  if (bytes.length > maxBytes) return { reason: 'limit' };
  const segments = parseCaptions(bytes, format, durationMs);
  return segments ? { ...chosen, format, durationMs, bytes, segments } : { reason: 'invalid' };
}
