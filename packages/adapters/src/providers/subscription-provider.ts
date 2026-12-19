import type { ProviderCheck } from '@media-ingest/sdk';
import type { ChunkedRequest, MediaRequest } from '@media-ingest/contracts';
import {
  MediaError,
  type AdapterContext,
  type Artifact,
  type ChunkOutput,
  type MediaInputFormat,
  type MediaInspection,
  type ProviderAdapter,
  type PreparedInput,
  type SynthesisInput,
} from '@media-ingest/sdk';
import {
  synthesizeSubscription,
  translateSubscription,
  understandSubscription,
  type SubscriptionUnderstandingOptions,
} from '../subscription-understanding.js';
import type { SubscriptionReasoner } from '../reasoning/reasoner.js';
import { localAsrNotConfigured } from '../local-asr.js';
import { assertSelectedProvider } from './shared.js';

export abstract class SubscriptionProvider implements ProviderAdapter {
  constructor(
    private readonly configuration: SubscriptionUnderstandingOptions | undefined,
    protected readonly understandingModel: string,
    protected readonly reasoner: SubscriptionReasoner,
  ) {}

  /**
   * The reasoning agent needs its credential home, and media with audio needs the local speech
   * model unless Codex listens to it. Translation runs on the same agent.
   */
  assertConfigured(request: ProviderCheck): void {
    void this.subscription;
    if (request.speech !== 'codex' && !this.configuration?.transcriber?.configured)
      throw localAsrNotConfigured();
  }

  protected get subscription(): SubscriptionUnderstandingOptions {
    if (!this.configuration || !this.reasoner.credentialHome(this.configuration))
      throw notConfigured(this.reasoner.provider, this.reasoner.homeSetting);
    return this.configuration;
  }

  resolveModel(request: MediaRequest): string {
    assertSelectedProvider(request, this.reasoner.provider);
    return request.model ?? this.understandingModel;
  }

  chunkDurationMs(): number {
    return 60_000;
  }

  sourceMedia(request: ChunkedRequest): 'audio' | 'video' {
    return request.kind === 'understanding' ? 'video' : 'audio';
  }

  inputFormat(request: ChunkedRequest, inspection: MediaInspection): MediaInputFormat {
    return request.kind === 'understanding' && inspection.hasVideo ? 'video' : 'audio_pcm';
  }

  async process(
    _artifact: Artifact,
    request: ChunkedRequest,
    _context: AdapterContext,
  ): Promise<ChunkOutput> {
    assertSelectedProvider(request, this.reasoner.provider);
    throw new MediaError(
      'invalid_request',
      'Subscription understanding requires prepared evidence',
    );
  }

  async reason(
    input: PreparedInput,
    request: Extract<ChunkedRequest, { kind: 'understanding' }>,
    context: AdapterContext,
  ) {
    assertSelectedProvider(request, this.reasoner.provider);
    return understandSubscription(input, request, context, this.subscription, this.reasoner);
  }

  async synthesize(input: SynthesisInput, request: ChunkedRequest, context: AdapterContext) {
    assertSelectedProvider(request, this.reasoner.provider);
    return synthesizeSubscription(input, request, context, this.subscription, this.reasoner);
  }

  async translate(text: string, request: ChunkedRequest, context: AdapterContext): Promise<string> {
    if (request.provider === 'auto')
      throw new MediaError('unsupported_translation', 'Automatic speech cannot translate');
    assertSelectedProvider(request, this.reasoner.provider);
    if (!request.targetLanguage) return text;
    const model =
      request.kind === 'transcription' ? this.understandingModel : this.resolveModel(request);
    return translateSubscription(
      text,
      { ...request, model },
      context,
      this.subscription,
      this.reasoner,
    );
  }
}

function notConfigured(provider: string, setting: string) {
  return new MediaError(
    'provider_not_configured',
    `${setting} must point to a dedicated authenticated credential directory`,
    false,
    { provider, setting },
  );
}
