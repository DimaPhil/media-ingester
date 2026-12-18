import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { MediaError } from '@media-ingest/sdk';
import { runCommand, type RunCommandOptions } from '../run-command.js';
import { CommandError } from '../command-error.js';
import { mediaTooLarge, sourceHttpError } from '../source-errors.js';
import {
  formatSelector,
  selectFormatFromInfo,
  type YtDlpFormat,
  type FormatSelectionBudget,
} from './yt-dlp-formats.js';

/**
 * The fields resolution reads, one JSON line per video, plus one line per enclosing playlist. The
 * full `--dump-single-json` document can exceed the output buffer: YouTube's auto-translated
 * caption URLs alone reach 11 MB for a one-minute video.
 */
const VIDEO_FIELDS = '%(.{id,title,ext,duration,availability,age_limit,is_live,live_status})j';
const PLAYLIST_FIELDS = 'playlist:%(.{_type})j';

/** Base name of the extraction yt-dlp saves in the attempt workspace as `<name>.info.json`. */
const INFO_NAME = 'source';
const infoPath = (workspace: string) => join(workspace, INFO_NAME + '.info.json');

// yt-dlp skips a file over --max-filesize with this notice, usually still exiting 0.
const oversized = /larger than max-filesize/i;

/** yt-dlp `ERROR:` lines mapped to a stable outcome. The first match wins. */
const ytDlpFailures: ReadonlyArray<[RegExp, string, string, string]> = [
  [
    /sign in|log ?in|cookies|members[- ]only|is private|private video|confirm your age|not a bot|premium/i,
    'source_auth_required',
    'auth_required',
    'The site requires sign-in, cookies or access the server does not have',
  ],
  [
    /no video (formats|could be found)|no media found|unsupported url/i,
    'invalid_source',
    'no_media',
    'The site has no downloadable media at this URL',
  ],
  [
    /video unavailable|has been removed|no longer available|does not exist|been deleted|not made this video available/i,
    'source_not_found',
    'unavailable',
    'The site reports the media as unavailable',
  ],
];

/**
 * Classifies a failed yt-dlp run from its exit and error lines. The output itself is never
 * copied into the error: it can contain the URL, titles or cookie paths.
 */
export function ytDlpError(error: unknown, maxBytes?: number): unknown {
  if (!(error instanceof CommandError)) return error;
  const { exitCode } = error;
  if (maxBytes !== undefined && oversized.test(`${error.stdout}\n${error.stderr}`))
    return mediaTooLarge(maxBytes);
  if (error.missing)
    return new MediaError('source_not_configured', 'yt-dlp is not installed on the server', false, {
      tool: 'yt-dlp',
    });
  if (error.timedOut)
    return new MediaError('source_timeout', 'yt-dlp did not finish in time', true, {
      tool: 'yt-dlp',
    });
  const lines = error.stderr
    .split('\n')
    .filter((line) => line.startsWith('ERROR:'))
    .join('\n');
  for (const [pattern, code, reason, message] of ytDlpFailures)
    if (pattern.test(lines))
      return new MediaError(code, message, false, { tool: 'yt-dlp', exitCode, reason });
  const status = Number(/HTTP Error (\d{3})/.exec(lines)?.[1]);
  // Without a sign-in message, a 403 from a site's media servers is usually an expired signed
  // format URL or throttling, which a later run gets past.
  if (status === 403)
    return new MediaError('source_unavailable', 'The site refused the media request', true, {
      httpStatus: status,
      tool: 'yt-dlp',
      exitCode,
    });
  if (status) {
    const classified = sourceHttpError(status, 'The site');
    return new MediaError(classified.code, classified.message, classified.retryable, {
      ...classified.details,
      tool: 'yt-dlp',
      exitCode,
    });
  }
  return new MediaError('source_unavailable', 'yt-dlp could not fetch the media', true, {
    tool: 'yt-dlp',
    exitCode,
    reason: lines ? 'site_error' : 'no_error_line',
  });
}

export function clearSavedInfo(workspace: string) {
  return rm(infoPath(workspace), { force: true });
}

async function readSavedInfoJson(workspace: string) {
  try {
    return JSON.parse(await readFile(infoPath(workspace), 'utf8')) as {
      formats?: YtDlpFormat[];
      duration?: number;
    };
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined;
    throw error;
  }
}

/** Captions and downloads share one attempt's extraction. Signed URLs may expire. */
export async function reusingExtraction<T>(
  workspace: string,
  uri: string,
  signal: AbortSignal,
  run: (input: string[]) => Promise<T>,
  onRefresh?: (error: unknown) => Promise<T>,
) {
  const info = infoPath(workspace);
  if (
    await stat(info).then(
      (file) => file.isFile(),
      () => false,
    )
  ) {
    try {
      return await run(['--load-info-json', info]);
    } catch (error) {
      if (
        signal.aborted ||
        (error instanceof MediaError &&
          [
            'invalid_input',
            'media_too_large',
            'source_changed',
            'invalid_source',
            'source_timeout',
            'source_not_configured',
          ].includes(error.code))
      )
        throw error;
      await clearSavedInfo(workspace);
      if (onRefresh) return onRefresh(error);
    }
  }
  if (onRefresh)
    return onRefresh(new MediaError('source_unavailable', 'Web extraction expired', true));
  return run(['--', uri]);
}

interface Invocation extends RunCommandOptions {
  binary: string;
  uri: string;
  extraArgs: string[];
  signal: AbortSignal;
  timeoutMs: number;
}

export async function resolveYtDlpMedia({
  binary,
  uri,
  extraArgs,
  signal,
  timeoutMs,
  envOverrides,
  workspace,
  rejectLive,
}: Invocation & { workspace: string; rejectLive?: boolean }) {
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await clearSavedInfo(workspace);
  const raw = await runCommand(
    binary,
    [
      '--ignore-config',
      '--no-playlist',
      '--no-progress',
      '--skip-download',
      // `--print` alone simulates and writes nothing; the saved extraction serves later calls.
      '--no-simulate',
      '--write-info-json',
      '--no-write-playlist-metafiles',
      '-o',
      `infojson:${join(workspace, INFO_NAME)}`,
      '--compat-options',
      'manifest-filesize-approx',
      '--print',
      VIDEO_FIELDS,
      '--print',
      PLAYLIST_FIELDS,
      '--socket-timeout',
      '30',
      ...extraArgs,
      '--',
      uri,
    ],
    signal,
    timeoutMs,
    { envOverrides },
  ).catch((error: unknown) => {
    throw ytDlpError(error);
  });
  let items: unknown[] = [];
  try {
    items = raw
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as unknown);
  } catch {
    items = [];
  }
  if (!items.length || items.some((item) => !item || typeof item !== 'object'))
    throw new MediaError('source_unavailable', 'yt-dlp returned unreadable metadata', true, {
      tool: 'yt-dlp',
      reason: 'invalid_output',
    });
  // Only the playlist line carries `_type`; a video line never does.
  if (items.length > 1 || '_type' in (items[0] as object))
    throw new MediaError(
      'invalid_input',
      'Playlists and multi-item posts are not supported; select a single video',
    );
  const data = items[0] as {
    id?: string;
    title?: string;
    ext?: string;
    duration?: number;
    availability?: string;
    age_limit?: number;
    is_live?: boolean;
    live_status?: string;
  };

  const live =
    typeof data.live_status === 'string' || typeof data.is_live === 'boolean'
      ? data.is_live === true || !['not_live', 'was_live'].includes(data.live_status ?? 'not_live')
      : undefined;
  if (rejectLive && live) {
    await clearSavedInfo(workspace);
    throw new MediaError(
      'invalid_source',
      'Live streams are not supported for web extraction',
      false,
      { reason: 'live_stream' },
    );
  }
  return {
    id: typeof data.id === 'string' ? data.id : undefined,
    title: typeof data.title === 'string' ? data.title : undefined,
    ext: typeof data.ext === 'string' ? data.ext : undefined,
    durationMs:
      typeof data.duration === 'number' &&
      Number.isFinite(data.duration * 1000) &&
      data.duration > 0
        ? Math.round(data.duration * 1000)
        : undefined,
    availability: typeof data.availability === 'string' ? data.availability : undefined,
    ageLimit: typeof data.age_limit === 'number' ? data.age_limit : undefined,
    live,
  };
}

interface DownloadInvocation extends Invocation, FormatSelectionBudget {
  directory: string;
  expectedId?: string;
  concurrentFragments?: number;
  onRefresh?: (error: unknown) => Promise<string>;
}

export async function downloadYtDlpMedia(options: DownloadInvocation) {
  const {
    binary,
    uri,
    extraArgs,
    signal,
    timeoutMs,
    envOverrides,
    directory,
    maxBytes,
    audioOnly,
    maxVideoHeight,
    expectedId,
    concurrentFragments,
    onRefresh,
  } = options;
  const downloads = (name: string) => name.startsWith('download-');
  return reusingExtraction(
    directory,
    uri,
    signal,
    async (input) => {
      const saved = await readSavedInfoJson(directory);
      // Web downloads must use the extraction that passed the single-item and live checks.
      if (onRefresh && !saved)
        throw new MediaError('source_unavailable', 'Invalid web extraction', true);
      const format =
        selectFormatFromInfo(saved, options) ?? formatSelector(audioOnly, maxVideoHeight);
      // --no-part leaves partial files under their final names on a failed try.
      await Promise.all(
        (await readdir(directory))
          .filter(downloads)
          .map((name) => rm(join(directory, name), { force: true })),
      );
      const output = await runCommand(
        binary,
        [
          '--ignore-config',
          '--no-playlist',
          '--no-progress',
          '--no-part',
          '--no-continue',
          '--abort-on-unavailable-fragments',
          '--socket-timeout',
          '30',
          '--max-filesize',
          String(maxBytes),
          ...(concurrentFragments ? ['-N', String(concurrentFragments)] : []),
          ...extraArgs,
          '-f',
          format,
          // Checkpoint fingerprints must survive both merging and single-stream HLS remuxes.
          ...['Merger', 'FixupM3u8', 'FixupM4a'].flatMap((step) => [
            '--ppa',
            step + '+ffmpeg_o:-fflags +bitexact',
          ]),
          '-o',
          join(
            directory,
            expectedId ? 'download-%(id)s.%(ext)s' : 'download-%(autonumber)05d.%(ext)s',
          ),
          ...input,
        ],
        signal,
        timeoutMs,
        { envOverrides },
      ).catch((error: unknown) => {
        throw ytDlpError(error, maxBytes);
      });
      const entries = (await readdir(directory)).filter(
        (name) => downloads(name) && !name.endsWith('.ytdl'),
      );
      // yt-dlp exits 0 after skipping an oversized format. With separate video and audio formats
      // the other one is still downloaded, which leaves one file that is not the requested media.
      if (oversized.test(output)) throw mediaTooLarge(maxBytes);
      if (entries.length !== 1) {
        throw new MediaError(
          'source_unavailable',
          'yt-dlp did not produce exactly one media file',
          true,
          {
            tool: 'yt-dlp',
            files: entries.length,
            reason: 'no_output',
          },
        );
      }
      if (expectedId && !entries[0]!.startsWith(`download-${expectedId}.`))
        throw new MediaError('source_changed', 'YouTube video changed after resolution');
      return join(directory, entries[0]!);
    },
    onRefresh,
  );
}
