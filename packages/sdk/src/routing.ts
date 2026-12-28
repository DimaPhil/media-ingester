import type { MediaRequest } from '@media-ingest/contracts';
import type { ProviderCheck, SdkOptions } from './ports.js';
import { planSettingsSchema } from './documents.js';
import { MediaError } from './errors.js';

function needsLocal({ kind, provider, speech }: ProviderCheck) {
  return (
    provider === 'auto' ||
    provider === 'local' ||
    (kind !== 'transcription' && provider !== 'google-gemini' && speech !== 'codex')
  );
}

export function checkConfiguration(options: SdkOptions, request: ProviderCheck) {
  if (request.kind === 'transcription' && needsLocal(request) && request.targetLanguage)
    throw new MediaError('unsupported_translation', 'Automatic and local speech cannot translate');
  if (request.provider !== 'auto') options.provider.assertConfigured?.(request);
  if (needsLocal(request) && request.provider !== 'local')
    options.provider.assertConfigured?.({ kind: 'transcription', provider: 'local' });
  // Codex listening to the audio needs the Codex login even when Claude Code writes.
  if (request.kind !== 'transcription' && request.speech === 'codex')
    options.provider.assertConfigured?.({ kind: 'transcription', provider: 'codex' });
  if (request.kind === 'article' && !options.article)
    throw new MediaError('unsupported_request', 'This service is not set up to write articles');
}

export function settingsFor(options: SdkOptions, request: MediaRequest) {
  const local = needsLocal(request);
  return planSettingsSchema.parse({
    parser: '1',
    selector: '1',
    sampler:
      request.kind === 'article' ||
      (request.kind === 'understanding' && request.mode !== 'detailed')
        ? '3'
        : '2',
    decoder: '1',
    segmenter: '1',
    renderer: '1',
    template: request.kind === 'article' ? '4' : '3',
    ...options.revisions,
    localModel: local
      ? request.provider === 'local'
        ? request.model
        : options.provider.resolveModel({
            kind: 'transcription',
            source: request.source,
            provider: 'local',
          })
      : null,
    localChecksum: local ? (options.provider.localChecksum ?? null) : null,
    interval:
      request.kind === 'understanding' && request.mode === 'detailed'
        ? (options.provider.frameIntervalMs ?? 5000)
        : null,
  });
}
