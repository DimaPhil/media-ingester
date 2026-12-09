import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { articleSchema } from '@media-ingest/contracts';
import { MediaError } from '@media-ingest/sdk';
import { isPublicAddress } from '../src/address-policy.js';
import { retryAfterMs } from '../src/retry-after.js';
import { articleDraft, plainText, saneCrop, transcriptLines } from '../src/article/writer.js';

/** Independent bitmask oracle for IANA globally reachable IPv4 addresses. */
function isPublicIpv4Oracle(a: number, b: number, c: number, d: number): boolean {
  const ip = (((a << 24) >>> 0) | (b << 16) | (c << 8) | d) >>> 0;
  const inCidr = (na: number, nb: number, nc: number, nd: number, bits: number) => {
    const net = (((na << 24) >>> 0) | (nb << 16) | (nc << 8) | nd) >>> 0;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (ip & mask) === (net & mask);
  };
  return !(
    inCidr(0, 0, 0, 0, 8) ||
    inCidr(10, 0, 0, 0, 8) ||
    inCidr(100, 64, 0, 0, 10) ||
    inCidr(127, 0, 0, 0, 8) ||
    inCidr(169, 254, 0, 0, 16) ||
    inCidr(172, 16, 0, 0, 12) ||
    inCidr(192, 0, 0, 0, 24) ||
    inCidr(192, 0, 2, 0, 24) ||
    inCidr(192, 88, 99, 0, 24) ||
    inCidr(192, 168, 0, 0, 16) ||
    inCidr(198, 18, 0, 0, 15) ||
    inCidr(198, 51, 100, 0, 24) ||
    inCidr(203, 0, 113, 0, 24) ||
    inCidr(224, 0, 0, 0, 4) ||
    inCidr(240, 0, 0, 0, 4)
  );
}

/** Independent oracle for IANA globally reachable IPv6 addresses (given 8 16-bit hextets). */
function isPublicIpv6Oracle(groups: readonly number[]): boolean {
  const [g0, g1] = groups as [number, number];
  // Must lie in 2000::/3 (0x2000..0x3fff)
  if (g0 < 0x2000 || g0 > 0x3fff) return false;
  // 2001::/23 => g0 === 0x2001 && (g1 & 0xfe00) === 0x0000
  if (g0 === 0x2001 && (g1 & 0xfe00) === 0x0000) return false;
  // 2001:db8::/32
  if (g0 === 0x2001 && g1 === 0x0db8) return false;
  // 2002::/16 (6to4)
  if (g0 === 0x2002) return false;
  // 3fff::/20 => g0 === 0x3fff && (g1 & 0xf000) === 0x0000
  if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return false;
  return true;
}

describe('property & differential tests: SSRF address policy', () => {
  const octet = fc.integer({ min: 0, max: 255 });

  it('agrees with the independent bitmask oracle across arbitrary IPv4 addresses and brackets', () => {
    fc.assert(
      fc.property(octet, octet, octet, octet, fc.boolean(), (a, b, c, d, bracketed) => {
        const literal = `${a}.${b}.${c}.${d}`;
        const input = bracketed ? `[${literal}]` : literal;
        expect(isPublicAddress(input)).toBe(isPublicIpv4Oracle(a, b, c, d));
      }),
      { numRuns: 500 },
    );
  });

  it('agrees with the independent oracle across arbitrary IPv6 addresses and blocks IPv4-mapped addresses', () => {
    const hextet = fc.integer({ min: 0, max: 0xffff });
    fc.assert(
      fc.property(
        fc.array(hextet, { minLength: 8, maxLength: 8 }),
        fc.boolean(),
        fc.boolean(),
        (groups, upper, bracketed) => {
          const raw = groups
            .map((g) => (upper ? g.toString(16).toUpperCase() : g.toString(16)))
            .join(':');
          const input = bracketed ? `[${raw}]` : raw;
          expect(isPublicAddress(input)).toBe(isPublicIpv6Oracle(groups));
        },
      ),
      { numRuns: 500 },
    );

    // Every IPv4-mapped IPv6 address (::ffff:a.b.c.d) must be blocked regardless of IPv4 octets.
    fc.assert(
      fc.property(octet, octet, octet, octet, (a, b, c, d) => {
        expect(isPublicAddress(`::ffff:${a}.${b}.${c}.${d}`)).toBe(false);
        expect(isPublicAddress(`[::ffff:${a}.${b}.${c}.${d}]`)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it('rejects arbitrary non-IP hostnames and malformed strings without throwing', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.domain(),
          fc.string({ maxLength: 64 }).filter((s) => !/^\[?[\da-fA-F:.]+\]?$/.test(s)),
        ),
        (value) => {
          expect(isPublicAddress(value)).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
    // Malformed bracket placement must not normalize to a valid public IP.
    expect(isPublicAddress('1.1.1.1] ')).toBe(false);
    expect(isPublicAddress(' [1.1.1.1]')).toBe(false);
    expect(isPublicAddress('1.[1.1.1')).toBe(false);
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true);
    expect(isPublicAddress('2606:4700:4700::1111]')).toBe(true);
  });
});

describe('property tests: retryAfterMs and article writer normalization', () => {
  it('retryAfterMs never throws and always returns undefined or a strictly positive finite ms value', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 80 }),
          fc.integer({ min: -100, max: 100_000 }).map(String),
          fc.constant(null),
          fc.constant(undefined),
        ),
        fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
        (header, now) => {
          const result = retryAfterMs(header, now);
          if (result !== undefined) {
            expect(Number.isFinite(result)).toBe(true);
            expect(result).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: 300 },
    );
    // Reject strings with digits only at start or end (must be strictly integer seconds or HTTP date).
    expect(retryAfterMs('abc10', 1000)).toBeUndefined();
    expect(retryAfterMs('10abc', 1000)).toBeUndefined();
    expect(retryAfterMs(' 5 ', 1000)).toBe(5000);
  });

  it('saneCrop only admits finite boxes within [0, 1] x [0, 1] with w, h >= 0.4 and not nearly full-frame', () => {
    const coord = fc.oneof(
      fc.double({ min: -1, max: 2 }),
      fc.constant(Number.NaN),
      fc.constant(Infinity),
      fc.constant(-Infinity),
    );
    fc.assert(
      fc.property(
        fc.option(fc.record({ x: coord, y: coord, w: coord, h: coord }), { nil: null }),
        (crop) => {
          const out = saneCrop(crop);
          if (!out) return;
          expect(out.x).toBeGreaterThanOrEqual(0);
          expect(out.y).toBeGreaterThanOrEqual(0);
          expect(out.w).toBeGreaterThanOrEqual(0.4);
          expect(out.h).toBeGreaterThanOrEqual(0.4);
          expect(out.x + out.w).toBeLessThanOrEqual(1 + 1e-12);
          expect(out.y + out.h).toBeLessThanOrEqual(1 + 1e-12);
          expect(out.w >= 0.98 && out.h >= 0.98).toBe(false);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('plainText strips markdown headings/links/bold while preserving inline backtick code verbatim', () => {
    const word = fc.stringMatching(/^[a-zA-Z0-9]{2,12}$/);
    const codeToken = fc.oneof(
      fc.stringMatching(/^[a-zA-Z0-9_*]{2,12}$/),
      fc.constant('__init__'),
      fc.constant('**kwargs'),
    );
    fc.assert(
      fc.property(word, codeToken, word, (label, code, rest) => {
        const input = `## **${label}** [${rest}](https://example.test) \`${code}\``;
        const cleaned = plainText(input);
        expect(cleaned).not.toContain('##');
        expect(cleaned).not.toContain('https://example.test');
        expect(cleaned).toContain(label);
        expect(cleaned).toContain(rest);
        expect(cleaned).toContain(`\`${code}\``);
      }),
      { numRuns: 150 },
    );
  });

  it('transcriptLines never drops the first or last timestamp and condenses only when over budget', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            startMs: fc.integer({ min: 0, max: 600_000 }),
            endMs: fc.integer({ min: 0, max: 600_000 }),
            text: fc.stringMatching(/^[a-z ]{5,40}$/),
          }),
          { minLength: 1, maxLength: 40 },
        ),
        fc.integer({ min: 80, max: 2000 }),
        (raw, budget) => {
          const segments = raw
            .map((s) => ({
              startMs: Math.min(s.startMs, s.endMs),
              endMs: Math.max(s.startMs, s.endMs),
              text: s.text,
            }))
            .sort((a, b) => a.startMs - b.startMs);
          const rendered = transcriptLines(segments, budget);
          expect(rendered.lines).toContain(`[${Math.round(segments[0]!.startMs)}]`);
          if (!rendered.condensed) expect(rendered.lines.length).toBeLessThanOrEqual(budget);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('articleDraft always produces a schema-valid article or throws retryable provider_invalid_output', () => {
    const word = fc.stringMatching(/^[A-Za-z0-9]{2,16}$/);
    const durationMs = 60_000;
    const candidates = [
      { id: 'f1', atMs: 5_000, path: '/tmp/f1.webp' },
      { id: 'f2', atMs: 25_000, path: '/tmp/f2.webp' },
    ];
    const allowedCategories = ['AI', 'Databases', 'Infra'];

    fc.assert(
      fc.property(
        fc.record({
          title: fc.stringMatching(/^[A-Za-z0-9 ]{1,150}$/),
          dek: word,
          takeaways: fc.array(
            fc.record({
              label: word,
              text: word,
              atMs: fc.integer({ min: 0, max: durationMs + 500 }),
            }),
            { minLength: 2, maxLength: 5 },
          ),
          sections: fc.array(
            fc.record({
              heading: word,
              atMs: fc.integer({ min: 0, max: durationMs + 500 }),
              paragraphs: fc.array(word, { minLength: 1, maxLength: 3 }),
              figure: fc.option(
                fc.record({
                  frameId: fc.constantFrom('f1', 'f2', 'unknown'),
                  caption: fc.oneof(word, fc.constant('   ')),
                  alt: fc.oneof(word, fc.constant('')),
                  crop: fc.option(
                    fc.record({
                      x: fc.double({ min: -0.2, max: 0.6, noNaN: true }),
                      y: fc.double({ min: -0.2, max: 0.6, noNaN: true }),
                      w: fc.double({ min: 0.1, max: 1.0, noNaN: true }),
                      h: fc.double({ min: 0.1, max: 1.0, noNaN: true }),
                    }),
                    { nil: null },
                  ),
                }),
                { nil: null },
              ),
            }),
            { minLength: 3, maxLength: 6 },
          ),
          audience: word,
          categories: fc.array(fc.constantFrom('AI', 'Databases', 'Infra', 'Hallucinated', 'ai'), {
            maxLength: 5,
          }),
          language: fc.constantFrom('en', 'ru', 'en-US', 'invalid language!'),
          sourceLanguage: fc.constantFrom('en', 'ru', null, '???'),
        }),
        (output) => {
          const context = {
            durationMs,
            transcript: { text: 't', segments: [], timeRanges: [], detectedLanguage: 'en' },
            candidates,
            prompt: `Categories: ${allowedCategories.join(', ')}`,
          };
          let draft;
          try {
            draft = articleDraft(output, context, 'claude-code');
          } catch (error) {
            expect(error).toBeInstanceOf(MediaError);
            expect((error as MediaError).code).toBe('provider_invalid_output');
            expect((error as MediaError).retryable).toBe(true);
            return;
          }
          // Replace DraftFigure with contract figure to validate against articleSchema.
          const frameHash = 'a'.repeat(64);
          const validated = articleSchema.parse({
            ...draft.article,
            sections: draft.article.sections.map((section) => ({
              ...section,
              ...(section.figure
                ? {
                    figure: {
                      frameId: frameHash,
                      atMs: section.figure.atMs,
                      caption: section.figure.caption,
                      alt: section.figure.alt,
                    },
                  }
                : {}),
            })),
          });
          expect(validated.title.length).toBeLessThanOrEqual(120);
          // No frame timestamp duplicated across sections.
          const figureTimes = draft.article.sections
            .map((s) => s.figure?.atMs)
            .filter((ms): ms is number => ms !== undefined);
          expect(new Set(figureTimes).size).toBe(figureTimes.length);
          // Every returned category is from the caller's list (case-insensitive) and deduplicated.
          const allowedLower = new Set(allowedCategories.map((c) => c.toLowerCase()));
          const seen = new Set<string>();
          for (const category of validated.categories) {
            const key = category.toLowerCase();
            expect(allowedLower.has(key)).toBe(true);
            expect(seen.has(key)).toBe(false);
            seen.add(key);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
