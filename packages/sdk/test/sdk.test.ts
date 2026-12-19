import { describe, expect, it, vi } from 'vitest';
import type { MediaRequest } from '@media-ingest/contracts';
import {
  aggregate,
  LeaseLostError,
  MediaError,
  MediaSdk,
  MAX_JOB_EVENTS,
  MemoryJobRepository,
  planChunks,
  progressMilestone,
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
function fixture(overrides: Partial<SdkOptions> = {}) {
  const repository = new MemoryJobRepository();
  const sources = {
    resolve: vi.fn(async (source: MediaRequest['source']) => ({
      source,
      fileName: 'input',
      metadata: {},
    })),
    materialize: vi.fn(async () => ({
      uri: 'input',
      fileName: 'input',
      fingerprint: 'content-v1',
    })),
  };
  const media = {
    inspect: vi.fn(async () => ({ durationMs: 2000, hasAudio: true, hasVideo: true })),
    chunk: vi.fn(async () => ({ uri: 'chunk', fileName: 'chunk', fingerprint: 'chunk-v1' })),
    cleanup: vi.fn(async () => {}),
  };
  const provider = {
    resolveModel: vi.fn((value: MediaRequest) => value.model ?? 'test-model'),
    chunkDurationMs: vi.fn(() => 1000),
    process: vi.fn(async () => structuredClone(output)),
    reason: vi.fn(async () => structuredClone(output)),
    visuals: vi.fn(async () => [{ id: 'F1', atMs: 200, bytes: Uint8Array.of(1) }]),
    translate: vi.fn(async () => 'bonjour'),
  };
  const sdk = new MediaSdk({ repository, sources, media, provider, ...overrides });
  return { sdk, repository, sources, media, provider };
}

describe('SDK execution', () => {
  it('checks only revisions needed by queued speech work', async () => {
    const revisions = { parser: '1', renderer: '1', sampler: '1', segmenter: '1' };
    const { sdk, provider } = fixture({ revisions });
    const first = await sdk.submit('alice', request);
    Object.assign(revisions, { parser: '2', renderer: '2', sampler: '2' });
    await sdk.runNext();
    expect((await sdk.get('alice', first.id)).status).toBe('completed');
    const second = await sdk.submit('alice', { ...request, force: true });
    revisions.segmenter = '2';
    await sdk.runNext();
    expect((await sdk.get('alice', second.id)).error).toMatchObject({
      code: 'invalid_configuration',
      retryable: false,
    });
    expect(provider.process).toHaveBeenCalledTimes(2);
  });

  it('resumes translation from saved answers after preparation revisions change', async () => {
    const revisions = { sampler: '1', decoder: '1', segmenter: '1' };
    const { sdk, provider, sources } = fixture({ revisions });
    provider.translate.mockRejectedValueOnce(
      new MediaError('invalid_provider_output', 'bad', true),
    );
    const job = await sdk.submit('alice', {
      kind: 'understanding',
      source: request.source,
      provider: 'codex',
      prompt: 'Explain',
      targetLanguage: 'fr',
    });
    await sdk.runNext();
    Object.assign(revisions, { sampler: '2', decoder: '2', segmenter: '2' });
    await sdk.retry('alice', job.id);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).result?.translatedText).toBe('bonjour');
    expect(sources.resolve).toHaveBeenCalledOnce();
    expect(provider.reason).toHaveBeenCalledOnce();
  });

  it.each(['timeout', 'unavailable'] as const)(
    'keeps pinned captions retryable on %s',
    async (reason) => {
      const { repository, sources, provider, media } = fixture();
      const track = {
        trackKind: 'manual' as const,
        language: 'en',
        format: 'json3' as const,
        trackId: 'en',
        durationMs: 2000,
        bytes: Uint8Array.of(1),
        segments: output.segments,
      };
      const captions = vi
        .fn<NonNullable<SdkOptions['sources']['captions']>>()
        .mockResolvedValueOnce(track)
        .mockResolvedValueOnce({ reason })
        .mockResolvedValue(track);
      const get = vi
        .fn<NonNullable<SdkOptions['blobs']>['get']>()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValue(track.bytes);
      const sdk = new MediaSdk({
        repository,
        sources: { ...sources, captions },
        provider,
        media,
        blobs: { put: async () => 'caption', get },
        providerAttempts: 1,
      });
      const job = await sdk.submit('alice', {
        kind: 'transcription',
        provider: 'auto',
        source: { kind: 'youtube', uri: 'https://youtu.be/abcdefghijk' },
      });
      await sdk.runNext();
      await sdk.retry('alice', job.id);
      await sdk.runNext();
      expect((await sdk.get('alice', job.id)).error).toMatchObject({
        code: `source_${reason}`,
        retryable: true,
      });
      await sdk.retry('alice', job.id);
      await sdk.runNext();
      expect((await sdk.get('alice', job.id)).result?.provider).toBe('youtube');
      expect(captions).toHaveBeenCalledTimes(3);
      expect(sources.materialize).not.toHaveBeenCalled();
      expect(provider.process).not.toHaveBeenCalled();
    },
  );

  it('keeps existing repository implementations usable without history support', async () => {
    const base = fixture();
    const legacy = new Proxy(base.repository, {
      get(target, key) {
        if (key === 'history' || key === 'getResult') return undefined;
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const { sdk } = fixture({ repository: legacy });
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
    expect(() => sdk.history('alice')).toThrow('does not support retained history');
    await expect(sdk.getResult('alice', job.id)).rejects.toThrow(
      'does not support retained history',
    );
  });

  it('retains owner-scoped metadata and paginates in-memory result history', async () => {
    const { sdk } = fixture();
    const first = await sdk.submit('alice', request);
    await sdk.runNext();
    await sdk.submit('alice', { ...request, force: true });
    await sdk.runNext();
    const other = await sdk.submit('bob', request);
    await sdk.runNext();
    const page = await sdk.history('alice', { limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.nextBefore).toBeTruthy();
    expect((await sdk.history('alice', { limit: 1, before: page.nextBefore! })).items).toHaveLength(
      1,
    );
    expect((await sdk.history('alice', { limit: 20, before: other.id })).items).toEqual([]);
    expect((await sdk.history('alice', { limit: 20, mediaId: 'missing' })).items).toEqual([]);
    const result = await sdk.getResult('alice', first.id);
    expect(result.media?.source.fileName).toBe('input');
    expect(result.result.text).toBeTruthy();
    await expect(sdk.getResult('bob', first.id)).rejects.toThrow('Result not found');
  });
  it('releases each chunk artifact after its provider call, including a failed one', async () => {
    const base = fixture();
    const release = vi.fn(async () => {
      throw new Error('already gone');
    });
    const media = { ...base.media, release };
    base.provider.process
      .mockImplementationOnce(async () => structuredClone(output))
      .mockImplementationOnce(async () => {
        throw new MediaError('provider_rejected', 'Provider rejected the media');
      });
    const sdk = new MediaSdk({ ...base, media });
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('failed');
    // A failing release never masks the job outcome.
    expect(release).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledWith(
      expect.objectContaining({ uri: 'chunk' }),
      expect.objectContaining({ jobId: job.id }),
    );
  });
  it('reuses an equivalent retained result by content fingerprint until forced', async () => {
    const { sdk, provider, sources } = fixture();
    const first = await sdk.submit('alice', request);
    await sdk.runNext();
    expect(provider.process).toHaveBeenCalledTimes(2);

    const cached = await sdk.submit('alice', request);
    await sdk.runNext();
    const view = await sdk.get('alice', cached.id);
    expect(view).toMatchObject({ status: 'completed', cachedFrom: first.id, completedChunks: 0 });
    const original = (await sdk.get('alice', first.id)).result!;
    expect(view.result).toEqual({
      ...original,
      provenance: { ...original.provenance, reused: true },
    });
    expect(provider.process).toHaveBeenCalledTimes(2);
    expect(sources.materialize).toHaveBeenCalledTimes(2);
    expect((await sdk.history('alice')).items).toHaveLength(2);
    expect((await sdk.getResult('alice', cached.id)).result).toEqual(view.result);

    provider.process.mockResolvedValue({ ...output, text: 'fresh' });
    const forced = await sdk.submit('alice', { ...request, force: true });
    await sdk.runNext();
    const forcedView = await sdk.get('alice', forced.id);
    expect(forcedView.cachedFrom).toBeUndefined();
    expect(forcedView.result?.text).toBe('fresh fresh');
    expect(provider.process).toHaveBeenCalledTimes(4);

    // The newest retained output wins afterwards.
    const after = await sdk.submit('alice', request);
    await sdk.runNext();
    expect((await sdk.get('alice', after.id)).cachedFrom).toBe(forced.id);
    expect(provider.process).toHaveBeenCalledTimes(4);
  });

  it('matches understanding prompts, languages, provider, model and owner exactly', async () => {
    const { sdk, provider } = fixture();
    const understanding: MediaRequest = {
      kind: 'understanding',
      source: request.source,
      provider: 'google-gemini',
      prompt: 'Summarize',
    };
    const first = await sdk.submit('alice', understanding);
    await sdk.runNext();
    const variants: MediaRequest[] = [
      { ...understanding, prompt: 'Summarize briefly' },
      { ...understanding, provider: 'codex' },
      { ...understanding, model: 'other-model' },
      { ...understanding, targetLanguage: 'fr' },
      { ...understanding, inputLanguage: 'en' },
      { ...request },
    ];
    for (const variant of variants) {
      const job = await sdk.submit('alice', variant);
      await sdk.runNext();
      expect((await sdk.get('alice', job.id)).status).toBe('completed');
      expect((await sdk.get('alice', job.id)).cachedFrom).toBeUndefined();
    }
    const bob = await sdk.submit('bob', understanding);
    await sdk.runNext();
    expect((await sdk.get('bob', bob.id)).cachedFrom).toBeUndefined();
    const same = await sdk.submit('alice', understanding);
    await sdk.runNext();
    expect((await sdk.get('alice', same.id)).cachedFrom).toBe(first.id);
    expect(provider.process).toHaveBeenCalledTimes(2 * (variants.length + 2));
    expect(provider.reason).toHaveBeenCalledOnce();
  });

  it('uses original captions without media, falls back to local on a miss and bypasses captions for explicit local', async () => {
    const { repository, sources, provider, media } = fixture();
    const captions = vi
      .fn<NonNullable<SdkOptions['sources']['captions']>>()
      .mockResolvedValueOnce({
        trackKind: 'manual',
        language: 'en',
        format: 'json3',
        trackId: 'en',
        durationMs: 2000,
        bytes: Uint8Array.of(1, 2),
        segments: output.segments,
      })
      .mockResolvedValue({ reason: 'language' });
    const sdk = new MediaSdk({ repository, sources: { ...sources, captions }, provider, media });
    const run = async (engine: 'auto' | 'local') => {
      const job = await sdk.submit('alice', {
        kind: 'transcription',
        source: { kind: 'youtube', uri: 'https://youtu.be/abcdefghijk' },
        provider: engine,
        inputLanguage: 'en',
      });
      await sdk.runNext();
      return sdk.get('alice', job.id);
    };
    expect(await run('auto')).toMatchObject({
      status: 'completed',
      result: {
        provider: 'youtube',
        model: null,
        text: 'hello',
        segments: output.segments,
        provenance: { transcription: { trackKind: 'manual', language: 'en', format: 'json3' } },
      },
    });
    expect(captions).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'en');
    expect(sources.materialize).not.toHaveBeenCalled();
    expect(media.inspect).not.toHaveBeenCalled();
    expect(provider.process).not.toHaveBeenCalled();
    expect(await run('auto')).toMatchObject({
      status: 'completed',
      result: { provider: 'local', provenance: { fallbackReason: 'language' } },
    });
    const explicit = await run('local');
    expect(explicit.result?.provider).toBe('local');
    expect(explicit.result?.provenance?.fallbackReason).toBeUndefined();
    expect(captions).toHaveBeenCalledTimes(2);
    expect(provider.process).toHaveBeenCalledTimes(2);
    expect(provider.reason).not.toHaveBeenCalled();
  });

  it('shares local speech and scene previews across questions but only reuses exact answers', async () => {
    const { sdk, provider } = fixture();
    const ask = async (prompt: string) => {
      const job = await sdk.submit('alice', {
        kind: 'understanding',
        source: request.source,
        provider: 'codex',
        prompt,
      });
      await sdk.runNext();
      const done = await sdk.get('alice', job.id);
      expect(done).toMatchObject({
        status: 'completed',
        request: { mode: 'overview', speech: 'auto' },
        result: { provenance: { mode: 'overview', visuals: { strategy: 'scenes', count: 1 } } },
      });
      return done;
    };
    const first = await ask('Summarize');
    const second = await ask('Describe the chart');
    expect(second.cachedFrom).toBeUndefined();
    expect(second.result?.provenance?.evidenceDigests).toEqual(
      first.result?.provenance?.evidenceDigests,
    );
    expect(await ask('Summarize')).toMatchObject({
      cachedFrom: first.id,
      result: { provenance: { reused: true } },
    });
    expect(provider.process).toHaveBeenCalledTimes(2);
    expect(provider.process).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: 'transcription', provider: 'local' }),
      expect.anything(),
    );
    expect(provider.visuals).toHaveBeenCalledOnce();
    expect(provider.reason).toHaveBeenCalledTimes(2);
    expect(provider.reason).toHaveBeenCalledWith(
      expect.objectContaining({
        durationMs: 2000,
        segmentIds: [0, 1],
        frames: [{ id: 'F1', atMs: 200, bytes: Uint8Array.of(1) }],
      }),
      expect.objectContaining({ prompt: 'Describe the chart' }),
      expect.anything(),
    );
  });

  it('lets Codex listen instead of captions or local speech when asked', async () => {
    const base = fixture();
    const captions = vi
      .fn<NonNullable<SdkOptions['sources']['captions']>>()
      .mockResolvedValue({ reason: 'language' });
    const assertConfigured = vi.fn((check: { provider: string }) => {
      if (check.provider === 'local')
        throw new MediaError('provider_not_configured', 'No local model', false);
    });
    const { provider } = base;
    const sdk = new MediaSdk({
      repository: base.repository,
      media: base.media,
      sources: { ...base.sources, captions },
      provider: { ...provider, assertConfigured },
    });
    const youtube = { kind: 'youtube' as const, uri: 'https://youtu.be/abcdefghijk' };
    const job = await sdk.submit('alice', {
      kind: 'understanding',
      source: youtube,
      provider: 'claude-code',
      prompt: 'Summarize',
      speech: 'codex',
      inputLanguage: 'ru',
    });
    await sdk.runNext();
    expect(await sdk.get('alice', job.id)).toMatchObject({
      status: 'completed',
      request: { speech: 'codex' },
      result: {
        provider: 'claude-code',
        provenance: {
          transcription: { provider: 'codex', protocol: 'audio-input', model: 'test-model' },
        },
      },
    });
    expect(captions).not.toHaveBeenCalled();
    expect(provider.process).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: 'transcription',
        provider: 'codex',
        model: 'test-model',
        inputLanguage: 'ru',
      }),
      expect.anything(),
    );
    expect(provider.process.mock.calls.every(([, chunk]) => chunk.provider === 'codex')).toBe(true);
    expect(assertConfigured).toHaveBeenCalledWith({ kind: 'transcription', provider: 'codex' });
    expect(assertConfigured).not.toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'local' }),
    );
    // Default speech needs the local model, which this service lacks.
    await expect(
      sdk.submit('alice', {
        kind: 'understanding',
        source: youtube,
        provider: 'claude-code',
        prompt: 'Summarize',
      }),
    ).rejects.toMatchObject({ code: 'provider_not_configured' });
  });

  it('keeps Codex speech separate from local speech evidence', async () => {
    const { sdk, provider } = fixture();
    const ask = async (speech: 'local' | 'codex') => {
      const job = await sdk.submit('alice', {
        kind: 'understanding',
        source: request.source,
        provider: 'codex',
        prompt: 'Summarize',
        speech,
      });
      await sdk.runNext();
      return sdk.get('alice', job.id);
    };
    const local = await ask('local');
    const codex = await ask('codex');
    expect(codex.cachedFrom).toBeUndefined();
    expect(codex.result?.provenance?.evidenceDigests).not.toEqual(
      local.result?.provenance?.evidenceDigests,
    );
    expect(provider.process.mock.calls.map(([, chunk]) => chunk.provider)).toEqual([
      'local',
      'local',
      'codex',
      'codex',
    ]);
  });

  it.each([
    { hasAudio: false, hasVideo: true },
    { hasAudio: true, hasVideo: false },
  ])('prepares only available tracks for $hasAudio audio and $hasVideo video', async (tracks) => {
    const { sdk, media, provider } = fixture();
    media.inspect.mockResolvedValue({ durationMs: 2000, ...tracks });
    const job = await sdk.submit('alice', {
      kind: 'understanding',
      source: request.source,
      provider: 'codex',
      prompt: 'Summarize',
    });
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
    expect(provider.process).toHaveBeenCalledTimes(tracks.hasAudio ? 2 : 0);
    expect(provider.visuals).toHaveBeenCalledTimes(tracks.hasVideo ? 1 : 0);
    expect(provider.reason).toHaveBeenCalledOnce();
  });

  it('shares speech but separates periodic samples and answers from scene overviews', async () => {
    const { sdk, provider, sources } = fixture();
    for (const mode of ['overview', 'detailed'] as const) {
      const job = await sdk.submit('alice', {
        kind: 'understanding',
        source: request.source,
        provider: 'codex',
        prompt: 'Describe the chart',
        mode,
      });
      await sdk.runNext();
      expect(sources.materialize).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), {
        maxVideoHeight: 720,
      });
      expect(await sdk.get('alice', job.id)).toMatchObject({
        status: 'completed',
        result: {
          provenance: {
            mode,
            reused: false,
            visuals: { strategy: mode === 'overview' ? 'scenes' : 'periodic' },
          },
        },
      });
    }
    expect(provider.process).toHaveBeenCalledTimes(2);
    expect(provider.visuals).toHaveBeenCalledTimes(2);
    expect(provider.reason).toHaveBeenCalledTimes(2);
  });

  it('verifies bytes before reuse and scopes site IDs to the download site', async () => {
    const { sdk, provider, sources } = fixture();
    const youtube: MediaRequest = {
      ...request,
      source: { kind: 'youtube', uri: 'https://youtu.be/abc' },
    };
    sources.resolve.mockImplementation(async (source: MediaRequest['source']) => ({
      source,
      fileName: 'input',
      metadata: { mediaId: 'abc', downloadProvider: source.kind },
    }));
    const first = await sdk.submit('alice', youtube);
    await sdk.runNext();
    const cached = await sdk.submit('alice', {
      ...youtube,
      source: { kind: 'youtube', uri: 'https://www.youtube.com/watch?v=abc' },
    });
    await sdk.runNext();
    expect((await sdk.get('alice', cached.id)).cachedFrom).toBe(first.id);
    expect(sources.materialize).toHaveBeenCalledTimes(2);
    expect(provider.process).toHaveBeenCalledTimes(2);

    const other = await sdk.submit('alice', {
      ...youtube,
      source: { kind: 'instagram', uri: 'https://instagram.com/p/abc' },
    });
    await sdk.runNext();
    expect((await sdk.get('alice', other.id)).cachedFrom).toBeUndefined();
    expect(sources.materialize).toHaveBeenCalledTimes(3);
    expect(provider.process).toHaveBeenCalledTimes(4);
    sources.materialize.mockResolvedValueOnce({
      uri: 'input',
      fileName: 'input',
      fingerprint: 'content-v2',
    });
    const changed = await sdk.submit('alice', youtube);
    await sdk.runNext();
    expect((await sdk.get('alice', changed.id)).cachedFrom).toBeUndefined();
    expect(provider.process).toHaveBeenCalledTimes(6);
  });

  it('rejects unsupported hints and isolates language constraints and locator aliases', async () => {
    const { sdk, provider } = fixture();
    const unsupported = { ...request, prompt: 'names' };
    await expect(sdk.submit('alice', unsupported)).rejects.toMatchObject({
      code: 'invalid_request',
    });
    for (const variant of [
      request,
      { ...request, inputLanguage: 'en' },
      { ...request, inputLanguage: 'fr' },
      { ...request, source: { kind: 'http' as const, uri: 'https://mirror.test/media' } },
    ]) {
      const job = await sdk.submit('alice', variant);
      await sdk.runNext();
      const done = await sdk.get('alice', job.id);
      expect(done.status).toBe('completed');
      expect(done.cachedFrom).toBeUndefined();
    }
    expect(provider.process).toHaveBeenCalledTimes(8);
  });

  it('lets a provider select video for transcription while preserving fallback request-kind behavior', async () => {
    const base = fixture();
    const inputFormat = vi.fn(() => 'video' as const);
    const sdk = new MediaSdk({
      repository: base.repository,
      sources: base.sources,
      media: base.media,
      provider: { ...base.provider, inputFormat },
    });
    const job = await sdk.submit('alice', { ...request, provider: 'google-gemini' });
    await sdk.runNext();
    expect(inputFormat).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'transcription', provider: 'google-gemini' }),
      { durationMs: 2000, hasAudio: true, hasVideo: true, basis: 'media' },
    );
    expect(base.media.chunk).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'video',
      expect.anything(),
    );
    expect((await sdk.get('alice', job.id)).status).toBe('completed');

    const fallback = fixture();
    await fallback.sdk.submit('alice', request);
    await fallback.sdk.runNext();
    expect(fallback.media.chunk).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'transcription',
      expect.anything(),
    );
  });

  it('still rejects transcription of silent video before provider format selection', async () => {
    const base = fixture();
    base.media.inspect.mockResolvedValue({ durationMs: 2000, hasAudio: false, hasVideo: true });
    const inputFormat = vi.fn(() => 'video' as const);
    const sdk = new MediaSdk({
      sources: base.sources,
      media: base.media,
      provider: { ...base.provider, inputFormat },
    });
    const job = await sdk.submit('alice', { ...request, provider: 'google-gemini' });
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).error?.code).toBe('invalid_media');
    expect(inputFormat).not.toHaveBeenCalled();
    expect(base.media.chunk).not.toHaveBeenCalled();
    expect(base.provider.process).not.toHaveBeenCalled();
  });

  it('reports adapter failures without letting a reporting error suppress durable failure', async () => {
    const onProcessingError = vi.fn(() => {
      throw new Error('logger unavailable');
    });
    const { sdk, provider } = fixture({ onProcessingError });
    provider.process.mockRejectedValue(new Error('Provider returned HTTP 401'));
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect(onProcessingError).toHaveBeenCalledWith(
      job.id,
      expect.any(Error),
      expect.objectContaining({ code: 'processing_failed', retryable: true }),
    );
    const failed = await sdk.get('alice', job.id);
    expect(failed).toMatchObject({ status: 'failed', stage: 'failed' });
    // Unknown errors keep the generic code but record their class and where they happened.
    expect(failed.error?.details).toMatchObject({
      errorName: 'Error',
      stage: 'transcribing',
      provider: 'openai',
      model: 'test-model',
      attempt: 1,
      chunkIndex: 0,
      chunkStartMs: 0,
      chunkEndMs: 1000,
    });
    expect(failed.error?.nextSteps).toEqual([
      { operation: 'retry', input: { id: job.id }, reason: expect.stringContaining('transient') },
    ]);
  });

  it('lets in-flight siblings finish and checkpoint after a chunk fails, starting no new chunk', async () => {
    const cause = new MediaError('provider_rejected', 'Provider rejected the media', false);
    const onProcessingError = vi.fn();
    const base = fixture();
    base.media.inspect.mockResolvedValue({ durationMs: 3000, hasAudio: true, hasVideo: true });
    let failed!: () => void;
    const secondFailed = new Promise<void>((resolve) => {
      failed = resolve;
    });
    const process = vi
      .fn<SdkOptions['provider']['process']>()
      .mockImplementationOnce(async () => {
        await secondFailed;
        return structuredClone(output);
      })
      .mockImplementationOnce(async () => {
        setTimeout(failed, 0);
        throw cause;
      });
    const sdk = new MediaSdk({
      repository: base.repository,
      sources: base.sources,
      media: base.media,
      provider: { ...base.provider, process },
      chunkConcurrency: 2,
      onProcessingError,
    });
    const saveChunk = vi.spyOn(base.repository, 'saveChunk');
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect(onProcessingError).toHaveBeenCalledWith(
      job.id,
      cause,
      expect.objectContaining({ code: 'provider_rejected' }),
    );
    const view = await sdk.get('alice', job.id);
    expect(view.error).toEqual({
      code: 'provider_rejected',
      message: 'Provider rejected the media',
      retryable: false,
      details: {
        stage: 'transcribing',
        attempt: 1,
        provider: 'openai',
        model: 'test-model',
        chunkIndex: 1,
        chunkStartMs: 1000,
        chunkEndMs: 2000,
      },
    });
    // The running sibling was saved; the third chunk never started.
    expect(view.completedChunks).toBe(1);
    expect(saveChunk.mock.calls.map((call) => [call[5], call[2]])).toEqual([['speech', 0]]);
    expect(process).toHaveBeenCalledTimes(2);
    expect(base.media.cleanup).toHaveBeenCalledOnce();
  });

  it('records the first checkpoint failure after draining canceled siblings', async () => {
    const base = fixture({ chunkConcurrency: 2 });
    const process = vi
      .fn<SdkOptions['provider']['process']>()
      .mockImplementationOnce(
        (_artifact, _request, { signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new DOMException('Canceled sibling', 'AbortError')),
              { once: true },
            );
          }),
      )
      .mockImplementationOnce(async () => structuredClone(output));
    const repository = new MemoryJobRepository();
    vi.spyOn(repository, 'saveChunk').mockRejectedValue(
      new MediaError('invalid_chunk', 'Chunk does not belong to the saved plan'),
    );
    const sdk = new MediaSdk({
      repository,
      sources: base.sources,
      media: base.media,
      provider: { ...base.provider, process },
      chunkConcurrency: 2,
    });
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).error).toMatchObject({ code: 'invalid_chunk' });
    expect(base.media.cleanup).toHaveBeenCalledOnce();
  });

  it('pins model, processes ordered chunks, offsets timestamps and strips internal persistence data', async () => {
    const { sdk, provider, media, repository } = fixture();
    const savePlan = vi.spyOn(repository, 'savePlan');
    const saveChunk = vi.spyOn(repository, 'saveChunk');
    const job = await sdk.submit('alice', request);
    expect(job.request.model).toBe('test-model');
    expect(job).not.toHaveProperty('ownerId');
    expect(await sdk.runNext()).toBe(true);
    const completed = await sdk.get('alice', job.id);
    expect(completed.status).toBe('completed');
    expect(completed).toMatchObject({ completedChunks: 2, totalChunks: 2 });
    expect(savePlan.mock.calls.map((call) => call[2])).toEqual([[]]);
    expect(saveChunk.mock.calls.map((call) => [call[5], call[2]])).toEqual([
      ['speech', 0],
      ['speech', 1],
    ]);
    expect(completed.result?.segments.map((segment) => segment.startMs)).toEqual([0, 1000]);
    expect(provider.process).toHaveBeenCalledTimes(2);
    expect(media.cleanup).toHaveBeenCalledOnce();
    expect(await sdk.runNext()).toBe(false);
    expect(await sdk.list('alice')).toHaveLength(1);
    expect(await sdk.list('bob')).toEqual([]);
    await expect(sdk.get('bob', job.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(sdk.retry('alice', job.id)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('atomically deduplicates concurrent submissions and rejects conflicting reuse', async () => {
    const { sdk } = fixture();
    const jobs = await Promise.all(
      Array.from({ length: 20 }, () => sdk.submit('alice', request, 'same-key')),
    );
    expect(new Set(jobs.map((job) => job.id)).size).toBe(1);
    await expect(
      sdk.submit('alice', { ...request, targetLanguage: 'fr' }, 'same-key'),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect((await sdk.submit('bob', request, 'same-key')).id).not.toBe(jobs[0]!.id);
    await expect(sdk.submit('', request)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(sdk.submit('alice', request, '')).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(sdk.list('alice', { limit: 0 })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('retries only failed chunks and rematerializes the source on a fresh attempt', async () => {
    const { sdk, provider, sources } = fixture({ chunkConcurrency: 1 });
    provider.process
      .mockResolvedValueOnce(output)
      .mockRejectedValueOnce(new Error('secret provider details'));
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('failed');
    expect((await sdk.get('alice', job.id)).error?.message).not.toContain('secret');
    await expect(sdk.retry('bob', job.id)).rejects.toMatchObject({ code: 'not_found' });
    await sdk.retry('alice', job.id);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
    expect(provider.process).toHaveBeenCalledTimes(3);
    expect(sources.materialize).toHaveBeenCalledTimes(2);
  });

  it('rejects resumed checkpoints if source bytes change', async () => {
    const { sdk, provider, sources } = fixture({ chunkConcurrency: 1 });
    provider.process.mockResolvedValueOnce(output).mockRejectedValueOnce(new Error('interrupted'));
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    await sdk.retry('alice', job.id);
    sources.materialize.mockResolvedValue({
      uri: 'input',
      fileName: 'input',
      fingerprint: 'content-v2',
    });
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).error?.code).toBe('source_changed');
    expect(provider.process).toHaveBeenCalledTimes(2);
  });

  it('translates merged text once and reports unsupported translation', async () => {
    const first = fixture();
    const job = await first.sdk.submit('alice', { ...request, targetLanguage: 'fr' });
    await first.sdk.runNext();
    expect((await first.sdk.get('alice', job.id)).result?.translatedText).toBe('bonjour');
    expect(first.provider.translate).toHaveBeenCalledOnce();
    const second = fixture({
      provider: {
        resolveModel: () => 'model',
        chunkDurationMs: () => 1000,
        process: async () => output,
      },
    });
    const bad = await second.sdk.submit('alice', { ...request, targetLanguage: 'fr' });
    await second.sdk.runNext();
    expect((await second.sdk.get('alice', bad.id)).error?.code).toBe('unsupported_translation');
  });

  it('preserves successful completion when cleanup fails and reports the cleanup failure', async () => {
    const onCleanupError = vi.fn();
    const { sdk, media } = fixture({ onCleanupError });
    media.cleanup.mockRejectedValue(new Error('cleanup failed'));
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
    expect(onCleanupError).toHaveBeenCalledOnce();
  });

  it('validates media and provider output before persisting results', async () => {
    const first = fixture();
    first.media.inspect.mockResolvedValue({ durationMs: 1000, hasAudio: false, hasVideo: true });
    const firstJob = await first.sdk.submit('alice', request);
    await first.sdk.runNext();
    expect((await first.sdk.get('alice', firstJob.id)).error?.code).toBe('invalid_media');
    const second = fixture();
    second.provider.process.mockResolvedValue({
      ...output,
      segments: [{ startMs: -1, endMs: 1, text: 'bad' }],
    });
    const secondJob = await second.sdk.submit('alice', request);
    await second.sdk.runNext();
    expect((await second.sdk.get('alice', secondJob.id)).status).toBe('failed');
    expect((await second.sdk.get('alice', secondJob.id)).completedChunks).toBe(0);
  });

  it('stops claiming on shutdown and leaves interrupted jobs recoverable', async () => {
    const controller = new AbortController();
    const { sdk, provider } = fixture();
    const job = await sdk.submit('alice', request);
    provider.process.mockImplementation(async () => {
      controller.abort();
      return output;
    });
    await sdk.runNext(controller.signal);
    expect((await sdk.get('alice', job.id)).status).toBe('running');
    expect(await sdk.runNext(controller.signal)).toBe(false);
  });

  it('heartbeats long provider calls and aborts on lease loss', async () => {
    vi.useFakeTimers();
    try {
      const { sdk, repository, provider } = fixture({ leaseMs: 300, heartbeatMs: 100 });
      const job = await sdk.submit('alice', request);
      let observed: AbortSignal | undefined;
      provider.process.mockImplementation(
        async (_artifact: unknown, _request: unknown, context: AdapterContext) => {
          observed = context.signal;
          await new Promise<void>((resolve) =>
            context.signal.addEventListener('abort', () => resolve(), { once: true }),
          );
          return output;
        },
      );
      vi.spyOn(repository, 'heartbeat').mockRejectedValue(new LeaseLostError());
      const running = sdk.runNext();
      await vi.advanceTimersByTimeAsync(100);
      await running;
      expect(observed?.aborted).toBe(true);
      expect((await sdk.get('alice', job.id)).status).toBe('running');
      expect((await sdk.get('alice', job.id)).completedChunks).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('repository concurrency and fencing', () => {
  it('claims once, reclaims expired work and rejects every stale mutation', async () => {
    let time = 1000;
    const { sdk, repository } = fixture({ clock: () => time });
    const job = await sdk.submit('alice', request);
    const claims = await Promise.all([repository.claim(time, 100), repository.claim(time, 100)]);
    const first = claims.find(Boolean)!;
    expect(claims.filter(Boolean)).toHaveLength(1);
    await repository.savePlan(
      job.id,
      first.token,
      [{ index: 0, startMs: 0, endMs: 1000 }],
      'hash',
      time,
    );
    await repository.saveChunk(job.id, first.token, 0, output, time);
    time = 1101;
    const second = (await repository.claim(time, 100))!;
    expect(second.job.chunks['0']).toEqual(output);
    expect(second.token).not.toBe(first.token);
    await repository.savePlan(
      job.id,
      second.token,
      [{ endMs: 1000, index: 0, startMs: 0 }],
      'hash',
      time,
    );
    await expect(repository.heartbeat(job.id, first.token, time, 100)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    await expect(repository.savePlan(job.id, first.token, [], 'hash', time)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    await expect(repository.saveChunk(job.id, first.token, 0, output, time)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    await expect(
      repository.complete(
        job.id,
        first.token,
        aggregate(second.job.plan!, second.job.chunks, second.job.request),
        time,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await expect(
      repository.fail(job.id, first.token, { code: 'bad', message: 'bad', retryable: false }, time),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await repository.heartbeat(job.id, second.token, time, 100);
    await repository.complete(
      job.id,
      second.token,
      aggregate(second.job.plan!, second.job.chunks, second.job.request),
      time,
    );
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
  });

  it('fences cached completion and refuses another owner’s retained result', async () => {
    let time = 1000;
    const { sdk, repository } = fixture({ clock: () => time });
    const lookup = vi.spyOn(repository, 'findResult');
    const bobJob = await sdk.submit('bob', request);
    await sdk.runNext();
    const bobResult = await sdk.getResult('bob', bobJob.id);
    const [, identity, key] = lookup.mock.calls[0]!;
    expect(await repository.findResult('alice', identity, key)).toBeNull();
    expect(await repository.findResult('bob', identity, key)).toEqual(bobResult);
    const job = await sdk.submit('alice', request);
    const first = (await repository.claim(time, 100))!;
    await expect(
      repository.completeFromCache(job.id, first.token, bobResult, time),
    ).rejects.toMatchObject({ code: 'not_found' });
    time = 1101;
    const second = (await repository.claim(time, 100))!;
    await expect(
      repository.completeFromCache(job.id, first.token, bobResult, time),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await repository.fail(job.id, second.token, { code: 'x', message: 'x', retryable: true }, time);
    expect((await sdk.get('alice', job.id)).cachedFrom).toBeUndefined();
  });

  it('rejects missing chunks and duplicate IDs, and never exposes mutable storage references', async () => {
    const { sdk, repository } = fixture();
    const job = await sdk.submit('alice', request);
    const lease = (await repository.claim(Date.now(), 10000))!;
    await expect(repository.enqueue(lease.job)).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      repository.saveChunk(job.id, lease.token, 0, output, Date.now()),
    ).rejects.toMatchObject({ code: 'invalid_chunk' });
    await expect(
      repository.complete(job.id, lease.token, aggregate([], {}, lease.job.request), Date.now()),
    ).rejects.toMatchObject({ code: 'incomplete_job' });
    lease.job.request.source.uri = 'changed';
    expect((await repository.get('alice', job.id))?.request.source.uri).toBe(request.source.uri);
    expect(await repository.list('alice', { limit: 10, status: 'failed' })).toEqual([]);
    await expect(repository.retry('alice', 'missing', Date.now())).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('planning and aggregation', () => {
  it('uses non-overlapping ordered ranges and bounds total work', () => {
    expect(planChunks(2500, 1000)).toEqual([
      { index: 0, startMs: 0, endMs: 1000 },
      { index: 1, startMs: 1000, endMs: 2000 },
      { index: 2, startMs: 2000, endMs: 2500 },
    ]);
    expect(() => planChunks(0, 1000)).toThrow(MediaError);
    expect(() => planChunks(1000, 0)).toThrow(MediaError);
    expect(() => planChunks(1000, 1, 10)).toThrow(MediaError);
    expect(() => fixture({ chunkConcurrency: 0 })).toThrow(MediaError);
    expect(() => fixture({ leaseMs: 1, heartbeatMs: 2 })).toThrow(MediaError);
  });
  it('orders understanding chunks and offsets time ranges', () => {
    const plan = planChunks(2000, 1000).reverse();
    const result = aggregate(
      plan,
      {
        '0': { ...output, text: 'first', timeRanges: [{ startMs: 1, endMs: 10, label: 'one' }] },
        '1': { ...output, text: 'second', timeRanges: [{ startMs: 1, endMs: 10 }] },
      },
      {
        ...request,
        kind: 'understanding',
        provider: 'google-gemini',
        prompt: 'describe',
        model: 'model',
      },
    );
    expect(result.text).toBe('first\n\nsecond');
    expect(result.timeRanges[1]?.startMs).toBe(1001);
    expect(() => aggregate(plan, {}, request)).toThrow(MediaError);
  });
  it('retains ASR provenance across an audio chunk followed by a silent chunk', () => {
    const result = aggregate(
      planChunks(2000, 1000),
      {
        '0': {
          ...output,
          provenance: {
            transcription: { provider: 'codex', protocol: 'realtime-v3', model: null },
          },
        },
        '1': { ...output, text: '', segments: [] },
      },
      {
        ...request,
        kind: 'understanding',
        provider: 'claude-code',
        prompt: 'describe',
        model: 'sonnet',
      },
    );
    expect(result.provider).toBe('claude-code');
    expect(result.provenance).toEqual({
      transcription: { provider: 'codex', protocol: 'realtime-v3', model: null },
    });
  });

  it('rejects incompatible frame intervals and transcription identities across checkpoints', () => {
    const plan = planChunks(2000, 1000);
    const modelRequest = { ...request, model: 'test' };
    const transcription = { provider: 'codex', protocol: 'realtime-v3', model: null } as const;
    const visuals = { strategy: 'periodic', version: '1', count: 1 } as const;
    const first = { ...output, provenance: { visuals, frameIntervalMs: 5000, transcription } };
    const second = { ...output, provenance: { visuals, frameIntervalMs: 1000 } };
    expect(() => aggregate(plan, { 0: first, 1: second }, modelRequest)).toThrowError(
      expect.objectContaining({
        code: 'inconsistent_provenance',
        message: expect.stringContaining('frameIntervalMs'),
      }),
    );
    // A persisted checkpoint can contain an identity from an older protocol version.
    const older = {
      ...output,
      provenance: { transcription: { ...transcription, protocol: 'realtime-v2' } },
    } as unknown as ChunkOutput;
    expect(() => aggregate(plan, { 0: first, 1: older }, modelRequest)).toThrowError(
      expect.objectContaining({
        code: 'inconsistent_provenance',
        message: expect.stringContaining('transcription'),
      }),
    );
    const speech = { ...output, provenance: { transcription } };
    expect(
      aggregate(plan, { 0: speech, 1: structuredClone(speech) }, modelRequest).provenance,
    ).toEqual(speech.provenance);
  });

  it('emits structured lifecycle events without failing when the observer throws', async () => {
    let now = 5_000;
    const events: unknown[] = [];
    const { sdk } = fixture({
      clock: () => (now += 10),
      onJobEvent: (event) => {
        events.push(event);
        if (event.type === 'claimed') throw new Error('observer boom');
      },
    });
    const first = await sdk.submit('alice', request);
    await sdk.runNext();
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'claimed', jobId: first.id, attempt: 1 }),
        expect.objectContaining({ type: 'stage', jobId: first.id, stage: 'downloading' }),
        expect.objectContaining({
          type: 'completed',
          jobId: first.id,
          cached: false,
          totalChunks: 0,
        }),
      ]),
    );
    // Second identical job completes from cache and emits cached: true.
    events.length = 0;
    const second = await sdk.submit('alice', request);
    await sdk.runNext();
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'completed', jobId: second.id, cached: true }),
      ]),
    );
  });
});

describe('job cancel', () => {
  const canceled = { code: 'canceled', message: 'Canceled by the client', retryable: false };
  /** A provider call that waits until its attempt is aborted, reporting when it started. */
  function blockingProvider() {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const process = vi.fn(
      (_artifact: unknown, _request: unknown, context: AdapterContext) =>
        new Promise<ChunkOutput>((_resolve, reject) => {
          started();
          context.signal.addEventListener('abort', () => reject(context.signal.reason), {
            once: true,
          });
        }),
    );
    return { process, running };
  }

  it('fails a queued job as canceled, which retry restarts', async () => {
    const { sdk, provider } = fixture();
    const job = await sdk.submit('alice', request);
    const view = await sdk.cancel('alice', job.id);
    expect(view).toMatchObject({ status: 'failed', stage: 'failed', error: canceled });
    expect(view.error).not.toHaveProperty('nextSteps');
    expect(view).toEqual(await sdk.get('alice', job.id));
    expect(await sdk.runNext()).toBe(false);
    expect(provider.process).not.toHaveBeenCalled();
    expect(await sdk.retry('alice', job.id)).toMatchObject({ status: 'queued', error: null });
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
  });

  it('returns finished jobs unchanged and hides other owners’ jobs', async () => {
    const { sdk, provider } = fixture();
    const done = await sdk.submit('alice', request);
    await sdk.runNext();
    const completed = await sdk.get('alice', done.id);
    expect(await sdk.cancel('alice', done.id)).toEqual(completed);
    provider.process.mockRejectedValue(new MediaError('invalid_media', 'Bad media'));
    const broken = await sdk.submit('alice', { ...request, force: true });
    await sdk.runNext();
    const failed = await sdk.get('alice', broken.id);
    expect(failed.error?.code).toBe('invalid_media');
    expect(await sdk.cancel('alice', broken.id)).toEqual(failed);
    const twice = await sdk.submit('alice', { ...request, force: true }, 'twice');
    const first = await sdk.cancel('alice', twice.id);
    expect(await sdk.cancel('alice', twice.id)).toEqual(first);
    await expect(sdk.cancel('bob', done.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(sdk.cancel('alice', crypto.randomUUID())).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('stops a running attempt at once and records nothing after the cancel', async () => {
    const { process, running } = blockingProvider();
    const onJobEvent = vi.fn();
    const onProcessingError = vi.fn();
    const base = fixture({ onJobEvent, onProcessingError });
    const sdk = new MediaSdk({
      repository: base.repository,
      sources: base.sources,
      media: base.media,
      provider: { ...base.provider, process },
      onJobEvent,
      onProcessingError,
    });
    const fail = vi.spyOn(base.repository, 'fail');
    const job = await sdk.submit('alice', request);
    const attempt = sdk.runNext();
    await running;
    expect((await sdk.get('alice', job.id)).status).toBe('running');
    expect(await sdk.cancel('alice', job.id)).toMatchObject({ status: 'failed', error: canceled });
    expect(await attempt).toBe(true);
    expect(process.mock.calls[0]![2].signal.aborted).toBe(true);
    expect(await sdk.get('alice', job.id)).toMatchObject({ status: 'failed', error: canceled });
    expect(fail).not.toHaveBeenCalled();
    expect(onProcessingError).not.toHaveBeenCalled();
    expect(base.media.cleanup).toHaveBeenCalled();
    expect(onJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'canceled', jobId: job.id, attempt: 1 }),
    );
    expect(await sdk.runNext()).toBe(false);
  });

  it('stops only the attempt it canceled when a retry starts a newer one first', async () => {
    const starts: (() => void)[] = [];
    const process = vi.fn(
      (_artifact: unknown, _request: unknown, context: AdapterContext) =>
        new Promise<ChunkOutput>((_resolve, reject) => {
          starts.shift()?.();
          context.signal.addEventListener('abort', () => reject(context.signal.reason), {
            once: true,
          });
        }),
    );
    const started = () => new Promise<void>((resolve) => starts.push(resolve));
    const base = fixture();
    const sdk = new MediaSdk({
      repository: base.repository,
      sources: base.sources,
      media: base.media,
      provider: { ...base.provider, process },
      chunkConcurrency: 1,
    });
    const job = await sdk.submit('alice', request);
    const firstStarted = started();
    const first = sdk.runNext();
    await firstStarted;
    // The cancel commits, then a retry and a claim start attempt 2 here before the abort runs.
    const cancel = base.repository.cancel.bind(base.repository);
    let second: Promise<boolean> | undefined;
    vi.spyOn(base.repository, 'cancel').mockImplementationOnce(async (...args) => {
      const outcome = await cancel(...args);
      await sdk.retry('alice', job.id);
      const secondStarted = started();
      second = sdk.runNext();
      await secondStarted;
      return outcome;
    });
    expect(await sdk.cancel('alice', job.id)).toMatchObject({ error: canceled });
    expect(await first).toBe(true);
    expect(process.mock.calls[0]![2].signal.aborted).toBe(true);
    expect(process.mock.calls[1]![2].signal.aborted).toBe(false);
    expect(await sdk.get('alice', job.id)).toMatchObject({ status: 'running', attempt: 2 });
    await sdk.cancel('alice', job.id);
    expect(await second).toBe(true);
    expect(process.mock.calls[1]![2].signal.aborted).toBe(true);
  });

  it('stops an attempt in another process at its next lease renewal', async () => {
    const { process, running } = blockingProvider();
    const base = fixture();
    const fail = vi.spyOn(base.repository, 'fail');
    const options = {
      repository: base.repository,
      sources: base.sources,
      media: base.media,
      provider: { ...base.provider, process },
      leaseMs: 300,
      heartbeatMs: 20,
    };
    const worker = new MediaSdk(options);
    const api = new MediaSdk(options);
    const job = await api.submit('alice', request);
    const attempt = worker.runNext();
    await running;
    await api.cancel('alice', job.id);
    expect(await attempt).toBe(true);
    expect(process.mock.calls[0]![2].signal.reason).toBeInstanceOf(LeaseLostError);
    expect(fail).not.toHaveBeenCalled();
    expect(await api.get('alice', job.id)).toMatchObject({ status: 'failed', error: canceled });
  });
});

describe('job timeline', () => {
  const shape = (events: Awaited<ReturnType<MediaSdk['events']>>) =>
    events.map(({ type, stage, attempt, detail }) => [type, stage, attempt, detail]);

  it('records creation, the attempt, stages, quarterly progress and the outcome in order', async () => {
    let now = Date.parse('2026-12-01T00:00:00.000Z');
    const { sdk } = fixture({ clock: () => (now += 1000) });
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    const events = await sdk.events('alice', job.id);
    expect(shape(events)).toEqual([
      ['created', 'queued', 0, undefined],
      ['started', 'resolving', 1, undefined],
      ['stage', 'downloading', 1, undefined],
      ['stage', 'inspecting', 1, undefined],
      ['stage', 'transcribing', 1, undefined],
      ['progress', 'transcribing', 1, '1/2 speech chunks'],
      ['progress', 'transcribing', 1, '2/2 speech chunks'],
      ['stage', 'processing', 1, undefined],
      ['completed', 'completed', 1, undefined],
    ]);
    const times = events.map((event) => Date.parse(event.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(events[0]!.at).toBe(job.createdAt);
  });

  it('records a failure with its code, a client retry and the next attempt', async () => {
    const { sdk, provider } = fixture({ chunkConcurrency: 1 });
    provider.process.mockRejectedValueOnce(
      new MediaError('provider_rejected', 'Rejected https://example.test/secret?token=1', false),
    );
    provider.process.mockRejectedValueOnce(new MediaError('invalid_media', 'Bad media', false));
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    await sdk.retry('alice', job.id);
    await sdk.runNext();
    await sdk.retry('alice', job.id);
    await sdk.runNext();
    const events = shape(await sdk.events('alice', job.id));
    const outcomes = events.filter(([type]) => type !== 'stage' && type !== 'progress');
    expect(outcomes).toEqual([
      ['created', 'queued', 0, undefined],
      ['started', 'resolving', 1, undefined],
      // A detail never carries an address: the code stands alone.
      ['failed', 'transcribing', 1, 'provider_rejected'],
      ['retried', 'queued', 1, undefined],
      ['started', 'resolving', 2, undefined],
      ['failed', 'transcribing', 2, 'invalid_media: Bad media'],
      ['retried', 'queued', 2, undefined],
      ['started', 'resolving', 3, undefined],
      ['completed', 'completed', 3, undefined],
    ]);
  });

  it('records a cancel with the stage it stopped and a reclaim after a lost lease', async () => {
    const { sdk, repository } = fixture();
    const queued = await sdk.submit('alice', request);
    await sdk.cancel('alice', queued.id);
    await sdk.cancel('alice', queued.id);
    expect(shape(await sdk.events('alice', queued.id))).toEqual([
      ['created', 'queued', 0, undefined],
      ['canceled', 'queued', 0, undefined],
    ]);
    await sdk.retry('alice', queued.id);
    const first = await repository.claim(1000, 10);
    await repository.saveStage(first!.job.id, first!.token, 'downloading', 1001);
    await repository.saveStage(first!.job.id, first!.token, 'downloading', 1002);
    const second = await repository.claim(2000, 10);
    expect(second?.job.attempt).toBe(2);
    expect(shape(await sdk.events('alice', queued.id)).slice(2)).toEqual([
      ['retried', 'queued', 0, undefined],
      ['started', 'resolving', 1, undefined],
      ['stage', 'downloading', 1, undefined],
      ['reclaimed', 'resolving', 2, undefined],
    ]);
    await expect(sdk.events('bob', queued.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(sdk.events('alice', crypto.randomUUID())).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('keeps the latest events of a long timeline', async () => {
    const { sdk, repository } = fixture();
    const job = await sdk.submit('alice', request);
    const lease = await repository.claim(1000, 1_000_000);
    for (let index = 0; index < MAX_JOB_EVENTS; index++)
      await repository.saveStage(
        job.id,
        lease!.token,
        index % 2 ? 'inspecting' : 'downloading',
        1001 + index,
      );
    await repository.fail(
      job.id,
      lease!.token,
      { code: 'stopped', message: 'Stopped', retryable: false },
      5000,
    );
    const events = await sdk.events('alice', job.id);
    expect(events).toHaveLength(MAX_JOB_EVENTS);
    expect(events.at(-1)).toMatchObject({
      type: 'failed',
      stage: 'inspecting',
      detail: 'stopped: Stopped',
    });
    expect(events[0]).toMatchObject({ type: 'stage' });
  });

  it('answers with an empty timeline when the repository keeps none', async () => {
    const base = fixture();
    const legacy = new Proxy(base.repository, {
      get(target, key) {
        if (key === 'events') return undefined;
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const { sdk } = fixture({ repository: legacy });
    const job = await sdk.submit('alice', request);
    expect(await sdk.events('alice', job.id)).toEqual([]);
    await expect(sdk.events('bob', job.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('marks progress at each quarter of a plan', () => {
    const marks = (total: number) =>
      Array.from({ length: total }, (_, index) => index + 1).filter((done) =>
        progressMilestone(done, total),
      );
    expect(marks(1)).toEqual([1]);
    expect(marks(3)).toEqual([1, 2, 3]);
    expect(marks(10)).toEqual([3, 5, 8, 10]);
    expect(marks(100)).toEqual([25, 50, 75, 100]);
    expect(progressMilestone(0, 4)).toBe(false);
    expect(progressMilestone(5, 4)).toBe(false);
  });
});
