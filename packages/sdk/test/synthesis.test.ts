import { describe, expect, it, vi } from 'vitest';
import type { MediaRequest } from '@media-ingest/contracts';
import { MediaSdk, MemoryJobRepository, synthesisParts, synthesizeWhole } from '../src/index.js';
import type { ChunkOutput, ProviderAdapter, SynthesisInput, SynthesisPart } from '../src/index.js';

const understanding: MediaRequest = {
  kind: 'understanding',
  source: { kind: 'http', uri: 'https://example.test/a' },
  provider: 'google-gemini',
  prompt: 'Summarize',
};
const context = { ownerId: 'o', jobId: 'j', attempt: 1, signal: new AbortController().signal };

function fixture(
  durationMs: number,
  synthesize?: ProviderAdapter['synthesize'],
  request: MediaRequest = understanding,
) {
  let call = 0;
  const provider: ProviderAdapter = {
    resolveModel: () => 'model',
    chunkDurationMs: () => 1000,
    process: vi.fn(async (): Promise<ChunkOutput> => ({
      text: `part ${call++}`,
      segments: [],
      timeRanges: [{ startMs: 100, endMs: 200, label: 'event' }],
      detectedLanguage: null,
    })),
    translate: vi.fn(async (text: string) => `fr:${text}`),
    ...(synthesize ? { synthesize } : {}),
  };
  const sdk = new MediaSdk({
    repository: new MemoryJobRepository(),
    sources: {
      resolve: async (source) => ({ source, fileName: 'input', metadata: {} }),
      materialize: async () => ({ uri: 'input', fileName: 'input', fingerprint: 'v1' }),
    },
    media: {
      inspect: async () => ({
        durationMs,
        hasAudio: request.kind === 'transcription',
        hasVideo: true,
      }),
      chunk: async () => ({ uri: 'chunk', fileName: 'chunk', fingerprint: 'c' }),
      cleanup: async () => {},
    },
    provider,
  });
  return {
    provider,
    async run(overrides: Partial<MediaRequest> = {}) {
      const job = await sdk.submit('alice', { ...request, ...overrides } as MediaRequest);
      await sdk.runNext();
      return sdk.get('alice', job.id);
    },
  };
}

describe('whole-media synthesis', () => {
  it('answers multi-chunk understanding from absolute span analyses, before translation', async () => {
    const synthesize = vi.fn(async (input: SynthesisInput) => ({
      text: `whole of ${input.parts.length}`,
      timeRanges: [{ startMs: 2_500, endMs: 2_600, label: 'peak' }],
    }));
    const { run, provider } = fixture(3_000, synthesize);
    const job = await run({ targetLanguage: 'fr' });
    expect(job.status).toBe('completed');
    expect(synthesize).toHaveBeenCalledOnce();
    const input = synthesize.mock.calls[0]![0];
    expect(input).toMatchObject({ durationMs: 3_000, startMs: 0, endMs: 3_000, final: true });
    expect(input.parts.map((part) => [part.startMs, part.endMs, part.text])).toEqual([
      [0, 1_000, 'part 0'],
      [1_000, 2_000, 'part 1'],
      [2_000, 3_000, 'part 2'],
    ]);
    expect(input.parts[1]!.timeRanges).toEqual([{ startMs: 1_100, endMs: 1_200, label: 'event' }]);
    expect(job.result?.text).toBe('whole of 3');
    expect(job.result?.timeRanges).toEqual([{ startMs: 2_500, endMs: 2_600, label: 'peak' }]);
    expect(provider.translate).toHaveBeenCalledWith(
      'whole of 3',
      expect.anything(),
      expect.anything(),
    );
    expect(job.result?.translatedText).toBe('fr:whole of 3');
  });

  it('skips single-chunk media and transcription, and keeps concatenation without support', async () => {
    const synthesize = vi.fn(async () => ({ text: 'never', timeRanges: [] }));
    expect((await fixture(900, synthesize).run()).result?.text).toBe('part 0');
    const transcription = await fixture(3_000, synthesize, {
      source: understanding.source,
      kind: 'transcription',
      provider: 'openai',
    }).run();
    expect(transcription.status).toBe('completed');
    expect(synthesize).not.toHaveBeenCalled();
    const unsupported = fixture(2_000, async () => null);
    expect((await unsupported.run()).result?.text).toBe('part 0\n\npart 1');
    expect((await fixture(2_000).run()).result?.text).toBe('part 0\n\npart 1');
  });

  it('fails the job when synthesis returns timestamps outside the media', async () => {
    const job = await fixture(2_000, async () => ({
      text: 'answer',
      timeRanges: [{ startMs: 1_900, endMs: 2_100 }],
    })).run();
    expect(job.status).toBe('failed');
    expect(job.error?.code).toBe('invalid_provider_output');
  });

  /** Records every synthesis call and answers each span with a short summary. */
  function recordingProvider(calls: SynthesisInput[]): ProviderAdapter {
    return {
      resolveModel: () => 'm',
      chunkDurationMs: () => 1000,
      process: async () => ({ text: '', segments: [], timeRanges: [], detectedLanguage: null }),
      synthesize: async (input) => {
        calls.push(input);
        return {
          text: input.final ? 'final' : `span ${input.startMs}-${input.endMs}`,
          timeRanges: [{ startMs: input.startMs, endMs: input.startMs }],
        };
      },
    };
  }
  const inputSize = (input: SynthesisInput) =>
    input.parts.reduce(
      (total, part) => total + part.text.length + JSON.stringify(part.timeRanges).length,
      0,
    );
  const parts = (count: number, chars: number): SynthesisPart[] =>
    Array.from({ length: count }, (_, index) => ({
      startMs: index * 1000,
      endMs: (index + 1) * 1000,
      text: 'x'.repeat(chars),
      timeRanges: [],
    }));

  it('reduces inputs over the budget span by span, keeping every call within the budget', async () => {
    const calls: SynthesisInput[] = [];
    const whole = await synthesizeWhole(
      recordingProvider(calls),
      parts(5, 40),
      5000,
      understanding,
      context,
      100,
    );
    expect(whole?.text).toBe('final');
    expect(
      calls.map((input) => [input.final, input.startMs, input.endMs, input.parts.length]),
    ).toEqual([
      [false, 0, 2000, 2],
      [false, 2000, 4000, 2],
      [false, 0, 4000, 2],
      [true, 0, 5000, 2],
    ]);
    // The trailing part waits for a later level instead of overfilling a group.
    expect(calls[3]!.parts.map((part) => part.text)).toEqual(['span 0-4000', 'x'.repeat(40)]);
    for (const input of calls) expect(inputSize(input)).toBeLessThanOrEqual(100);
  });

  it('carries a trailing singleton to the next level so the final call stays within budget', async () => {
    const calls: SynthesisInput[] = [];
    await synthesizeWhole(
      recordingProvider(calls),
      parts(3, 45),
      3000,
      understanding,
      context,
      100,
    );
    expect(calls.map((input) => [input.final, input.parts.length])).toEqual([
      [false, 2],
      [true, 2],
    ]);
    for (const input of calls) expect(inputSize(input)).toBeLessThanOrEqual(100);
  });

  it('pairs parts that each fill most of the budget so every level still shrinks', async () => {
    const calls: SynthesisInput[] = [];
    const whole = await synthesizeWhole(
      recordingProvider(calls),
      parts(4, 80),
      4000,
      understanding,
      context,
      100,
    );
    expect(whole?.text).toBe('final');
    expect(calls.map((input) => [input.final, input.parts.length])).toEqual([
      [false, 2],
      [false, 2],
      [true, 2],
    ]);
  });

  it('reports missing chunks and rejects empty synthesized text', async () => {
    expect(() => synthesisParts([{ index: 0, startMs: 0, endMs: 1 }], {})).toThrowError(
      expect.objectContaining({ code: 'missing_chunk' }),
    );
    // Unordered plan chunks are sorted by index.
    const ordered = synthesisParts(
      [
        { index: 1, startMs: 1000, endMs: 2000 },
        { index: 0, startMs: 0, endMs: 1000 },
      ],
      {
        0: { text: 'first', segments: [], timeRanges: [], detectedLanguage: null },
        1: { text: 'second', segments: [], timeRanges: [], detectedLanguage: null },
      },
    );
    expect(ordered.map((p) => p.text)).toEqual(['first', 'second']);
    const provider: ProviderAdapter = {
      resolveModel: () => 'm',
      chunkDurationMs: () => 1000,
      process: async () => ({ text: '', segments: [], timeRanges: [], detectedLanguage: null }),
      synthesize: async () => ({ text: '  ', timeRanges: [] }),
    };
    await expect(synthesizeWhole(provider, [], 1000, understanding, context)).rejects.toMatchObject(
      { code: 'invalid_provider_output', retryable: true },
    );
    // Rejects reversed ranges and ranges before span startMs; trims text and sorts ranges.
    await expect(
      synthesizeWhole(
        { synthesize: async () => ({ text: 'ok', timeRanges: [{ startMs: 500, endMs: 400 }] }) },
        parts(1, 10),
        1000,
        understanding,
        context,
      ),
    ).rejects.toMatchObject({ code: 'invalid_provider_output', retryable: true });
    await expect(
      synthesizeWhole(
        {
          synthesize: async (input) => ({
            text: 'ok',
            timeRanges: [{ startMs: Math.max(0, input.startMs - 10), endMs: input.endMs }],
          }),
        },
        parts(4, 40),
        4000,
        understanding,
        context,
        100,
      ),
    ).rejects.toMatchObject({ code: 'invalid_provider_output', retryable: true });
    const normalized = await synthesizeWhole(
      {
        synthesize: async () => ({
          text: '  cleaned answer  ',
          timeRanges: [
            { startMs: 800, endMs: 900 },
            { startMs: 100, endMs: 200 },
          ],
        }),
      },
      parts(1, 10),
      1000,
      understanding,
      context,
    );
    expect(normalized).toEqual({
      text: 'cleaned answer',
      timeRanges: [
        { startMs: 100, endMs: 200 },
        { startMs: 800, endMs: 900 },
      ],
    });
    // Missing synthesize capability or null intermediate return yields null.
    expect(await synthesizeWhole({}, parts(2, 10), 2000, understanding, context)).toBeNull();
    expect(
      await synthesizeWhole(
        { synthesize: async () => null },
        parts(5, 40),
        5000,
        understanding,
        context,
        100,
      ),
    ).toBeNull();
    // Intermediate group of 3 parts spans from first.startMs to third.endMs (not second.endMs).
    const threeCalls: SynthesisInput[] = [];
    await synthesizeWhole(
      recordingProvider(threeCalls),
      parts(4, 25),
      4000,
      understanding,
      context,
      90,
    );
    expect(threeCalls[0]).toMatchObject({ final: false, startMs: 0, endMs: 3000 });
    // Aborted signal stops intermediate reduction before calling provider.
    const aborted = new AbortController();
    aborted.abort(new Error('stop'));
    await expect(
      synthesizeWhole(
        recordingProvider([]),
        parts(5, 40),
        5000,
        understanding,
        { ...context, signal: aborted.signal },
        100,
      ),
    ).rejects.toThrow('stop');
  });
});

describe('remote media', () => {
  function remoteFixture(remote: boolean) {
    const repository = new MemoryJobRepository();
    const sources = {
      resolve: vi.fn(async (source: MediaRequest['source']) => ({
        source,
        fileName: 'v',
        metadata: { mediaId: 'abcdefghijk', downloadProvider: 'youtube' },
      })),
      materialize: vi.fn(async () => ({ uri: 'local', fileName: 'v', fingerprint: 'bytes' })),
    };
    const media = {
      inspect: vi.fn(async () => ({ durationMs: 2_500, hasAudio: true, hasVideo: true })),
      chunk: vi.fn(async () => ({ uri: 'chunk', fileName: 'chunk', fingerprint: 'c' })),
      cleanup: vi.fn(async () => {}),
    };
    const processRemote = vi.fn(
      async (_media: unknown, chunk: { index: number }): Promise<ChunkOutput> => ({
        text: `remote ${chunk.index}`,
        segments: [],
        timeRanges: [],
        detectedLanguage: null,
      }),
    );
    const provider: ProviderAdapter = {
      resolveModel: () => 'm',
      chunkDurationMs: () => 1_000,
      process: vi.fn(async () => ({
        text: 'local',
        segments: [],
        timeRanges: [],
        detectedLanguage: null,
      })),
      remoteMedia: () => (remote ? { uri: 'https://site/abcdefghijk', durationMs: 2_500 } : null),
      processRemote,
    };
    const sdk = new MediaSdk({ repository, sources, media, provider });
    return { sdk, repository, sources, media, provider, processRemote };
  }
  const youtube: MediaRequest = {
    kind: 'understanding',
    prompt: 'Describe the video',
    source: { kind: 'youtube', uri: 'https://youtube.com/watch?v=abcdefghijk' },
    provider: 'google-gemini',
  };

  it('processes remote media without download, inspection or local chunks, overlapping boundaries', async () => {
    const { sdk, repository, sources, media, processRemote } = remoteFixture(true);
    const savePlan = vi.spyOn(repository, 'savePlan');
    const job = await sdk.submit('alice', youtube);
    await sdk.runNext();
    const done = await sdk.get('alice', job.id);
    expect(done.status).toBe('completed');
    expect(sources.materialize).not.toHaveBeenCalled();
    expect(media.inspect).not.toHaveBeenCalled();
    expect(media.chunk).not.toHaveBeenCalled();
    const [, , plan, fingerprint] = savePlan.mock.calls[0]!;
    expect(fingerprint).toBe('remote:youtube:youtube:abcdefghijk');
    expect(plan[0]).toMatchObject({ startMs: 0, endMs: 1_000, keepEndMs: 875 });
    expect(processRemote.mock.calls.map((call) => call[1])).toEqual(plan);
    expect(processRemote.mock.calls[0]![0]).toEqual({
      uri: 'https://site/abcdefghijk',
      durationMs: 2_500,
    });
    expect(done.result?.text).toBe('remote 0\n\nremote 1\n\nremote 2');
  });

  it('transcribes Gemini URLs directly without reusing unverified audio between jobs', async () => {
    const { sdk, sources, media, processRemote } = remoteFixture(true);
    for (const owner of ['alice', 'alice']) {
      const job = await sdk.submit(owner, {
        kind: 'transcription',
        source: youtube.source,
        provider: 'google-gemini',
      });
      await sdk.runNext();
      expect((await sdk.get(owner, job.id)).status).toBe('completed');
    }
    expect(processRemote).toHaveBeenCalledTimes(6);
    expect(sources.materialize).not.toHaveBeenCalled();
    expect(media.inspect).not.toHaveBeenCalled();
  });

  it('keeps the download path when the provider declines and rejects a changed identity', async () => {
    const declined = remoteFixture(false);
    await declined.sdk.submit('alice', youtube);
    await declined.sdk.runNext();
    expect(declined.sources.materialize).toHaveBeenCalledOnce();
    expect(declined.processRemote).not.toHaveBeenCalled();

    // A download-path attempt saved byte checkpoints; a remote retry must not mix identities.
    let remote = false;
    const changed = remoteFixture(true);
    changed.provider.remoteMedia = () =>
      remote ? { uri: 'https://site/abcdefghijk', durationMs: 2_500 } : null;
    vi.mocked(changed.provider.process).mockRejectedValueOnce(new Error('local failure'));
    const job = await changed.sdk.submit('alice', youtube);
    await changed.sdk.runNext();
    expect((await changed.repository.get('alice', job.id))?.sourceFingerprint).toBe('bytes');
    remote = true;
    await changed.sdk.retry('alice', job.id);
    await changed.sdk.runNext();
    expect((await changed.sdk.get('alice', job.id)).error?.code).toBe('source_changed');
  });

  it('rejects remote media without a usable duration', async () => {
    const { sdk, provider } = remoteFixture(true);
    provider.remoteMedia = () => ({ uri: 'u', durationMs: 0 });
    const job = await sdk.submit('alice', youtube);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).error?.code).toBe('invalid_source');
  });
});
