import type {
  AgentProvider,
  Article,
  ArticleFrame,
  ArticleRequest,
  ChunkedRequest,
  JobResult,
  JobStage,
  JobView,
  MediaRequest,
  ProcessingDefaults,
  MediaResult,
  ResolvedSource,
  Source,
  ProcessedMedia,
  ProcessedMediaDetails,
  ListHistory,
  HistoryPage,
  JobError,
  JobEvent,
  Speech,
} from '@media-ingest/contracts';
import type { PlanSettings, Preparation, EvidenceManifest, CaptionReason } from './documents.js';

export type MediaIdentity = { namespace: string; sourceKey: string };
export type EvidenceKind = 'transcript' | 'scenes' | 'periodic';
export interface Evidence {
  id: string;
  kind: EvidenceKind;
  inputKey: string;
  outputDigest: string;
  manifest: EvidenceManifest;
  expiresAt: number;
  reusable: boolean;
}
export interface EvidenceBlobs {
  put(ownerId: string, bytes: Uint8Array): Promise<string>;
  get(ownerId: string, ref: string): Promise<Uint8Array | null>;
}
export type CaptionOutcome =
  | { reason: CaptionReason }
  | {
      trackKind: 'manual' | 'automatic';
      language: string;
      format: 'json3' | 'vtt';
      trackId: string;
      durationMs: number;
      bytes: Uint8Array;
      segments: MediaResult['segments'];
    };
export interface PreparedFrame {
  id: string;
  atMs: number;
  bytes: Uint8Array;
}
export interface PreparedInput {
  transcript: ChunkOutput;
  frames: PreparedFrame[];
  durationMs: number;
  segmentIds?: number[];
}

/** Stages a running attempt passes through; `queued` and the terminal stages follow the status. */
export type RunningStage = Exclude<JobStage, 'queued' | 'completed' | 'failed'>;

/**
 * `startMs`/`endMs` is the extracted media range. When a boundary has no pause, neighboring
 * chunks overlap and `keepStartMs`/`keepEndMs` mark the part each chunk owns in the result.
 */
export interface Chunk {
  index: number;
  startMs: number;
  endMs: number;
  keepStartMs?: number;
  keepEndMs?: number;
}
/** Audio power per fixed frame in dBFS; `-Infinity` marks digital silence. */
export interface LoudnessProfile {
  frameMs: number;
  levels: ArrayLike<number>;
}
export interface ChunkOutput {
  text: string;
  segments: MediaResult['segments'];
  timeRanges: MediaResult['timeRanges'];
  detectedLanguage: string | null;
  provenance?: MediaResult['provenance'];
}
/**
 * Work after the last chunk, saved so a retry does not repeat it. Chunk outputs never change once
 * saved, so these stay valid for the job; translation also records the text it translated.
 */
export interface Finalization {
  captionFallback?: CaptionReason;
  /** Whole-media synthesis output for multi-chunk understanding. */
  synthesis?: SynthesisOutput;
  /** Translated pieces of the final text, in order, for the text and split identified by `sourceHash`. */
  translation?: { sourceHash: string; pieces: string[] };
  /** The validated writer output of an article job, saved before its frames are rendered. */
  article?: ArticleDraft;
}
export interface JobRecord extends JobView {
  submittedHash?: string;
  settings?: PlanSettings;
  preparation?: Preparation;
  speechChunks?: Record<string, ChunkOutput>;
  pins?: Record<string, Evidence>;
  ownerId: string;
  idempotencyKey?: string;
  plan: Chunk[] | null;
  plannedMedia?: ProcessedMediaDetails;
  sourceFingerprint: string | null;
  chunks: Record<string, ChunkOutput>;
  finalization?: Finalization;
  /**
   * Consecutive attempts that ended without a terminal write or new progress, such as a worker
   * crash. Claiming an expired running job increments it; saving progress or a retry resets it.
   */
  interruptedAttempts?: number;
  leaseToken: string | null;
  leaseExpiresAt: number | null;
}
/** A job as reads return it: without chunk outputs, plan or finalization, which only workers need. */
export type JobSnapshot = Omit<
  JobRecord,
  'chunks' | 'plan' | 'plannedMedia' | 'finalization' | 'pins' | 'speechChunks' | 'preparation'
>;

/** What `JobRepository.cancel` did. */
export interface CanceledJob {
  job: JobSnapshot;
  /**
   * The attempt this call ended, with the lease it cleared (null for a queued job); null when the
   * job was already completed or failed, so the call changed nothing.
   */
  ended: { attempt: number; leaseToken: string | null } | null;
}
export interface Lease {
  job: JobRecord;
  token: string;
}
export interface ListJobs {
  limit: number;
  status?: JobView['status'];
}
/** Every mutation below must be atomic. Fenced writes reject expired or replaced tokens. */
export interface JobRepository {
  findSubmission(ownerId: string, key: string, submittedHash?: string): Promise<JobSnapshot | null>;
  savePreparation(id: string, token: string, preparation: Preparation, now: number): Promise<void>;
  findEvidence(
    ownerId: string,
    media: MediaIdentity,
    kind: EvidenceKind,
    inputKey: string,
    now: number,
  ): Promise<Evidence | null>;
  publishEvidence(
    id: string,
    token: string,
    slot: string,
    evidence: Evidence,
    now: number,
    replaceId?: string,
  ): Promise<Evidence>;
  findResult(
    ownerId: string,
    media: MediaIdentity,
    resultKey: string,
  ): Promise<ProcessedMedia | null>;
  enqueue(job: JobRecord): Promise<JobRecord>;
  /** Reads omit chunk outputs, plan and finalization; leases return the full record. */
  get(ownerId: string, id: string): Promise<JobSnapshot | null>;
  list(ownerId: string, input: ListJobs): Promise<JobSnapshot[]>;
  history?(ownerId: string, input: ListHistory): Promise<HistoryPage>;
  getResult?(ownerId: string, id: string): Promise<ProcessedMedia | null>;
  claim(now: number, leaseMs: number): Promise<Lease | null>;
  /** Extends the lease only; it changes no other job field, including `updatedAt`. */
  heartbeat(id: string, token: string, now: number, leaseMs: number): Promise<void>;
  /**
   * Fenced write of the running stage. Workers call it only at stage transitions. Claiming sets
   * `resolving` and saving a plan sets `processing` without a separate write. Optional: without
   * it, views derive the stage from status and chunk counts.
   */
  saveStage?(id: string, token: string, stage: RunningStage, now: number): Promise<void>;
  /**
   * Saving a plan also moves the job to the `processing` stage. The first plan, each new chunk
   * and each finalization write count as progress and reset `interruptedAttempts`.
   */
  savePlan(
    id: string,
    token: string,
    plan: Chunk[],
    sourceFingerprint: string | null,
    now: number,
    media?: ProcessedMediaDetails,
  ): Promise<void>;
  saveChunk(
    id: string,
    token: string,
    index: number,
    output: ChunkOutput,
    now: number,
    stage?: 'speech' | 'answer',
  ): Promise<void>;
  /** Fenced replacement of the job's finalization. Optional: without it, retries repeat that work. */
  saveFinalization?(
    id: string,
    token: string,
    finalization: Finalization,
    now: number,
  ): Promise<void>;
  complete(
    id: string,
    token: string,
    result: JobResult,
    now: number,
    media?: ProcessedMediaDetails,
  ): Promise<void>;
  completeFromCache(id: string, token: string, cached: ProcessedMedia, now: number): Promise<void>;
  fail(id: string, token: string, error: JobError, now: number): Promise<void>;
  retry(ownerId: string, id: string, now: number): Promise<JobSnapshot>;
  /**
   * Ends a queued or running job as failed with `error` and clears its lease, so every later
   * renewal and fenced write of a running attempt fails as a lost lease. A completed or failed
   * job is returned unchanged with `ended: null`. Throws `not_found` for an unknown job or
   * another owner's.
   */
  cancel(ownerId: string, id: string, error: JobError, now: number): Promise<CanceledJob>;
  /**
   * The job's timeline, oldest first, at most `MAX_JOB_EVENTS`; null for an unknown job or
   * another owner's. The mutations above append to it in the same atomic write: `enqueue`
   * (created), `claim` (started or reclaimed), `saveStage` and `savePlan` (stage, when it changes),
   * `saveChunk` (progress at each quarter of a plan), `retry`, `cancel`, `complete`,
   * `completeFromCache` and `fail`. Optional: without it, jobs have an empty timeline.
   */
  events?(ownerId: string, id: string): Promise<JobEvent[] | null>;
}
export interface AdapterContext {
  ownerId: string;
  jobId: string;
  attempt: number;
  signal: AbortSignal;
}
/** Artifacts are opaque to the SDK. Node adapters commonly return local file paths. */
export interface Artifact {
  uri: string;
  fileName: string;
  fingerprint?: string;
  mimeType?: string;
  sizeBytes?: number;
  /** Canonical requested clip duration, excluding container/codec padding. */
  durationMs?: number;
}
export type SourceArtifact = Artifact & { fingerprint: string };
export interface MaterializeOptions {
  /** The provider needs only the audio stream; sources may fetch less data. */
  audioOnly?: boolean;
  /**
   * Caller's byte limit. Sources stop at the smaller of this and their configured limit and fail
   * with `media_too_large`.
   */
  maxBytes?: number;
  /** Tallest video worth fetching. Sources that offer several renditions pick one within it. */
  maxVideoHeight?: number;
}
export interface SourceAdapter {
  captions?(
    source: ResolvedSource,
    context: AdapterContext,
    inputLanguage?: string,
  ): Promise<CaptionOutcome>;
  resolve(source: Source, context: AdapterContext): Promise<ResolvedSource>;
  materialize(
    source: ResolvedSource,
    context: AdapterContext,
    options?: MaterializeOptions,
  ): Promise<SourceArtifact>;
}
export interface MediaInspection {
  durationMs: number;
  hasAudio: boolean;
  hasVideo: boolean;
}
export type MediaInputFormat = 'audio' | 'audio_pcm' | 'video';
/** Request kinds remain accepted for existing adapters and embedding providers. */
export type MediaChunkKind = ChunkedRequest['kind'] | MediaInputFormat;
export interface MediaAdapter {
  inspect(artifact: Artifact, context: AdapterContext): Promise<MediaInspection>;
  chunk(
    artifact: Artifact,
    chunk: Chunk,
    kind: MediaChunkKind,
    context: AdapterContext,
  ): Promise<Artifact>;
  /** Measures audio power so chunk boundaries can fall in pauses instead of inside words. */
  loudness?(artifact: Artifact, context: AdapterContext): Promise<LoudnessProfile>;
  /** Deletes one chunk artifact early so a long job does not hold every chunk on disk. */
  release?(artifact: Artifact, context: AdapterContext): Promise<void>;
  /**
   * Deletes this attempt's workspace and those of the job's earlier attempts. The worker calls it
   * when an attempt starts, since holding the lease proves earlier attempts ended, and when it ends.
   */
  cleanup(context: AdapterContext): Promise<void>;
}
export interface ProviderAdapter {
  reason?(
    input: PreparedInput,
    request: Extract<ChunkedRequest, { kind: 'understanding' }>,
    context: AdapterContext,
  ): Promise<ChunkOutput>;
  visuals?(
    artifact: Artifact,
    window: Chunk,
    strategy: 'scenes' | 'periodic',
    context: AdapterContext,
  ): Promise<PreparedFrame[]>;
  frameIntervalMs?: number;
  localChecksum?: string;
  resolveModel(request: MediaRequest): string;
  chunkDurationMs(request: ChunkedRequest): number;
  /** Select the representation supplied to this provider. Omission preserves request-kind behavior. */
  inputFormat?(request: ChunkedRequest, inspection: MediaInspection): MediaInputFormat;
  /**
   * Media the provider can read straight from the source site, skipping download and local
   * processing. Requires a site media ID; null keeps the download path.
   */
  remoteMedia?(request: ChunkedRequest, source: ResolvedSource): RemoteMedia | null;
  /** Processes one chunk of remote media; timestamps are relative to the chunk start. */
  processRemote?(
    media: RemoteMedia,
    chunk: Chunk,
    request: ChunkedRequest,
    context: AdapterContext,
  ): Promise<ChunkOutput>;
  /** Streams this provider reads from the source. `audio` lets sources skip video bytes. */
  sourceMedia?(request: ChunkedRequest): 'audio' | 'video';
  process(
    artifact: Artifact,
    request: ChunkedRequest,
    context: AdapterContext,
  ): Promise<ChunkOutput>;
  /**
   * Combines per-chunk understanding into one answer for a span. Returns null when the provider
   * cannot synthesize, which keeps the concatenated chunk answers.
   */
  synthesize?(
    input: SynthesisInput,
    request: ChunkedRequest,
    context: AdapterContext,
  ): Promise<SynthesisOutput | null>;
  translate?(text: string, request: ChunkedRequest, context: AdapterContext): Promise<string>;
  /**
   * Configured providers that can serve this request instead, suggested to callers when a
   * failure is provider-specific. Never executed automatically.
   */
  alternatives?(request: MediaRequest): MediaRequest['provider'][];
  /**
   * Throws `MediaError('provider_not_configured', …, false, { setting })` when the provider, or
   * its translation route when `request.targetLanguage` is set, lacks configuration. `submit`
   * calls it before accepting a job.
   */
  assertConfigured?(request: ProviderCheck): void;
}
/** Part of a frame to keep, as fractions of its width and height from the top-left corner. */
export interface CropBox {
  x: number;
  y: number;
  w: number;
  h: number;
}
/** A figure the writer chose: a moment of the video, not yet a stored frame. */
export interface DraftFigure {
  atMs: number;
  caption: string;
  alt: string;
  crop?: CropBox;
}
/** A validated article whose figures still point at video timestamps. */
export interface ArticleDraft {
  article: Omit<Article, 'sections'> & {
    sections: (Omit<Article['sections'][number], 'figure'> & { figure?: DraftFigure })[];
  };
  /** Language of the speech as the writer read it; null when unknown or silent. */
  sourceLanguage: string | null;
}
export interface ArticleInput {
  artifact: Artifact;
  inspection: MediaInspection;
  request: ArticleRequest;
}
/**
 * The article pipeline behind an `article` job. Speech recognition and frames are local; `write`
 * makes exactly one model call. The worker checkpoints the transcript and the draft between steps.
 */
export interface ArticleAdapter {
  /**
   * Selects candidate frames, then asks the writer once. `stage` reports each step before it
   * starts. An unusable article fails with retryable `provider_invalid_output`.
   */
  write(
    input: ArticleInput & { transcript: ChunkOutput; frames: PreparedFrame[] },
    context: AdapterContext,
    stage: (stage: 'framing' | 'writing') => Promise<void>,
  ): Promise<ArticleDraft>;
  /** Renders and stores the chosen frames, returning the final article that references them. */
  render(
    input: ArticleInput & { draft: ArticleDraft },
    context: AdapterContext,
  ): Promise<{ article: Article; frames: ArticleFrame[] }>;
}
export interface RemoteMedia {
  /** Canonical address the provider fetches. */
  uri: string;
  durationMs: number;
}
/** One analysis placed on the media timeline. Timestamps are absolute milliseconds. */
export interface SynthesisPart {
  startMs: number;
  endMs: number;
  text: string;
  timeRanges: MediaResult['timeRanges'];
}
export interface SynthesisInput {
  durationMs: number;
  /** Span covered by `parts`; the whole media when `final` is true. */
  startMs: number;
  endMs: number;
  parts: SynthesisPart[];
  /** False for an intermediate level that a later call combines further. */
  final: boolean;
}
export interface SynthesisOutput {
  text: string;
  timeRanges: MediaResult['timeRanges'];
}
/** Structured, content-free job lifecycle event for tracing and metrics. */
export type JobLifecycleEvent =
  | {
      type: 'claimed';
      jobId: string;
      attempt: number;
      kind: MediaRequest['kind'];
      provider: MediaRequest['provider'];
    }
  | {
      type: 'stage';
      jobId: string;
      attempt: number;
      stage: RunningStage;
    }
  | {
      type: 'completed';
      jobId: string;
      attempt: number;
      kind: MediaRequest['kind'];
      provider: MediaRequest['provider'];
      durationMs: number;
      cached: boolean;
      totalChunks: number;
    }
  | {
      /** `canceled`: a client canceled the job and this process stopped its attempt. */
      type: 'lease_lost' | 'canceled';
      jobId: string;
      attempt: number;
      stage: RunningStage;
      durationMs: number;
    };

export type ProviderCheck = Pick<MediaRequest, 'provider' | 'kind'> & {
  targetLanguage?: string;
  speech?: Speech;
};
export interface DefaultsStore {
  read(): Promise<ProcessingDefaults>;
  save(defaults: ProcessingDefaults): Promise<void>;
}
export interface SdkOptions {
  /** Optional non-generating availability check before new subscription work. */
  checkSubscription?(provider: AgentProvider, signal: AbortSignal): Promise<void>;
  blobs?: EvidenceBlobs;
  revisions?: Partial<
    Pick<
      PlanSettings,
      'parser' | 'selector' | 'sampler' | 'decoder' | 'segmenter' | 'renderer' | 'template'
    >
  >;
  counter?: (name: string, value: number) => void;
  defaults?: DefaultsStore;
  repository?: JobRepository;
  sources: SourceAdapter;
  media: MediaAdapter;
  provider: ProviderAdapter;
  /** Required for `article` jobs; without it they fail with `unsupported_request`. */
  article?: ArticleAdapter;
  chunkConcurrency?: number;
  leaseMs?: number;
  heartbeatMs?: number;
  maxChunks?: number;
  /**
   * Calls per chunk, translation piece or synthesis call when a provider fails transiently
   * (HTTP 408/429/5xx, network failure, deadline). Default 3; 1 disables in-worker retries.
   */
  providerAttempts?: number;
  /** First delay before an in-worker retry; it doubles per retry up to one minute. Default 1000. */
  retryDelayMs?: number;
  clock?: () => number;
  onCleanupError?: (error: unknown) => void;
  /** Receives the raw error and the recorded public failure, including worker context. */
  onProcessingError?: (jobId: string, error: unknown, failure: JobError) => void;
  /**
   * Receives content-free lifecycle milestones (`claimed`, `stage`, `completed`, `lease_lost`,
   * `canceled`).
   */
  onJobEvent?: (event: JobLifecycleEvent) => void;
}
