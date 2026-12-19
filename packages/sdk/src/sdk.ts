import { randomUUID } from 'node:crypto';
import {
  requestSchema,
  historyInputSchema,
  type JobError,
  type JobEvent,
  type JobView,
  initialDefaults,
  processingDefaultsSchema,
  submissionSchema,
  type Submission,
  type ListHistory,
  type Speech,
} from '@media-ingest/contracts';
import { MediaError } from './errors.js';
import { digest } from './cache.js';
import { checkConfiguration, settingsFor } from './routing.js';
import { MemoryJobRepository } from './memory-repository.js';
import { JobWorker } from './worker.js';
import { jobView } from './job-view.js';
import { runWorkerLoops, WorkSignal, type WorkerLoopOptions } from './workers.js';
import type { JobRecord, JobRepository, JobSnapshot, ListJobs, SdkOptions } from './ports.js';

export { planChunks, aggregate, stitchOverlap, NO_PAUSES } from './chunks.js';

/** The recorded failure of a job a client canceled. */
const canceledError = {
  code: 'canceled',
  message: 'Canceled by the client',
  retryable: false,
} as const satisfies JobError;

export class MediaSdk {
  readonly repository: JobRepository;
  private readonly now: () => number;
  private readonly worker: JobWorker;
  private readonly work = new WorkSignal();
  constructor(private readonly options: SdkOptions) {
    this.repository = options.repository ?? new MemoryJobRepository();
    this.now = options.clock ?? Date.now;
    this.worker = new JobWorker(options, this.repository, this.now, (leaseMs) => {
      // The abandoned job becomes claimable once its lease expires; look again then.
      setTimeout(() => this.wake(), leaseMs + 1000).unref?.();
    });
  }

  private defaults = initialDefaults;

  private async readDefaults() {
    return this.options.defaults?.read() ?? this.defaults;
  }

  async methods() {
    const defaults = await this.readDefaults();
    let codexSpeech = true;
    try {
      checkConfiguration(this.options, { kind: 'transcription', provider: 'codex' });
    } catch (error) {
      if (!(error instanceof MediaError) || error.code !== 'provider_not_configured') throw error;
      codexSpeech = false;
    }
    const methods = processingDefaultsSchema.keyof().options.flatMap((kind) =>
      processingDefaultsSchema.shape[kind].options.map((provider) => {
        let configured = kind !== 'article' || !!this.options.article;
        try {
          if (configured) checkConfiguration(this.options, { kind, provider });
        } catch (error) {
          if (!(error instanceof MediaError) || error.code !== 'provider_not_configured')
            throw error;
          configured = false;
        }
        const billing =
          provider === 'local' || provider === 'auto'
            ? 'local'
            : provider === 'codex' || provider === 'claude-code'
              ? 'subscription'
              : 'metered';
        const subscription = kind !== 'transcription' && billing === 'subscription';
        const modes: ('overview' | 'detailed')[] =
          subscription && kind === 'understanding' ? ['overview', 'detailed'] : [];
        const speech: Speech[] = !subscription
          ? []
          : codexSpeech
            ? ['auto', 'local', 'codex']
            : ['auto', 'local'];
        return { kind, provider, billing, configured, modes, speech } as const;
      }),
    );
    return { defaults: { ...defaults }, methods };
  }

  async updateDefaults(input: unknown) {
    const defaults = processingDefaultsSchema.parse(input);
    const current = await this.methods();
    for (const { kind, provider, configured } of current.methods) {
      if (!configured && defaults[kind] === provider && current.defaults[kind] !== provider)
        throw new MediaError(
          'provider_not_configured',
          `${provider} is not configured for ${kind}`,
        );
    }
    if (this.options.defaults) await this.options.defaults.save(defaults);
    else this.defaults = { ...defaults };
    return { ...current, defaults };
  }

  async submit(ownerId: string, input: Submission, idempotencyKey?: string): Promise<JobView> {
    if (
      !ownerId ||
      (idempotencyKey !== undefined && (!idempotencyKey.length || idempotencyKey.length > 200))
    )
      throw new MediaError('invalid_request', 'Owner and idempotency key must be valid');
    const submitted = submissionSchema.safeParse(input);
    if (!submitted.success) throw new MediaError('invalid_request', 'Invalid job submission');
    const submission = submitted.data;
    const submittedHash = digest(submission);
    if (idempotencyKey) {
      const prior = await this.repository.findSubmission(ownerId, idempotencyKey, submittedHash);
      if (prior) {
        if (prior.submittedHash !== submittedHash)
          throw new MediaError(
            'idempotency_conflict',
            'Idempotency key was already used for a different request',
          );
        this.wake();
        return this.view(prior);
      }
    }
    const validated = requestSchema.safeParse({
      ...submission,
      provider: submission.provider ?? (await this.readDefaults())[submission.kind],
    });
    if (!validated.success)
      throw new MediaError('invalid_request', 'Request is incompatible with the selected provider');
    const parsed = validated.data;
    const request =
      parsed.provider === 'auto'
        ? parsed
        : requestSchema.parse({
            ...parsed,
            ...(parsed.kind !== 'transcription' && parsed.provider !== 'google-gemini'
              ? { speech: parsed.speech ?? 'auto' }
              : {}),
            ...(parsed.kind === 'understanding' && parsed.provider !== 'google-gemini'
              ? { mode: parsed.mode ?? 'overview' }
              : {}),
            model: this.options.provider.resolveModel(parsed),
          });
    // Fail before accepting work that would download the source and then fail on configuration.
    checkConfiguration(this.options, request);
    const timestamp = new Date(this.now()).toISOString();
    const job: JobRecord = {
      id: randomUUID(),
      ownerId,
      submittedHash,
      settings: settingsFor(this.options, request),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      request,
      status: 'queued',
      stage: 'queued',
      createdAt: timestamp,
      updatedAt: timestamp,
      attempt: 0,
      completedChunks: 0,
      totalChunks: 0,
      result: null,
      error: null,
      plan: null,
      sourceFingerprint: null,
      chunks: {},
      leaseToken: null,
      leaseExpiresAt: null,
    };
    const stored = this.view(await this.repository.enqueue(job));
    // Also wakes idle hosts for replays: their idle hook can release a republished upload.
    this.wake();
    return stored;
  }

  async get(ownerId: string, id: string): Promise<JobView> {
    const job = await this.repository.get(ownerId, id);
    if (!job) throw new MediaError('not_found', 'Job not found');
    return this.view(job);
  }

  async list(ownerId: string, input: ListJobs = { limit: 20 }): Promise<JobView[]> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)
      throw new MediaError('invalid_request', 'Limit must be between 1 and 100');
    return (await this.repository.list(ownerId, input)).map((job) => this.view(job));
  }

  async retry(ownerId: string, id: string): Promise<JobView> {
    const current = await this.repository.get(ownerId, id);
    if (current?.status === 'failed') checkConfiguration(this.options, current.request);
    const job = this.view(await this.repository.retry(ownerId, id, this.now()));
    this.wake();
    return job;
  }

  /**
   * Cancels a queued or running job: it fails with code `canceled`, not retryable, and a running
   * attempt in this process stops at once; one in another process stops at its next lease renewal.
   * A completed or failed job is returned unchanged. `retry` restarts a canceled job.
   */
  async cancel(ownerId: string, id: string): Promise<JobView> {
    const { job, ended } = await this.repository.cancel(ownerId, id, canceledError, this.now());
    // Only the attempt this call ended: a retry can already run a newer one in this process.
    if (ended?.leaseToken) this.worker.cancel(ended.leaseToken);
    return this.view(job);
  }

  /**
   * The job's timeline, oldest first: creation, each attempt, stages entered, chunk progress,
   * retries and the outcome. Jobs stored before timelines existed have none.
   */
  async events(ownerId: string, id: string): Promise<JobEvent[]> {
    const events = await this.repository.events?.(ownerId, id);
    if (events) return events;
    if (events === undefined && (await this.repository.get(ownerId, id))) return [];
    throw new MediaError('not_found', 'Job not found');
  }

  /** Public view with derived stage and suggested next calls; alternatives come from the provider. */
  private view(job: JobSnapshot): JobView {
    return jobView(job, this.options.provider.alternatives?.(job.request) ?? []);
  }

  history(ownerId: string, input: ListHistory = { limit: 20 }) {
    if (!this.repository.history)
      throw new MediaError('unsupported_history', 'Repository does not support retained history');
    return this.repository.history(ownerId, historyInputSchema.parse(input));
  }

  async getResult(ownerId: string, id: string) {
    if (!this.repository.getResult)
      throw new MediaError('unsupported_history', 'Repository does not support retained history');
    const result = await this.repository.getResult(ownerId, id);
    if (!result) throw new MediaError('not_found', 'Result not found');
    return result;
  }

  /** Processes one durable job. Returns false when no job is claimable. */
  runNext(signal?: AbortSignal): Promise<boolean> {
    return this.worker.runNext(signal);
  }

  /** Wakes idle `runWorkers` loops in this process to look for claimable jobs. */
  wake(): void {
    this.work.notify();
  }

  /**
   * Runs worker loops until `options.signal` aborts. Each loop drains claimable jobs, then sleeps
   * without touching the repository until `submit`, `retry` or `wake` is called, or until the
   * shared `idlePollMs` fallback fires. Every loop looks for work at startup and again once a
   * lease held by a previous process must have expired.
   */
  runWorkers(options: WorkerLoopOptions): Promise<void> {
    return runWorkerLoops(
      (signal) => this.runNext(signal),
      this.work,
      options,
      this.options.leaseMs ?? 60000,
    );
  }
}
