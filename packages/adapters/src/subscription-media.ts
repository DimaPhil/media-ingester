import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MediaError,
  type Artifact,
  type AdapterContext,
  type ChunkOutput,
} from '@media-ingest/sdk';
import { runCommand } from './run-command.js';
import { mediaInputPolicy, unreadable } from './media-input.js';
import { probeMedia } from './probe.js';
import { localAsrNotConfigured } from './local-asr.js';
import type { Frame, SubscriptionUnderstandingOptions } from './reasoning/reasoner.js';

export const frameIntervalMs = 5_000;

/** The one deadline of a subscription operation (ADR 0017). */
export const subscriptionTimeoutMs = (options: SubscriptionUnderstandingOptions) =>
  options.timeoutMs ?? 180_000;

export async function prepareSubscriptionMedia(
  artifact: Artifact,
  context: AdapterContext,
  options: SubscriptionUnderstandingOptions,
  workspace: string,
) {
  // The operation deadline already bounds these tools; their own limit only backs it up, so it
  // never fires first and turns a deadline into an unclassified tool failure.
  const limitMs = subscriptionTimeoutMs(options);
  const probe = await probeMedia(artifact.uri, {
    signal: context.signal,
    ffprobePath: options.ffprobePath,
    ffmpegPath: options.ffmpegPath,
    timeoutMs: limitMs,
  });
  const durationMs = artifact.durationMs ?? probe.durationMs;
  // Re-encoding ends a clip on a frame boundary, so it may run up to one frame period long.
  const slackMs = Math.max(250, probe.frameMs);
  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 60_000)
    throw new MediaError(
      'subscription_invalid_media',
      'Subscription understanding requires a positive clip of at most 60 seconds',
      false,
      { durationMs },
    );
  if (probe.durationMs > durationMs + slackMs)
    throw new MediaError(
      'subscription_invalid_media',
      'The prepared clip is longer than its planned span',
      false,
      { durationMs, probedDurationMs: probe.durationMs, slackMs },
    );
  const audio = probe.hasAudio;
  const video = probe.hasVideo;
  if (!audio && !video)
    throw new MediaError('subscription_invalid_media', 'No audio or video stream was found');
  // Finish speech recognition before a reasoning process is started or receives any context.
  // It runs on the local CPU engine; no subscription or paid route is involved (ADR 0018).
  let transcript: ChunkOutput | null = null;
  if (audio) {
    if (!options.transcriber) throw localAsrNotConfigured();
    transcript = await options.transcriber.transcribe(artifact.uri, context.signal, { durationMs });
  }
  const frames: Frame[] = [];
  if (video)
    for (
      let timestampMs = 0;
      timestampMs < durationMs && frames.length < 12;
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
          ...mediaInputPolicy,
          '-i',
          artifact.uri,
          '-frames:v',
          '1',
          '-vf',
          'scale=640:640:force_original_aspect_ratio=decrease',
          // Without a frame, ffmpeg 7+ cannot pick the JPEG pixel format and exits non-zero.
          '-pix_fmt',
          'yuvj420p',
          '-q:v',
          '3',
          path,
        ],
        context.signal,
        limitMs,
      ).catch((error: unknown) => {
        throw unreadable(error, 'Clip video');
      });
      // Seeking past the end of a shorter video stream exits 0 without writing a frame.
      if (!(await stat(path).catch(() => null))?.size) break;
      frames.push({ path, timestampMs });
    }
  // Silent video with no readable frame would leave the model nothing to describe.
  if (video && !audio && !frames.length)
    throw new MediaError(
      'subscription_invalid_media',
      'No video frame could be read from the clip',
    );
  return { frames, durationMs, transcript };
}
