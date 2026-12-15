import {
  processedMediaDetailsSchema,
  requestSchema,
  type MediaRequest,
  type ProcessedMediaDetails,
} from '@media-ingest/contracts';
import type { Selectable } from 'kysely';
import type { MediaV2Jobs } from './database.generated.js';

export const requestColumns = [
  'request_kind',
  'source_kind',
  'source_uri',
  'request_provider',
  'request_model',
  'request_prompt',
  'input_language',
  'target_language',
  'request_force',
  'request_mode',
  'request_speech',
] as const;

const detailColumns = [
  'resolved_source_kind',
  'resolved_source_uri',
  'file_name',
  'mime_type',
  'source_metadata',
  'size_bytes',
  'inspection_basis',
  'duration_ms',
  'has_audio',
  'has_video',
] as const;

export const inputColumns = [...requestColumns, ...detailColumns] as const;

export function requestFields(request: MediaRequest) {
  return {
    request_kind: request.kind,
    source_kind: request.source.kind,
    source_uri: request.source.uri,
    request_provider: request.provider,
    request_model: request.model ?? null,
    request_prompt: request.prompt ?? null,
    input_language: request.inputLanguage ?? null,
    target_language: 'targetLanguage' in request ? (request.targetLanguage ?? null) : null,
    request_force: request.force ?? null,
    request_mode: 'mode' in request ? (request.mode ?? null) : null,
    request_speech: 'speech' in request ? (request.speech ?? null) : null,
  };
}

export function readRequest(
  row: Pick<Selectable<MediaV2Jobs>, (typeof requestColumns)[number]>,
): MediaRequest {
  return requestSchema.parse({
    kind: row.request_kind,
    source: { kind: row.source_kind, uri: row.source_uri },
    provider: row.request_provider,
    ...(row.request_model !== null && { model: row.request_model }),
    ...(row.request_prompt !== null && { prompt: row.request_prompt }),
    ...(row.input_language !== null && { inputLanguage: row.input_language }),
    ...(row.target_language !== null && { targetLanguage: row.target_language }),
    ...(row.request_force !== null && { force: row.request_force }),
    ...(row.request_mode !== null && { mode: row.request_mode }),
    ...(row.request_speech !== null && { speech: row.request_speech }),
  });
}

export function detailFields(details?: ProcessedMediaDetails | null) {
  return {
    resolved_source_kind: details?.source.source.kind ?? null,
    resolved_source_uri: details?.source.source.uri ?? null,
    file_name: details?.source.fileName ?? null,
    mime_type: details?.source.mimeType ?? null,
    source_metadata: details ? JSON.stringify(details.source.metadata) : null,
    size_bytes: details?.sizeBytes ?? null,
    inspection_basis: details?.inspection.basis ?? null,
    duration_ms: details?.inspection.durationMs ?? null,
    has_audio: details?.inspection.hasAudio ?? null,
    has_video: details?.inspection.hasVideo ?? null,
  };
}

export function readDetails(
  row: Pick<Selectable<MediaV2Jobs>, (typeof detailColumns)[number]>,
): ProcessedMediaDetails | null {
  if (row.resolved_source_kind === null) return null;
  return processedMediaDetailsSchema.parse({
    source: {
      source: { kind: row.resolved_source_kind, uri: row.resolved_source_uri },
      fileName: row.file_name,
      ...(row.mime_type !== null && { mimeType: row.mime_type }),
      metadata: row.source_metadata,
    },
    ...(row.size_bytes !== null && { sizeBytes: Number(row.size_bytes) }),
    inspection: {
      ...(row.inspection_basis !== null && { basis: row.inspection_basis }),
      durationMs: row.duration_ms,
      hasAudio: row.has_audio,
      hasVideo: row.has_video,
    },
  });
}
