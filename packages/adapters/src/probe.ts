import { MediaError } from '@media-ingest/sdk';
import { runCommand } from './run-command.js';
import { mediaInputPolicy, unreadable } from './media-input.js';

export interface MediaProbe {
  durationMs: number;
  hasAudio: boolean;
  /** Real video only: embedded cover art (`attached_pic`) is not a video track. */
  hasVideo: boolean;
  /** Longest frame period among video streams; 0 without video. Re-encoding can add up to one. */
  frameMs: number;
}

/** Runs a media tool and returns its stdout. */
export type ProbeRunner = (binary: string, args: string[]) => Promise<string>;

export interface ProbeOptions {
  signal: AbortSignal;
  ffprobePath?: string;
  ffmpegPath?: string;
  timeoutMs?: number;
  /** Replaces the default runner, e.g. to keep a subscription sandbox. */
  run?: ProbeRunner;
}

interface ProbeStream {
  codec_type?: string;
  duration?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  disposition?: { attached_pic?: number };
}

const positive = (value: number) => (Number.isFinite(value) && value > 0 ? value : undefined);
const seconds = (value: unknown) => positive(Number(value));

function framePeriodMs(stream: ProbeStream): number {
  for (const rate of [stream.avg_frame_rate, stream.r_frame_rate]) {
    const [num, den] = (rate ?? '').split('/').map(Number);
    const period = positive((1000 * (den ?? NaN)) / (num ?? NaN));
    if (period !== undefined) return period;
  }
  return 0;
}

/**
 * The one ffprobe policy for every caller. Duration comes from the container, then the longest
 * stream, then a stream-copy scan (live-muxed WebM has neither). Unknown duration is
 * `invalid_media`; so is a file the probe cannot read.
 */
export async function probeMedia(path: string, options: ProbeOptions): Promise<MediaProbe> {
  const run =
    options.run ??
    ((binary: string, args: string[]) =>
      runCommand(binary, args, options.signal, options.timeoutMs ?? 60_000));
  let data: { format?: { duration?: string }; streams?: ProbeStream[] };
  try {
    data = JSON.parse(
      await run(options.ffprobePath ?? 'ffprobe', [
        '-v',
        'error',
        ...mediaInputPolicy,
        '-show_streams',
        '-show_format',
        '-print_format',
        'json',
        path,
      ]),
    );
  } catch (error) {
    throw unreadable(error);
  }
  const streams = Array.isArray(data?.streams) ? data.streams : [];
  const audio = streams.filter((stream) => stream.codec_type === 'audio');
  const video = streams.filter(
    (stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1,
  );
  const frameMs = Math.max(0, ...video.map(framePeriodMs));
  const durationS =
    seconds(data?.format?.duration) ??
    positive(Math.max(0, ...[...audio, ...video].map((stream) => seconds(stream.duration) ?? 0))) ??
    (await scannedSeconds(path, options, run, frameMs));
  const durationMs = Math.round((durationS ?? 0) * 1000);
  if (!(durationMs > 0))
    throw new MediaError('invalid_media', 'Media duration could not be determined', false, {
      reason: 'unknown_duration',
    });
  return {
    durationMs,
    hasAudio: audio.length > 0,
    hasVideo: video.length > 0,
    frameMs,
  };
}

/**
 * Reads every packet without decoding to find where the stream ends, then lists the packets just
 * before that point and takes the last one's start, adding one frame period for its display time.
 * The second step exists because `out_time` changed meaning: ffmpeg 6 and older report where the
 * last packet starts, ffmpeg 7 and newer where it ends.
 */
async function scannedSeconds(
  path: string,
  options: ProbeOptions,
  run: ProbeRunner,
  frameMs: number,
): Promise<number | undefined> {
  let progress: string;
  try {
    progress = await run(options.ffmpegPath ?? 'ffmpeg', [
      '-nostdin',
      '-v',
      'error',
      ...mediaInputPolicy,
      '-i',
      path,
      '-map',
      '0:V?',
      '-map',
      '0:a?',
      '-c',
      'copy',
      '-f',
      'null',
      '-progress',
      'pipe:1',
      '-nostats',
      '-',
    ]);
  } catch (error) {
    throw unreadable(error);
  }
  const outTime = Number([...progress.matchAll(/^out_time_us=(\d+)$/gm)].at(-1)?.[1]) / 1_000_000;
  if (!Number.isFinite(outTime)) return undefined;
  const lastStart = await lastPacketStart(path, options, run, outTime, frameMs);
  return seconds((lastStart ?? outTime) + frameMs / 1000);
}

/** Start of the last packet, read from a window ending at `outTime` (start or end of that packet). */
async function lastPacketStart(
  path: string,
  options: ProbeOptions,
  run: ProbeRunner,
  outTime: number,
  frameMs: number,
): Promise<number | undefined> {
  const from = Math.max(0, outTime - (2 * frameMs) / 1000 - 2);
  let packets: string;
  try {
    packets = await run(options.ffprobePath ?? 'ffprobe', [
      '-v',
      'error',
      // Before the input policy: Debian 13's amd64 ffprobe 7.1 prints no packets the other way round.
      '-read_intervals',
      `${from}%`,
      ...mediaInputPolicy,
      '-show_entries',
      'packet=pts_time',
      '-of',
      'csv=p=0',
      path,
    ]);
  } catch (error) {
    throw unreadable(error);
  }
  const starts = packets
    .split('\n')
    .map((line) => line.trim().replace(/,$/, ''))
    .filter((line) => line !== '' && line !== 'N/A')
    .map(Number)
    .filter((value) => Number.isFinite(value) && value >= 0);
  return starts.length > 0 ? Math.max(...starts) : undefined;
}
