import type { Source, ResolvedSource } from '@media-ingest/contracts';
import type { AdapterContext } from '@media-ingest/sdk';
import { publicUrl } from '../safe-fetch.js';
import { safeName } from '../files.js';
import type { YtDlpSourceRegistry, YtDlpSiteAuth } from '../source-registry.js';
import { DownloadSource, type DownloadOptions, type DownloadTarget } from './download.js';
import { resolveYtDlpMedia, downloadYtDlpMedia, reusingExtraction } from './yt-dlp-runner.js';
export { formatSelector } from './yt-dlp-formats.js';
export { ytDlpError } from './yt-dlp-runner.js';

export interface YtDlpOptions extends DownloadOptions {
  ytDlpPath?: string;
  ytDlpAllowedHosts?: string[];
  ytDlpAuth?: Record<string, YtDlpSiteAuth>;
}
/** yt-dlp metadata lookups are short; the download keeps the whole source deadline. */
const RESOLVE_TIMEOUT_MS = 60_000;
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
  protected async reusingExtraction<T>(
    uri: string,
    context: AdapterContext,
    signal: AbortSignal,
    run: (input: string[]) => Promise<T>,
  ): Promise<T> {
    return reusingExtraction(this.options.files.workspace(context), uri, signal, run);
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

    const data = await resolveYtDlpMedia({
      binary: this.options.ytDlpPath ?? 'yt-dlp',
      uri,
      signal,
      workspace: this.options.files.workspace(context),
      timeoutMs: Math.min(RESOLVE_TIMEOUT_MS, this.deadlineMs),
      extraArgs: [...args, '--extractor-args', 'youtube:skip=translated_subs'],
    });
    return {
      source: { ...source, uri },
      fileName: safeName(`${data.title ?? 'video'}.${data.ext ?? 'mp4'}`),
      metadata: {
        downloadProvider: siteId,
        ...(typeof data.id === 'string' ? { mediaId: data.id } : {}),
        ...(data.title ? { title: data.title } : {}),
        ...(data.durationMs ? { durationMs: data.durationMs } : {}),
        ...(data.availability !== undefined ? { availability: data.availability } : {}),
        ...(data.ageLimit !== undefined ? { ageLimit: data.ageLimit } : {}),
        ...(data.live !== undefined ? { live: data.live } : {}),
      },
    };
  }
  protected async download(
    { source, metadata }: ResolvedSource,
    context: AdapterContext,
    target: DownloadTarget,
  ) {
    const { uri, args } = await this.socialSource(source);
    return downloadYtDlpMedia({
      ...target,
      binary: this.options.ytDlpPath ?? 'yt-dlp',
      uri,
      extraArgs: args,
      signal: context.signal,
      timeoutMs: this.deadlineMs,
      durationMs: typeof metadata.durationMs === 'number' ? metadata.durationMs : undefined,
      expectedId:
        source.kind === 'youtube' && typeof metadata.mediaId === 'string'
          ? metadata.mediaId
          : undefined,
    });
  }
}
