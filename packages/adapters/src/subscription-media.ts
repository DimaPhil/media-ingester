import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MediaError,
  type Artifact,
  type AdapterContext,
  type Chunk,
  type PreparedFrame,
} from '@media-ingest/sdk';
import { candidateFrames, sceneScale } from './article/candidates.js';
import { runCommand } from './run-command.js';
import { mediaInputPolicy, photoFrameMs, photoInput, unreadable } from './media-input.js';
import { withSubscriptionDeadline } from './subscription-runtime.js';
import type { SubscriptionUnderstandingOptions } from './reasoning/reasoner.js';

export const frameIntervalMs = 5_000;

/** The one deadline of a subscription operation (ADR 0017). */
export const subscriptionTimeoutMs = (options: SubscriptionUnderstandingOptions) =>
  options.timeoutMs ?? 180_000;

export async function prepareVisuals(
  artifact: Artifact,
  window: Chunk,
  strategy: 'scenes' | 'periodic',
  context: AdapterContext,
  options: SubscriptionUnderstandingOptions,
): Promise<PreparedFrame[]> {
  context.signal.throwIfAborted();
  const workspace = await mkdtemp(join(tmpdir(), 'media-visuals-'));
  try {
    const limitMs = subscriptionTimeoutMs(options);
    const photo = await photoInput(artifact.uri, context.signal, options.ffprobePath, limitMs);
    if (photo && (window.startMs !== 0 || window.endMs !== photoFrameMs))
      throw new MediaError('invalid_media', 'Photo requires a single visual chunk');
    if (strategy === 'scenes' && !photo) {
      const candidates = await candidateFrames(
        artifact.uri,
        window.endMs,
        join(workspace, 'scenes'),
        context.signal,
        {
          ffmpegPath: options.ffmpegPath,
          timeoutMs: Math.max(15 * 60_000, Math.ceil(window.endMs / 4)),
        },
      );
      return await Promise.all(
        candidates.map(async ({ id, atMs, path }) => ({
          id,
          atMs,
          bytes: await readFile(path, { signal: context.signal }),
        })),
      );
    }
    if (!(window.endMs > window.startMs && window.endMs - window.startMs <= 60000))
      throw new MediaError(
        'subscription_invalid_media',
        'Periodic sampling requires a positive window of at most 60 seconds',
      );
    return await withSubscriptionDeadline(context.signal, limitMs, async (signal) => {
      const frames: PreparedFrame[] = [];
      for (
        let timestampMs = window.startMs;
        timestampMs < window.endMs;
        timestampMs += frameIntervalMs
      ) {
        const path = join(workspace, `frame-${frames.length}.jpg`);
        await runCommand(
          options.ffmpegPath ?? 'ffmpeg',
          [
            '-nostdin',
            '-v',
            'error',
            '-y',
            '-ss',
            String(timestampMs / 1000),
            ...(photo ?? mediaInputPolicy),
            '-i',
            artifact.uri,
            '-map',
            '0:V:0',
            '-frames:v',
            '1',
            '-vf',
            strategy === 'scenes'
              ? sceneScale
              : 'scale=640:640:force_original_aspect_ratio=decrease',
            // Without a frame, ffmpeg 7+ cannot pick the JPEG pixel format and exits non-zero.
            '-pix_fmt',
            'yuvj420p',
            '-q:v',
            '3',
            path,
          ],
          signal,
          limitMs,
        ).catch((error: unknown) => {
          throw unreadable(error, 'Clip video');
        });
        // Seeking past the end of a shorter video stream exits 0 without writing a frame.
        if (
          !(
            await stat(path).catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return null;
              throw error;
            })
          )?.size
        )
          break;
        frames.push({
          id: strategy === 'scenes' ? 'f01' : `p${timestampMs}`,
          atMs: timestampMs,
          bytes: await readFile(path, { signal }),
        });
      }
      return frames;
    });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
