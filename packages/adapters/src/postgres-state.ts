import type { ProcessedMediaDetails } from '@media-ingest/contracts';
import { MediaError, type Chunk, type JobRecord } from '@media-ingest/sdk';
import type { Selectable } from 'kysely';
import type { MediaV2Jobs } from './database.generated.js';

type Workflow = Pick<JobRecord, 'error' | 'settings' | 'preparation' | 'finalization'>;

function json(value: object | undefined) {
  return value === undefined ? null : JSON.stringify(value);
}

export function workflowFields({
  settings,
  error,
  preparation,
  finalization,
}: Omit<JobRecord, 'chunks'>) {
  return {
    local_model: settings?.localModel ?? null,
    local_checksum: settings?.localChecksum ?? null,
    parser: settings?.parser ?? null,
    selector: settings?.selector ?? null,
    sampler: settings?.sampler ?? null,
    decoder: settings?.decoder ?? null,
    segmenter: settings?.segmenter ?? null,
    renderer: settings?.renderer ?? null,
    template: settings?.template ?? null,
    sampling_interval: settings?.interval ?? null,
    error_code: error?.code ?? null,
    error_message: error?.message ?? null,
    error_retryable: error?.retryable ?? null,
    error_details: json(error?.details),
    error_next_steps: json(error?.nextSteps),
    namespace: preparation?.media.namespace ?? null,
    source_key: preparation?.media.sourceKey ?? null,
    preparation_route: preparation?.route ?? null,
    fallback_reason: preparation?.fallbackReason ?? null,
    caption_key: preparation?.captionKey ?? null,
    has_speech_plan: preparation?.speechPlan !== undefined,
    result_key: preparation?.resultKey ?? null,
    has_finalization: finalization !== undefined,
    caption_fallback: finalization?.captionFallback ?? null,
    synthesis_draft: json(finalization?.synthesis),
    translation_source_hash: finalization?.translation?.sourceHash ?? null,
    translation_pieces: finalization?.translation?.pieces ?? null,
    article_draft: json(finalization?.article),
  };
}

function required<Value>(value: Value | null): Value {
  if (value === null) throw new MediaError('invalid_state', 'Incomplete job workflow');
  return value;
}

export function readWorkflow(
  row: Selectable<MediaV2Jobs>,
  details: ProcessedMediaDetails | null,
  speechPlan: Chunk[],
): Workflow {
  const workflow: Workflow = { error: null };
  if (row.error_code !== null) {
    workflow.error = {
      code: row.error_code,
      message: required(row.error_message),
      retryable: required(row.error_retryable),
      ...(row.error_details !== null ? { details: row.error_details } : {}),
      ...(row.error_next_steps !== null ? { nextSteps: row.error_next_steps } : {}),
    };
  }
  if (row.parser !== null) {
    workflow.settings = {
      localModel: row.local_model,
      localChecksum: row.local_checksum,
      parser: row.parser,
      selector: required(row.selector),
      sampler: required(row.sampler),
      decoder: required(row.decoder),
      segmenter: required(row.segmenter),
      renderer: required(row.renderer),
      template: required(row.template),
      interval: row.sampling_interval,
    };
  }
  if (row.preparation_route !== null) {
    workflow.preparation = {
      media: { namespace: required(row.namespace), sourceKey: required(row.source_key) },
      details: required(details),
      fingerprint: row.source_fingerprint,
      route: row.preparation_route,
      ...(row.fallback_reason !== null ? { fallbackReason: row.fallback_reason } : {}),
      ...(row.caption_key !== null ? { captionKey: row.caption_key } : {}),
      ...(row.has_speech_plan ? { speechPlan } : {}),
      ...(row.result_key !== null ? { resultKey: row.result_key } : {}),
    };
  }
  if (row.has_finalization) {
    workflow.finalization = {
      ...(row.caption_fallback !== null ? { captionFallback: row.caption_fallback } : {}),
      ...(row.synthesis_draft !== null ? { synthesis: row.synthesis_draft } : {}),
      ...(row.translation_source_hash !== null
        ? {
            translation: {
              sourceHash: row.translation_source_hash,
              pieces: required(row.translation_pieces),
            },
          }
        : {}),
      ...(row.article_draft !== null ? { article: row.article_draft } : {}),
    };
  }
  return workflow;
}
