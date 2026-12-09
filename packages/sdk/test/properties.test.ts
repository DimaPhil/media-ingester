import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  jobSchema,
  resultSchema,
  type ChunkedRequest,
  type MediaRequest,
  type ProcessedMedia,
} from '@media-ingest/contracts';
import {
  aggregate,
  assertChunkPlanInvariants,
  assertJobRecordInvariants,
  describeFailure,
  findReusableResult,
  jobView,
  joinTranslation,
  MediaError,
  planChunks,
  resultCacheKey,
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
    requestHash: 'hash-1',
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
  const sourceArb = fc.record({
    kind: fc.constantFrom<'http' | 'youtube' | 'upload'>('http', 'youtube', 'upload'),
    uri: fc.constant('https://example.test/media'),
  });
  const transcriptionArb = fc.record({
    kind: fc.constant('transcription' as const),
    provider: fc.constantFrom<'openai' | 'google-gemini' | 'local'>(
      'openai',
      'google-gemini',
      'local',
    ),
    source: sourceArb,
    model: fc.option(fc.constantFrom('m1', 'm2'), { nil: undefined }),
    prompt: fc.option(fc.string({ minLength: 1, maxLength: 20 }), { nil: undefined }),
    inputLanguage: fc.option(fc.constantFrom('en', 'ru'), { nil: undefined }),
    targetLanguage: fc.option(fc.constantFrom('en', 'fr'), { nil: undefined }),
  });

  it('transcription cache key is invariant under prompt changes while understanding requires exact prompt', () => {
    fc.assert(
      fc.property(
        transcriptionArb,
        fc.string({ minLength: 1, maxLength: 30 }),
        fc.string({ minLength: 1, maxLength: 30 }),
        (req, p1, p2) => {
          expect(resultCacheKey({ ...req, prompt: p1 })).toBe(
            resultCacheKey({ ...req, prompt: p2 }),
          );
          const u1: MediaRequest = {
            kind: 'understanding',
            provider: 'google-gemini',
            source: req.source,
            prompt: p1,
            model: req.model,
          };
          const u2: MediaRequest = { ...u1, prompt: p2 };
          expect(resultCacheKey(u1) === resultCacheKey(u2)).toBe(p1 === p2);
          const candidate: ProcessedMedia = {
            id: randomUUID(),
            mediaId: 'm-1',
            request: u1,
            fingerprint: 'fp',
            media: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            completedAt: '2026-01-01T00:00:00.000Z',
            result: {
              kind: 'understanding',
              text: 'ok',
              segments: [],
              timeRanges: [],
              detectedLanguage: null,
              provider: 'google-gemini',
              model: req.model ?? 'default',
            },
          };
          expect(findReusableResult(u2, [candidate]) !== undefined).toBe(p1 === p2);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('enforces site-kind, downloadProvider, and article-vs-chunked cache key boundaries', () => {
    const articleReq: MediaRequest = {
      kind: 'article',
      provider: 'claude-code',
      source: { kind: 'youtube', uri: 'https://youtu.be/abc' },
      prompt: 'Write',
    };
    const understandingReq: MediaRequest = {
      kind: 'understanding',
      provider: 'claude-code',
      source: { kind: 'youtube', uri: 'https://youtu.be/abc' },
      prompt: 'Write',
    };
    expect(resultCacheKey(articleReq)).not.toBe(resultCacheKey(understandingReq));
    expect(JSON.parse(resultCacheKey(articleReq))).toHaveLength(6);

    const makeCandidate = (
      sourceKind: 'youtube' | 'instagram',
      downloadProvider: string | undefined,
      withMedia = true,
    ): ProcessedMedia => ({
      id: randomUUID(),
      mediaId: 'same-id',
      request: { ...understandingReq, source: { kind: sourceKind, uri: 'https://example.test/x' } },
      fingerprint: 'fp',
      media: withMedia
        ? {
            source: {
              source: { kind: sourceKind, uri: 'https://example.test/x' },
              fileName: 'x.mp4',
              metadata: downloadProvider ? { downloadProvider } : {},
            },
            inspection: { durationMs: 1000, hasAudio: true, hasVideo: true },
          }
        : null,
      createdAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:00.000Z',
      result: {
        kind: 'understanding',
        text: 'ok',
        segments: [],
        timeRanges: [],
        detectedLanguage: null,
        provider: 'claude-code',
        model: 'sonnet',
      },
    });
    const site = {
      source: understandingReq.source,
      fileName: 'x.mp4',
      metadata: { downloadProvider: 'youtube' },
    };
    // Same downloadProvider but different source kind -> must NOT reuse.
    expect(
      findReusableResult(understandingReq, [makeCandidate('instagram', 'youtube')], site),
    ).toBeUndefined();
    // Same source kind but different downloadProvider -> must NOT reuse.
    expect(
      findReusableResult(understandingReq, [makeCandidate('youtube', 'vimeo')], site),
    ).toBeUndefined();
    // Same source kind with null media metadata -> must NOT reuse when site demands downloadProvider.
    expect(
      findReusableResult(understandingReq, [makeCandidate('youtube', undefined, false)], site),
    ).toBeUndefined();
    // Both source kind and downloadProvider match -> MUST reuse.
    expect(
      findReusableResult(understandingReq, [makeCandidate('youtube', 'youtube')], site),
    ).toBeDefined();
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
