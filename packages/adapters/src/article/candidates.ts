import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mediaInputPolicy, unreadable } from '../media-input.js';
import { runCommand } from '../run-command.js';

/** A frame offered to the writer: a small JPEG and the moment it shows. */
export interface CandidateFrame {
  /** Short label the writer uses to refer to the frame, such as `f07`. */
  id: string;
  atMs: number;
  path: string;
}

export interface CandidateOptions {
  ffmpegPath?: string;
  /** Limit for each of the two decode passes. */
  timeoutMs?: number;
}

/** Most frames the writer is shown. */
export const MAX_CANDIDATES = 40;
/** Scene score, on video sampled once per second, above which the picture counts as changed. */
const SCENE_THRESHOLD = 0.05;
/** Frames taken this long after a change, when a cross-fade or slide animation has settled. */
const SETTLE_SECONDS = 1;
/** Fewer scene changes than this means a mostly static video; fixed-interval frames are added. */
const MIN_SCENE_HITS = 6;
const FALLBACK_INTERVAL_SECONDS = 60;
const MIN_FALLBACK_FRAMES = 4;
const MAX_FALLBACK_FRAMES = 24;
/** Frames decoded for comparison before the cap; evenly thinned beyond it. */
const MAX_EXTRACTED = 240;
/** Two frames whose 64-bit difference hashes differ in at most this many bits show the same picture. */
const DUPLICATE_BITS = 6;
const HASH_WIDTH = 9;
const HASH_HEIGHT = 8;
const HASH_BYTES = HASH_WIDTH * HASH_HEIGHT;

/** Evenly picks `count` items across a list, keeping the first and the last. */
export function spread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  if (count <= 1) return items.slice(0, Math.max(0, count));
  return Array.from(
    { length: count },
    (_, index) => items[Math.round((index * (items.length - 1)) / (count - 1))]!,
  );
}

/** Difference hash of a 9x8 grayscale thumbnail: one bit per horizontally adjacent pixel pair. */
export function differenceHash(gray: Uint8Array): bigint {
  let hash = 0n;
  for (let row = 0; row < HASH_HEIGHT; row++)
    for (let column = 0; column < HASH_WIDTH - 1; column++) {
      const offset = row * HASH_WIDTH + column;
      hash = (hash << 1n) | (gray[offset]! > gray[offset + 1]! ? 1n : 0n);
    }
  return hash;
}

export function hammingDistance(a: bigint, b: bigint): number {
  let bits = 0;
  for (let difference = a ^ b; difference; difference >>= 1n) bits += Number(difference & 1n);
  return bits;
}

/**
 * Whole seconds to look at: one second after each detected change, or, when the video hardly
 * changes, also a fixed-interval sample. Sorted, unique and inside the video.
 */
export function candidateSeconds(sceneSeconds: number[], durationMs: number): number[] {
  const last = Math.max(0, Math.floor(durationMs / 1000) - 1);
  const seconds = new Set(sceneSeconds.map((second) => Math.min(last, second + SETTLE_SECONDS)));
  if (sceneSeconds.length < MIN_SCENE_HITS) {
    const count = Math.min(
      MAX_FALLBACK_FRAMES,
      Math.max(MIN_FALLBACK_FRAMES, Math.ceil(durationMs / 1000 / FALLBACK_INTERVAL_SECONDS)),
    );
    for (let index = 0; index < count; index++)
      seconds.add(Math.min(last, Math.floor(((index + 0.5) * durationMs) / 1000 / count)));
  }
  return spread(
    [...seconds].sort((a, b) => a - b),
    MAX_EXTRACTED,
  );
}

/** Drops frames that repeat an earlier kept picture, then caps the list across the video. */
export function selectDistinct<T extends { hash: bigint }>(
  frames: T[],
  limit = MAX_CANDIDATES,
): T[] {
  const kept: T[] = [];
  for (const frame of frames)
    if (!kept.some((other) => hammingDistance(other.hash, frame.hash) <= DUPLICATE_BITS))
      kept.push(frame);
  return spread(kept, limit);
}

/**
 * An ffmpeg expression that is non-zero when any of `terms` is. ffmpeg 5.1 cannot parse a flat sum
 * of more than 100 terms, so the sum is nested as a balanced binary tree: each parenthesized level
 * adds two terms and 240 terms nest eight levels deep.
 */
export function anyOf(terms: string[]): string {
  if (!terms.length) return '0';
  if (terms.length === 1) return terms[0]!;
  const middle = Math.ceil(terms.length / 2);
  return `(${anyOf(terms.slice(0, middle))}+${anyOf(terms.slice(middle))})`;
}

/**
 * One frame per second, each the frame on screen at that whole second. The default rounding picks
 * a frame up to half a second later, which is not the frame the article later renders by seeking.
 */
const SAMPLING = 'fps=1:round=up';

/**
 * Finds up to 40 distinct frames worth showing the writer. Pass one samples the video once per
 * second and lists scene changes; pass two writes the chosen seconds as JPEGs of at most 640
 * pixels together with tiny grayscale thumbnails for duplicate detection.
 */
export async function candidateFrames(
  videoPath: string,
  durationMs: number,
  directory: string,
  signal: AbortSignal,
  options: CandidateOptions = {},
): Promise<CandidateFrame[]> {
  const ffmpeg = options.ffmpegPath ?? 'ffmpeg';
  const input = ['-nostdin', '-v', 'error', '-y', ...mediaInputPolicy, '-i', videoPath, '-an'];
  const run = (args: string[]) =>
    runCommand(ffmpeg, [...input, ...args], signal, options.timeoutMs).catch((error: unknown) => {
      throw unreadable(error, 'Video');
    });
  const scenes = await run([
    '-map',
    '0:V:0',
    '-vf',
    `${SAMPLING},select='gt(scene,${SCENE_THRESHOLD})',metadata=print:file=-`,
    '-f',
    'null',
    '-',
  ]);
  const sceneSeconds = [...scenes.matchAll(/pts_time:(\d+(?:\.\d+)?)/g)].map((match) =>
    Math.round(Number(match[1])),
  );
  const seconds = candidateSeconds(sceneSeconds, durationMs);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const hashPath = join(directory, 'thumbnails.gray');
  // After `fps=1` the frame time is a whole number of seconds, and `-frame_pts` names each JPEG
  // by that number, so a missing frame cannot shift the others.
  const picked = anyOf(seconds.map((second) => `eq(t\\,${second})`));
  await run([
    '-filter_complex',
    `[0:V:0]${SAMPLING},select='${picked}',split[full][small];` +
      `[full]scale=640:640:force_original_aspect_ratio=decrease[jpeg];` +
      `[small]scale=${HASH_WIDTH}:${HASH_HEIGHT}:flags=area,format=gray[gray]`,
    '-map',
    '[jpeg]',
    '-fps_mode',
    'passthrough',
    '-frame_pts',
    '1',
    '-q:v',
    '4',
    join(directory, 'frame-%d.jpg'),
    '-map',
    '[gray]',
    '-fps_mode',
    'passthrough',
    '-f',
    'rawvideo',
    hashPath,
  ]);
  const written = (await readdir(directory))
    .map((name) => /^frame-(\d+)\.jpg$/.exec(name)?.[1])
    .filter((second): second is string => second !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
  const thumbnails = await readFile(hashPath).catch(() => Buffer.alloc(0));
  // Both outputs come from the same selected frames, in time order.
  const frames = written
    .slice(0, Math.floor(thumbnails.length / HASH_BYTES))
    .map((second, index) => ({
      second,
      hash: differenceHash(thumbnails.subarray(index * HASH_BYTES, (index + 1) * HASH_BYTES)),
    }));
  return selectDistinct(frames).map(({ second }, index) => ({
    id: `f${String(index + 1).padStart(2, '0')}`,
    atMs: second * 1000,
    path: join(directory, `frame-${second}.jpg`),
  }));
}
