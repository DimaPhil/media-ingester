import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  jobSchema,
  resultSchema,
  type ChunkedRequest,
  type ResolvedSource,
} from '@media-ingest/contracts';
import { digest, mediaIdentity, outputDigest } from '../src/cache.js';
import {
  aggregate,
  assertChunkPlanInvariants,
  assertJobRecordInvariants,
  describeFailure,
  jobView,
  joinTranslation,
  MediaError,
  planChunks,
  sanitizeDetails,
  stitchOverlap,
  translationPieces,
  translationSourceHash,
  type Chunk,
  type ChunkOutput,
  type JobRecord,
  type LoudnessProfile,
} from '../src/index.js';

function baseJobRecord(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    id: randomUUID(),
    ownerId: 'alice',
    request: {
      kind: 'transcription',
      provider: 'openai',
      model: 'gpt-4o-transcribe',
      source: { kind: 'http', uri: 'https://example.test/a.mp3' },
    },
    status: 'queued',
    stage: 'queued',
    createdAt: now,
    updatedAt: now,
    completedChunks: 0,
    totalChunks: 0,
    attempt: 0,
    result: null,
    error: null,
    plan: null,
    sourceFingerprint: null,
    chunks: {},
    leaseToken: null,
    leaseExpiresAt: null,
    ...overrides,
  };
}

describe('property-based tests: chunk planning, stitching, and aggregation', () => {
  const loudnessArb = (durationMs: number): fc.Arbitrary<LoudnessProfile | undefined> =>
    fc.option(
      fc.integer({ min: 20, max: 500 }).chain((frameMs) => {
        const maxFrames = Math.min(400, Math.ceil(durationMs / frameMs) + 5);
        return fc
          .array(
            fc.oneof(
              fc.double({ min: -90, max: 0, noNaN: true }),
              fc.constant(-Infinity),
              fc.constant(Number.NaN),
            ),
            { minLength: 0, maxLength: maxFrames },
          )
          .map((levels) => ({ frameMs, levels }));
      }),
      { nil: undefined },
    );

  it('planChunks always produces a contiguous, bounded, gap-free keep partition', () => {
    fc.assert(
      fc.property(
        fc
          .record({
            durationMs: fc.integer({ min: 1, max: 120_000 }),
            chunkDurationMs: fc.integer({ min: 200, max: 30_000 }),
          })
          .chain(({ durationMs, chunkDurationMs }) =>
            loudnessArb(durationMs).map((loudness) => ({ durationMs, chunkDurationMs, loudness })),
          ),
        ({ durationMs, chunkDurationMs, loudness }) => {
          const plan = planChunks(durationMs, chunkDurationMs, 1000, loudness);
          assertChunkPlanInvariants(plan, durationMs, chunkDurationMs);
          expect(plan[0]!.startMs).toBe(0);
          expect(plan.at(-1)!.endMs).toBe(durationMs);
          // Determinism: identical inputs always produce an identical plan.
          expect(planChunks(durationMs, chunkDurationMs, 1000, loudness)).toEqual(plan);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('stitchOverlap never drops non-overlap text and removes duplicated shared runs of >= 3 words', () => {
    const word = fc.stringMatching(/^[a-z]{2,8}$/);
    fc.assert(
      fc.property(
        fc.array(word, { minLength: 1, maxLength: 10 }),
        fc.array(word, { minLength: 3, maxLength: 8 }),
        fc.array(word, { minLength: 1, maxLength: 10 }),
        (prefix, shared, suffix) => {
          const before = [...prefix, ...shared].join(' ');
          const after = [...shared, ...suffix].join(' ');
          const [left, right] = stitchOverlap(before, after);
          expect(before.startsWith(left)).toBe(true);
          expect(after.endsWith(right)).toBe(true);
          // Rejoined result starts with prefix, ends with suffix, and is no longer than naive concat.
          const joined = [left, right].filter(Boolean).join(' ');
          expect(joined.length).toBeLessThanOrEqual(`${before} ${after}`.length);
          expect(joined.startsWith(prefix.join(' '))).toBe(true);
          expect(joined.endsWith(suffix.join(' '))).toBe(true);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('aggregate always yields a schema-valid sorted result with every segment within [0, durationMs]', () => {
    const request: ChunkedRequest = {
      kind: 'transcription',
      provider: 'openai',
      model: 'gpt-4o-transcribe',
      source: { kind: 'http', uri: 'https://example.test/a.mp3' },
    };
    fc.assert(
      fc.property(
        fc
          .record({
            durationMs: fc.integer({ min: 1_000, max: 40_000 }),
            chunkDurationMs: fc.integer({ min: 1_000, max: 10_000 }),
            withOverlap: fc.boolean(),
          })
          .chain(({ durationMs, chunkDurationMs, withOverlap }) => {
            const plan = planChunks(
              durationMs,
              chunkDurationMs,
              100,
              withOverlap ? { frameMs: 100, levels: [] } : undefined,
            );
            const outputsArb = fc.tuple(
              ...plan.map((chunk: Chunk) => {
                const span = chunk.endMs - chunk.startMs;
                const segArb = fc
                  .tuple(fc.integer({ min: 0, max: span }), fc.integer({ min: 0, max: span }))
                  .map(([a, b]) => ({
                    startMs: Math.min(a, b),
                    endMs: Math.max(a, b),
                    text: 'word',
                  }));
                return fc.record({
                  text: fc.string({ minLength: 0, maxLength: 40 }),
                  segments: fc.array(segArb, { maxLength: 4 }),
                  timeRanges: fc.array(
                    segArb.map(({ startMs, endMs }) => ({ startMs, endMs })),
                    { maxLength: 3 },
                  ),
                  detectedLanguage: fc.constantFrom('en', 'ru', null),
                });
              }),
            );
            return outputsArb.map((list) => ({ durationMs, plan, list }));
          }),
        ({ durationMs, plan, list }) => {
          const outputs: Record<string, ChunkOutput> = {};
          for (let i = 0; i < plan.length; i++) outputs[String(plan[i]!.index)] = list[i]!;
          const result = aggregate(plan, outputs, request);
          expect(resultSchema.safeParse(result).success).toBe(true);
          for (let i = 1; i < result.segments.length; i++)
            expect(result.segments[i]!.startMs).toBeGreaterThanOrEqual(
              result.segments[i - 1]!.startMs,
            );
          for (const segment of result.segments) {
            expect(segment.startMs).toBeGreaterThanOrEqual(0);
            expect(segment.endMs).toBeLessThanOrEqual(durationMs);
          }
          for (let i = 1; i < result.timeRanges.length; i++)
            expect(result.timeRanges[i]!.startMs).toBeGreaterThanOrEqual(
              result.timeRanges[i - 1]!.startMs,
            );
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('property-based tests: translation piece splitting', () => {
  it('always terminates, bounds every piece to maxChars, preserves UTF-16 well-formedness and non-whitespace tokens', () => {
    const pieceTextArb = fc
      .array(
        fc.oneof(
          fc.stringMatching(/^[a-zA-Z0-9.,!?]+$/),
          fc.constant('😀'),
          fc.constant('第一句话。'),
          fc.constant(' '),
          fc.constant('\n'),
          fc.constant('\n\n'),
        ),
        { minLength: 0, maxLength: 60 },
      )
      .map((parts) => parts.join(''));

    fc.assert(
      fc.property(pieceTextArb, fc.integer({ min: 2, max: 40 }), (text, maxChars) => {
        const pieces = translationPieces(text, maxChars);
        if (!text.trim()) {
          expect(pieces).toEqual([]);
          return;
        }
        expect(pieces.length).toBeGreaterThan(0);
        for (const piece of pieces) {
          expect(piece.text.length).toBeGreaterThan(0);
          expect(piece.text.length).toBeLessThanOrEqual(maxChars);
          expect(piece.text.isWellFormed()).toBe(true);
        }
        expect(pieces.at(-1)!.separator).toBe('');
        // Identity join preserves all non-whitespace characters in order.
        const joined = joinTranslation(
          pieces,
          pieces.map((p) => p.text),
        );
        expect(joined.replace(/\s+/g, '')).toBe(text.replace(/\s+/g, ''));
        // Hash is deterministic.
        expect(translationSourceHash(pieces)).toBe(translationSourceHash(pieces));
      }),
      { numRuns: 200 },
    );
  });

  it('rejects maxChars < 2 or non-integer values to prevent surrogate-pair infinite loops', () => {
    for (const invalid of [-5, 0, 1, 2.5, Number.NaN, Infinity]) {
      expect(() => translationPieces('😀😀', invalid)).toThrowError(
        expect.objectContaining({ code: 'invalid_configuration' }),
      );
    }
    // Edge boundaries killed by mutation testing: trimmed translated pieces, CJK sentence followed
    // by non-CJK text, exact maxChars CJK sentence end, and paragraph cut right at floor.
    const pieces = translationPieces('第一。abcdef', 6);
    expect(pieces[0]).toEqual({ text: '第一。', separator: ' ' });
    expect(joinTranslation(pieces, ['  One.  ', '  Two.  '])).toBe('One. Two.');
    expect(translationPieces('ab。def', 3)).toEqual([
      { text: 'ab。', separator: ' ' },
      { text: 'def', separator: '' },
    ]);
    expect(translationPieces('abcd\n\nefghij', 8)).toEqual([
      { text: 'abcd', separator: '\n\n' },
      { text: 'efghij', separator: '' },
    ]);
  });
});

describe('property-based tests: result cache equivalence and security sanitization', () => {
  it('hashes canonical objects while preserving exact hints and ordered inputs', () => {
    fc.assert(
      fc.property(fc.string(), fc.jsonValue(), (prompt, settings) => {
        const key = digest({ prompt, settings });
        expect(key).toMatch(/^[0-9a-f]{64}$/);
        expect(digest({ settings, prompt })).toBe(key);
        expect(digest({ settings, prompt: `${prompt} ` })).not.toBe(key);
        expect(digest([prompt, null])).not.toBe(digest([null, prompt]));
      }),
    );
  });

  it('binds ordered preview times and hashes but not private storage paths', () => {
    const first = { ref: 'private/a', id: 'a', sha256: digest('a'), sizeBytes: 1, atMs: 1 };
    const second = { ...first, id: 'b', atMs: 2, sha256: digest('b') };
    const key = outputDigest({ version: 1, blobs: [first, second] });
    expect(outputDigest({ version: 1, blobs: [{ ...first, ref: 'private/c' }, second] })).toBe(key);
    for (const blobs of [
      [second, first],
      [{ ...first, atMs: 0 }, second],
      [{ ...first, sha256: digest('c') }, second],
    ]) {
      expect(outputDigest({ version: 1, blobs })).not.toBe(key);
    }
  });

  it('scopes stable IDs to adapters, hashes locators, and identifies uploads by verified bytes', () => {
    const identity = (
      kind: ResolvedSource['source']['kind'],
      uri: string,
      metadata: ResolvedSource['metadata'] = {},
      fingerprint = digest('bytes'),
    ) => mediaIdentity({ source: { kind, uri }, fileName: 'media', metadata }, fingerprint);
    const site = { mediaId: 'abc', downloadProvider: 'youtube' };
    const original = identity('youtube', 'https://youtu.be/abc', site);
    expect(identity('youtube', 'https://youtube.com/watch?v=abc', site)).toEqual(original);
    expect(identity('instagram', 'https://instagram.com/p/abc', site)).not.toEqual(original);
    expect(
      identity('youtube', 'https://youtu.be/abc', { ...site, downloadProvider: 'other' }),
    ).not.toEqual(original);
    const url = 'https://example.test/media';
    expect(identity('http', url)).not.toEqual(identity('http', `${url}2`));
    expect(identity('http', url).sourceKey).not.toContain(url);
    expect(identity('upload', 'one')).toEqual(identity('upload', 'two'));
    expect(identity('upload', 'one')).not.toEqual(identity('upload', 'one', {}, digest('changed')));
  });

  it('sanitizeDetails drops every URL-shaped value, non-finite number, and nested object', () => {
    const scheme = fc.constantFrom('http', 'https', 'postgres', 'ftp', 'file');
    const urlArb = fc
      .tuple(scheme, fc.stringMatching(/^[a-z0-9._:@/?&=-]{1,40}$/))
      .map(([s, rest]) => `${s}://${rest}`);

    fc.assert(
      fc.property(
        fc.dictionary(
          fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9_.]{0,20}$/),
          fc.oneof(
            urlArb,
            fc.string({ maxLength: 300 }),
            fc.double(),
            fc.boolean(),
            fc.constant(null),
            fc.constant({ nested: 'secret' }),
          ),
          { maxKeys: 40 },
        ),
        (raw) => {
          const clean = sanitizeDetails(raw);
          if (!clean) return;
          expect(Object.keys(clean).length).toBeLessThanOrEqual(24);
          for (const value of Object.values(clean)) {
            if (typeof value === 'string') {
              expect(value.length).toBeLessThanOrEqual(200);
              expect(value).not.toMatch(/[a-z][a-z\d+.-]*:\/\//i);
            } else if (typeof value === 'number') {
              expect(Number.isFinite(value)).toBe(true);
            } else {
              expect(typeof value === 'boolean' || value === null).toBe(true);
            }
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('describeFailure never leaks arbitrary non-MediaError messages and jobView always parses against jobSchema', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 8, maxLength: 60 }).map((secret) => `SECRET_TOKEN_${secret}`),
        (secret) => {
          const failure = describeFailure(new Error(`boom ${secret} https://user:pass@host/x`), {
            stage: 'processing',
            secretUrl: `https://example.test/?token=${secret}`,
          });
          const serialized = JSON.stringify(failure);
          expect(serialized).not.toContain(secret);
          expect(serialized).not.toContain('https://');
          const view = jobView(
            baseJobRecord({
              status: 'failed',
              stage: 'failed',
              error: failure,
              attempt: 1,
            }),
            ['google-gemini'],
          );
          expect(jobSchema.safeParse(view).success).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('runtime invariants: assertJobRecordInvariants rejects illegal states', () => {
  it('accepts valid queued, running, completed, and failed states and rejects illegal combinations', () => {
    const queued = baseJobRecord();
    expect(() => assertJobRecordInvariants(queued)).not.toThrow();

    const running = baseJobRecord({
      status: 'running',
      stage: 'processing',
      attempt: 1,
      leaseToken: randomUUID(),
      leaseExpiresAt: 5000,
    });
    expect(() => assertJobRecordInvariants(running)).not.toThrow();

    const result = {
      kind: 'transcription' as const,
      provider: 'openai' as const,
      model: 'gpt-4o-transcribe',
      text: 'done',
      segments: [],
      timeRanges: [],
      detectedLanguage: 'en',
    };
    const completed = baseJobRecord({
      status: 'completed',
      stage: 'completed',
      attempt: 1,
      result,
    });
    expect(() => assertJobRecordInvariants(completed)).not.toThrow();

    const failed = baseJobRecord({
      status: 'failed',
      stage: 'failed',
      attempt: 1,
      error: { code: 'provider_timeout', message: 'timed out', retryable: true },
    });
    expect(() => assertJobRecordInvariants(failed)).not.toThrow();

    const illegalStates: JobRecord[] = [
      // Running without lease
      { ...running, leaseToken: null },
      { ...running, leaseExpiresAt: null },
      { ...running, attempt: 0 },
      { ...running, stage: 'queued' },
      // Queued with lease, result, error, or running stage
      { ...queued, leaseToken: randomUUID(), leaseExpiresAt: 100 },
      { ...queued, result },
      { ...queued, error: failed.error },
      { ...queued, stage: 'processing' },
      // Completed without result, with error, or with lease
      { ...completed, result: null },
      { ...completed, error: failed.error },
      { ...completed, leaseToken: randomUUID(), leaseExpiresAt: 100 },
      { ...completed, stage: 'processing' },
      // Failed without error or with lease
      { ...failed, error: null },
      { ...failed, leaseToken: randomUUID(), leaseExpiresAt: 100 },
      { ...failed, stage: 'processing' },
      // Inconsistent chunk counts / plan
      { ...running, completedChunks: 2, totalChunks: 1 },
      { ...running, plan: [{ index: 0, startMs: 0, endMs: 1000 }], totalChunks: 2 },
      {
        ...running,
        plan: [{ index: 0, startMs: 0, endMs: 1000 }],
        totalChunks: 1,
        completedChunks: 1,
      },
    ];
    for (const illegal of illegalStates) {
      expect(() => assertJobRecordInvariants(illegal)).toThrow(MediaError);
    }
    expect(() => assertJobRecordInvariants({ ...running, interruptedAttempts: -1 })).toThrow(
      MediaError,
    );
    expect(() => assertJobRecordInvariants({ ...running, attempt: 1.5 })).toThrow(MediaError);
    expect(() => assertJobRecordInvariants({ ...running, leaseExpiresAt: Number.NaN })).toThrow(
      MediaError,
    );
  });

  it('assertChunkPlanInvariants rejects empty, misindexed, out-of-bounds, oversized, and gapped plans', () => {
    expect(() => assertChunkPlanInvariants([])).toThrow(MediaError);
    // Misindexed chunk
    expect(() =>
      assertChunkPlanInvariants([{ index: 1, startMs: 0, endMs: 1000 }], 1000, 1000),
    ).toThrow(MediaError);
    // Negative start / zero-length / reversed span
    expect(() =>
      assertChunkPlanInvariants([{ index: 0, startMs: -1, endMs: 1000 }], 1000, 1000),
    ).toThrow(MediaError);
    expect(() =>
      assertChunkPlanInvariants([{ index: 0, startMs: 500, endMs: 500 }], 1000, 1000),
    ).toThrow(MediaError);
    // Exceeds durationMs or chunkDurationMs
    expect(() =>
      assertChunkPlanInvariants([{ index: 0, startMs: 0, endMs: 1200 }], 1000, 2000),
    ).toThrow(MediaError);
    expect(() =>
      assertChunkPlanInvariants([{ index: 0, startMs: 0, endMs: 1200 }], 2000, 1000),
    ).toThrow(MediaError);
    // Keep range outside chunk span or inverted
    expect(() =>
      assertChunkPlanInvariants(
        [{ index: 0, startMs: 0, endMs: 1000, keepStartMs: 500, keepEndMs: 500 }],
        1000,
        1000,
      ),
    ).toThrow(MediaError);
    expect(() =>
      assertChunkPlanInvariants(
        [{ index: 0, startMs: 100, endMs: 1000, keepStartMs: 50, keepEndMs: 1000 }],
        1000,
        1000,
      ),
    ).toThrow(MediaError);
    expect(() =>
      assertChunkPlanInvariants(
        [{ index: 0, startMs: 0, endMs: 1000, keepStartMs: 0, keepEndMs: 1100 }],
        1000,
        1000,
      ),
    ).toThrow(MediaError);
    // Gap between chunks or not ending at durationMs
    expect(() =>
      assertChunkPlanInvariants(
        [
          { index: 0, startMs: 0, endMs: 500 },
          { index: 1, startMs: 600, endMs: 1000 },
        ],
        1000,
        1000,
      ),
    ).toThrow(MediaError);
    expect(() =>
      assertChunkPlanInvariants([{ index: 0, startMs: 0, endMs: 800 }], 1000, 1000),
    ).toThrow(MediaError);
    // Non-finite boundaries
    expect(() =>
      assertChunkPlanInvariants([{ index: 0, startMs: 0, endMs: Infinity }], 1000, 1000),
    ).toThrow(MediaError);
  });
});
