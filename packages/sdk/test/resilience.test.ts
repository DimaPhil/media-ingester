import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaRequest } from '@media-ingest/contracts';
import {
  joinTranslation,
  LeaseLostError,
  MediaError,
  MediaSdk,
  MemoryJobRepository,
  TRANSLATION_PIECE_CHARS,
  translationPieces,
  translationSourceHash,
} from '../src/index.js';
import type { AdapterContext, ChunkOutput, SdkOptions } from '../src/index.js';

const request: MediaRequest = {
  kind: 'transcription',
  source: { kind: 'http', uri: 'https://example.test/media' },
  provider: 'openai',
};
const output: ChunkOutput = {
  text: 'hello',
  segments: [{ startMs: 0, endMs: 500, text: 'hello' }],
  timeRanges: [],
  detectedLanguage: 'en',
};
const unavailable = () =>
  new MediaError('provider_http_error', 'openai returned HTTP 503', true, {
    provider: 'openai',
    httpStatus: 503,
  });

function fixture(overrides: Partial<SdkOptions> = {}, repository = new MemoryJobRepository()) {
  const sources = {
    resolve: vi.fn(async (source: MediaRequest['source']) => ({
      source,
      fileName: 'input',
      metadata: {},
    })),
    materialize: vi.fn(async () => ({ uri: 'input', fileName: 'input', fingerprint: 'v1' })),
  };
  const media = {
    inspect: vi.fn(async () => ({ durationMs: 2000, hasAudio: true, hasVideo: true })),
    chunk: vi.fn(async () => ({ uri: 'chunk', fileName: 'chunk', fingerprint: 'c1' })),
    release: vi.fn(async () => {}),
    cleanup: vi.fn(async () => {}),
  };
  const provider = {
    resolveModel: vi.fn(() => 'test-model'),
    chunkDurationMs: vi.fn(() => 1000),
    process: vi.fn(async (): Promise<ChunkOutput> => structuredClone(output)),
    synthesize: vi.fn(async () => ({ text: 'whole answer', timeRanges: [] })),
    translate: vi.fn(async (text: string) => `fr:${text}`),
  };
  const sdk = new MediaSdk({
    repository,
    sources,
    media,
    provider,
    chunkConcurrency: 1,
    retryDelayMs: 0,
    ...overrides,
  });
  return { sdk, repository, sources, media, provider };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('in-worker retries of transient failures', () => {
  it('retries a transient chunk failure in place and completes', async () => {
    const { sdk, provider, media } = fixture();
    provider.process.mockRejectedValueOnce(unavailable());
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
    expect(provider.process).toHaveBeenCalledTimes(3);
    expect(media.chunk).toHaveBeenCalledTimes(2);
    expect(media.release).toHaveBeenCalledTimes(2);
  });

  it('fails retryable with the transient cause once the call budget is spent', async () => {
    const { sdk, provider } = fixture({ providerAttempts: 2 });
    provider.process.mockRejectedValue(unavailable());
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    const failed = await sdk.get('alice', job.id);
    expect(failed.error).toMatchObject({ code: 'provider_http_error', retryable: true });
    expect(failed.error?.nextSteps?.[0]?.operation).toBe('retry');
    expect(provider.process).toHaveBeenCalledTimes(2);
  });

  it('does not repeat output failures that providers already re-request', async () => {
    const { sdk, provider } = fixture();
    provider.process.mockRejectedValue(
      new MediaError('provider_output_truncated', 'Output token limit reached', true),
    );
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).error?.code).toBe('provider_output_truncated');
    expect(provider.process).toHaveBeenCalledOnce();
  });

  it('backs off exponentially and honours a longer Retry-After hint', async () => {
    vi.useFakeTimers();
    const { sdk, provider } = fixture({ retryDelayMs: 1000 });
    provider.process.mockRejectedValueOnce(unavailable()).mockRejectedValueOnce(
      new MediaError('provider_http_error', 'openai returned HTTP 429', true, {
        httpStatus: 429,
        retryAfterMs: 5000,
      }),
    );
    const job = await sdk.submit('alice', request);
    const running = sdk.runNext();
    await vi.advanceTimersByTimeAsync(999);
    expect(provider.process).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.process).toHaveBeenCalledTimes(2);
    // The second backoff would be 2 s; the hint asks for 5 s.
    await vi.advanceTimersByTimeAsync(4999);
    expect(provider.process).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
  });

  it('rejects invalid retry options', () => {
    expect(() => fixture({ providerAttempts: 0 })).toThrow(MediaError);
    expect(() => fixture({ retryDelayMs: -1 })).toThrow(MediaError);
  });
});

describe('heartbeat and terminal write failures', () => {
  function hanging(until: number) {
    return async (_artifact: unknown, _request: unknown, context: AdapterContext) => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, until);
        context.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      context.signal.throwIfAborted();
      return structuredClone(output);
    };
  }

  it('keeps working through failed renewals while the lease still holds', async () => {
    vi.useFakeTimers();
    const { sdk, repository, provider } = fixture({ leaseMs: 300, heartbeatMs: 100 });
    provider.process.mockImplementationOnce(hanging(350));
    const renew = repository.heartbeat.bind(repository);
    const heartbeat = vi
      .spyOn(repository, 'heartbeat')
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockImplementation(renew);
    const job = await sdk.submit('alice', request);
    const running = sdk.runNext();
    await vi.advanceTimersByTimeAsync(400);
    await running;
    expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
  });

  it('aborts once failed renewals outlast the lease, and on a fenced rejection at once', async () => {
    vi.useFakeTimers();
    const first = fixture({ leaseMs: 300, heartbeatMs: 100 });
    first.provider.process.mockImplementation(hanging(10_000));
    vi.spyOn(first.repository, 'heartbeat').mockRejectedValue(new Error('connection reset'));
    const job = await first.sdk.submit('alice', request);
    let settled = false;
    const running = first.sdk.runNext().finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await running;
    expect((await first.sdk.get('alice', job.id)).status).toBe('running');

    const second = fixture({ leaseMs: 300, heartbeatMs: 100 });
    second.provider.process.mockImplementation(hanging(10_000));
    vi.spyOn(second.repository, 'heartbeat').mockRejectedValue(new LeaseLostError());
    await second.sdk.submit('alice', request);
    settled = false;
    const lost = second.sdk.runNext().finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(true);
    await lost;
  });

  it('stops work at lease expiry while a renewal never settles, without waiting for it', async () => {
    vi.useFakeTimers();
    const { sdk, repository, provider, media } = fixture({ leaseMs: 300, heartbeatMs: 100 });
    provider.process.mockImplementation(hanging(10_000));
    vi.spyOn(repository, 'heartbeat').mockReturnValue(new Promise<void>(() => {}));
    const job = await sdk.submit('alice', request);
    let settled = false;
    const running = sdk.runNext().finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toBe(false);
    // Expiry at 300 ms aborts the call; cleanup waits at most one heartbeat for the renewal.
    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toBe(true);
    await running;
    expect(media.cleanup).toHaveBeenCalledOnce();
    expect((await sdk.get('alice', job.id)).status).toBe('running');
  });

  it('starts no new call after a sibling chunk failed the job during a backoff', async () => {
    vi.useFakeTimers();
    const { sdk, provider } = fixture({ chunkConcurrency: 2 });
    provider.process
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new MediaError('provider_blocked', 'Blocked', false);
      })
      .mockImplementationOnce(async () => {
        throw new MediaError('provider_http_error', 'HTTP 429', true, { retryAfterMs: 30_000 });
      });
    const job = await sdk.submit('alice', request);
    const running = sdk.runNext();
    await vi.advanceTimersByTimeAsync(31_000);
    await running;
    expect(provider.process).toHaveBeenCalledTimes(2);
    expect((await sdk.get('alice', job.id)).error).toMatchObject({ code: 'provider_blocked' });
  });

  it('treats a failed stage write as progress information unless the lease is lost', async () => {
    const ok = fixture();
    vi.spyOn(ok.repository, 'saveStage').mockRejectedValue(new Error('pool timeout'));
    const job = await ok.sdk.submit('alice', request);
    await ok.sdk.runNext();
    expect((await ok.sdk.get('alice', job.id)).status).toBe('completed');

    const lost = fixture();
    vi.spyOn(lost.repository, 'saveStage').mockRejectedValue(new LeaseLostError());
    const stopped = await lost.sdk.submit('alice', request);
    await lost.sdk.runNext();
    expect((await lost.sdk.get('alice', stopped.id)).status).toBe('running');
    expect(lost.provider.process).not.toHaveBeenCalled();
  });

  it('starts a step without waiting for its stage write and keeps the order of writes', async () => {
    const { sdk, repository, sources } = fixture();
    const saveStage = repository.saveStage.bind(repository);
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(repository, 'saveStage').mockImplementation(async (id, token, stage, now) => {
      if (stage === 'downloading') await held;
      await saveStage(id, token, stage, now);
      order.push(stage);
    });
    const savePreparation = repository.savePreparation.bind(repository);
    vi.spyOn(repository, 'savePreparation').mockImplementation(async (...args) => {
      order.push('preparation');
      return savePreparation(...args);
    });
    const job = await sdk.submit('alice', request);
    const running = sdk.runNext();
    // The download starts while its stage write is still on the way to the database.
    await vi.waitFor(() => expect(sources.materialize).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);
    release();
    await running;
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
    // Later writes wait for the stage writes before them.
    expect(order.slice(0, 3)).toEqual(['downloading', 'inspecting', 'preparation']);
  });

  it('repeats a completion write that failed without a lease loss', async () => {
    const { sdk, repository } = fixture();
    const complete = repository.complete.bind(repository);
    const write = vi
      .spyOn(repository, 'complete')
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockImplementation(complete);
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('repeats a plan, chunk or finalization checkpoint that failed without a lease loss', async () => {
    const { sdk, repository, provider } = fixture();
    const reset = () => new Error('connection reset');
    const plan = vi.spyOn(repository, 'savePlan').mockRejectedValueOnce(reset());
    const chunk = vi.spyOn(repository, 'saveChunk').mockRejectedValueOnce(reset());
    const final = vi.spyOn(repository, 'saveFinalization').mockRejectedValueOnce(reset());
    const job = await sdk.submit('alice', { ...request, targetLanguage: 'fr' });
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
    expect(plan).toHaveBeenCalledTimes(2);
    expect(chunk).toHaveBeenCalledTimes(3);
    expect(final.mock.calls.length).toBeGreaterThanOrEqual(2);
    // Each chunk was processed once: the checkpoint retry does not repeat provider calls.
    expect(provider.process).toHaveBeenCalledTimes(2);
  });

  it('frees earlier attempt workspaces when a reclaimed attempt starts', async () => {
    vi.useFakeTimers();
    const { sdk, repository, media, provider } = fixture({ leaseMs: 300, heartbeatMs: 100 });
    const heartbeat = vi
      .spyOn(repository, 'heartbeat')
      .mockRejectedValue(new Error('connection reset'));
    provider.process.mockImplementationOnce(hanging(10_000));
    await sdk.submit('alice', request);
    const first = sdk.runNext();
    await vi.advanceTimersByTimeAsync(400);
    await first;
    expect(media.cleanup).toHaveBeenCalledTimes(1);
    heartbeat.mockRestore();
    const second = sdk.runNext();
    await vi.advanceTimersByTimeAsync(10);
    await second;
    // Once at the start of attempt 2, once at its end.
    expect(media.cleanup).toHaveBeenCalledTimes(3);
    expect(media.cleanup.mock.calls[1]![0]).toMatchObject({ attempt: 2 });
  });

  it('looks for the job again after its lease expires when no terminal write succeeded', async () => {
    vi.useFakeTimers();
    const { sdk, repository } = fixture({ leaseMs: 60_000 });
    const complete = vi
      .spyOn(repository, 'complete')
      .mockRejectedValue(new Error('database unavailable'));
    const fail = vi.spyOn(repository, 'fail').mockRejectedValue(new Error('database unavailable'));
    const onError = vi.fn();
    const abort = new AbortController();
    const loops = sdk.runWorkers({
      workers: 1,
      idlePollMs: 30 * 60_000,
      signal: abort.signal,
      onError,
    });
    const job = await sdk.submit('alice', request);
    await vi.advanceTimersByTimeAsync(10);
    expect(complete).toHaveBeenCalledTimes(3);
    // A finished job whose completion was not stored is not recorded as failed.
    expect(fail).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect((await sdk.get('alice', job.id)).status).toBe('running');
    complete.mockRestore();
    fail.mockRestore();
    await vi.advanceTimersByTimeAsync(61_000);
    const recovered = await sdk.get('alice', job.id);
    expect(recovered).toMatchObject({ status: 'completed', attempt: 2 });
    abort.abort();
    await loops;
  });
});

describe('interrupted attempts', () => {
  it('retries a dropped source resolve or download in place, but not a source deadline', async () => {
    const { sdk, sources } = fixture();
    const dropped = () => new MediaError('source_unavailable', 'Source connection failed', true);
    sources.resolve.mockRejectedValueOnce(dropped());
    sources.materialize.mockRejectedValueOnce(dropped());
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
    expect(sources.resolve).toHaveBeenCalledTimes(2);
    expect(sources.materialize).toHaveBeenCalledTimes(2);

    sources.materialize.mockRejectedValueOnce(
      new MediaError('source_timeout', 'Source download timed out', true),
    );
    const slow = await sdk.submit('alice', { ...request, force: true });
    await sdk.runNext();
    expect((await sdk.get('alice', slow.id)).error).toMatchObject({
      code: 'source_timeout',
      retryable: true,
    });
    expect(sources.materialize).toHaveBeenCalledTimes(3);
  });

  it('fails a job interrupted repeatedly without progress, and a retry starts the count again', async () => {
    const repository = new MemoryJobRepository();
    const { sdk } = fixture({}, repository);
    const job = await sdk.submit('alice', request);
    // Three earlier attempts claimed the job and vanished before saving anything.
    const past = Date.now() - 10_000;
    for (let attempt = 0; attempt < 3; attempt++) await repository.claim(past + attempt * 10, 1);
    await sdk.runNext();
    const failed = await sdk.get('alice', job.id);
    expect(failed.error).toMatchObject({
      code: 'attempts_exhausted',
      retryable: false,
      details: { interruptedAttempts: 3, attempt: 4, stage: 'resolving' },
    });
    expect(failed.error?.nextSteps).toEqual([
      expect.objectContaining({ operation: 'retry', input: { id: job.id } }),
    ]);
    await sdk.retry('alice', job.id);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
  });

  it('counts only reclaimed attempts and resets the count when progress is saved', async () => {
    const repository = new MemoryJobRepository();
    const { sdk } = fixture({}, repository);
    await sdk.submit('alice', request);
    const first = (await repository.claim(0, 1))!;
    expect(first.job.interruptedAttempts).toBeUndefined();
    const second = (await repository.claim(10, 100))!;
    expect(second.job.interruptedAttempts).toBe(1);
    await repository.savePlan(
      second.job.id,
      second.token,
      [{ index: 0, startMs: 0, endMs: 1 }],
      'f',
      11,
    );
    const third = (await repository.claim(200, 100))!;
    expect(third.job.interruptedAttempts).toBe(1);
    await repository.saveChunk(third.job.id, third.token, 0, output, 201);
    const fourth = (await repository.claim(400, 100))!;
    expect(fourth.job.interruptedAttempts).toBe(1);
    await repository.saveFinalization(fourth.job.id, fourth.token, {}, 401);
    expect((await repository.claim(600, 100))!.job.interruptedAttempts).toBe(1);
  });
});

describe('bounded, checkpointed translation', () => {
  const long = Array.from(
    { length: Math.ceil(TRANSLATION_PIECE_CHARS / 12) },
    (_, index) => `Предложение ${index}.`,
  ).join(' ');

  it('translates long text piece by piece and resumes from saved pieces on retry', async () => {
    const { sdk, provider, repository, sources: inputs } = fixture();
    provider.process.mockResolvedValue({ ...output, text: long, segments: [] });
    provider.translate
      .mockImplementationOnce(async (text: string) => `en(${text.length})`)
      .mockRejectedValueOnce(new MediaError('provider_invalid_output', 'unusable', true));
    const saveFinalization = vi.spyOn(repository, 'saveFinalization');
    const job = await sdk.submit('alice', { ...request, targetLanguage: 'en' });
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).error).toMatchObject({
      code: 'provider_invalid_output',
      details: { stage: 'translating' },
    });
    expect(saveFinalization).toHaveBeenCalledOnce();
    await sdk.retry('alice', job.id);
    await sdk.runNext();
    const done = await sdk.get('alice', job.id);
    expect(done.status).toBe('completed');
    const sources = provider.translate.mock.calls.map((call) => call[0]);
    expect(inputs.resolve).toHaveBeenCalledOnce();
    expect(inputs.materialize).toHaveBeenCalledOnce();
    expect(sources.length).toBeGreaterThanOrEqual(4);
    for (const text of sources) expect(text.length).toBeLessThanOrEqual(TRANSLATION_PIECE_CHARS);
    // The first piece was not translated again; the retry started at the failed piece.
    expect(sources.filter((text) => text === sources[0])).toHaveLength(1);
    expect(sources[1]).toBe(sources[2]);
    expect(done.result?.translatedText?.startsWith(`en(${sources[0]!.length})`)).toBe(true);
  });

  it('checkpoints synthesis so a translation failure does not repeat it', async () => {
    const { sdk, provider } = fixture();
    provider.translate.mockRejectedValueOnce(
      new MediaError('provider_invalid_output', 'unusable', true),
    );
    const job = await sdk.submit('alice', {
      ...request,
      kind: 'understanding',
      provider: 'google-gemini',
      prompt: 'Summarize',
      targetLanguage: 'fr',
    });
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('failed');
    await sdk.retry('alice', job.id);
    await sdk.runNext();
    const done = await sdk.get('alice', job.id);
    expect(done.result).toMatchObject({ text: 'whole answer', translatedText: 'fr:whole answer' });
    expect(provider.synthesize).toHaveBeenCalledOnce();
  });

  it('rejects empty speech before translation and blank translations of real text', async () => {
    const silent = fixture();
    silent.provider.process.mockResolvedValue({ ...output, text: '', segments: [] });
    const quiet = await silent.sdk.submit('alice', { ...request, targetLanguage: 'fr' });
    await silent.sdk.runNext();
    expect((await silent.sdk.get('alice', quiet.id)).error).toMatchObject({
      code: 'invalid_media',
    });
    expect(silent.provider.translate).not.toHaveBeenCalled();

    const blank = fixture();
    blank.provider.translate.mockResolvedValue('  ');
    const job = await blank.sdk.submit('alice', { ...request, targetLanguage: 'fr' });
    await blank.sdk.runNext();
    expect((await blank.sdk.get('alice', job.id)).error).toMatchObject({
      code: 'invalid_provider_output',
      retryable: true,
      details: { stage: 'translating', pieceIndex: 0 },
    });
  });

  it('keys translation checkpoints by the pieces, not only the text', () => {
    const text = 'One two. Three four five six';
    const same = translationSourceHash(translationPieces(text, 16));
    expect(translationSourceHash(translationPieces(text, 16))).toBe(same);
    // The same text cut at different boundaries must not reuse saved pieces.
    expect(translationSourceHash(translationPieces(text, 12))).not.toBe(same);
    expect(translationSourceHash(translationPieces(`${text}!`, 16))).not.toBe(same);
  });

  it('splits at paragraphs, then sentences, then spaces, and rejoins with the original breaks', () => {
    expect(translationPieces('  ')).toEqual([]);
    expect(translationPieces('short text')).toEqual([{ text: 'short text', separator: '' }]);
    const paragraphs = translationPieces('first paragraph\n\nsecond paragraph', 20);
    expect(paragraphs).toEqual([
      { text: 'first paragraph', separator: '\n\n' },
      { text: 'second paragraph', separator: '' },
    ]);
    expect(
      joinTranslation(
        paragraphs,
        paragraphs.map((piece) => piece.text.toUpperCase()),
      ),
    ).toBe('FIRST PARAGRAPH\n\nSECOND PARAGRAPH');
    expect(translationPieces('One two. Three four five six', 16).map((p) => p.text)).toEqual([
      'One two.',
      'Three four five',
      'six',
    ]);
    const unbroken = translationPieces('x'.repeat(25), 10);
    expect(unbroken.map((piece) => [piece.text.length, piece.separator])).toEqual([
      [10, ''],
      [10, ''],
      [5, ''],
    ]);
    // A hard cut never splits a surrogate pair; the pieces rejoin to the exact input.
    const emoji = `${'漢'.repeat(9)}😀${'漢'.repeat(3)}`;
    const wide = translationPieces(emoji, 10);
    expect(wide.map((piece) => piece.text)).toEqual(['漢'.repeat(9), `😀${'漢'.repeat(3)}`]);
    expect(wide.every((piece) => piece.text.isWellFormed())).toBe(true);
    expect(wide.map((piece) => piece.text).join('')).toBe(emoji);
    // CJK sentence ends have no following space; they are still preferred over a hard cut, and
    // the translations are rejoined with a space.
    const cjk = translationPieces('第一句话很长。第二句话也很长。第三句。', 10);
    expect(cjk).toEqual([
      { text: '第一句话很长。', separator: ' ' },
      { text: '第二句话也很长。', separator: ' ' },
      { text: '第三句。', separator: '' },
    ]);
    expect(joinTranslation(cjk, ['One.', 'Two.', 'Three.'])).toBe('One. Two. Three.');
    expect(translationPieces('line one\nline two', 12)).toEqual([
      { text: 'line one', separator: '\n' },
      { text: 'line two', separator: '' },
    ]);
  });
});

describe('submission and reads', () => {
  it('checks provider configuration before accepting a job', async () => {
    const assertConfigured = vi.fn((input: MediaRequest) => {
      if (input.targetLanguage)
        throw new MediaError('provider_not_configured', 'Translation is not configured', false, {
          setting: 'OPENAI_API_KEY',
        });
    });
    const base = fixture();
    const sdk = new MediaSdk({
      repository: base.repository,
      sources: base.sources,
      media: base.media,
      provider: { ...base.provider, assertConfigured },
    });
    await expect(sdk.submit('alice', { ...request, targetLanguage: 'fr' })).rejects.toMatchObject({
      code: 'provider_not_configured',
    });
    expect(await sdk.list('alice')).toEqual([]);
    await sdk.submit('alice', request);
    expect(assertConfigured).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'test-model' }),
    );
  });

  it('reads jobs without chunk outputs, plan or finalization, and renews leases without touching them', async () => {
    const { sdk, repository } = fixture();
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    const [listed] = await repository.list('alice', { limit: 10 });
    const single = await repository.get('alice', job.id);
    for (const read of [listed, single]) {
      expect(read).not.toHaveProperty('chunks');
      expect(read).not.toHaveProperty('plan');
      expect(read).not.toHaveProperty('finalization');
      expect(read).not.toHaveProperty('speechChunks');
      expect(read).not.toHaveProperty('preparation');
      expect(read).not.toHaveProperty('pins');
      expect(read).toMatchObject({ completedChunks: 2, totalChunks: 2 });
    }
    const queued = await sdk.submit('alice', { ...request, force: true });
    const lease = (await repository.claim(1000, 100))!;
    const before = await repository.get('alice', queued.id);
    await repository.heartbeat(queued.id, lease.token, 1050, 100);
    const after = await repository.get('alice', queued.id);
    expect(after?.updatedAt).toBe(before?.updatedAt);
    expect(after?.leaseExpiresAt).toBe(1150);
  });
});
