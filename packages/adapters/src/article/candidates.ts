import { mkdir, readFile, rm, stat } from 'node:fs/promises';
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
  /** Limit for each ffmpeg run: the keyframe copy, a scene pass or one frame. */
  timeoutMs?: number;
}

/** Most frames the writer is shown. */
export const MAX_CANDIDATES = 40;
export const SCENE_LONG_SIDE = 1280;
export const sceneScale = `scale='min(iw,${SCENE_LONG_SIDE})':'min(ih,${SCENE_LONG_SIDE})':force_original_aspect_ratio=decrease`;

/** Claude encodes each JPEG separately. Reserve 2 MiB of the 10 MiB CLI input for text and JSON. */
export function fitSceneBudget<T extends { size: number }>(frames: T[]): T[] {
  for (let count = frames.length; count > 0; count--) {
    const selected = spread(frames, count);
    const encoded = selected.reduce((sum, frame) => sum + 4 * Math.ceil(frame.size / 3), 0);
    if (encoded <= 8 * 1024 * 1024) return selected;
  }
  return [];
}

/** Scene score between two sampled frames above which the picture counts as changed. */
const SCENE_THRESHOLD = 0.05;
/**
 * Keyframes at most this far apart on average are the samples compared for scene changes; they
 * decode without the frames between them. Sparser video is sampled once per second instead.
 */
const MAX_KEYFRAME_GAP_SECONDS = 10;
/** Candidate frames decoded at the same time, each by its own seek. */
const FRAME_CONCURRENCY = 4;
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

/** One frame per second, for video whose keyframes are too far apart to stand in for samples. */
const SAMPLING = 'fps=1:round=up,';

/**
 * Finds up to 40 distinct frames worth showing the writer. Scene changes are detected between
 * keyframes, which are copied out and decoded alone (a two-hour video takes seconds instead of
 * minutes), or between per-second samples of the whole video when keyframes are sparse. Each
 * chosen second is then read by seeking, like the article's figures, as a JPEG of at most 1280
 * pixels with a tiny grayscale thumbnail for duplicate detection.
 */
export async function candidateFrames(
  videoPath: string,
  durationMs: number,
  directory: string,
  signal: AbortSignal,
  options: CandidateOptions = {},
): Promise<CandidateFrame[]> {
  const ffmpeg = options.ffmpegPath ?? 'ffmpeg';
  const run = (args: string[]) =>
    runCommand(ffmpeg, ['-nostdin', '-v', 'error', '-y', ...args], signal, options.timeoutMs).catch(
      (error: unknown) => {
        throw unreadable(error, 'Video');
      },
    );
  // The opening picture counts as a change, so a first slide that never moves is offered too.
  const changes = async (path: string, sampling = '') =>
    [
      ...(
        await run([
          ...mediaInputPolicy,
          '-i',
          path,
          '-an',
          '-map',
          '0:V:0',
          '-vf',
          `${sampling}select='gt(scene,${SCENE_THRESHOLD})+eq(n\\,0)',metadata=print:file=-`,
          '-f',
          'null',
          '-',
        ])
      ).matchAll(/pts_time:(\d+(?:\.\d+)?)/g),
    ].map((match) => Math.round(Number(match[1])));
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const keyframesPath = join(directory, 'keyframes.mkv');
  // Dropping packets before the decoder works for every codec; `-skip_frame nokey` does not
  // (ffmpeg 5.1 ignores it for AV1). A stream Matroska cannot hold falls back to sampling.
  const keyframes = await run([
    ...mediaInputPolicy,
    '-i',
    videoPath,
    '-map',
    '0:V:0',
    '-c',
    'copy',
    '-bsf:v',
    'noise=drop=not(key)',
    '-f',
    'matroska',
    '-progress',
    'pipe:1',
    '-nostats',
    keyframesPath,
  ]).then(
    (progress) => Number([...progress.matchAll(/^frame=\s*(\d+)$/gm)].at(-1)?.[1] ?? 0),
    () => 0,
  );
  signal.throwIfAborted();
  const sceneSeconds =
    keyframes * MAX_KEYFRAME_GAP_SECONDS * 1000 >= durationMs
      ? await changes(keyframesPath).catch(() => undefined)
      : undefined;
  signal.throwIfAborted();
  await rm(keyframesPath, { force: true });
  const seconds = candidateSeconds(
    sceneSeconds ?? (await changes(videoPath, SAMPLING)),
    durationMs,
  );
  const jpegPath = (second: number) => join(directory, `frame-${second}.jpg`);
  const grayPath = (second: number) => join(directory, `frame-${second}.gray`);
  const queue = [...seconds];
  const frames: { second: number; hash: bigint; size: number }[] = [];
  await Promise.all(
    Array.from({ length: Math.min(FRAME_CONCURRENCY, queue.length) }, async () => {
      for (let second = queue.shift(); second !== undefined; second = queue.shift()) {
        try {
          await run([
            '-ss',
            String(second),
            ...mediaInputPolicy,
            '-i',
            videoPath,
            '-an',
            '-filter_complex',
            `[0:V:0]split[full][small];` +
              `[full]${sceneScale}[jpeg];` +
              `[small]scale=${HASH_WIDTH}:${HASH_HEIGHT}:flags=area,format=gray[gray]`,
            '-map',
            '[jpeg]',
            '-frames:v',
            '1',
            // Without a frame, ffmpeg 7+ cannot pick the JPEG pixel format and exits non-zero.
            '-pix_fmt',
            'yuvj420p',
            '-q:v',
            '4',
            jpegPath(second),
            '-map',
            '[gray]',
            '-frames:v',
            '1',
            '-f',
            'rawvideo',
            grayPath(second),
          ]);
        } catch (error) {
          queue.length = 0;
          throw error;
        }
        // Seeking past the end of a shorter video stream exits 0 without writing a frame.
        const gray = await readFile(grayPath(second)).catch(() => Buffer.alloc(0));
        const written = (await stat(jpegPath(second)).catch(() => null))?.size;
        if (written && gray.length >= HASH_BYTES)
          frames.push({
            second,
            size: written,
            hash: differenceHash(gray.subarray(0, HASH_BYTES)),
          });
      }
    }),
  );
  return fitSceneBudget(selectDistinct(frames.sort((a, b) => a.second - b.second))).map(
    ({ second }, index) => ({
      id: `f${String(index + 1).padStart(2, '0')}`,
      atMs: second * 1000,
      path: jpegPath(second),
    }),
  );
}
