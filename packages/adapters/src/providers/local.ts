import type { ProviderCheck } from '@media-ingest/sdk';
import type { ChunkedRequest, MediaRequest } from '@media-ingest/contracts';
import {
  MediaError,
  type AdapterContext,
  type Artifact,
  type MediaInputFormat,
} from '@media-ingest/sdk';
import { LOCAL_ASR_MODEL, localAsrNotConfigured, type Transcriber } from '../local-asr.js';
import { assertSelectedProvider } from './shared.js';

/**
 * Speech recognition on this server's CPU: no account, no network and no usage cost. It
 * transcribes only; it does not translate or describe video.
 */
export class LocalProvider {
  static readonly capabilities = {
    transcription: true,
    understanding: false,
  } as const;

  constructor(private readonly transcriber?: Transcriber) {}

  assertConfigured(request: ProviderCheck): void {
    if (!this.transcriber?.configured) throw localAsrNotConfigured();
    if (request.kind === 'transcription' && request.targetLanguage)
      throw new MediaError(
        'unsupported_translation',
        'The local speech engine does not translate; omit targetLanguage or choose another provider',
        false,
        { provider: 'local' },
      );
  }

  resolveModel(request: MediaRequest): string {
    assertSelectedProvider(request, 'local');
    if (request.kind !== 'transcription')
      throw new MediaError('invalid_request', 'The local engine supports transcription only');
    if (request.model && request.model !== LOCAL_ASR_MODEL)
      throw new MediaError('invalid_request', `The local engine runs ${LOCAL_ASR_MODEL} only`);
    return LOCAL_ASR_MODEL;
  }

  /** Ten-minute chunks keep checkpoints and progress frequent; each decodes in seconds. */
  chunkDurationMs(): number {
    return 10 * 60_000;
  }

  sourceMedia(): 'audio' {
    return 'audio';
  }

  inputFormat(): MediaInputFormat {
    return 'audio_pcm';
  }

  async process(artifact: Artifact, request: ChunkedRequest, context: AdapterContext) {
    this.resolveModel(request);
    if (!this.transcriber) throw localAsrNotConfigured();
    return this.transcriber.transcribe(
      artifact.uri,
      context.signal,
      artifact.durationMs === undefined ? {} : { durationMs: artifact.durationMs },
    );
  }

  async translate(): Promise<string> {
    throw new MediaError('unsupported_translation', 'The local speech engine does not translate');
  }
}
