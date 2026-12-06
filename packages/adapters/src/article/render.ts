import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Article, ArticleFrame } from '@media-ingest/contracts';
import type { ArticleDraft, CropBox } from '@media-ingest/sdk';
import type { FrameStore } from '../frame-store.js';
import { mediaInputPolicy, unreadable } from '../media-input.js';
import { runCommand } from '../run-command.js';

export interface RenderOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
  timeoutMs?: number;
}

/** WebP quality of published frames: sharp slide text at roughly a tenth of a PNG. */
const WEBP_QUALITY = 75;

const fraction = (value: number) => value.toFixed(4);

/** ffmpeg crop filter for a normalized box; dimensions are floored to even pixels for the encoder. */
export function cropFilter({ x, y, w, h }: CropBox): string {
  return `crop=trunc(iw*${fraction(w)}/2)*2:trunc(ih*${fraction(h)}/2)*2:trunc(iw*${fraction(x)}):trunc(ih*${fraction(y)})`;
}

async function imageSize(
  path: string,
  signal: AbortSignal,
  options: RenderOptions,
): Promise<{ width: number; height: number } | undefined> {
  const output = await runCommand(
    options.ffprobePath ?? 'ffprobe',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-f',
      'webp_pipe',
      '-show_entries',
      'stream=width,height',
      '-of',
      'json',
      path,
    ],
    signal,
    options.timeoutMs ?? 60_000,
  );
  const stream = (JSON.parse(output) as { streams?: { width?: number; height?: number }[] })
    .streams?.[0];
  return stream?.width && stream.height
    ? { width: stream.width, height: stream.height }
    : undefined;
}

/**
 * Renders each figure's frame at the downloaded resolution as WebP, stores it and returns the
 * article with figures that name stored frames. A frame that cannot be read drops its figure.
 */
export async function renderFigures(
  input: {
    videoPath: string;
    draft: ArticleDraft;
    directory: string;
    owner: string;
    jobId: string;
  },
  store: FrameStore,
  signal: AbortSignal,
  options: RenderOptions = {},
): Promise<{ article: Article; frames: ArticleFrame[] }> {
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  const frames = new Map<string, ArticleFrame>();
  const sections: Article['sections'] = [];
  for (const [index, { figure, ...section }] of input.draft.article.sections.entries()) {
    if (!figure) {
      sections.push(section);
      continue;
    }
    const path = join(input.directory, `figure-${index}.webp`);
    await runCommand(
      options.ffmpegPath ?? 'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-y',
        '-ss',
        String(figure.atMs / 1000),
        ...mediaInputPolicy,
        '-i',
        input.videoPath,
        '-map',
        '0:V:0',
        '-frames:v',
        '1',
        ...(figure.crop ? ['-vf', cropFilter(figure.crop)] : []),
        '-c:v',
        'libwebp',
        '-quality',
        String(WEBP_QUALITY),
        path,
      ],
      signal,
      options.timeoutMs ?? 120_000,
    ).catch((error: unknown) => {
      throw unreadable(error, 'Video');
    });
    // Seeking past the last frame exits 0 without writing a file.
    const size = (await stat(path).catch(() => null))?.size;
    const dimensions = size ? await imageSize(path, signal, options) : undefined;
    if (!size || !dimensions) {
      sections.push(section);
      continue;
    }
    const id = await store.put(input.owner, input.jobId, await readFile(path));
    frames.set(id, {
      id,
      atMs: figure.atMs,
      ...dimensions,
      contentType: 'image/webp',
      bytes: size,
    });
    sections.push({
      ...section,
      figure: { frameId: id, atMs: figure.atMs, caption: figure.caption, alt: figure.alt },
    });
  }
  return { article: { ...input.draft.article, sections }, frames: [...frames.values()] };
}
