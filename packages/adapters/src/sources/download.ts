import { mkdir, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import {
  MediaError,
  type AdapterContext,
  type MaterializeOptions,
  type SourceAdapter,
} from '@media-ingest/sdk';
import type { ResolvedSource, Source } from '@media-ingest/contracts';
import type { NodeFiles } from '../files.js';
import { mediaTooLarge } from '../source-errors.js';

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 4 * 1024 ** 3;
const DEFAULT_PREFERRED_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

export interface DownloadOptions {
  files: NodeFiles;
  /** Deadline for each of resolve and materialize (`MEDIA_DOWNLOAD_TIMEOUT_MS`). */
  timeoutMs?: number;
  maxDownloadBytes?: number;
  preferredDownloadBytes?: number;
}

export interface DownloadTarget {
  directory: string;
  path: string;
  maxBytes: number;
  preferredMaxBytes: number;
  /** Only the audio stream is needed; a subclass may download less. */
  audioOnly: boolean;
  /** Tallest video the caller needs; a subclass with several renditions picks one within it. */
  maxVideoHeight?: number;
}

/** Template for a bounded, attempt-local download through the SDK source port. */
export abstract class DownloadSource<
  Options extends DownloadOptions = DownloadOptions,
> implements SourceAdapter {
  abstract readonly kind: Source['kind'];

  constructor(protected readonly options: Options) {}

  protected abstract resolveSource(
    source: Source,
    context: AdapterContext,
  ): Promise<ResolvedSource>;
  protected abstract download(
    resolved: ResolvedSource,
    context: AdapterContext,
    target: DownloadTarget,
  ): Promise<string | { path: string; fingerprint: string }>;

  protected get deadlineMs(): number {
    return this.options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  }

  /** Runs one phase under the source deadline; missing it is `source_timeout`, not cancellation. */
  private async bounded<T>(
    source: Source,
    context: AdapterContext,
    run: (context: AdapterContext) => Promise<T>,
  ): Promise<T> {
    if (source.kind !== this.kind)
      throw new MediaError('invalid_input', `Expected a ${this.kind} source`);
    const timeoutMs = this.deadlineMs;
    const deadline = AbortSignal.timeout(timeoutMs);
    try {
      return await run({ ...context, signal: AbortSignal.any([context.signal, deadline]) });
    } catch (error) {
      if (deadline.aborted && !context.signal.aborted)
        throw new MediaError(
          'source_timeout',
          `Source did not finish within ${Math.round(timeoutMs / 1000)} s`,
          true,
          { timeoutMs },
        );
      throw error;
    }
  }
  async resolve(source: Source, context: AdapterContext): Promise<ResolvedSource> {
    return this.bounded(source, context, (bounded) => this.resolveSource(source, bounded));
  }
  async materialize(
    resolved: ResolvedSource,
    context: AdapterContext,
    options: MaterializeOptions = {},
  ) {
    return this.bounded(resolved.source, context, async (attempt) => {
      const directory = this.options.files.workspace(context);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const maxBytes = Math.min(
        this.options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES,
        options.maxBytes ?? Infinity,
      );
      const downloaded = await this.download(resolved, attempt, {
        directory,
        path: join(directory, 'source-media'),
        maxBytes,
        preferredMaxBytes: Math.min(
          this.options.preferredDownloadBytes ?? DEFAULT_PREFERRED_DOWNLOAD_BYTES,
          maxBytes,
        ),
        audioOnly: options.audioOnly === true,
        ...(options.maxVideoHeight === undefined ? {} : { maxVideoHeight: options.maxVideoHeight }),
      });
      attempt.signal.throwIfAborted();
      const path = typeof downloaded === 'string' ? downloaded : downloaded.path;
      const sizeBytes = (await stat(path)).size;
      if (sizeBytes > maxBytes) throw mediaTooLarge(maxBytes);
      if (!sizeBytes)
        throw new MediaError('invalid_media', 'Source delivered an empty file', false, {
          reason: 'empty_file',
        });
      // A source may deliver another container than resolved, e.g. an audio-only stream.
      const extension = extname(path);
      const declared = extname(resolved.fileName ?? '');
      const renamed = Boolean(resolved.fileName && extension && declared !== extension);
      const artifact = await this.options.files.artifact(
        path,
        renamed
          ? `${basename(resolved.fileName!, declared)}${extension}`
          : resolved.fileName || basename(path),
        renamed ? undefined : resolved.mimeType,
        attempt.signal,
        typeof downloaded === 'string' ? undefined : downloaded.fingerprint,
      );
      return { ...artifact, sizeBytes };
    });
  }
}
