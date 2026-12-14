import {
  articleResultSchema,
  jobResultSchema,
  resultSchema,
  type ArticleRequest,
  type ChunkedRequest,
  type ProcessedMediaDetails,
  type ResolvedSource,
} from '@media-ingest/contracts';
import { ARTICLE_MAX_VIDEO_HEIGHT, articleText } from './article.js';
import { findReusableResult, RESULT_CACHE_CANDIDATES } from './cache.js';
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
  ResultLookup,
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
      this.options.provider.assertConfigured?.(job.request);
      await this.process(lease, context, abort, progress, claimedAt);
    } catch (error) {
      if (error instanceof LeaseLostError) leaseLost = true;
      if (leaseLost) {
        this.emitEvent({
          type: 'lease_lost',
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
          ...(providerStages.has(progress.stage)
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
      clearInterval(timer);
      // A wedged renewal must not hold the worker slot or the workspace.
      if (heartbeat) await Promise.race([heartbeat, delay(this.heartbeatMs)]);
      // Without a durable terminal write the job stays running until its lease expires; look
      // again then instead of waiting for the idle poll. Scheduled after the last renewal settled
      // (or was given up), so the wake-up does not come before the lease it waits for.
      if (!progress.finished && !signal?.aborted) this.onLeaseLost?.(this.leaseMs);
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
  private async persist(write: () => Promise<void>, signal?: AbortSignal): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await write();
      } catch (error) {
        if (error instanceof MediaError || signal?.aborted || attempt >= WRITE_ATTEMPTS)
          throw error;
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
      await this.persist(write, signal);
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
      }
    }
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
     * Records a slow step before starting it: a few fenced writes per job, never per chunk. The
     * stage is progress information, so only a lost lease stops the attempt.
     */
    const enter = async (stage: RunningStage) => {
      progress.stage = stage;
      this.emitEvent({ type: 'stage', jobId: job.id, attempt: job.attempt, stage });
      try {
        await this.repository.saveStage?.(job.id, token, stage, this.now());
      } catch (error) {
        if (error instanceof LeaseLostError) throw error;
      }
    };
    if (
      job.request.kind !== 'article' &&
      job.plannedMedia &&
      job.plan?.length &&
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
    const source = await this.retrying(
      () => this.options.sources.resolve(job.request.source, context),
      abort.signal,
    );
    abort.signal.throwIfAborted();
    // A stable site ID lets a retained result skip the download entirely.
    const mediaId = source.metadata.mediaId;
    if (
      typeof mediaId === 'string' &&
      mediaId.length &&
      (await this.reuse(lease, { mediaId }, abort.signal, progress, claimedAt, source))
    )
      return;
    if (job.request.kind === 'article')
      return this.article(lease, job.request, source, context, abort, enter, progress, claimedAt);
    const request = job.request;
    const prepared =
      this.remote(lease, request, source, context) ??
      (await this.local(lease, request, source, context, abort, enter, progress, claimedAt));
    if (!prepared) return;
    abort.signal.throwIfAborted();
    const { inspection } = prepared;
    const plan =
      job.plan ??
      planChunks(
        inspection.durationMs,
        this.options.provider.chunkDurationMs(request),
        this.options.maxChunks,
        prepared.loudness,
      );
    if (job.plan && job.plan.at(-1)?.endMs !== inspection.durationMs)
      throw new MediaError('source_changed', 'Source duration changed since the saved plan');
    progress.stage = 'processing';
    const media = {
      source,
      inspection,
      ...(prepared.sizeBytes === undefined ? {} : { sizeBytes: prepared.sizeBytes }),
    };
    await this.persist(
      () => this.repository.savePlan(job.id, token, plan, prepared.fingerprint, this.now(), media),
      abort.signal,
    );
    let cursor = 0;
    let failure = undefined as { error: unknown } | undefined;
    const pending = plan.filter((chunk) => !job.chunks[String(chunk.index)]);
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
          () => this.repository.saveChunk(job.id, token, chunk.index, validated, this.now()),
          abort.signal,
        );
        job.chunks[String(chunk.index)] = validated;
      }
    });
    // A failed checkpoint (lost lease, database error) cancels the siblings like an abort.
    // AbortController keeps the first cause; drain every runner before recording it.
    await Promise.all(runners.map((runner) => runner.catch((error) => abort.abort(error))));
    abort.signal.throwIfAborted();
    if (failure) throw failure.error;
    return this.finishChunks(
      lease,
      request,
      plan,
      media,
      context,
      abort,
      enter,
      progress,
      claimedAt,
    );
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
    const result = aggregate(plan, job.chunks, request);
    const finalization: Finalization = { ...job.finalization };
    const checkpoint = async () => {
      await this.persist(
        async () => this.repository.saveFinalization?.(job.id, token, finalization, this.now()),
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
              this.retrying(
                () => provider.synthesize!(input, request, adapterContext),
                abort.signal,
              ),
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
      const piece = await this.retrying(
        () => provider.translate!(pieces[index]!.text, request, context),
        signal,
      );
      if (!piece.trim())
        throw new MediaError(
          'invalid_provider_output',
          'Translation of non-empty text came back empty',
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
          () => provider.processRemote!(remote, chunk, request, context),
          context.signal,
          stop,
        ),
    };
  }

  /** Downloads and inspects the source; returns undefined when a retained result completed the job. */
  private async local(
    lease: Lease,
    request: ChunkedRequest,
    source: ResolvedSource,
    context: AdapterContext,
    abort: AbortController,
    enter: (stage: RunningStage) => Promise<void>,
    progress: Progress,
    claimedAt: number,
  ): Promise<Prepared | undefined> {
    const { job } = lease;
    await enter('downloading');
    const audioOnly = this.options.provider.sourceMedia?.(request) === 'audio';
    // Each call writes a fresh copy, so a dropped transfer can simply be fetched again.
    const artifact = await this.retrying(
      () =>
        this.options.sources.materialize(source, context, audioOnly ? { audioOnly } : undefined),
      abort.signal,
    );
    abort.signal.throwIfAborted();
    assertSameSource(job.sourceFingerprint, artifact);
    if (
      await this.reuse(
        lease,
        { fingerprint: artifact.fingerprint },
        abort.signal,
        progress,
        claimedAt,
      )
    )
      return undefined;
    await enter('inspecting');
    const inspection = await this.options.media.inspect(artifact, context);
    if (request.kind === 'transcription' && !inspection.hasAudio)
      throw new MediaError('invalid_media', 'Source has no audio');
    const inputFormat = this.options.provider.inputFormat?.(request, inspection) ?? request.kind;
    // A saved plan is authoritative; analysis only shapes the first attempt's boundaries.
    let loudness: LoudnessProfile | undefined;
    if (
      !job.plan &&
      inspection.hasAudio &&
      inspection.durationMs > this.options.provider.chunkDurationMs(request) &&
      this.options.media.loudness
    ) {
      await enter('planning');
      loudness = await this.options.media.loudness(artifact, context);
    }
    return {
      fingerprint: artifact.fingerprint,
      inspection,
      ...(loudness ? { loudness } : {}),
      ...(artifact.sizeBytes === undefined ? {} : { sizeBytes: artifact.sizeBytes }),
      run: async (chunk, stop) => {
        let media: Artifact | undefined;
        try {
          return await this.retrying(
            async () => {
              media ??= await this.options.media.chunk(artifact, chunk, inputFormat, context);
              abort.signal.throwIfAborted();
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

  /**
   * Writes an article: download, local transcript, candidate frames, one writer call, rendered
   * frames. The transcript is checkpointed as the single chunk of a one-chunk plan and the
   * validated draft in `finalization`, so a retry repeats neither while the source is unchanged.
   */
  private async article(
    lease: Lease,
    request: ArticleRequest,
    source: ResolvedSource,
    context: AdapterContext,
    abort: AbortController,
    enter: (stage: RunningStage) => Promise<void>,
    progress: Progress,
    claimedAt: number,
  ): Promise<void> {
    const { job, token } = lease;
    const adapter = this.options.article;
    if (!adapter)
      throw new MediaError('unsupported_request', 'This service is not set up to write articles');
    await enter('downloading');
    const artifact = await this.retrying(
      () =>
        this.options.sources.materialize(source, context, {
          maxVideoHeight: ARTICLE_MAX_VIDEO_HEIGHT,
        }),
      abort.signal,
    );
    abort.signal.throwIfAborted();
    assertSameSource(job.sourceFingerprint, artifact);
    if (
      await this.reuse(
        lease,
        { fingerprint: artifact.fingerprint },
        abort.signal,
        progress,
        claimedAt,
      )
    )
      return;
    await enter('inspecting');
    const inspection = await this.options.media.inspect(artifact, context);
    const whole: Chunk = { index: 0, startMs: 0, endMs: inspection.durationMs };
    if (job.plan && job.plan.at(-1)?.endMs !== inspection.durationMs)
      throw new MediaError('source_changed', 'Source duration changed since the saved plan');
    await this.persist(
      () =>
        this.repository.savePlan(
          job.id,
          token,
          job.plan ?? [whole],
          artifact.fingerprint,
          this.now(),
        ),
      abort.signal,
    );
    const input = { artifact, inspection, request };
    let transcript = job.chunks['0'];
    if (!transcript) {
      await enter('transcribing');
      transcript = validateChunk(
        await this.retrying(() => adapter.transcribe(input, context), abort.signal),
        request,
        whole,
      );
      const saved = transcript;
      await this.persist(
        () => this.repository.saveChunk(job.id, token, 0, saved, this.now()),
        abort.signal,
      );
      job.chunks['0'] = transcript;
    }
    const finalization: Finalization = { ...job.finalization };
    if (!finalization.article) {
      finalization.article = await adapter.write({ ...input, transcript }, context, enter);
      abort.signal.throwIfAborted();
      await this.persist(
        async () => this.repository.saveFinalization?.(job.id, token, finalization, this.now()),
        abort.signal,
      );
    }
    const draft = finalization.article;
    await enter('rendering');
    const rendered = await adapter.render({ ...input, draft }, context);
    abort.signal.throwIfAborted();
    const result = articleResultSchema.parse({
      kind: 'article',
      article: rendered.article,
      frames: rendered.frames,
      text: articleText(rendered.article),
      segments: transcript.segments,
      detectedLanguage: transcript.detectedLanguage ?? draft.sourceLanguage,
      provider: request.provider,
      model: request.model,
      ...(transcript.provenance ? { provenance: transcript.provenance } : {}),
    });
    await this.terminal(
      () =>
        this.repository.complete(job.id, token, result, this.now(), {
          source,
          inspection,
          ...(artifact.sizeBytes === undefined ? {} : { sizeBytes: artifact.sizeBytes }),
        }),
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

  /** Completes the job with an equivalent retained result unless the request forces a fresh run. */
  private async reuse(
    { job, token }: Lease,
    lookup: ResultLookup,
    signal: AbortSignal,
    progress: Progress,
    claimedAt: number,
    site?: ResolvedSource,
  ): Promise<boolean> {
    if (job.request.force || !this.repository.findResults || !this.repository.completeFromCache)
      return false;
    const candidates = await this.repository.findResults(
      job.ownerId,
      lookup,
      RESULT_CACHE_CANDIDATES,
    );
    signal.throwIfAborted();
    const cached = findReusableResult(job.request, candidates, site);
    if (!cached) return false;
    const reused = { ...cached, result: jobResultSchema.parse(cached.result) };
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
    return true;
  }
}
