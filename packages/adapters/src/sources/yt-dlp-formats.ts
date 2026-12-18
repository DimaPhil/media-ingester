import { MediaError } from '@media-ingest/sdk';
import { mediaTooLarge } from '../source-errors.js';

type Metric = number | null;
export interface YtDlpFormat {
  format_id: string;
  ext?: string;
  vcodec?: string | null;
  acodec?: string | null;
  height?: Metric;
  width?: Metric;
  tbr?: Metric;
  vbr?: Metric;
  abr?: Metric;
  filesize?: Metric;
  filesize_approx?: Metric;
  protocol?: string | null;
}

export interface FormatSelectionBudget {
  audioOnly: boolean;
  maxVideoHeight?: number;
  preferredMaxBytes: number;
  maxBytes: number;
  durationMs?: number;
}
interface Candidate {
  id: string;
  bytes?: number;
  height: number;
  bitrate: number;
  preferred: boolean;
  mp4: boolean;
}

const protocols = new Set(['http', 'https', 'm3u8', 'm3u8_native', 'http_dash_segments']);
const audioExtensions = new Set(['mp3', 'm4a', 'opus', 'ogg', 'wav', 'flac', 'aac', 'weba']);
const positive = (value?: Metric): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;
const heightLimit = (value?: number) =>
  positive(value) && Number.isSafeInteger(value) ? value : undefined;
const quality = (a: Candidate, b: Candidate) =>
  b.height - a.height ||
  Number(b.preferred) - Number(a.preferred) ||
  b.bitrate - a.bitrate ||
  a.id.localeCompare(b.id);
const audioQuality = (a: Candidate, b: Candidate) => b.bitrate - a.bitrate || quality(a, b);

function rank(pool: Candidate[], budget: FormatSelectionBudget, best = quality, smallest = false) {
  const known = pool.filter((c) => c.bytes !== undefined && c.bytes <= budget.maxBytes);
  const preferred = known.filter((c) => c.bytes! <= budget.preferredMaxBytes);
  if (!smallest && preferred.length) return preferred.sort(best)[0]!;
  if (known.length) return known.sort((a, b) => a.bytes! - b.bytes! || best(a, b))[0]!;
  const unknown = pool.filter((c) => c.bytes === undefined);
  if (!unknown.length) throw mediaTooLarge(budget.maxBytes);
  return unknown.sort(
    smallest
      ? (a, b) => a.bitrate - b.bitrate || a.height - b.height || a.id.localeCompare(b.id)
      : best,
  )[0]!;
}

function estimateFormatBytes(fmt: YtDlpFormat, durationMs?: number) {
  const size = [fmt.filesize, fmt.filesize_approx].find(positive);
  if (size) return size;
  const rate = [fmt.tbr, fmt.vbr, fmt.abr].find(positive);
  // Kilobits per second times milliseconds gives bits.
  return rate && positive(durationMs) ? (rate * durationMs) / 8 : undefined;
}

export function selectFormatFromInfo(
  info: { formats?: YtDlpFormat[]; duration?: number } | undefined,
  budget: FormatSelectionBudget,
): string | undefined {
  if (!Array.isArray(info?.formats) || !info.formats.length) return undefined;
  const durationMs =
    budget.durationMs ?? (positive(info.duration) ? info.duration * 1000 : undefined);
  const audio: Candidate[] = [],
    video: Candidate[] = [],
    muxed: Candidate[] = [];
  for (const f of info.formats) {
    if (
      !f ||
      typeof f.format_id !== 'string' ||
      !/^[\w.-]+$/.test(f.format_id) ||
      (f.protocol && !protocols.has(f.protocol)) ||
      (f.acodec === 'none' && f.vcodec === 'none')
    )
      continue;
    const sound =
      f.vcodec === 'none' || (!f.vcodec && !f.acodec && audioExtensions.has(f.ext ?? ''));
    const split = f.acodec === 'none';
    const pool = sound ? audio : split ? video : muxed;
    pool.push({
      id: f.format_id,
      bytes: estimateFormatBytes(f, durationMs),
      height: sound ? 0 : (f.height ?? 0),
      bitrate: (sound ? f.abr : undefined) ?? f.tbr ?? f.vbr ?? 0,
      mp4: f.ext === 'mp4',
      preferred: sound
        ? ['m4a', 'mp4', 'webm'].includes(f.ext ?? '')
        : f.ext === 'mp4' || !split || /^(avc|h264)/i.test(f.vcodec ?? ''),
    });
  }
  if (!audio.length && !muxed.length && !video.length)
    throw new MediaError('invalid_source', 'No supported media formats', false, {
      reason: 'no_media',
    });
  if (budget.audioOnly || (!video.length && !muxed.length)) {
    if (audio.length) return rank(audio, budget, audioQuality).id;
    if (muxed.length) return rank(muxed, budget, quality, true).id;
    throw new MediaError('invalid_source', 'No audio track', false, { reason: 'no_media' });
  }
  const height = heightLimit(budget.maxVideoHeight);
  if (!height && muxed.length)
    return rank(muxed, budget, (a, b) => Number(b.mp4) - Number(a.mp4) || quality(a, b)).id;
  const pool = [...muxed];
  if (video.length && audio.length) {
    // Some HLS audio tracks have neither a size nor a bitrate. Reserve 128 kbps.
    const estimated = audio.map((track) => ({
      ...track,
      bytes: track.bytes ?? (positive(durationMs) ? (128 * durationMs) / 8 : undefined),
    }));
    const track = rank(estimated, { ...budget, maxBytes: Infinity }, audioQuality);
    for (const item of video) {
      const knownBytes = (item.bytes ?? 0) + (track.bytes ?? 0);
      // A known component alone can already rule a pair out.
      const bytes =
        knownBytes > budget.maxBytes || (item.bytes !== undefined && track.bytes !== undefined)
          ? knownBytes
          : undefined;
      pool.push({ ...item, id: item.id + '+' + track.id, bytes });
    }
  } else if (!muxed.length) pool.push(...video);
  if (height) {
    const within = pool.filter((c) => c.height > 0 && c.height <= height);
    if (within.length) return rank(within, budget).id;
    const unknown = pool.filter((c) => !c.height);
    if (unknown.length) return rank(unknown, budget).id;
  }
  return rank(pool, budget).id;
}

export function formatSelector(audioOnly: boolean, maxVideoHeight?: number): string {
  if (audioOnly) return 'bestaudio/worst[vcodec!=none][acodec!=none]/best[ext=mp4]/best';
  const height = heightLimit(maxVideoHeight);
  return height
    ? `bv*[height<=${height}]+ba/b[height<=${height}]/bv*+ba/b`
    : 'best[ext=mp4]/best/bv*+ba/b';
}
