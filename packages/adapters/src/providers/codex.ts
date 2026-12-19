import type { ProviderCheck } from '@media-ingest/sdk';
import type { ChunkedRequest, MediaRequest } from '@media-ingest/contracts';
import {
  type AdapterContext,
  type Artifact,
  type MediaInputFormat,
  type MediaInspection,
} from '@media-ingest/sdk';
import { transcribeCodexAudio } from '../codex-audio.js';
import { CodexReasoner } from '../reasoning/codex.js';
import { withSubscriptionDeadline } from '../subscription-runtime.js';
import type { SubscriptionUnderstandingOptions } from '../subscription-understanding.js';
import { SubscriptionProvider } from './subscription-provider.js';
import { assertSelectedProvider } from './shared.js';

export class CodexProvider extends SubscriptionProvider {
  static readonly capabilities = {
    transcription: true,
    understanding: true,
  } as const;

  constructor(
    options?: SubscriptionUnderstandingOptions,
    understandingModel = 'gpt-6.1-sol',
    private readonly audioModel = 'gpt-6.3-astra',
  ) {
    super(options, understandingModel, new CodexReasoner());
  }

  /** Transcription listens with the audio model unless the request names another one. */
  override resolveModel(request: MediaRequest): string {
    if (request.kind !== 'transcription') return super.resolveModel(request);
    assertSelectedProvider(request, this.reasoner.provider);
    return request.model ?? this.audioModel;
  }

  /** The Codex transcription route, and `speech: codex`, need only the Codex login. */
  override assertConfigured(request: ProviderCheck): void {
    if (request.kind === 'transcription') void this.subscription;
    else super.assertConfigured(request);
  }

  /** Codex refuses a 20-minute clip; ten minutes leave room and keep checkpoints frequent. */
  override chunkDurationMs(request?: ChunkedRequest): number {
    return request?.kind === 'transcription' ? 10 * 60_000 : super.chunkDurationMs();
  }

  /** Compressed mono audio: a ten-minute clip is about 5 MB instead of 19 MB of PCM. */
  override inputFormat(request: ChunkedRequest, inspection: MediaInspection): MediaInputFormat {
    return request.kind === 'transcription' ? 'audio' : super.inputFormat(request, inspection);
  }

  /**
   * Transcription runs when a request names `codex` as its transcription provider, or when an
   * understanding or article job asks for `speech: codex` (ADR 0025).
   */
  override async process(artifact: Artifact, request: ChunkedRequest, context: AdapterContext) {
    if (request.kind !== 'transcription') return super.process(artifact, request, context);
    const model = this.resolveModel(request);
    const { codexHome, codexPath, ffmpegPath, ffprobePath, timeoutMs } = this.subscription;
    return withSubscriptionDeadline(context.signal, timeoutMs ?? 600_000, (signal) =>
      transcribeCodexAudio(
        artifact,
        { ...context, signal },
        {
          codexHome: codexHome!,
          codexPath,
          ffmpegPath,
          ffprobePath,
          model,
          inputLanguage: request.inputLanguage,
        },
      ),
    );
  }
}
