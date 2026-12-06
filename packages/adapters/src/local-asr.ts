import { spawn } from 'node:child_process';
import { MediaError, type ChunkOutput } from '@media-ingest/sdk';
import { mediaInputPolicy } from './media-input.js';

export const LOCAL_ASR_ENGINE = 'sherpa-onnx';
export const LOCAL_ASR_MODEL = 'parakeet-tdt-0.6b-v3';
/** Setting that names the unpacked model directory, reported when it is missing. */
export const LOCAL_ASR_SETTING = 'MEDIA_ASR_MODEL_DIR';

const SAMPLE_RATE = 16_000;
/** The recognizer sees at most this much audio at once. */
const MAX_WINDOW_MS = 30_000;
/** A window ends at the quietest point of its last part, so a cut rarely splits a word. */
const CUT_SEARCH_MS = 8_000;
const CUT_FRAME_MS = 50;
/** Shorter remainders hold no word and can be too short for the model's feature frames. */
const MIN_WINDOW_MS = 100;
/** A pause this long between words starts a new segment. */
const SEGMENT_GAP_MS = 1_500;
/** A sentence without punctuation still ends at the next word after this long. */
const MAX_SEGMENT_MS = 20_000;
/** Display time given to a token whose duration the model does not report. */
const TOKEN_FALLBACK_MS = 80;

const samplesIn = (ms: number) => Math.round((ms * SAMPLE_RATE) / 1000);

/** Tokens of one decoded window with their start times in seconds from the window start. */
export interface RecognizedWindow {
  tokens: string[];
  timestamps: number[];
  durations?: number[];
}
/** A loaded speech model. Decoding must not block the event loop. */
export interface Recognizer {
  decode(samples: Float32Array, sampleRate: number): Promise<RecognizedWindow>;
}

/** Speech recognition for a local media file; timestamps are relative to the file start. */
export interface Transcriber {
  /** False when no model is configured; `transcribe` then fails with `provider_not_configured`. */
  readonly configured: boolean;
  transcribe(
    path: string,
    signal: AbortSignal,
    options?: { durationMs?: number },
  ): Promise<ChunkOutput>;
}

export interface LocalTranscriberOptions {
  /** Loads the model once per process; the first transcription triggers it. */
  load?: () => Promise<Recognizer>;
  /** Windows decoded at the same time across all jobs. Bounds memory; default 1. */
  concurrency?: number;
  ffmpegPath?: string;
}

export function localAsrNotConfigured(): MediaError {
  return new MediaError(
    'provider_not_configured',
    `${LOCAL_ASR_SETTING} must point to the unpacked local speech model`,
    false,
    { provider: 'local', setting: LOCAL_ASR_SETTING },
  );
}

/** The sample offset to cut a full buffer at: the quietest frame of the search span, latest on ties. */
export function quietestCut(samples: Int16Array, fromSample: number, toSample: number): number {
  const frame = samplesIn(CUT_FRAME_MS);
  let best = toSample;
  let lowest = Infinity;
  for (let start = fromSample; start + frame <= toSample; start += frame) {
    let energy = 0;
    for (let index = start; index < start + frame; index++) energy += samples[index]! ** 2;
    if (energy <= lowest) {
      lowest = energy;
      best = start + Math.floor(frame / 2);
    }
  }
  return best;
}

/**
 * Groups a window's tokens into sentence-like segments with absolute times. A segment ends after
 * sentence punctuation, before a word that follows a long pause, and at the window end.
 */
export function windowSegments(
  window: RecognizedWindow,
  startMs: number,
  endMs: number,
): ChunkOutput['segments'] {
  const segments: ChunkOutput['segments'] = [];
  let current: { startMs: number; endMs: number; text: string } | undefined;
  const flush = () => {
    const text = current?.text.replace(/\s+/g, ' ').trim();
    if (current && text)
      segments.push({
        startMs: current.startMs,
        endMs: Math.max(current.startMs, current.endMs),
        text,
      });
    current = undefined;
  };
  const tokens = window.tokens.map((token) => token.replaceAll('▁', ' '));
  for (const [index, token] of tokens.entries()) {
    const seconds = window.timestamps[index] ?? 0;
    const atMs = Math.min(endMs, startMs + Math.max(0, Math.round(seconds * 1000)));
    const startsWord = /^\s/.test(token);
    if (
      current &&
      startsWord &&
      (atMs - current.endMs > SEGMENT_GAP_MS || atMs - current.startMs > MAX_SEGMENT_MS)
    )
      flush();
    current ??= { startMs: atMs, endMs: atMs, text: '' };
    current.text += token;
    const shownMs = Math.max(
      TOKEN_FALLBACK_MS,
      Math.round((window.durations?.[index] ?? 0) * 1000),
    );
    current.endMs = Math.min(endMs, Math.max(current.endMs, atMs + shownMs));
    const next = tokens[index + 1];
    // "3.5" continues without a space; a sentence end is followed by a new word or nothing.
    if (/[.?!…]["'”’)\]]*$/.test(token) && (next === undefined || /^\s/.test(next))) flush();
  }
  flush();
  return segments;
}

interface PcmWindow {
  samples: Int16Array;
  startMs: number;
  endMs: number;
}

/**
 * Decodes the first audio stream to 16 kHz mono and yields it in windows of at most 30 seconds.
 * The consumer's pace throttles ffmpeg through the pipe, so memory stays near one window.
 */
async function* pcmWindows(
  path: string,
  signal: AbortSignal,
  ffmpegPath: string,
  durationMs?: number,
): AsyncGenerator<PcmWindow> {
  const child = spawn(
    ffmpegPath,
    [
      '-nostdin',
      '-v',
      'error',
      ...mediaInputPolicy,
      '-i',
      path,
      ...(durationMs === undefined ? [] : ['-t', String(durationMs / 1000)]),
      '-map',
      '0:a:0',
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(SAMPLE_RATE),
      // Segment times count samples from zero, so an audio track that starts late or has gaps is
      // padded with silence to the timeline the video uses.
      '-af',
      'aresample=async=1:first_pts=0',
      '-f',
      's16le',
      '-',
    ],
    { signal, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  exited.catch(() => undefined);
  child.stderr.resume();
  const limit = samplesIn(MAX_WINDOW_MS);
  // One spare window of room: a read can arrive while a full window waits to be cut.
  let buffer = new Int16Array(limit * 2);
  let held = 0;
  let offset = 0;
  let carry: Buffer | undefined;
  const take = (count: number): PcmWindow => {
    const samples = buffer.slice(0, count);
    buffer.copyWithin(0, count, held);
    held -= count;
    const startMs = Math.round((offset / SAMPLE_RATE) * 1000);
    offset += count;
    return { samples, startMs, endMs: Math.round((offset / SAMPLE_RATE) * 1000) };
  };
  // A consumer that stops early (a failed decode) must not leave ffmpeg running.
  try {
    try {
      for await (const data of child.stdout as AsyncIterable<Buffer>) {
        const bytes = carry ? Buffer.concat([carry, data]) : data;
        const count = bytes.length >> 1;
        carry = bytes.length % 2 ? bytes.subarray(count * 2) : undefined;
        if (held + count > buffer.length) {
          const grown = new Int16Array(Math.max(buffer.length * 2, held + count));
          grown.set(buffer.subarray(0, held));
          buffer = grown;
        }
        for (let index = 0; index < count; index++)
          buffer[held + index] = bytes.readInt16LE(index * 2);
        held += count;
        // More than a window is buffered, so audio follows the cut.
        while (held > limit)
          yield take(quietestCut(buffer, limit - samplesIn(CUT_SEARCH_MS), limit));
      }
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
    const code = await exited.catch((error: unknown) => {
      signal.throwIfAborted();
      throw error;
    });
    signal.throwIfAborted();
    if (code !== 0)
      throw new MediaError('invalid_media', 'Audio could not be decoded for transcription', false, {
        tool: 'ffmpeg',
        exitCode: code,
      });
    if (held) yield take(held);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

/**
 * CPU speech recognition with one model per process. Audio is decoded in windows of at most 30
 * seconds; `concurrency` limits how many windows decode at once across every job, and jobs take
 * turns per window, so a long recording does not starve a short one.
 */
export class LocalTranscriber implements Transcriber {
  private recognizer?: Promise<Recognizer>;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly concurrency: number;

  constructor(private readonly options: LocalTranscriberOptions) {
    this.concurrency = options.concurrency ?? 1;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1)
      throw new MediaError('invalid_configuration', 'Local ASR concurrency must be at least 1');
  }

  get configured(): boolean {
    return this.options.load !== undefined;
  }

  private load(): Promise<Recognizer> {
    const { load } = this.options;
    if (!load) throw localAsrNotConfigured();
    // A failed load (missing file, out of memory) is tried again by the next transcription.
    this.recognizer ??= load().catch((error: unknown) => {
      this.recognizer = undefined;
      throw error;
    });
    return this.recognizer;
  }

  private async slot<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    while (this.active >= this.concurrency) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
      if (signal.aborted) {
        // This waiter was woken for a free slot it will not use; pass the turn on.
        if (this.active < this.concurrency) this.waiting.shift()?.();
        throw signal.reason;
      }
    }
    this.active++;
    try {
      return await run();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  async transcribe(
    path: string,
    signal: AbortSignal,
    options: { durationMs?: number } = {},
  ): Promise<ChunkOutput> {
    signal.throwIfAborted();
    const recognizer = await this.load();
    const segments: ChunkOutput['segments'] = [];
    const windows = pcmWindows(
      path,
      signal,
      this.options.ffmpegPath ?? 'ffmpeg',
      options.durationMs,
    );
    for await (const window of windows) {
      signal.throwIfAborted();
      // Digital silence holds no speech; decoding it could only invent some.
      if (window.endMs - window.startMs < MIN_WINDOW_MS || window.samples.every((value) => !value))
        continue;
      const samples = new Float32Array(window.samples.length);
      for (let index = 0; index < samples.length; index++)
        samples[index] = window.samples[index]! / 32768;
      const decoded = await this.slot(signal, () => recognizer.decode(samples, SAMPLE_RATE));
      segments.push(...windowSegments(decoded, window.startMs, window.endMs));
    }
    signal.throwIfAborted();
    return {
      text: segments.map((segment) => segment.text).join(' '),
      segments,
      timeRanges: [],
      detectedLanguage: null,
      provenance: {
        transcription: { provider: 'local', engine: LOCAL_ASR_ENGINE, model: LOCAL_ASR_MODEL },
      },
    };
  }
}
