import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MediaRequest } from '@media-ingest/contracts';
import {
  LOCAL_ASR_MODEL,
  LocalTranscriber,
  quietestCut,
  windowSegments,
  type Recognizer,
} from '../src/local-asr.js';
import { NodeProviders } from '../src/providers.js';
import { loadSherpaRecognizer } from '../src/sherpa-recognizer.js';

const run = promisify(execFile);
const ffmpeg = (args: string, output: string) =>
  run('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args.split(' '), output]);
const signal = new AbortController().signal;
let root: string;
let speech: string;
let silence: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'media-local-asr-'));
  speech = join(root, 'speech.wav');
  silence = join(root, 'silence.wav');
  // 25 s of tone, 2 s of digital silence, 43 s of tone: 70 s in total.
  await ffmpeg(
    '-f lavfi -i sine=f=300:d=25 -f lavfi -i anullsrc=r=16000:cl=mono:d=2 -f lavfi -i sine=f=500:d=43 ' +
      '-filter_complex [0][1][2]concat=n=3:v=0:a=1 -ar 16000 -ac 1',
    speech,
  );
  await ffmpeg('-f lavfi -i anullsrc=r=16000:cl=mono:d=3', silence);
});
afterAll(() => rm(root, { recursive: true, force: true }));

/** Answers each window with one sentence placed one second in. */
function recognizer() {
  const windows: number[] = [];
  let active = 0;
  let peak = 0;
  const decode = vi.fn<Recognizer['decode']>(async (samples, sampleRate) => {
    windows.push(samples.length / sampleRate);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return {
      tokens: [' Hel', 'lo', ' there', '.'],
      timestamps: [1, 1.2, 1.5, 1.9],
      durations: [0.2, 0.3, 0.4, 0],
    };
  });
  return { decode, windows, peak: () => peak };
}

describe('local speech recognition', () => {
  it('cuts windows of at most thirty seconds at the quietest point and places segments absolutely', async () => {
    const fake = recognizer();
    const transcriber = new LocalTranscriber({ load: async () => fake });
    const output = await transcriber.transcribe(speech, signal);
    expect(fake.windows.every((seconds) => seconds <= 30)).toBe(true);
    expect(fake.windows.reduce((sum, seconds) => sum + seconds, 0)).toBeCloseTo(70, 1);
    // The first cut lands in the silent gap between 25 s and 27 s, not at the 30 s limit.
    expect(fake.windows[0]).toBeGreaterThan(25);
    expect(fake.windows[0]).toBeLessThan(27);
    expect(output.segments).toHaveLength(fake.windows.length);
    const second = output.segments[1]!;
    expect(second.startMs).toBe(Math.round(fake.windows[0]! * 1000) + 1000);
    expect(second).toMatchObject({ text: 'Hello there.', endMs: second.startMs + 980 });
    expect(output).toMatchObject({
      text: output.segments.map((segment) => segment.text).join(' '),
      timeRanges: [],
      detectedLanguage: null,
      provenance: {
        transcription: { provider: 'local', engine: 'sherpa-onnx', model: LOCAL_ASR_MODEL },
      },
    });
  });

  it('limits the audio it reads and never decodes digital silence', async () => {
    const fake = recognizer();
    const transcriber = new LocalTranscriber({ load: async () => fake });
    await transcriber.transcribe(speech, signal, { durationMs: 10_000 });
    expect(fake.windows).toEqual([10]);
    fake.decode.mockClear();
    expect(await transcriber.transcribe(silence, signal)).toMatchObject({ text: '', segments: [] });
    expect(fake.decode).not.toHaveBeenCalled();
  });

  it('loads the model once and decodes one window at a time across jobs', async () => {
    const fake = recognizer();
    const load = vi.fn(async () => fake);
    const transcriber = new LocalTranscriber({ load });
    await Promise.all([
      transcriber.transcribe(speech, signal),
      transcriber.transcribe(speech, signal),
      transcriber.transcribe(speech, signal, { durationMs: 5000 }),
    ]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(fake.peak()).toBe(1);
    const parallel = recognizer();
    await Promise.all(
      [1, 2].map(() =>
        new LocalTranscriber({ load: async () => parallel, concurrency: 2 }).transcribe(
          speech,
          signal,
        ),
      ),
    );
    expect(() => new LocalTranscriber({ concurrency: 0 })).toThrow('at least 1');
  });

  it('reports a missing model, retries a failed load and classifies unreadable audio', async () => {
    const unconfigured = new LocalTranscriber({});
    expect(unconfigured.configured).toBe(false);
    await expect(unconfigured.transcribe(speech, signal)).rejects.toMatchObject({
      code: 'provider_not_configured',
      details: { provider: 'local', setting: 'MEDIA_ASR_MODEL_DIR' },
    });
    const fake = recognizer();
    const load = vi.fn().mockRejectedValueOnce(new Error('out of memory')).mockResolvedValue(fake);
    const transcriber = new LocalTranscriber({ load });
    expect(transcriber.configured).toBe(true);
    await expect(transcriber.transcribe(speech, signal)).rejects.toThrow('out of memory');
    await transcriber.transcribe(silence, signal);
    expect(load).toHaveBeenCalledTimes(2);
    const text = join(root, 'not-media.wav');
    await writeFile(text, 'not audio');
    await expect(transcriber.transcribe(text, signal)).rejects.toMatchObject({
      code: 'invalid_media',
      details: { tool: 'ffmpeg' },
    });
    await expect(loadSherpaRecognizer(root)).rejects.toMatchObject({
      code: 'provider_not_configured',
      details: { setting: 'MEDIA_ASR_MODEL_DIR', missingFile: 'encoder.int8.onnx' },
    });
  });

  it('stops when the job is cancelled, also while waiting for a decode slot', async () => {
    const controller = new AbortController();
    const fake = recognizer();
    fake.decode.mockImplementationOnce(async () => {
      controller.abort(new Error('cancelled'));
      return { tokens: [], timestamps: [] };
    });
    const transcriber = new LocalTranscriber({ load: async () => fake });
    await expect(transcriber.transcribe(speech, controller.signal)).rejects.toThrow('cancelled');
    await expect(transcriber.transcribe(speech, controller.signal)).rejects.toThrow('cancelled');
    const waiting = new AbortController();
    let release!: () => void;
    fake.decode.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ tokens: [], timestamps: [] });
        }),
    );
    const first = transcriber.transcribe(speech, signal, { durationMs: 2000 });
    await vi.waitFor(() => expect(release).toBeDefined());
    const queued = transcriber.transcribe(speech, waiting.signal, { durationMs: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    waiting.abort(new Error('gave up'));
    release();
    await first;
    await expect(queued).rejects.toThrow('gave up');
  });

  it('hands a freed slot past a cancelled waiter to the next one', async () => {
    const fake = recognizer();
    let release!: () => void;
    fake.decode.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ tokens: [], timestamps: [] });
        }),
    );
    const transcriber = new LocalTranscriber({ load: async () => fake });
    const cancelled = new AbortController();
    const first = transcriber.transcribe(speech, signal, { durationMs: 2000 });
    await vi.waitFor(() => expect(release).toBeDefined());
    const second = transcriber.transcribe(speech, cancelled.signal, { durationMs: 2000 });
    const third = transcriber.transcribe(speech, signal, { durationMs: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    cancelled.abort(new Error('gave up'));
    release();
    await first;
    await expect(second).rejects.toThrow('gave up');
    await expect(third).resolves.toMatchObject({ segments: [expect.anything()] });
  });

  it('keeps the video timeline when the audio track starts late', async () => {
    const late = join(root, 'late.mkv');
    await run('ffmpeg', [
      ...'-nostdin -v error -y -f lavfi -i testsrc2=size=64x48:rate=5:duration=3'.split(' '),
      ...'-f lavfi -i sine=f=440:d=2 -filter_complex [1:a]asetpts=PTS+1/TB[a]'.split(' '),
      ...'-map 0:v -map [a] -c:v mpeg4 -c:a pcm_s16le'.split(' '),
      late,
    ]);
    const fake = recognizer();
    const output = await new LocalTranscriber({ load: async () => fake }).transcribe(late, signal);
    // Two seconds of sound after one second of padding; the sentence sits one second in.
    expect(fake.windows[0]).toBeCloseTo(3, 1);
    expect(output.segments[0]).toMatchObject({ startMs: 1000 });
  });

  it('groups tokens into sentences, splitting on pauses and long runs', () => {
    expect(
      windowSegments(
        {
          tokens: ['▁It', ' costs', ' 3', '.', '5', ' dollars', '.', ' Next', ' one', ' later'],
          timestamps: [0.5, 0.8, 1.2, 1.3, 1.4, 1.6, 2, 2.4, 2.6, 6],
          durations: [0.2, 0.2, 0.1, 0.1, 0.1, 0.3, 0.1, 0.2, 0.2, 0.3],
        },
        60_000,
        66_100,
      ),
    ).toEqual([
      { startMs: 60_500, endMs: 62_100, text: 'It costs 3.5 dollars.' },
      { startMs: 62_400, endMs: 62_800, text: 'Next one' },
      { startMs: 66_000, endMs: 66_100, text: 'later' },
    ]);
    const long = Array.from({ length: 30 }, (_, index) => ({ token: ` w${index}`, at: index }));
    const segments = windowSegments(
      { tokens: long.map((word) => word.token), timestamps: long.map((word) => word.at) },
      0,
      30_000,
    );
    expect(segments).toHaveLength(2);
    expect(segments[0]!.endMs - segments[0]!.startMs).toBeLessThanOrEqual(21_000);
    expect(windowSegments({ tokens: [' ', ''], timestamps: [0] }, 0, 1000)).toEqual([]);
  });

  it('prefers the latest of equally quiet cut points', () => {
    const samples = new Int16Array(16_000 * 3).fill(1000);
    samples.fill(0, 16_000, 16_800);
    expect(quietestCut(samples, 0, samples.length)).toBe(16_400);
    expect(quietestCut(new Int16Array(16_000), 0, 16_000)).toBe(15_600);
  });
});

describe('local transcription provider', () => {
  const source = { kind: 'upload' as const, uri: 'clip' };
  const request: MediaRequest = { kind: 'transcription', provider: 'local', source };
  const context = { ownerId: 'owner', jobId: 'job', attempt: 1, signal };
  it('transcribes audio chunks with the pinned model and never translates', async () => {
    const transcribe = vi.fn(async () => ({
      text: 'words',
      segments: [],
      timeRanges: [],
      detectedLanguage: null,
    }));
    const provider = new NodeProviders({
      subscription: { transcriber: { configured: true, transcribe } },
    });
    expect(provider.resolveModel(request)).toBe(LOCAL_ASR_MODEL);
    expect(() => provider.resolveModel({ ...request, model: 'whisper' })).toThrow('only');
    expect(provider.chunkDurationMs(request)).toBe(600_000);
    expect(provider.sourceMedia(request)).toBe('audio');
    expect(provider.inputFormat(request, { durationMs: 1, hasAudio: true, hasVideo: true })).toBe(
      'audio_pcm',
    );
    expect(provider.alternatives(request)).toEqual([]);
    const artifact = { uri: '/chunk.wav', fileName: 'chunk.wav', fingerprint: 'hash' };
    await provider.process({ ...artifact, durationMs: 600_000 }, request, context);
    expect(transcribe).toHaveBeenCalledWith('/chunk.wav', signal, { durationMs: 600_000 });
    await provider.process(artifact, request, context);
    expect(transcribe).toHaveBeenLastCalledWith('/chunk.wav', signal, {});
    expect(() => provider.assertConfigured(request)).not.toThrow();
    expect(() => provider.assertConfigured({ ...request, targetLanguage: 'fr' })).toThrow(
      expect.objectContaining({ code: 'unsupported_translation' }),
    );
    await expect(provider.translate('text', request, context)).rejects.toMatchObject({
      code: 'unsupported_translation',
    });
  });
  it('reports the missing model before accepting work', async () => {
    const provider = new NodeProviders();
    expect(() => provider.assertConfigured(request)).toThrow(
      expect.objectContaining({
        code: 'provider_not_configured',
        details: { provider: 'local', setting: 'MEDIA_ASR_MODEL_DIR' },
      }),
    );
    await expect(
      provider.process({ uri: '/a.wav', fileName: 'a.wav', fingerprint: 'h' }, request, context),
    ).rejects.toMatchObject({ code: 'provider_not_configured' });
  });
});

// Runs only where the 641 MB model is unpacked: MEDIA_TEST_ASR_MODEL_DIR=<dir> pnpm vitest run ...
describe.skipIf(!process.env.MEDIA_TEST_ASR_MODEL_DIR)('Parakeet through sherpa-onnx', () => {
  it('decodes real audio without blocking the event loop', async () => {
    const transcriber = new LocalTranscriber({
      load: () => loadSherpaRecognizer(process.env.MEDIA_TEST_ASR_MODEL_DIR!, 4),
    });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const output = await transcriber.transcribe(speech, signal, { durationMs: 20_000 });
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(2);
    expect(output.provenance?.transcription).toMatchObject({ provider: 'local' });
  }, 120_000);
});
