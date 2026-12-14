import { randomUUID } from 'node:crypto';
import { provenanceSchema, type MediaResult } from '@media-ingest/contracts';
import { outputDigest, sha256 } from './cache.js';
import { evidenceManifestSchema, type EvidenceManifest } from './documents.js';
import { MediaError } from './errors.js';
import type {
  Evidence,
  EvidenceBlobs,
  EvidenceKind,
  JobRecord,
  JobRepository,
  Lease,
  PreparedFrame,
  SdkOptions,
} from './ports.js';

const fallback = new WeakMap<JobRepository, EvidenceBlobs>();
function memoryBlobs(repository: JobRepository): EvidenceBlobs {
  const existing = fallback.get(repository);
  if (existing) return existing;
  const data = new Map<string, Uint8Array>();
  const store: EvidenceBlobs = {
    async put(owner, bytes) {
      const ref = randomUUID();
      data.set(`${owner}:${ref}`, Uint8Array.from(bytes));
      return ref;
    },
    async get(owner, ref) {
      return data.get(`${owner}:${ref}`) ?? null;
    },
  };
  fallback.set(repository, store);
  return store;
}

export function count(options: SdkOptions, name: string, value = 1) {
  try {
    options.counter?.(name, value);
  } catch {
    return;
  }
}

export function receipt(job: JobRecord, reused = false): MediaResult['provenance'] {
  const pins = Object.entries(job.pins ?? {})
    .sort(([left], [right]) => left.localeCompare(right, 'en', { numeric: true }))
    .map(([, pin]) => pin);
  const visuals = pins.filter((pin) => pin.kind !== 'transcript');
  const strategy = visuals[0]?.kind;
  const fallbackReason = job.preparation?.fallbackReason;
  const transcription = job.pins?.transcript?.manifest.transcript?.provenance?.transcription;
  return provenanceSchema.parse({
    reused,
    evidenceDigests: pins.map((pin) => pin.outputDigest),
    ...(transcription ? { transcription } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(job.request.kind === 'understanding' && job.request.mode ? { mode: job.request.mode } : {}),
    ...(strategy && strategy !== 'transcript'
      ? {
          visuals: {
            strategy,
            count: visuals.reduce((sum, pin) => sum + pin.manifest.blobs.length, 0),
            version: job.settings!.sampler,
          },
        }
      : {}),
    ...(strategy === 'periodic' ? { frameIntervalMs: job.settings!.interval! } : {}),
  });
}

export class EvidenceStore {
  private readonly blobs: EvidenceBlobs;
  constructor(
    private readonly lease: Lease,
    private readonly repository: JobRepository,
    private readonly options: SdkOptions,
    private readonly now: () => number,
    private readonly persist: (write: () => Promise<void>) => Promise<void>,
  ) {
    this.blobs = options.blobs ?? memoryBlobs(repository);
  }
  async blob(bytes: Uint8Array) {
    return {
      ref: await this.blobs.put(this.lease.job.ownerId, bytes),
      sizeBytes: bytes.byteLength,
      sha256: sha256(bytes),
    };
  }
  private async read(pin: Evidence): Promise<PreparedFrame[] | null> {
    if (outputDigest(pin.manifest) !== pin.outputDigest) return null;
    const frames: PreparedFrame[] = [];
    for (const blob of pin.manifest.blobs) {
      const bytes = await this.blobs.get(this.lease.job.ownerId, blob.ref);
      if (!bytes || bytes.byteLength !== blob.sizeBytes || sha256(bytes) !== blob.sha256)
        return null;
      if (blob.id !== undefined && blob.atMs !== undefined)
        frames.push({ id: blob.id, atMs: blob.atMs, bytes });
    }
    return frames;
  }
  async ensure(
    slot: string,
    kind: EvidenceKind,
    inputKey: string,
    build: () => Promise<EvidenceManifest>,
  ) {
    const { job, token } = this.lease;
    const pins = (job.pins ??= {});
    const pinned = pins[slot];
    const changed = () =>
      new MediaError('source_changed', 'Required evidence changed since the saved plan');
    if (pinned && pinned.inputKey !== inputKey) throw changed();
    const previous =
      pinned ??
      (job.request.force
        ? null
        : await this.repository.findEvidence(
            job.ownerId,
            job.preparation!.media,
            kind,
            inputKey,
            this.now(),
          ));
    const frames = previous && (await this.read(previous));
    const publish = async (candidate: Evidence, replaceId?: string) => {
      await this.persist(async () => {
        pins[slot] = await this.repository.publishEvidence(
          job.id,
          token,
          slot,
          candidate,
          this.now(),
          replaceId,
        );
      });
      return pins[slot]!;
    };
    let winner: Evidence | undefined;
    if (previous && frames) {
      if (pinned) return frames;
      try {
        winner = await publish(previous);
        count(this.options, kind === 'transcript' ? 'transcript_hit' : 'visuals_hit');
      } catch (error) {
        if (!(error instanceof MediaError) || error.code !== 'evidence_expired') throw error;
      }
    }
    if (!winner) {
      const manifest = evidenceManifestSchema.parse(await build());
      const size =
        Buffer.byteLength(JSON.stringify(manifest)) +
        manifest.blobs.reduce((sum, blob) => sum + blob.sizeBytes, 0);
      const candidate: Evidence = {
        id: randomUUID(),
        kind,
        inputKey,
        manifest,
        outputDigest: outputDigest(manifest),
        expiresAt: this.now() + 86400000,
        reusable: size <= 32 * 1024 * 1024,
      };
      if (pinned && candidate.outputDigest !== pinned.outputDigest) throw changed();
      winner = await publish(candidate, previous?.id);
    }
    const verified = winner.id === previous?.id && frames ? frames : await this.read(winner);
    if (!verified) throw new MediaError('source_unavailable', 'Evidence storage unavailable', true);
    return verified;
  }
}
