import { MediaError } from './errors.js';
import type { Chunk, ChunkOutput, PreparedFrame, PreparedInput } from './ports.js';

export function overviewPlan(
  segments: ChunkOutput['segments'],
  durationMs: number,
  maxChunks = 10000,
): Chunk[] {
  const groups: { startMs: number; endMs: number; length: number }[] = [];
  for (const segment of segments) {
    const last = groups.at(-1);
    const length = JSON.stringify(segment).length + 1;
    if (last && (segment.startMs < last.endMs || segment.startMs === last.startMs)) {
      last.endMs = Math.max(last.endMs, segment.endMs);
      last.length += length;
    } else groups.push({ startMs: segment.startMs, endMs: segment.endMs, length });
  }
  const plan: Chunk[] = [];
  let startMs = 0,
    length = 1;
  for (const group of groups) {
    if (length + group.length > 240000) {
      if (group.startMs >= durationMs || group.length + 1 > 240000 || plan.length + 1 >= maxChunks)
        throw new MediaError(
          'media_too_large',
          'Transcript exceeds the overview budget; try detailed mode',
        );
      plan.push({ index: plan.length, startMs, endMs: group.startMs });
      startMs = group.startMs;
      length = 1;
    }
    length += group.length;
  }
  return [...plan, { index: plan.length, startMs, endMs: durationMs }];
}

export function relativeInput(
  transcript: ChunkOutput,
  frames: PreparedFrame[],
  { startMs, endMs }: Chunk,
  durationMs: number,
): PreparedInput {
  const includes = (atMs: number) =>
    atMs >= startMs && (atMs < endMs || (atMs === endMs && endMs === durationMs));
  const segmentIds: number[] = [];
  const segments = transcript.segments.flatMap((segment, index) => {
    if (!includes(segment.startMs) && !(segment.startMs < startMs && segment.endMs > startMs))
      return [];
    segmentIds.push(index);
    return [
      {
        ...segment,
        startMs: Math.max(startMs, segment.startMs) - startMs,
        endMs: Math.min(endMs, segment.endMs) - startMs,
      },
    ];
  });
  return {
    durationMs: endMs - startMs,
    segmentIds,
    frames: frames
      .filter((frame) => includes(frame.atMs))
      .map((frame) => ({ ...frame, atMs: frame.atMs - startMs })),
    transcript: {
      ...transcript,
      segments,
      timeRanges: [],
      text: transcript.segments.length
        ? segments.map((segment) => segment.text).join(' ')
        : transcript.text,
    },
  };
}
