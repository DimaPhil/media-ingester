import { describe, expect, it, vi } from 'vitest';
import type { MediaRequest } from '@media-ingest/contracts';
import {
  aggregate,
  MediaSdk,
  MemoryJobRepository,
  planChunks,
  stitchOverlap,
} from '../src/index.js';
import type { Chunk, ChunkOutput, LoudnessProfile } from '../src/index.js';
import { overviewPlan, relativeInput } from '../src/windows.js';

describe('prepared evidence windows', () => {
  const segments = [
    { startMs: 50, endMs: 100, text: 'a'.repeat(140_000) },
    { startMs: 200, endMs: 350, text: 'b'.repeat(50_000) },
    { startMs: 300, endMs: 400, text: 'c'.repeat(70_000) },
  ];

  it('uses one window for short or silent media and never splits overlapping groups', () => {
    const whole = [{ index: 0, startMs: 0, endMs: 500 }];
    expect(overviewPlan([], 500, 1)).toEqual(whole);
    expect(overviewPlan(segments.slice(0, 2), 500, 1)).toEqual(whole);
    expect(overviewPlan(segments, 500, 2)).toEqual([
      { index: 0, startMs: 0, endMs: 200 },
      { index: 1, startMs: 200, endMs: 500 },
    ]);
  });

  it('counts JSON escaping and accepts exactly the serialized character budget', () => {
    const cue = { startMs: 0, endMs: 100, text: '"\n' };
    cue.text += 'x'.repeat(240_000 - JSON.stringify([cue]).length);
    expect(overviewPlan([cue], 100, 1)).toEqual([{ index: 0, startMs: 0, endMs: 100 }]);
    expect(() => overviewPlan([cue, { startMs: 100, endMs: 100, text: 'end' }], 100)).toThrow(
      expect.objectContaining({ code: 'media_too_large' }),
    );
    expect(() => overviewPlan([{ ...cue, text: `${cue.text}x` }], 100, 1)).toThrow(
      expect.objectContaining({ code: 'media_too_large', retryable: false }),
    );
  });

  it('rejects oversized groups and excess windows instead of shortening the evidence', () => {
    const failure = expect.objectContaining({ code: 'media_too_large', retryable: false });
    expect(() => overviewPlan(segments, 500, 1)).toThrow(failure);
    expect(() =>
      overviewPlan([{ ...segments[0]!, endMs: 250 }, ...segments.slice(1)], 500, 2),
    ).toThrow(failure);
    expect(() =>
      overviewPlan([{ startMs: 0, endMs: 1, text: 'a'.repeat(240_000) }], 500, 2),
    ).toThrow(failure);
  });

  it('clips cues and assigns boundary frames exactly once without mutating evidence', () => {
    const transcript: ChunkOutput = {
      text: 'before across after',
      segments: [
        { startMs: 10, endMs: 100, text: 'before' },
        { startMs: 90, endMs: 120, text: 'across' },
        { startMs: 120, endMs: 180, text: 'after' },
      ],
      detectedLanguage: 'en',
      timeRanges: [],
    };
    const frames = [0, 99, 100, 200].map((atMs) => ({
      id: String(atMs),
      atMs,
      bytes: Uint8Array.of(atMs),
    }));
    const original = structuredClone({ transcript, frames });
    const first = relativeInput(transcript, frames, { index: 0, startMs: 0, endMs: 100 }, 200);
    const last = relativeInput(transcript, frames, { index: 1, startMs: 100, endMs: 200 }, 200);
    expect(first.frames).toEqual(frames.slice(0, 2));
    expect(first.segmentIds).toEqual([0, 1]);
    expect(last.segmentIds).toEqual([1, 2]);
    expect(first.transcript.text).toBe('before across');
    expect(last.transcript.text).toBe('across after');
    expect(first.transcript.segments.at(-1)).toEqual({ startMs: 90, endMs: 100, text: 'across' });
    expect(last.durationMs).toBe(100);
    expect(last.frames).toEqual(
      frames.slice(2).map((frame) => ({ ...frame, atMs: frame.atMs - 100 })),
    );
    expect(last.transcript.segments).toEqual([
      { startMs: 0, endMs: 20, text: 'across' },
      { startMs: 20, endMs: 80, text: 'after' },
    ]);
    expect({ transcript, frames }).toEqual(original);
  });
});

const frameMs = 20;
function profile(durationMs: number, level: (ms: number) => number): LoudnessProfile {
  return {
    frameMs,
    levels: Array.from({ length: Math.ceil(durationMs / frameMs) }, (_, index) =>
      level(index * frameMs),
    ),
  };
}
const between = (ms: number, from: number, to: number) => ms >= from && ms < to;

/** Every chunk fits the provider limit and keep ranges tile the media exactly once. */
function expectWellFormed(plan: Chunk[], durationMs: number, limitMs: number) {
  let owned = 0;
  plan.forEach((chunk, index) => {
    expect(chunk.index).toBe(index);
    expect(chunk.endMs - chunk.startMs).toBeLessThanOrEqual(limitMs);
    expect(chunk.endMs).toBeGreaterThan(chunk.startMs);
    const keepStart = chunk.keepStartMs ?? chunk.startMs;
    const keepEnd = chunk.keepEndMs ?? chunk.endMs;
    expect(keepStart).toBe(owned);
    expect(keepStart).toBeGreaterThanOrEqual(chunk.startMs);
    expect(keepEnd).toBeLessThanOrEqual(chunk.endMs);
    expect(keepEnd).toBeGreaterThan(keepStart);
    owned = keepEnd;
  });
  expect(owned).toBe(durationMs);
  expect(plan.at(-1)!.endMs).toBe(durationMs);
}

describe('pause-aware chunk planning', () => {
  it('keeps the fixed grid without a loudness profile or for single-chunk media', () => {
    expect(planChunks(2500, 1000)).toEqual([
      { index: 0, startMs: 0, endMs: 1000 },
      { index: 1, startMs: 1000, endMs: 2000 },
      { index: 2, startMs: 2000, endMs: 2500 },
    ]);
    expect(
      planChunks(
        900,
        1000,
        10,
        profile(900, () => -20),
      ),
    ).toEqual([{ index: 0, startMs: 0, endMs: 900 }]);
  });

  it('never leaves a sub-second last chunk, without exceeding the chunk limit', () => {
    // A silent 60.027 s screen capture on a 60 s provider.
    const grid = planChunks(60_027, 60_000);
    expect(grid).toEqual([
      { index: 0, startMs: 0, endMs: 30_014 },
      { index: 1, startMs: 30_014, endMs: 60_027 },
    ]);
    expectWellFormed(grid, 60_027, 60_000);
    expect(planChunks(120_500, 60_000).map((chunk) => chunk.endMs)).toEqual([
      60_000, 90_250, 120_500,
    ]);
    // A pause right at the limit would leave 200 ms; the cut moves into an earlier pause.
    const loudness = profile(60_200, (ms) =>
      between(ms, 50_000, 50_400) || between(ms, 59_800, 60_200) ? -Infinity : -20,
    );
    const paused = planChunks(60_200, 60_000, 100, loudness);
    expect(paused.map((chunk) => [chunk.startMs, chunk.endMs])).toEqual([
      [0, 50_200],
      [50_200, 60_200],
    ]);
    expectWellFormed(paused, 60_200, 60_000);
  });

  it('cuts in the middle of a pause near the chunk limit', () => {
    const loudness = profile(150_000, (ms) =>
      between(ms, 52_000, 52_600) || between(ms, 100_000, 100_400) ? -Infinity : -20,
    );
    const plan = planChunks(150_000, 60_000, 100, loudness);
    expect(plan).toEqual([
      { index: 0, startMs: 0, endMs: 52_300 },
      { index: 1, startMs: 52_300, endMs: 100_200 },
      { index: 2, startMs: 100_200, endMs: 150_000 },
    ]);
    expectWellFormed(plan, 150_000, 60_000);
  });

  it('ignores pauses before the search window and finds pauses relative to a noise floor', () => {
    // A long early pause is too far from the limit; the late one is 14 dB under the speech.
    const loudness = profile(100_000, (ms) =>
      between(ms, 20_000, 25_000) ? -60 : between(ms, 50_000, 50_400) ? -32 : -18,
    );
    const plan = planChunks(100_000, 60_000, 100, loudness);
    expect(plan[0]!.endMs).toBe(50_200);
    expectWellFormed(plan, 100_000, 60_000);
  });

  it('overlaps neighbors and assigns keep ranges where speech never pauses', () => {
    const plan = planChunks(
      150_000,
      60_000,
      100,
      profile(150_000, () => -20),
    );
    expect(plan).toEqual([
      { index: 0, startMs: 0, endMs: 60_000, keepEndMs: 58_000 },
      { index: 1, startMs: 56_000, endMs: 116_000, keepStartMs: 58_000, keepEndMs: 114_000 },
      { index: 2, startMs: 112_000, endMs: 150_000, keepStartMs: 114_000 },
    ]);
    expectWellFormed(plan, 150_000, 60_000);
  });

  it('produces well-formed plans for arbitrary loudness, including short profiles', () => {
    let seed = 7;
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    for (let run = 0; run < 200; run++) {
      const limitMs = [1000, 55_000, 60_000, 600_000][run % 4]!;
      const durationMs = Math.round(limitMs * (1 + random() * 6));
      const levels = Array.from({ length: Math.ceil((durationMs * random()) / frameMs) }, () =>
        random() < 0.05 ? -Infinity : -10 - random() * 50,
      );
      expectWellFormed(
        planChunks(durationMs, limitMs, 10_000, { frameMs, levels }),
        durationMs,
        limitMs,
      );
    }
  });

  it('enforces the chunk limit and rejects invalid frame timing', () => {
    const loudness = profile(10_000, () => -20);
    expect(() => planChunks(10_000, 1000, 3, loudness)).toThrow('chunk limit');
    expect(() => planChunks(10_000, 1000, 100, { frameMs: 0, levels: [] })).toThrow('positive');
  });
});

describe('overlap stitching', () => {
  it('cuts both transcripts at the shared run and drops partial edge words', () => {
    expect(
      stitchOverlap('we will go to the market tomor', 'go to the market tomorrow morning'),
    ).toEqual(['we will go to the market', 'tomorrow morning']);
    expect(stitchOverlap('Hello, World! Fine day', 'hello world fine day today')).toEqual([
      'Hello, World! Fine day',
      'today',
    ]);
  });

  it('keeps both texts whole when no trusted run is shared', () => {
    expect(stitchOverlap('one two three', 'two three four')).toEqual([
      'one two three',
      'two three four',
    ]);
    expect(stitchOverlap('', 'anything at all')).toEqual(['', 'anything at all']);
  });
});

describe('aggregation of overlapped chunks', () => {
  const plan: Chunk[] = [
    { index: 0, startMs: 0, endMs: 60_000, keepEndMs: 58_000 },
    { index: 1, startMs: 56_000, endMs: 100_000, keepStartMs: 58_000 },
  ];
  const outputs: Record<string, ChunkOutput> = {
    '0': {
      text: 'we will go to the market tomor',
      segments: [
        { startMs: 0, endMs: 50_000, text: 'we will' },
        { startMs: 57_000, endMs: 60_000, text: 'go to the market tomor' },
      ],
      timeRanges: [{ startMs: 57_500, endMs: 59_500, label: 'late' }],
      detectedLanguage: 'en',
    },
    '1': {
      text: 'go to the market tomorrow morning',
      segments: [
        { startMs: 0, endMs: 1_500, text: 'go to the' },
        { startMs: 1_500, endMs: 6_000, text: 'market tomorrow morning' },
      ],
      timeRanges: [{ startMs: 1_000, endMs: 3_000, label: 'kept' }],
      detectedLanguage: 'en',
    },
  };

  it('stitches transcription text and keeps each timed item in exactly one chunk', () => {
    const request: MediaRequest = {
      kind: 'transcription',
      source: { kind: 'http', uri: 'https://example.test/a' },
      provider: 'codex',
      model: 'm',
    };
    const result = aggregate(plan, outputs, request);
    expect(result.text).toBe('we will go to the market tomorrow morning');
    expect(result.segments.map((segment) => [segment.startMs, segment.text])).toEqual([
      [0, 'we will'],
      [57_500, 'market tomorrow morning'],
    ]);
    expect(result.timeRanges.map((range) => range.label)).toEqual(['kept']);
  });

  it('leaves understanding prose unstitched', () => {
    const request: MediaRequest = {
      kind: 'understanding',
      source: { kind: 'http', uri: 'https://example.test/a' },
      provider: 'codex',
      model: 'm',
      prompt: 'describe',
    };
    expect(aggregate(plan, outputs, request).text).toBe(
      'we will go to the market tomor\n\ngo to the market tomorrow morning',
    );
  });
});

describe('worker boundary analysis and source selection', () => {
  function fixture(durationMs: number, sourceMedia: 'audio' | 'video') {
    const repository = new MemoryJobRepository();
    const sources = {
      resolve: vi.fn(async (source: MediaRequest['source']) => ({
        source,
        fileName: 'input',
        metadata: {},
      })),
      materialize: vi.fn(async () => ({ uri: 'input', fileName: 'input', fingerprint: 'v1' })),
    };
    const media = {
      inspect: vi.fn(async () => ({ durationMs, hasAudio: true, hasVideo: true })),
      chunk: vi.fn(async () => ({ uri: 'chunk', fileName: 'chunk', fingerprint: 'c' })),
      loudness: vi.fn(async () =>
        // The pause crosses the 2 s limit, so only its eligible part is centered.
        profile(durationMs, (ms) => (between(ms, 1_700, 2_100) ? -Infinity : -20)),
      ),
      cleanup: vi.fn(async () => {}),
    };
    const provider = {
      resolveModel: () => 'model',
      chunkDurationMs: () => 2_000,
      sourceMedia: vi.fn(() => sourceMedia),
      process: vi.fn(async (): Promise<ChunkOutput> => ({
        text: 'words',
        segments: [],
        timeRanges: [],
        detectedLanguage: null,
      })),
    };
    return { sdk: new MediaSdk({ repository, sources, media, provider }), sources, media };
  }
  const request: MediaRequest = {
    kind: 'transcription',
    source: { kind: 'http', uri: 'https://example.test/a' },
    provider: 'openai',
  };

  it('requests audio-only sources and plans boundaries from measured pauses', async () => {
    const { sdk, sources, media } = fixture(3_000, 'audio');
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect(sources.materialize.mock.calls[0]).toHaveLength(3);
    expect((sources.materialize.mock.calls[0] as unknown[])[2]).toEqual({ audioOnly: true });
    expect(media.loudness).toHaveBeenCalledOnce();
    expect(media.chunk.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      { index: 0, startMs: 0, endMs: 1_850 },
      { index: 1, startMs: 1_850, endMs: 3_000 },
    ]);
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
  });

  it('keeps full sources for video providers and skips analysis for single-chunk media', async () => {
    const { sdk, sources, media } = fixture(1_500, 'video');
    await sdk.submit('alice', {
      kind: 'understanding',
      source: request.source,
      provider: 'google-gemini',
      prompt: 'Describe the video',
    });
    await sdk.runNext();
    expect(sources.materialize).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
    );
    expect(media.loudness).not.toHaveBeenCalled();
  });
});
