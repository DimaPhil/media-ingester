import type { ProviderCheck } from '@media-ingest/sdk';
import type { ChunkedRequest, MediaRequest, ResolvedSource } from '@media-ingest/contracts';
import {
  MediaError,
  type AdapterContext,
  type Artifact,
  type Chunk,
  type MediaInspection,
  type ProviderAdapter,
  type PreparedInput,
  type RemoteMedia,
  type SynthesisInput,
} from '@media-ingest/sdk';
import { ClaudeCodeProvider } from './providers/claude-code.js';
import { CodexProvider } from './providers/codex.js';
import { GeminiProvider } from './providers/gemini.js';
import { GoogleSpeechProvider } from './providers/google-speech.js';
import { LocalProvider } from './providers/local.js';
import { OpenAiProvider } from './providers/openai.js';
import { frameIntervalMs, prepareVisuals } from './subscription-media.js';
import type { SubscriptionUnderstandingOptions } from './reasoning/reasoner.js';

export {
  ClaudeCodeProvider,
  CodexProvider,
  GeminiProvider,
  GoogleSpeechProvider,
  LocalProvider,
  OpenAiProvider,
};
export { ApiProvider, type ApiTranslation } from './providers/api-provider.js';
export { SubscriptionProvider } from './providers/subscription-provider.js';
export type {
  SubscriptionReasoner,
  ReasoningInput,
  SubscriptionUnderstandingOptions,
} from './reasoning/reasoner.js';
export { parseChunk, parseModelJson } from './providers/shared.js';
export { parseOpenAi } from './providers/openai.js';
/** Startup cleanup of credential locks left by this host's stopped processes. */
export { removeStaleCredentialLocks } from './subscription-runtime.js';

/** Optional capabilities; an override without them keeps the default download-and-concatenate path. */
type OptionalCapability =
  | 'reason'
  | 'visuals'
  | 'frameIntervalMs'
  | 'localChecksum'
  | 'sourceMedia'
  | 'synthesize'
  | 'remoteMedia'
  | 'processRemote'
  | 'alternatives'
  | 'assertConfigured';
/** Registry members implement format selection and translation as well as chunk processing. */
export type NodeProviderAdapter = Required<Omit<ProviderAdapter, OptionalCapability>> &
  Pick<ProviderAdapter, OptionalCapability>;

type Engine = Exclude<MediaRequest['provider'], 'auto'>;
export interface NodeProviderOptions {
  overrides?: Partial<Record<Engine, NodeProviderAdapter>>;
  localChecksum?: string;
  openaiApiKey?: string;
  geminiApiKey?: string;
  /** Let Gemini read public YouTube videos itself instead of downloading them. Default true. */
  geminiYoutubeUrls?: boolean;
  googleCredentials?: Record<string, unknown>;
  googleProject?: string;
  googleRecognizer?: string;
  /** Also carries the local transcriber that the `local` provider and subscription paths share. */
  subscription?: SubscriptionUnderstandingOptions;
  models?: {
    openai?: string;
    geminiTranscription?: string;
    geminiUnderstanding?: string;
    googleSpeech?: string;
    translation?: string;
    codexUnderstanding?: string;
    /** Codex model that listens to audio for `codex` transcription and speech. */
    codexAudio?: string;
    claudeUnderstanding?: string;
  };
  timeoutMs?: number;
}

/** Transport capabilities of the built-in adapters, independent of an individual model default. */
export const BUILTIN_PROVIDER_CAPABILITIES = {
  openai: OpenAiProvider.capabilities,
  'google-gemini': GeminiProvider.capabilities,
  'google-speech': GoogleSpeechProvider.capabilities,
  codex: CodexProvider.capabilities,
  'claude-code': ClaudeCodeProvider.capabilities,
  local: LocalProvider.capabilities,
} as const;

/** Paid API providers, in the order suggested as alternatives. */
const apiProviders = ['openai', 'google-gemini', 'google-speech'] as const;

export class NodeProviders implements NodeProviderAdapter {
  private readonly providers: Record<Engine, NodeProviderAdapter>;
  readonly frameIntervalMs = frameIntervalMs;
  readonly localChecksum: string;
  private readonly subscription: SubscriptionUnderstandingOptions;
  private readonly configured: ReadonlySet<MediaRequest['provider']>;

  constructor(options: NodeProviderOptions = {}) {
    const { models, timeoutMs, overrides } = options;
    this.subscription = options.subscription ?? {};
    this.localChecksum =
      options.localChecksum ??
      overrides?.local?.localChecksum ??
      'a2bc508667e1016024d4a335627c1f3d866a0b9e70a2279fed299b18e756e3d1';
    const openai = {
      apiKey: options.openaiApiKey,
      model: models?.openai,
      translationModel: models?.translation,
      timeoutMs,
    };
    const gemini = {
      apiKey: options.geminiApiKey,
      transcriptionModel: models?.geminiTranscription,
      understandingModel: models?.geminiUnderstanding,
      translationModel: models?.translation,
      youtubeUrls: options.geminiYoutubeUrls,
      timeoutMs,
    };
    const translate = gemini.apiKey
      ? GeminiProvider.translator(gemini)
      : OpenAiProvider.translator(openai);
    this.providers = {
      openai: overrides?.openai ?? new OpenAiProvider(openai, translate),
      'google-gemini': overrides?.['google-gemini'] ?? new GeminiProvider(gemini, translate),
      'google-speech':
        overrides?.['google-speech'] ??
        new GoogleSpeechProvider(
          {
            googleRecognizer: options.googleRecognizer,
            googleCredentials: options.googleCredentials,
            googleProject: options.googleProject,
            model: models?.googleSpeech,
            timeoutMs,
          },
          translate,
        ),
      codex:
        overrides?.codex ??
        new CodexProvider(options.subscription, models?.codexUnderstanding, models?.codexAudio),
      'claude-code':
        overrides?.['claude-code'] ??
        new ClaudeCodeProvider(options.subscription, models?.claudeUnderstanding),
      local: overrides?.local ?? new LocalProvider(options.subscription?.transcriber),
    };
    this.configured = new Set(
      apiProviders.filter(
        (id) =>
          overrides?.[id] ||
          {
            openai: options.openaiApiKey,
            'google-gemini': options.geminiApiKey,
            'google-speech': options.googleRecognizer ?? options.googleProject,
          }[id],
      ),
    );
  }

  /**
   * Configured API providers that support the request kind. A subscription request gets none:
   * subscription work never moves to a paid API, not even as a suggestion.
   */
  alternatives(request: MediaRequest): MediaRequest['provider'][] {
    if (
      request.kind === 'article' ||
      !(apiProviders as readonly string[]).includes(request.provider)
    )
      return [];
    const { kind } = request;
    return apiProviders.filter(
      (id) =>
        id !== request.provider &&
        this.configured.has(id) &&
        BUILTIN_PROVIDER_CAPABILITIES[id][kind],
    );
  }

  private adapter(request: ProviderCheck) {
    return this.providers[request.provider === 'auto' ? 'local' : request.provider];
  }

  visuals(
    artifact: Artifact,
    window: Chunk,
    strategy: 'scenes' | 'periodic',
    context: AdapterContext,
  ) {
    return prepareVisuals(artifact, window, strategy, context, this.subscription);
  }

  async reason(
    input: PreparedInput,
    request: Extract<ChunkedRequest, { kind: 'understanding' }>,
    context: AdapterContext,
  ) {
    const provider = this.adapter(request);
    if (!provider.reason)
      throw new MediaError('invalid_request', 'Provider cannot reason over prepared evidence');
    return provider.reason(input, request, context);
  }

  assertConfigured(request: ProviderCheck): void {
    this.adapter(request).assertConfigured?.(request);
  }

  resolveModel(request: MediaRequest) {
    return this.adapter(request).resolveModel(
      request.provider === 'auto' ? { ...request, provider: 'local' } : request,
    );
  }

  chunkDurationMs(request: ChunkedRequest) {
    return this.adapter(request).chunkDurationMs(request);
  }

  inputFormat(request: ChunkedRequest, inspection: MediaInspection) {
    return this.adapter(request).inputFormat(request, inspection);
  }

  sourceMedia(request: ChunkedRequest): 'audio' | 'video' {
    return this.adapter(request).sourceMedia?.(request) ?? 'video';
  }

  process(artifact: Artifact, request: ChunkedRequest, context: AdapterContext) {
    return this.adapter(request).process(
      artifact,
      request.provider === 'auto' ? { ...request, provider: 'local' } : request,
      context,
    );
  }

  remoteMedia(request: ChunkedRequest, source: ResolvedSource): RemoteMedia | null {
    return this.adapter(request).remoteMedia?.(request, source) ?? null;
  }

  async processRemote(
    media: RemoteMedia,
    chunk: Chunk,
    request: ChunkedRequest,
    context: AdapterContext,
  ) {
    const provider = this.adapter(request);
    if (!provider.processRemote)
      throw new MediaError('invalid_request', 'Provider cannot read remote media');
    return provider.processRemote(media, chunk, request, context);
  }

  async synthesize(input: SynthesisInput, request: ChunkedRequest, context: AdapterContext) {
    return (await this.adapter(request).synthesize?.(input, request, context)) ?? null;
  }

  translate(text: string, request: ChunkedRequest, context: AdapterContext) {
    return this.adapter(request).translate(text, request, context);
  }
}
