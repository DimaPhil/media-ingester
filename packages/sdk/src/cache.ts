import { createHash } from 'node:crypto';
import type { ResolvedSource } from '@media-ingest/contracts';
import type { EvidenceManifest } from './documents.js';
import type { JobRecord, MediaIdentity } from './ports.js';

export function sha256(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function digest(value: unknown): string {
  return sha256(
    JSON.stringify([2, value], (_key, item: unknown) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(
            Object.entries(item).sort(([left], [right]) =>
              left < right ? -1 : left > right ? 1 : 0,
            ),
          )
        : item,
    ),
  );
}

export function outputDigest(manifest: EvidenceManifest) {
  return digest([
    manifest.version,
    manifest.transcript ?? null,
    manifest.blobs.map((blob) => [blob.sha256, blob.sizeBytes, blob.id ?? null, blob.atMs ?? null]),
  ]);
}

export function mediaIdentity(
  { source, metadata }: ResolvedSource,
  fingerprint: string | null,
): MediaIdentity {
  const namespace = JSON.stringify([source.kind, metadata.downloadProvider ?? null]);
  if (source.kind === 'upload' && fingerprint) return { namespace, sourceKey: fingerprint };
  return {
    namespace,
    sourceKey:
      typeof metadata.mediaId === 'string' && metadata.mediaId
        ? metadata.mediaId
        : digest(['locator', source.uri]),
  };
}

export function resultCacheKey(job: JobRecord) {
  const { request, settings, preparation } = job;
  const recipes = Object.entries(job.pins ?? {})
    .sort(([left], [right]) => left.localeCompare(right, 'en', { numeric: true }))
    .map(([slot, pin]) => [slot, pin.inputKey, pin.outputDigest]);
  return digest([
    'result',
    request.kind,
    recipes,
    preparation?.route,
    request.kind === 'transcription' ? null : request.provider,
    request.kind === 'transcription' ? null : (request.model ?? null),
    request.prompt ?? null,
    request.inputLanguage ?? null,
    request.kind === 'article' ? null : (request.targetLanguage ?? null),
    request.kind === 'understanding' ? (request.mode ?? null) : null,
    request.kind === 'transcription' ? null : settings?.template,
    request.kind === 'article' ? settings?.renderer : null,
    request.kind === 'transcription' ? null : preparation?.fingerprint,
  ]);
}
