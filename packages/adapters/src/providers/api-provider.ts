import type { ProviderCheck } from '@media-ingest/sdk';
import type { ChunkedRequest, MediaRequest } from '@media-ingest/contracts';
import { assertSelectedProvider } from './shared.js';
import {
  MediaError,
  type AdapterContext,
  type Artifact,
  type ChunkOutput,
  type MediaInputFormat,
  type MediaInspection,
  type ProviderAdapter,
} from '@media-ingest/sdk';

/** Runs one provider call under its own deadline and the job signal. */
export type ProviderCall = <T>(run: (signal: AbortSignal) => Promise<T>) => Promise<T>;

/** The paid API route that translates for API providers. */
export interface ApiTranslation {
  /** The server setting the route lacks, or undefined when it is configured. */
  missingSetting(): string | undefined;
  /** Translates with as many calls as the route needs, each under `call`'s deadline. */
  translate(prompt: string, call: ProviderCall): Promise<string>;
}

export abstract class ApiProvider implements ProviderAdapter {
  constructor(
    protected readonly id: MediaRequest['provider'],
    private readonly timeoutMs: number | undefined,
    private readonly translation: ApiTranslation,
  ) {}

  protected abstract defaultModel(request: MediaRequest): string;
  /** The server setting this provider lacks, or undefined when it is configured. */
  protected abstract missingSetting(): string | undefined;

  /** Fails before any work when this provider, or a requested translation route, is unusable. */
  assertConfigured(request: ProviderCheck): void {
    const setting =
      this.missingSetting() ??
      (request.kind !== 'article' && request.targetLanguage
        ? this.translation.missingSetting()
        : undefined);
    if (setting)
      throw new MediaError(
        'provider_not_configured',
        `${setting} is not configured on this server`,
        false,
        { provider: this.id, setting },
      );
  }

  resolveModel(request: MediaRequest): string {
    assertSelectedProvider(request, this.id);
    return request.model ?? this.defaultModel(request);
  }
  abstract process(
    artifact: Artifact,
    request: MediaRequest,
    context: AdapterContext,
  ): Promise<ChunkOutput>;

  chunkDurationMs(): number {
    return 10 * 60_000;
  }

  inputFormat(_request: MediaRequest, _inspection: MediaInspection): MediaInputFormat {
    return 'audio';
  }

  sourceMedia(request: MediaRequest): 'audio' | 'video' {
    return request.kind === 'understanding' ? 'video' : 'audio';
  }

  /**
   * Runs one provider call (an upload, or one generation request) under the job signal and its
   * own deadline, so re-requests do not share one budget. Missing the deadline becomes
   * `provider_timeout`; cancellation by the worker (shutdown, lost lease) propagates.
   */
  protected async withDeadline<T>(
    context: AdapterContext,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const timeoutMs = this.timeoutMs ?? 10 * 60_000;
    const deadline = AbortSignal.timeout(timeoutMs);
    try {
      return await run(AbortSignal.any([context.signal, deadline]));
    } catch (error) {
      if (deadline.aborted && !context.signal.aborted)
        throw new MediaError(
          'provider_timeout',
          `${this.id} did not finish within ${Math.round(timeoutMs / 1000)} s`,
          true,
          { provider: this.id, timeoutMs },
        );
      throw error;
    }
  }

  async translate(text: string, request: ChunkedRequest, context: AdapterContext): Promise<string> {
    assertSelectedProvider(request, this.id);
    if (!request.targetLanguage) return text;
    const prompt = `Translate accurately to ${request.targetLanguage}, preserving speaker markers. Return JSON {"translatedText":string}.\n\n${text}`;
    return this.translation.translate(prompt, (run) => this.withDeadline(context, run));
  }
}
