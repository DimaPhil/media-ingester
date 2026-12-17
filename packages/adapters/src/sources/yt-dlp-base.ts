import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Source, ResolvedSource } from '@media-ingest/contracts';
import { type AdapterContext, MediaError } from '@media-ingest/sdk';
import { publicUrl } from '../safe-fetch.js';
import { runCommand } from '../run-command.js';
import { CommandError } from '../command-error.js';
import { mediaTooLarge, sourceHttpError } from '../source-errors.js';
import { safeName } from '../files.js';
import type { YtDlpSourceRegistry, YtDlpSiteAuth } from '../source-registry.js';
import { DownloadSource, type DownloadOptions, type DownloadTarget } from './download.js';

export interface YtDlpOptions extends DownloadOptions {
  ytDlpPath?: string;
  ytDlpAllowedHosts?: string[];
  ytDlpAuth?: Record<string, YtDlpSiteAuth>;
}
/** yt-dlp metadata lookups are short; the download keeps the whole source deadline. */
const RESOLVE_TIMEOUT_MS = 60_000;
/**
 * The fields resolution reads, one JSON line per video, plus one line per enclosing playlist. The
 * full `--dump-single-json` document can exceed the output buffer: YouTube's auto-translated
 * caption URLs alone reach 11 MB for a one-minute video.
 */
const VIDEO_FIELDS = '%(.{id,title,ext,duration,availability,age_limit,is_live,live_status})j';
const PLAYLIST_FIELDS = 'playlist:%(.{_type})j';

/** Base name of the extraction yt-dlp saves in the attempt workspace as `<name>.info.json`. */
const INFO_NAME = 'source';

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

const heightLimit = (value?: number) =>
  value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/**
 * yt-dlp format expression. Audio-only formats are far smaller; muxed formats remain the
 * fallback. A height limit takes the best separate video and audio within it, which sites such as
 * YouTube offer well above their muxed 360p file; the last alternative covers audio-only media.
 */
export function formatSelector(audioOnly: boolean, maxVideoHeight?: number): string {
  if (audioOnly) return 'bestaudio/best[ext=mp4]/best';
  const height = heightLimit(maxVideoHeight);
  return height ? `bv*[height<=${height}]+ba/b[height<=${height}]/b` : 'best[ext=mp4]/best';
}

export abstract class YtDlpSourceBase extends DownloadSource<YtDlpOptions> {
  constructor(
    options: YtDlpOptions,
    private readonly registry: YtDlpSourceRegistry,
  ) {
    super(options);
  }
  protected selectSite(source: Source) {
    return this.registry.select(source);
  }
  protected async socialSource(
    source: Source,
  ): Promise<{ uri: string; args: string[]; siteId: string }> {
    const { site, url } = this.selectSite(source);
    await publicUrl(url.href);
    return {
      uri: url.href,
      siteId: site.id,
      args: [
        '--use-extractors',
        this.registry.extractorArgument(site),
        '--js-runtimes',
        'node',
        ...this.cookieArgs(site.id),
      ],
    };
  }
  /**
   * Runs yt-dlp on the extraction `resolveSource` saved in the attempt workspace, so the caption
   * calls and the download do not each repeat it (about four seconds on YouTube). `run` receives
   * the arguments that name the input. Without the file, or when the run on it fails (its media
   * URLs expire), the file is dropped and yt-dlp extracts from the page again.
   */
  protected async reusingExtraction<T>(
    uri: string,
    context: AdapterContext,
    signal: AbortSignal,
    run: (input: string[]) => Promise<T>,
  ): Promise<T> {
    const info = join(this.options.files.workspace(context), `${INFO_NAME}.info.json`);
    if (
      await stat(info).then(
        (file) => file.isFile(),
        () => false,
      )
    ) {
      try {
        return await run(['--load-info-json', info]);
      } catch (error) {
        if (signal.aborted) throw error;
        await rm(info, { force: true });
      }
    }
    return run(['--', uri]);
  }
  private cookieArgs(siteId: string): string[] {
    const auth = this.options.ytDlpAuth?.[siteId] ?? {};
    return [
      ...(auth.cookiesPath ? ['--cookies', auth.cookiesPath] : []),
      ...(auth.cookiesFromBrowser ? ['--cookies-from-browser', auth.cookiesFromBrowser] : []),
    ];
  }
  protected async resolveSource(source: Source, context: AdapterContext) {
    const { signal } = context;
    const { uri, args, siteId } = await this.socialSource(source);
    const workspace = this.options.files.workspace(context);
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    const raw = await runCommand(
      this.options.ytDlpPath ?? 'yt-dlp',
      [
        '--ignore-config',
        '--no-playlist',
        '--skip-download',
        // `--print` alone simulates and writes nothing; the saved extraction serves later calls.
        '--no-simulate',
        '--write-info-json',
        '--no-write-playlist-metafiles',
        '-o',
        `infojson:${join(workspace, INFO_NAME)}`,
        // The caption listing reads this extraction and must not see auto-translated tracks.
        '--extractor-args',
        'youtube:skip=translated_subs',
        '--print',
        VIDEO_FIELDS,
        '--print',
        PLAYLIST_FIELDS,
        '--socket-timeout',
        '30',
        ...args,
        '--',
        uri,
      ],
      signal,
      Math.min(RESOLVE_TIMEOUT_MS, this.deadlineMs),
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
    return {
      source: { ...source, uri },
      fileName: safeName(`${data.title ?? 'video'}.${data.ext ?? 'mp4'}`),
      metadata: {
        downloadProvider: siteId,
        ...(typeof data.id === 'string' ? { mediaId: data.id } : {}),
        ...(data.title ? { title: data.title } : {}),
        // Site facts that let a provider read the media remotely; absent values disable that.
        ...(typeof data.duration === 'number' && data.duration > 0
          ? { durationMs: Math.round(data.duration * 1000) }
          : {}),
        ...(typeof data.availability === 'string' ? { availability: data.availability } : {}),
        ...(typeof data.age_limit === 'number' ? { ageLimit: data.age_limit } : {}),
        ...(typeof data.live_status === 'string' || typeof data.is_live === 'boolean'
          ? {
              live:
                data.is_live === true ||
                !['not_live', 'was_live'].includes(data.live_status ?? 'not_live'),
            }
          : {}),
      },
    };
  }
  protected async download(
    { source, metadata }: ResolvedSource,
    context: AdapterContext,
    { directory, maxBytes, audioOnly, maxVideoHeight }: DownloadTarget,
  ) {
    const { signal } = context;
    const { uri, args } = await this.socialSource(source);
    const expectedId = source.kind === 'youtube' && metadata.mediaId;
    // A retried download shares the attempt workspace; `--no-part` leaves a failed try's partial
    // file under the final name, which yt-dlp would resume or count as a second output.
    const downloads = (name: string) => name.startsWith('download-');
    const clear = async () => {
      await Promise.all(
        (await readdir(directory))
          .filter(downloads)
          .map((name) => rm(join(directory, name), { force: true })),
      );
    };
    const output = await this.reusingExtraction(uri, context, signal, async (input) => {
      await clear();
      return runCommand(
        this.options.ytDlpPath ?? 'yt-dlp',
        [
          '--ignore-config',
          '--no-playlist',
          '--no-part',
          '--no-continue',
          '--socket-timeout',
          '30',
          '--max-filesize',
          String(maxBytes),
          ...args,
          '-f',
          formatSelector(audioOnly, maxVideoHeight),
          // Merging separate video and audio must give the same bytes on every download: a retry
          // compares the file's fingerprint with the one its checkpoints were made from.
          ...(heightLimit(maxVideoHeight) ? ['--ppa', 'Merger+ffmpeg_o:-fflags +bitexact'] : []),
          '-o',
          join(
            directory,
            expectedId ? 'download-%(id)s.%(ext)s' : 'download-%(autonumber)05d.%(ext)s',
          ),
          ...input,
        ],
        signal,
        this.deadlineMs,
      );
    }).catch((error: unknown) => {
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
  }
}
