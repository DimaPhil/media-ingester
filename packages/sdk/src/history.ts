import {
  processedMediaSchema,
  type JobResult,
  type ProcessedMedia,
  type ProcessedMediaDetails,
  type ProcessedMediaSummary,
} from '@media-ingest/contracts';
import type { JobSnapshot } from './ports.js';

export function makeProcessedMedia(
  job: JobSnapshot,
  result: JobResult,
  now: number,
  media?: ProcessedMediaDetails,
  cachedFrom?: string,
): ProcessedMedia {
  const sourceId = media?.source.metadata.mediaId;
  return processedMediaSchema.parse({
    id: job.id,
    ...(cachedFrom ? { cachedFrom } : {}),
    mediaId:
      typeof sourceId === 'string' && sourceId.length
        ? sourceId
        : (job.sourceFingerprint ?? job.id),
    request: job.request,
    fingerprint: job.sourceFingerprint,
    media: media ?? null,
    createdAt: job.createdAt,
    completedAt: new Date(now).toISOString(),
    result,
  });
}

export function summarizeProcessedMedia(record: ProcessedMedia): ProcessedMediaSummary {
  const { result, ...summary } = record;
  return {
    ...summary,
    preview: result.text.slice(0, 240),
    ...(result.provenance ? { provenance: result.provenance } : {}),
  };
}
