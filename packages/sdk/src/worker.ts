import {
  articleResultSchema,
  jobResultSchema,
  resultSchema,
  type MediaResult,
  type ArticleRequest,
  type ArticleResult,
  type ChunkedRequest,
  type ProcessedMediaDetails,
  type ResolvedSource,
} from '@media-ingest/contracts';
import { ARTICLE_MAX_VIDEO_HEIGHT, articleText } from './article.js';
import { digest, mediaIdentity, resultCacheKey, sha256 } from './cache.js';
import { checkConfiguration, settingsFor } from './routing.js';
import { count, EvidenceStore, receipt } from './evidence.js';
import { overviewPlan, relativeInput } from './windows.js';
import type { PlanSettings, Preparation } from './documents.js';
import { aggregate, NO_PAUSES, planChunks, validateChunk } from './chunks.js';
import { synthesisParts, synthesizeWhole } from './synthesis.js';
import { MediaError, LeaseLostError } from './errors.js';
import { describeFailure, type RunningStage } from './job-view.js';
import { joinTranslation, translationPieces, translationSourceHash } from './translation.js';
import type {
  AdapterContext,
  Artifact,
  Chunk,
  ChunkOutput,
  Finalization,
  JobLifecycleEvent,
  JobRepository,
  Lease,
  LoudnessProfile,
  MediaInspection,
  SourceArtifact,
  PreparedFrame,
  CaptionOutcome,
  SdkOptions,
} from './ports.js';

/** Consecutive interrupted attempts without progress after which a claimed job fails. */
export const MAX_INTERRUPTED_ATTEMPTS = 3;
/**
 * Codes of transient provider and source failures that the worker retries in place. A source
 * deadline (`source_timeout`) is not repeated here: the same slow transfer would usually expire
 * again, so it fails retryable and leaves the decision to the caller.
 */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'provider_http_error',
  'provider_unavailable',
  'provider_timeout',
  'source_unavailable',
]);
const MAX_RETRY_DELAY_MS = 60_000;
/** Calls per terminal write (complete or fail) when the repository fails without a lease loss. */
const WRITE_ATTEMPTS = 3;

/** True for a retryable transport failure that another call can fix. Output problems are excluded. */
function transient(error: unknown): error is MediaError {
  return (
    error instanceof MediaError &&
    error.retryable &&
    !(error instanceof LeaseLostError) &&
    TRANSIENT_CODES.has(error.code)
  );
}

/** Waits unless `signal` aborts first, in which case it rejects with the abort reason. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', done);
      resolve();
    }, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Resolves after `ms` without keeping the process alive. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

/** Where the current attempt is; failures record it with the chunk being processed, if any. */
interface Progress {
  speech?: { provider: string; model: string };
  stage: RunningStage;
  /** Chunk context for errors thrown while processing one chunk. */
  chunkErrors: WeakMap<object, Record<string, number>>;
  /** A terminal write (complete, cached completion or failure) succeeded. */
  finished: boolean;
  /**
   * A terminal write failed in the repository itself (not a fenced rejection). The job keeps its
   * checkpoints, so recording a failure would replace a finished result with an error.
   */
  writeFailed?: boolean;
  /**
   * The latest stage write. The work does not wait for it; every other write of the attempt
   * does, so the repository sees the same order of writes as if each stage had been awaited.
   */
  stageWrite?: Promise<void>;
}
const providerStages: ReadonlySet<RunningStage> = new Set([
  'processing',
  'writing',
  'synthesizing',
  'translating',
]);

/** Everything the chunk loop needs, whether the provider reads local or remote media. */
interface Prepared {
  fingerprint: string;
  inspection: MediaInspection;
  loudness?: LoudnessProfile;
  sizeBytes?: number;
  run(chunk: Chunk, stop: () => boolean): Promise<ChunkOutput>;
}

/** A retry may only continue saved work on the bytes that work was made from. */
function assertSameSource(saved: string | null, artifact: Artifact): void {
  if (!artifact.fingerprint)
    throw new MediaError('invalid_source', 'Source adapter did not supply a content fingerprint');
  if (saved !== null && saved !== artifact.fingerprint)
    throw new MediaError(
      'source_changed',
      'Source bytes changed since the saved chunks; submit a new job',
    );
}

export class JobWorker {
  private readonly concurrency: number;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly providerAttempts: number;
  private readonly retryDelayMs: number;
  /** Abort functions of the attempts this worker runs, by lease token, for `cancel`. */
  private readonly active = new Map<string, () => void>();
  constructor(
    private readonly options: SdkOptions,
    private readonly repository: JobRepository,
    private readonly now: () => number,
    /**
     * Runs when an attempt ends without a terminal write, for example after losing its lease, so
     * the host can reclaim the job once the lease expires.
     */
    private readonly onLeaseLost?: (leaseMs: number) => void,
  ) {
    this.concurrency = options.chunkConcurrency ?? 2;
    this.leaseMs = options.leaseMs ?? 60000;
    this.heartbeatMs = options.heartbeatMs ?? Math.floor(this.leaseMs / 3);
    this.providerAttempts = options.providerAttempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    if (
      !Number.isInteger(this.concurrency) ||
      this.concurrency < 1 ||
      !Number.isInteger(this.providerAttempts) ||
      this.providerAttempts < 1 ||
      !Number.isFinite(this.retryDelayMs) ||
      this.retryDelayMs < 0 ||
      !Number.isFinite(this.leaseMs) ||
      this.leaseMs <= 0 ||
      !Number.isFinite(this.heartbeatMs) ||
      this.heartbeatMs <= 0 ||
      this.heartbeatMs >= this.leaseMs ||
      (options.maxChunks !== undefined &&
        (!Number.isInteger(options.maxChunks) || options.maxChunks < 1))
    )
      throw new MediaError(
        'invalid_configuration',
        'Invalid worker concurrency, chunk limit, retry policy or lease timing',
      );
  }

  private emitEvent(event: JobLifecycleEvent): void {
    try {
      this.options.onJobEvent?.(event);
    } catch {
      /* Observability must not interfere with durable job processing. */
    }
  }

  /**
   * Stops this process's running attempt that held `leaseToken` when the repository canceled its
   * job; a newer attempt of the same job, started by a retry meanwhile, keeps running. The
   * attempt ends like one that lost its lease: it records nothing more and its workspace is
   * cleaned up. Attempts in other processes find out at their next renewal or fenced write.
   */
  cancel(leaseToken: string): void {
    this.active.get(leaseToken)?.();
  }

  /** Processes one durable job. Returns false when no job is claimable. */
  async runNext(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const claimedAt = this.now();
    const lease = await this.repository.claim(claimedAt, this.leaseMs);
    if (!lease) return false;
    const { job, token } = lease;
    this.emitEvent({
      type: 'claimed',
      jobId: job.id,
      attempt: job.attempt,
      kind: job.request.kind,
      provider: job.request.provider,
    });
    const abort = new AbortController();
    const externalAbort = () => abort.abort(signal?.reason);
    signal?.addEventListener('abort', externalAbort, { once: true });
    if (signal?.aborted) externalAbort();
    const context: AdapterContext = {
      ownerId: job.ownerId,
      jobId: job.id,
      attempt: job.attempt,
      signal: abort.signal,
    };
    let heartbeat: Promise<void> | undefined;
    let leaseLost = false;
    let canceled = false;
    const stop = () => {
      canceled = true;
      leaseLost = true;
      abort.abort(new LeaseLostError());
    };
    this.active.set(token, stop);
    // Local clock bound on the lease: a renewal never extends it past its send time plus leaseMs.
    let leaseExpiresAt = claimedAt + this.leaseMs;
    const progress: Progress = { stage: 'resolving', chunkErrors: new WeakMap(), finished: false };
    const timer = setInterval(() => {
      if (abort.signal.aborted) return;
      // Checked on every tick so a renewal that never settles cannot keep the work alive.
      if (this.now() >= leaseExpiresAt) {
        leaseLost = true;
        abort.abort(new LeaseLostError());
        return;
      }
      if (heartbeat) return;
      const sentAt = this.now();
      heartbeat = this.repository
        .heartbeat(job.id, token, sentAt, this.leaseMs)
        .then(
          () => {
            leaseExpiresAt = sentAt + this.leaseMs;
          },
          (error: unknown) => {
            // A failed renewal (connection reset, pool timeout) is retried on the next tick while
            // the lease still holds; only a fenced rejection or an expired lease stops the work.
            if (!(error instanceof LeaseLostError) && this.now() < leaseExpiresAt) return;
            leaseLost = true;
            abort.abort(new LeaseLostError());
          },
        )
        .finally(() => {
          heartbeat = undefined;
        });
    }, this.heartbeatMs);
    timer.unref?.();
    try {
      checkConfiguration(this.options, job.request);
      await this.process(lease, context, abort, progress, claimedAt);
    } catch (error) {
      // A stage write that lost the lease aborts the work, which may fail with another error.
      if (error instanceof LeaseLostError || abort.signal.reason instanceof LeaseLostError)
        leaseLost = true;
      if (leaseLost) {
        this.emitEvent({
          type: canceled ? 'canceled' : 'lease_lost',
          jobId: job.id,
          attempt: job.attempt,
          stage: progress.stage,
          durationMs: Math.max(0, this.now() - claimedAt),
        });
      }
      // A completion the repository could not store is recovered from checkpoints once the
      // lease expires; the error still reaches the caller's log.
      if (progress.writeFailed && !leaseLost) throw error;
      if (!leaseLost && !signal?.aborted) {
        const failure = describeFailure(error, {
          stage: progress.stage,
          attempt: job.attempt,
          ...(progress.stage === 'transcribing'
            ? progress.speech
            : providerStages.has(progress.stage)
              ? { provider: job.request.provider, model: job.request.model }
              : {}),
          ...(error && typeof error === 'object' ? progress.chunkErrors.get(error) : undefined),
        });
        try {
          this.options.onProcessingError?.(job.id, error, failure);
        } catch {
          /* Observability must not prevent durable failure recording. */
        }
        try {
          await this.terminal(
            () => this.repository.fail(job.id, token, failure, this.now()),
            progress,
            signal,
          );
        } catch (writeError) {
          if (!(writeError instanceof LeaseLostError)) throw writeError;
        }
      }
    } finally {
      count(this.options, 'wall_ms', Math.max(0, this.now() - claimedAt));
      clearInterval(timer);
      this.active.delete(token);
      // A wedged renewal must not hold the worker slot or the workspace.
      if (heartbeat) await Promise.race([heartbeat, delay(this.heartbeatMs)]);
      // Without a durable terminal write the job stays running until its lease expires; look
      // again then instead of waiting for the idle poll. Scheduled after the last renewal settled
      // (or was given up), so the wake-up does not come before the lease it waits for.
      if (!progress.finished && !canceled && !signal?.aborted) this.onLeaseLost?.(this.leaseMs);
      signal?.removeEventListener('abort', externalAbort);
      try {
        await this.options.media.cleanup(context);
      } catch (error) {
        this.options.onCleanupError?.(error);
      }
    }
    return true;
  }

  /**
   * Runs a fenced write, repeating it after a repository failure such as a dropped connection.
   * A `MediaError` (lost lease, changed source or plan) ends it at once. Checkpoints are
   * idempotent under the fence, and a terminal write repeated after an unacknowledged commit
   * fails as a lost lease, which is harmless.
   */
  private async persist(
    write: () => Promise<void>,
    progress: Progress,
    signal?: AbortSignal,
  ): Promise<void> {
    await progress.stageWrite;
    for (let attempt = 1; ; attempt++) {
      try {
        return await write();
      } catch (error) {
        if (error instanceof MediaError || signal?.aborted || attempt >= WRITE_ATTEMPTS)
          throw error;
        count(this.options, 'retries');
        await sleep(this.retryDelayMs * 2 ** (attempt - 1), signal);
      }
    }
  }

  /** A terminal write; a repository failure that outlasts its retries records nothing else. */
  private async terminal(
    write: () => Promise<void>,
    progress: Progress,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.persist(write, progress, signal);
      progress.finished = true;
    } catch (error) {
      if (!(error instanceof MediaError) && !signal?.aborted) progress.writeFailed = true;
      throw error;
    }
  }

  /**
   * Calls a provider or source, repeating transient failures with exponential backoff. A
   * `details.retryAfterMs` from the adapter (HTTP Retry-After) lengthens the wait up to a minute.
   */
  private async retrying<T>(
    call: () => Promise<T>,
    signal: AbortSignal,
    stop: () => boolean = () => false,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        const value = await call();
        signal.throwIfAborted();
        return value;
      } catch (error) {
        if (!transient(error) || attempt >= this.providerAttempts || signal.aborted || stop())
          throw error;
        const backoff = this.retryDelayMs * 2 ** (attempt - 1);
        const hint = error.details?.retryAfterMs;
        await sleep(
          Math.min(MAX_RETRY_DELAY_MS, Math.max(backoff, typeof hint === 'number' ? hint : 0)),
          signal,
        );
        // A sibling may have failed the job during the wait; do not start another call.
        if (stop()) throw error;
        count(this.options, 'retries');
      }
    }
  }

  private async completeArticle(
    lease: Lease,
    request: ArticleRequest,
    rendered: Pick<ArticleResult, 'article' | 'frames'>,
    sourceLanguage: string | null,
    details: ProcessedMediaDetails,
    progress: Progress,
    abort: AbortController,
    claimedAt: number,
  ) {
    const { job, token } = lease;
    const transcript = job.pins?.transcript?.manifest.transcript;
    const result = articleResultSchema.parse({
      kind: 'article',
      article: rendered.article,
      frames: rendered.frames,
      text: articleText(rendered.article),
      segments: transcript?.segments ?? [],
      detectedLanguage: transcript?.detectedLanguage ?? sourceLanguage,
      provider: request.provider,
      model: request.model,
      provenance: receipt(job),
    });
    await this.terminal(
      () => this.repository.complete(job.id, token, result, this.now(), details),
      progress,
      abort.signal,
    );
    this.emitEvent({
      type: 'completed',
      jobId: job.id,
      attempt: job.attempt,
      kind: job.request.kind,
      provider: job.request.provider,
      durationMs: Math.max(0, this.now() - claimedAt),
      cached: false,
      totalChunks: 1,
    });
  }

  private async process(
    lease: Lease,
    context: AdapterContext,
    abort: AbortController,
    progress: Progress,
    claimedAt: number,
  ): Promise<void> {
    const { job, token } = lease;
    const interrupted = job.interruptedAttempts ?? 0;
    if (interrupted >= MAX_INTERRUPTED_ATTEMPTS)
      throw new MediaError(
        'attempts_exhausted',
        `The job was interrupted ${interrupted} times in a row without saving progress, for example by a worker crash or restart`,
        false,
        { interruptedAttempts: interrupted },
      );
    // A crashed attempt's source copy would otherwise share the disk with this attempt's download.
    if (job.attempt > 1)
      await this.options.media.cleanup(context).catch((error: unknown) => {
        this.options.onCleanupError?.(error);
      });
    /**
     * Records a slow step as it starts: a few fenced writes per job, never per chunk. The step
     * does not wait for the write, which is several round trips to the database. The stage is
     * progress information, so only a lost lease stops the attempt.
     */
    const enter = async (stage: RunningStage) => {
      progress.stage = stage;
      this.emitEvent({ type: 'stage', jobId: job.id, attempt: job.attempt, stage });
      const earlier = progress.stageWrite;
      progress.stageWrite = (async () => {
        await earlier;
        try {
          await this.repository.saveStage?.(job.id, token, stage, this.now());
        } catch (error) {
          if (error instanceof LeaseLostError) abort.abort(error);
        }
      })();
    };
    const request = job.request;
    const settings = (job.settings ??= settingsFor(this.options, request));
    if (
      job.request.kind !== 'article' &&
      job.plannedMedia &&
      job.plan &&
      (request.kind !== 'transcription' || job.pins?.transcript) &&
      job.plan.every((chunk) => job.chunks[chunk.index])
    ) {
      return this.finishChunks(
        lease,
        job.request,
        job.plan,
        job.plannedMedia,
        context,
        abort,
        enter,
        progress,
        claimedAt,
      );
    }
    const savedDraft = job.finalization?.article;
    if (
      request.kind === 'article' &&
      savedDraft &&
      job.plannedMedia &&
      !savedDraft.article.sections.some((section) => section.figure)
    ) {
      const article = {
        ...savedDraft.article,
        sections: savedDraft.article.sections.map(({ figure: _figure, ...section }) => section),
      };
      return this.completeArticle(
        lease,
        request,
        { article, frames: [] },
        savedDraft.sourceLanguage,
        job.plannedMedia,
        progress,
        abort,
        claimedAt,
      );
    }
    // A saved draft only needs rendering. Check the writer before spending on speech.
    const writer = request.kind !== 'transcription' ? request.provider : undefined;
    if (!savedDraft && (writer === 'codex' || writer === 'claude-code'))
      await this.options.checkSubscription?.(writer, abort.signal);
    const current = settingsFor(this.options, request);
    const requireRevisions = (...keys: (keyof PlanSettings)[]) => {
      const changed = keys.find((key) => settings[key] !== current[key]);
      if (changed)
        throw new MediaError(
          'invalid_configuration',
          `Pinned processing setting ${changed} changed since admission; submit a new job`,
        );
    };
    if (request.kind === 'article') requireRevisions('renderer');
    if (!savedDraft && request.kind !== 'transcription') requireRevisions('template');
    const source = await this.retrying(
      () => this.options.sources.resolve(job.request.source, context),
      abort.signal,
    );
    abort.signal.throwIfAborted();
    const { provider, sources } = this.options;
    const native = request.kind === 'understanding' && request.provider === 'google-gemini';
    const automatic =
      request.kind === 'transcription' ? request.provider === 'auto' : request.speech === 'auto';
    const remote =
      request.kind !== 'article' && request.provider === 'google-gemini'
        ? this.remote(
            lease,
            request.kind === 'transcription' ? { ...request, targetLanguage: undefined } : request,
            source,
            context,
          )
        : undefined;
    if (native && !remote) requireRevisions('decoder');
    const store = new EvidenceStore(lease, this.repository, this.options, this.now, (write) =>
      this.persist(write, progress, abort.signal),
    );
    const save = async (preparation: Preparation) => {
      await this.persist(
        () => this.repository.savePreparation(job.id, token, preparation, this.now()),
        progress,
        abort.signal,
      );
      job.preparation = preparation;
    };
    let captions: CaptionOutcome | undefined;
    if (automatic && !job.preparation && source.source.kind === 'youtube') {
      if (job.finalization?.captionFallback)
        captions = { reason: job.finalization.captionFallback };
      else {
        requireRevisions('selector', 'parser');
        captions = (await sources.captions?.(source, context, request.inputLanguage)) ?? {
          reason: 'unavailable',
        };
        if ('reason' in captions) {
          count(this.options, 'caption_miss');
          count(this.options, 'caption_' + captions.reason);
          const checkpoint = { ...job.finalization, captionFallback: captions.reason };
          await this.persist(
            async () => this.repository.saveFinalization?.(job.id, token, checkpoint, this.now()),
            progress,
            abort.signal,
          );
          job.finalization = checkpoint;
        }
      }
    }
    const track = captions && !('reason' in captions) ? captions : undefined;
    const route =
      job.preparation?.route ??
      (track
        ? 'youtube'
        : native || (request.kind === 'transcription' && !automatic)
          ? request.provider
          : 'local');
    let artifact: SourceArtifact | undefined;
    let inspection: ProcessedMediaDetails['inspection'];
    if (remote) inspection = { ...remote.inspection, basis: 'source-metadata' };
    else if (route === 'youtube' && request.kind === 'transcription')
      inspection = job.preparation?.details.inspection ?? {
        durationMs: track!.durationMs,
        hasAudio: true,
        hasVideo: true,
        basis: 'source-metadata',
      };
    else {
      await enter('downloading');
      artifact = await this.retrying(
        () =>
          sources.materialize(
            source,
            context,
            request.kind === 'transcription'
              ? automatic || provider.sourceMedia?.(request) === 'audio'
                ? { audioOnly: true }
                : undefined
              : !native
                ? { maxVideoHeight: ARTICLE_MAX_VIDEO_HEIGHT }
                : undefined,
          ),
        abort.signal,
      );
      abort.signal.throwIfAborted();
      count(this.options, 'downloaded_bytes', artifact.sizeBytes ?? 0);
      assertSameSource(job.preparation?.fingerprint ?? job.sourceFingerprint, artifact);
      await enter('inspecting');
      inspection = { ...(await this.options.media.inspect(artifact, context)), basis: 'media' };
      if (track && Math.abs(track.durationMs - inspection.durationMs) > 1000) {
        captions = { reason: 'duration' };
        count(this.options, 'caption_miss');
        count(this.options, 'caption_duration');
      }
    }
    const fingerprint = remote?.fingerprint ?? artifact?.fingerprint ?? null;
    // A resumed job keeps the media details its preparation pinned; repositories reject a plan
    // or result whose details drift from them (for example refreshed source metadata).
    const details = job.preparation?.details ?? {
      source,
      inspection,
      ...(artifact?.sizeBytes === undefined ? {} : { sizeBytes: artifact.sizeBytes }),
    };
    const media = mediaIdentity(source, fingerprint);
    const { durationMs, hasAudio, hasVideo } = inspection;
    if (request.kind === 'transcription' && !hasAudio && route !== 'youtube')
      throw new MediaError('invalid_media', 'Source has no audio');
    if (
      job.preparation &&
      (digest(media) !== digest(job.preparation.media) ||
        durationMs !== job.preparation.details.inspection.durationMs ||
        fingerprint !== job.preparation.fingerprint)
    )
      throw new MediaError('source_changed', 'Source identity or duration changed');
    const captionKey = (selected: Exclude<CaptionOutcome, { reason: string }>) =>
      digest([
        'youtube',
        media,
        selected.durationMs,
        selected.language,
        selected.trackId,
        selected.trackKind,
        selected.format,
        sha256(selected.bytes),
        settings.selector,
        settings.parser,
      ]);
    if (captions && !('reason' in captions)) count(this.options, 'caption_hit');
    const preparation = job.preparation ?? {
      ...(captions && !('reason' in captions) ? { captionKey: captionKey(captions) } : {}),
      media,
      details,
      fingerprint,
      route: captions && 'reason' in captions ? 'local' : route,
      ...(captions && 'reason' in captions ? { fallbackReason: captions.reason } : {}),
    };
    if (!job.preparation) await save(preparation);
    const whole = { index: 0, startMs: 0, endMs: durationMs };
    let transcript: ChunkOutput = {
      text: '',
      segments: [],
      timeRanges: [],
      detectedLanguage: null,
    };
    if (!savedDraft && preparation.route === 'youtube') {
      const key = preparation.captionKey;
      if (!key) throw new MediaError('source_changed', 'Missing caption selection');
      await store.ensure('transcript', 'transcript', key, async () => {
        requireRevisions('selector', 'parser');
        const selected =
          track ??
          (await this.retrying(async () => {
            const outcome = await sources.captions?.(source, context, request.inputLanguage);
            if (!outcome || ('reason' in outcome && outcome.reason === 'unavailable'))
              throw new MediaError('source_unavailable', 'Pinned captions unavailable', true);
            if ('reason' in outcome && outcome.reason === 'timeout')
              throw new MediaError('source_timeout', 'Pinned caption fetch timed out', true);
            return outcome;
          }, abort.signal));
        if ('reason' in selected || captionKey(selected) !== key)
          throw new MediaError('source_changed', 'Original captions unavailable');
        const { segments, language, trackKind, format, bytes } = selected;
        return {
          version: 1,
          blobs: [await store.blob(bytes)],
          transcript: {
            segments,
            text: segments.map((segment) => segment.text).join(' '),
            detectedLanguage: language,
            timeRanges: [],
            provenance: {
              transcription: {
                provider: 'youtube',
                trackKind,
                language,
                format,
                sha256: sha256(bytes),
                parserVersion: settings.parser,
              },
            },
          },
        };
      });
    } else if (!savedDraft && !native && hasAudio) {
      const speech: ChunkedRequest =
        request.kind === 'transcription' && request.provider !== 'auto'
          ? { ...request, targetLanguage: undefined }
          : request.kind !== 'transcription' && request.speech === 'codex'
            ? {
                kind: 'transcription',
                source: request.source,
                provider: 'codex',
                model: provider.resolveModel({
                  kind: 'transcription',
                  source: request.source,
                  provider: 'codex',
                }),
                inputLanguage: request.inputLanguage,
              }
            : {
                kind: 'transcription',
                source: request.source,
                provider: 'local',
                model: settings.localModel!,
                inputLanguage: request.inputLanguage,
              };
      const engine = speech.provider,
        model = speech.model!;
      const key = digest([
        'speech',
        remote ? job.id : fingerprint,
        'audio:0',
        durationMs,
        engine === 'local' ? null : speech.inputLanguage,
        engine,
        engine === 'codex' ? `audio-input:${model}` : model,
        settings.localChecksum,
        settings.decoder,
        settings.segmenter,
      ]);
      await store.ensure('transcript', 'transcript', key, async () => {
        if (!job.preparation!.speechPlan?.every((chunk) => job.speechChunks?.[chunk.index])) {
          requireRevisions('decoder', 'segmenter');
          if (engine === 'local') requireRevisions('localModel', 'localChecksum');
        }
        const speechPlan =
          job.preparation!.speechPlan ??
          (remote
            ? planChunks(
                durationMs,
                provider.chunkDurationMs(speech),
                this.options.maxChunks,
                NO_PAUSES,
              )
            : await this.plan(artifact!, inspection, speech, context, enter));
        if (!job.preparation!.speechPlan) await save({ ...job.preparation!, speechPlan });
        progress.speech = { provider: engine, model };
        await enter('transcribing');
        if (
          engine === 'codex' &&
          writer !== 'codex' &&
          speechPlan.some((chunk) => !job.speechChunks?.[chunk.index])
        )
          await this.options.checkSubscription?.('codex', abort.signal);
        const start = this.now();
        try {
          await this.runChunks(
            lease,
            speech,
            speechPlan,
            remote ?? this.local(artifact!, inspection, speech, context, abort),
            abort,
            progress,
            'speech',
          );
        } finally {
          count(this.options, 'asr_ms', Math.max(0, this.now() - start));
        }
        const { text, segments, timeRanges, detectedLanguage, provenance } = aggregate(
          speechPlan,
          job.speechChunks!,
          speech,
        );
        const transcription =
          provenance?.transcription ??
          (engine === 'local'
            ? { provider: engine, engine: 'sherpa-onnx', model }
            : engine === 'codex'
              ? { provider: engine, protocol: 'audio-input', model }
              : { provider: engine, model });
        return {
          version: 1,
          blobs: [],
          transcript: {
            text,
            segments,
            timeRanges,
            detectedLanguage,
            provenance: { transcription },
          },
        };
      });
    }
    transcript = job.pins?.transcript?.manifest.transcript ?? transcript;
    const plan =
      job.plan ??
      (request.kind !== 'understanding'
        ? []
        : native
          ? remote
            ? planChunks(
                durationMs,
                provider.chunkDurationMs(request),
                this.options.maxChunks,
                NO_PAUSES,
              )
            : await this.plan(artifact!, inspection, request, context, enter)
          : request.mode === 'detailed'
            ? planChunks(durationMs, 60000, this.options.maxChunks, NO_PAUSES)
            : overviewPlan(transcript.segments, durationMs, this.options.maxChunks));
    const periodic = request.kind === 'understanding' && request.mode === 'detailed';
    const visuals = async (window: Chunk) => {
      if (!hasVideo || native || request.kind === 'transcription') return [];
      const strategy = periodic ? 'periodic' : 'scenes';
      const key = digest([
        fingerprint,
        'video:0',
        durationMs,
        strategy,
        window,
        settings.sampler,
        settings.decoder,
        settings.interval,
      ]);
      return store.ensure(strategy + window.index, strategy, key, async () => {
        requireRevisions('sampler', 'decoder', 'interval');
        if (!provider.visuals)
          throw new MediaError('unsupported_request', 'Visual preparation unavailable');
        await enter('framing');
        const frames = await provider.visuals(artifact!, window, strategy, context);
        count(this.options, 'candidates', frames.length);
        const blobs = [];
        for (const { id, atMs, bytes } of frames)
          blobs.push({ id, atMs, ...(await store.blob(bytes)) });
        return { version: 1, blobs };
      });
    };
    let frames: PreparedFrame[] = [];
    let usable = false;
    if (periodic) {
      for (const window of plan) if ((await visuals(window)).length) usable = true;
    } else if (!savedDraft) frames = await visuals(whole);
    if (!savedDraft && !native && !usable && !frames.length && !transcript.text.trim())
      throw new MediaError('invalid_media', 'No usable speech or visuals');
    const resultKey = resultCacheKey(job);
    if (!job.preparation!.resultKey) await save({ ...job.preparation!, resultKey });
    if (!remote && !request.force && !job.plan && this.repository.completeFromCache) {
      const cached = await this.repository.findResult(job.ownerId, media, resultKey);
      if (cached) {
        const reused = {
          ...cached,
          result: jobResultSchema.parse({ ...cached.result, provenance: receipt(job, true) }),
        };
        const signal = abort.signal;
        await this.terminal(
          () => this.repository.completeFromCache!(job.id, token, reused, this.now()),
          progress,
          signal,
        );
        this.emitEvent({
          type: 'completed',
          jobId: job.id,
          attempt: job.attempt,
          kind: job.request.kind,
          provider: job.request.provider,
          durationMs: Math.max(0, this.now() - claimedAt),
          cached: true,
          totalChunks: 0,
        });
        return;
      }
    }
    progress.stage = 'processing';
    if (!job.plan)
      await this.persist(
        () => this.repository.savePlan(job.id, token, plan, fingerprint, this.now(), details),
        progress,
        abort.signal,
      );
    if (request.kind === 'article') {
      const adapter = this.options.article!;
      const input = { artifact: artifact!, inspection, request };
      const finalization: Finalization = { ...job.finalization };
      if (!finalization.article) {
        count(this.options, 'reasoning_calls');
        finalization.article = await adapter.write(
          { ...input, transcript, frames },
          context,
          enter,
        );
        abort.signal.throwIfAborted();
        await this.persist(
          async () => this.repository.saveFinalization?.(job.id, token, finalization, this.now()),
          progress,
          abort.signal,
        );
      }
      const draft = finalization.article;
      await enter('rendering');
      const rendered = await adapter.render({ ...input, draft }, context);
      abort.signal.throwIfAborted();
      return this.completeArticle(
        lease,
        request,
        rendered,
        draft.sourceLanguage,
        details,
        progress,
        abort,
        claimedAt,
      );
    }
    if (request.kind === 'understanding') {
      const prepared: Pick<Prepared, 'run'> =
        remote ??
        (native
          ? this.local(artifact!, inspection, request, context, abort)
          : {
              run: async (window, stop) => {
                if (!provider.reason)
                  throw new MediaError('unsupported_request', 'Prepared reasoning unavailable');
                const input = relativeInput(
                  transcript,
                  periodic ? await visuals(window) : frames,
                  window,
                  durationMs,
                );
                return this.retrying(
                  () => {
                    count(this.options, 'reasoning_calls');
                    return provider.reason!(input, request, context);
                  },
                  abort.signal,
                  stop,
                );
              },
            });
      await this.runChunks(lease, request, plan, prepared, abort, progress, 'answer');
    }
    return this.finishChunks(
      lease,
      request,
      plan,
      details,
      context,
      abort,
      enter,
      progress,
      claimedAt,
    );
  }
  private async runChunks(
    lease: Lease,
    request: ChunkedRequest,
    plan: Chunk[],
    prepared: Pick<Prepared, 'run'>,
    abort: AbortController,
    progress: Progress,
    stage: 'speech' | 'answer',
  ) {
    const { job, token } = lease;
    const outputs = stage === 'speech' ? (job.speechChunks ??= {}) : job.chunks;
    let cursor = 0;
    let failure = undefined as { error: unknown } | undefined;
    const pending = plan.filter((chunk) => !outputs[String(chunk.index)]);
    // After a chunk fails for good, no new chunk starts; chunks already running finish and are
    // checkpointed so a retry reuses them. Cancellation (lease loss, shutdown) stops everything.
    const runners = Array.from({ length: Math.min(this.concurrency, pending.length) }, async () => {
      while (!failure && cursor < pending.length) {
        abort.signal.throwIfAborted();
        const chunk = pending[cursor++];
        if (!chunk) break;
        let validated: ChunkOutput;
        try {
          const output = await prepared.run(chunk, () => failure !== undefined);
          validated = validateChunk(output, request, chunk);
        } catch (error) {
          if (error && typeof error === 'object' && !progress.chunkErrors.has(error))
            progress.chunkErrors.set(error, {
              chunkIndex: chunk.index,
              chunkStartMs: chunk.startMs,
              chunkEndMs: chunk.endMs,
            });
          // A chunk canceled by an abort reports that abort below, not as the first cause.
          if (!abort.signal.aborted) failure ??= { error };
          return;
        }
        await this.persist(
          () => this.repository.saveChunk(job.id, token, chunk.index, validated, this.now(), stage),
          progress,
          abort.signal,
        );
        outputs[String(chunk.index)] = validated;
      }
    });
    // A failed checkpoint (lost lease, database error) cancels the siblings like an abort.
    // AbortController keeps the first cause; drain every runner before recording it.
    await Promise.all(runners.map((runner) => runner.catch((error) => abort.abort(error))));
    abort.signal.throwIfAborted();
    if (failure) throw failure.error;
  }
  private async finishChunks(
    lease: Lease,
    request: ChunkedRequest,
    plan: Chunk[],
    media: ProcessedMediaDetails,
    context: AdapterContext,
    abort: AbortController,
    enter: (stage: RunningStage) => Promise<void>,
    progress: Progress,
    claimedAt: number,
  ) {
    const { job, token } = lease;
    const route = job.preparation!.route;
    const result: MediaResult =
      request.kind === 'transcription'
        ? resultSchema.parse({
            ...job.pins!.transcript!.manifest.transcript!,
            provenance: receipt(job),
            kind: 'transcription',
            provider: route,
            model:
              route === 'youtube' || route === 'codex'
                ? null
                : route === 'local'
                  ? job.settings!.localModel
                  : request.model!,
          })
        : aggregate(plan, job.chunks, request);
    result.provenance = receipt(job);
    const finalization: Finalization = { ...job.finalization };
    const checkpoint = async () => {
      await this.persist(
        async () => this.repository.saveFinalization?.(job.id, token, finalization, this.now()),
        progress,
        abort.signal,
      );
    };
    if (request.kind === 'understanding' && plan.length > 1 && this.options.provider.synthesize) {
      // Chunk answers see only their span; one more call answers the task for the whole media.
      if (!finalization.synthesis) {
        await enter('synthesizing');
        const { provider } = this.options;
        const whole = await synthesizeWhole(
          {
            synthesize: (input, request, adapterContext) =>
              this.retrying(() => {
                count(this.options, 'reasoning_calls');
                return provider.synthesize!(input, request, adapterContext);
              }, abort.signal),
          },
          synthesisParts(plan, job.chunks),
          media.inspection.durationMs,
          request,
          context,
        );
        abort.signal.throwIfAborted();
        if (whole) {
          finalization.synthesis = whole;
          await checkpoint();
        }
      }
      if (finalization.synthesis) {
        result.text = finalization.synthesis.text;
        result.timeRanges = finalization.synthesis.timeRanges;
      }
    }
    if (request.targetLanguage)
      result.translatedText = await this.translate(
        request,
        result.text,
        finalization,
        checkpoint,
        context,
        abort.signal,
        enter,
      );
    abort.signal.throwIfAborted();
    await this.terminal(
      () => this.repository.complete(job.id, token, resultSchema.parse(result), this.now(), media),
      progress,
      abort.signal,
    );
    this.emitEvent({
      type: 'completed',
      jobId: job.id,
      attempt: job.attempt,
      kind: job.request.kind,
      provider: job.request.provider,
      durationMs: Math.max(0, this.now() - claimedAt),
      cached: false,
      totalChunks: plan.length,
    });
  }

  /**
   * Translates the final text in bounded pieces, checkpointing each one. Blank text needs no
   * call; a blank translation of non-blank text is rejected as invalid output.
   */
  private async translate(
    request: ChunkedRequest,
    text: string,
    finalization: Finalization,
    checkpoint: () => Promise<void>,
    context: AdapterContext,
    signal: AbortSignal,
    enter: (stage: RunningStage) => Promise<void>,
  ): Promise<string> {
    const { provider } = this.options;
    if (!provider.translate)
      throw new MediaError('unsupported_translation', 'Provider does not support translation');
    const pieces = translationPieces(text);
    if (!pieces.length) return '';
    const sourceHash = translationSourceHash(pieces);
    const translated =
      finalization.translation?.sourceHash === sourceHash
        ? finalization.translation.pieces.slice(0, pieces.length)
        : [];
    if (translated.length < pieces.length) await enter('translating');
    while (translated.length < pieces.length) {
      const index = translated.length;
      const piece = await this.retrying(() => {
        count(this.options, 'reasoning_calls');
        return provider.translate!(pieces[index]!.text, request, context);
      }, signal);
      if (!piece.trim())
        throw new MediaError(
          'invalid_provider_output',
          `Translation of non-empty piece ${index + 1} of ${pieces.length} came back empty`,
          true,
          { pieceIndex: index, pieces: pieces.length },
        );
      translated.push(piece);
      finalization.translation = { sourceHash, pieces: [...translated] };
      await checkpoint();
    }
    return joinTranslation(pieces, translated);
  }

  /**
   * Media the provider reads from its site without download or local processing. The site ID
   * is the identity; boundaries overlap because the audio cannot be measured.
   */
  private remote(
    { job }: Lease,
    request: ChunkedRequest,
    source: ResolvedSource,
    context: AdapterContext,
  ): Prepared | undefined {
    const { provider } = this.options;
    const mediaId = source.metadata.mediaId;
    if (typeof mediaId !== 'string' || !mediaId || !provider.processRemote) return undefined;
    const remote = provider.remoteMedia?.(request, source);
    if (!remote) return undefined;
    if (!Number.isFinite(remote.durationMs) || remote.durationMs <= 0)
      throw new MediaError('invalid_source', 'Remote media needs a positive duration');
    const site =
      typeof source.metadata.downloadProvider === 'string' ? source.metadata.downloadProvider : '';
    const fingerprint = `remote:${source.source.kind}:${site}:${mediaId}`;
    if (job.sourceFingerprint !== null && job.sourceFingerprint !== fingerprint)
      throw new MediaError(
        'source_changed',
        'Source changed since the saved chunks; submit a new job',
      );
    return {
      fingerprint,
      inspection: { durationMs: remote.durationMs, hasAudio: true, hasVideo: true },
      ...(job.plan ? {} : { loudness: NO_PAUSES }),
      run: (chunk, stop) =>
        this.retrying(
          () => {
            if (request.kind === 'understanding') count(this.options, 'reasoning_calls');
            return provider.processRemote!(remote, chunk, request, context);
          },
          context.signal,
          stop,
        ),
    };
  }

  private async plan(
    artifact: Artifact,
    inspection: MediaInspection,
    request: ChunkedRequest,
    context: AdapterContext,
    enter: (stage: RunningStage) => Promise<void>,
  ) {
    // A saved plan is authoritative; analysis only shapes the first attempt's boundaries.
    let loudness: LoudnessProfile | undefined;
    if (
      inspection.hasAudio &&
      inspection.durationMs > this.options.provider.chunkDurationMs(request) &&
      this.options.media.loudness
    ) {
      await enter('planning');
      loudness = await this.options.media.loudness(artifact, context);
    }
    return planChunks(
      inspection.durationMs,
      this.options.provider.chunkDurationMs(request),
      this.options.maxChunks,
      loudness,
    );
  }
  private local(
    artifact: Artifact,
    inspection: MediaInspection,
    request: ChunkedRequest,
    context: AdapterContext,
    abort: AbortController,
  ): Pick<Prepared, 'run'> {
    const inputFormat = this.options.provider.inputFormat?.(request, inspection) ?? request.kind;
    return {
      run: async (chunk, stop) => {
        let media: Artifact | undefined;
        try {
          return await this.retrying(
            async () => {
              media ??= await this.options.media.chunk(artifact, chunk, inputFormat, context);
              abort.signal.throwIfAborted();
              if (request.kind === 'understanding') count(this.options, 'reasoning_calls');
              return this.options.provider.process(media, request, context);
            },
            abort.signal,
            stop,
          );
        } finally {
          if (media) await this.options.media.release?.(media, context).catch(() => undefined);
        }
      },
    };
  }
}
