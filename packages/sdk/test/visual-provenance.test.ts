import { expect, it } from 'vitest';
import { aggregate, planChunks } from '../src/chunks.js';

const request = {
  kind: 'understanding',
  provider: 'codex',
  mode: 'detailed',
  model: 'fixture',
  source: { kind: 'local_file', uri: '/clip.mp4' },
  prompt: 'Describe the clip',
} as const;
const plan = planChunks(65_000, 60_000);
const chunk = (count: number, version = '1') => ({
  text: 'Blue',
  segments: [],
  timeRanges: [],
  detectedLanguage: null,
  provenance: { frameIntervalMs: 5000, visuals: { strategy: 'periodic' as const, count, version } },
});

it('sums sampled frames across unequal windows without changing checkpoints', () => {
  const first = chunk(12);
  expect(aggregate(plan, { 0: first, 1: chunk(1) }, request).provenance).toEqual(
    chunk(13).provenance,
  );
  expect(first.provenance.visuals.count).toBe(12);
});

it('rejects inconsistent sampler versions', () => {
  expect(() => aggregate(plan, { 0: chunk(12), 1: chunk(1, '2') }, request)).toThrowError(
    expect.objectContaining({ code: 'inconsistent_provenance' }),
  );
});
