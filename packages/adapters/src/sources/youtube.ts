import type { ResolvedSource } from '@media-ingest/contracts';
import { MediaError, type AdapterContext, type CaptionOutcome } from '@media-ingest/sdk';
import { ZodError } from 'zod';
import { CommandError } from '../command-error.js';
import type { YtDlpSiteDefinition } from '../source-registry.js';
import { YtDlpSourceBase, ytDlpError } from './yt-dlp-base.js';
import { youtubeCaptions } from './youtube-captions.js';

export class YouTubeSource extends YtDlpSourceBase {
  readonly kind = 'youtube';
  async captions(
    resolved: ResolvedSource,
    context: AdapterContext,
    inputLanguage?: string,
  ): Promise<CaptionOutcome> {
    context.signal.throwIfAborted();
    if (resolved.source.kind !== this.kind)
      throw new MediaError('invalid_input', 'Expected a youtube source');
    const timeoutMs = Math.min(this.deadlineMs, 30_000);
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([deadline, context.signal]);
    const source = await this.socialSource(resolved.source);
    try {
      const result = await this.reusingExtraction(source.uri, context, signal, (input) =>
        youtubeCaptions(
          resolved.metadata,
          this.options.ytDlpPath ?? 'yt-dlp',
          { input, args: source.args },
          this.options.files.workspace(context),
          signal,
          timeoutMs,
          inputLanguage,
        ),
      );
      signal.throwIfAborted();
      return result;
    } catch (error) {
      context.signal.throwIfAborted();
      if (deadline.aborted) return { reason: 'timeout' };
      if (error instanceof SyntaxError || error instanceof ZodError) return { reason: 'invalid' };
      const failure = ytDlpError(error, 8 * 1024 * 1024);
      if (failure instanceof MediaError) {
        if (failure.code === 'media_too_large') return { reason: 'limit' };
        if (failure.code === 'source_timeout') return { reason: 'timeout' };
        if (
          error instanceof CommandError &&
          /^ERROR: (?!.*subtitles).*HTTP Error 403/im.test(error.stderr)
        )
          throw failure;
        if (
          failure.code === 'source_unavailable' ||
          failure.code === 'source_not_configured' ||
          (failure.code === 'source_not_found' &&
            error instanceof CommandError &&
            /ERROR: .*subtitles.*HTTP Error (404|410)/i.test(error.stderr))
        )
          return { reason: 'unavailable' };
      }
      throw failure;
    }
  }
  static readonly site: YtDlpSiteDefinition = {
    id: 'youtube',
    hosts: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'],
    extractors: ['youtube'],
    validateUrl(url) {
      const id =
        url.hostname === 'youtu.be'
          ? url.pathname.slice(1).replace(/\/$/, '')
          : url.pathname === '/watch'
            ? url.searchParams.get('v')
            : url.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]+)\/?$/)?.[1];
      if (url.searchParams.has('list') || !id || !/^[A-Za-z0-9_-]+$/.test(id))
        throw new MediaError(
          'invalid_input',
          'Expected one YouTube video, not a playlist, channel or search URL',
        );
    },
  };
}
