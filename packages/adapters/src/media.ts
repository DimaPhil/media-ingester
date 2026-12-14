import { spawn } from 'node:child_process';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  MediaError,
  type AdapterContext,
  type Artifact,
  type Chunk,
  type LoudnessProfile,
  type MediaAdapter,
  type MediaChunkKind,
} from '@media-ingest/sdk';
import { NodeFiles } from './files.js';
import { runCommand } from './run-command.js';
import { mediaInputPolicy, photoFrameMs, photoInput, unreadable } from './media-input.js';
import { probeMedia } from './probe.js';

export { runCommand } from './run-command.js';
export class NodeMedia implements MediaAdapter {
  constructor(
    private readonly options: {
      files: NodeFiles;
      ffmpegPath?: string;
      ffprobePath?: string;
      timeoutMs?: number;
    },
  ) {}
  async inspect(artifact: Artifact, context: AdapterContext) {
    if (
      await photoInput(
        artifact.uri,
        context.signal,
        this.options.ffprobePath,
        this.options.timeoutMs,
      )
    )
      return { durationMs: photoFrameMs, hasAudio: false, hasVideo: true };
    const { durationMs, hasAudio, hasVideo } = await probeMedia(artifact.uri, {
      signal: context.signal,
      ffprobePath: this.options.ffprobePath,
      ffmpegPath: this.options.ffmpegPath,
      timeoutMs: this.options.timeoutMs,
    });
    return { durationMs, hasAudio, hasVideo };
  }
  async chunk(
    artifact: Artifact,
    chunk: Chunk,
    kind: MediaChunkKind,
    context: AdapterContext,
  ): Promise<Artifact> {
    if (
      !Number.isSafeInteger(chunk.index) ||
      chunk.index < 0 ||
      !Number.isFinite(chunk.startMs) ||
      chunk.startMs < 0 ||
      !Number.isFinite(chunk.endMs) ||
      chunk.endMs <= chunk.startMs
    )
      throw new MediaError('invalid_chunk', 'Invalid media chunk');
    const directory = this.options.files.workspace(context);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const pcm = kind === 'audio_pcm';
    const audio = kind === 'transcription' || kind === 'audio' || pcm;
    const photo = await photoInput(
      artifact.uri,
      context.signal,
      this.options.ffprobePath,
      this.options.timeoutMs,
    );
    if (photo && (audio || chunk.startMs !== 0 || chunk.endMs !== photoFrameMs))
      throw new MediaError('invalid_media', 'Photo requires a single visual chunk');
    const fileName = `chunk-${chunk.index}.${pcm ? 'wav' : audio ? 'mp3' : 'mp4'}`;
    const destination = join(directory, fileName);
    const codecs = audio
      ? ['-vn', '-ac', '1', '-ar', '16000', ...(pcm ? ['-c:a', 'pcm_s16le'] : ['-b:a', '64k'])]
      : [
          // Explicit maps skip cover art (attached_pic), which libx264 cannot encode into MP4.
          ...(photo ? [] : ['-map', '0:V:0?', '-map', '0:a:0?']),
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-c:a',
          'aac',
        ];
    await runCommand(
      this.options.ffmpegPath ?? 'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-y',
        '-ss',
        String(chunk.startMs / 1000),
        ...(photo ?? mediaInputPolicy),
        '-i',
        artifact.uri,
        '-t',
        String((chunk.endMs - chunk.startMs) / 1000),
        ...codecs,
        ...(photo
          ? ['-frames:v', '1', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p']
          : []),
        destination,
      ],
      context.signal,
      this.options.timeoutMs,
    ).catch((error: unknown) => {
      // The source probed as readable; a decode failure here is corrupt media mid-stream.
      throw unreadable(error);
    });
    const sizeBytes = (await stat(destination)).size;
    if (!sizeBytes) throw new MediaError('invalid_media', 'Encoded chunk is empty');
    return {
      uri: destination,
      fileName,
      sizeBytes,
      mimeType: pcm ? 'audio/wav' : audio ? 'audio/mpeg' : 'video/mp4',
      durationMs: chunk.endMs - chunk.startMs,
    };
  }
  /** Decodes the first audio stream once and reports power per 20 ms frame. */
  async loudness(artifact: Artifact, context: AdapterContext): Promise<LoudnessProfile> {
    const sampleRate = 8000;
    const frameMs = 20;
    const frameSamples = (sampleRate * frameMs) / 1000;
    const child = spawn(
      this.options.ffmpegPath ?? 'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        ...mediaInputPolicy,
        '-i',
        artifact.uri,
        '-map',
        '0:a:0',
        '-vn',
        '-ac',
        '1',
        '-ar',
        String(sampleRate),
        '-f',
        's16le',
        '-',
      ],
      {
        signal: AbortSignal.any([
          context.signal,
          AbortSignal.timeout(this.options.timeoutMs ?? 15 * 60_000),
        ]),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    exited.catch(() => undefined);
    child.stderr.resume();
    const levels: number[] = [];
    const full = 32768 * 32768;
    let carry: Buffer = Buffer.alloc(0);
    let squares = 0;
    let samples = 0;
    for await (const data of child.stdout as AsyncIterable<Buffer>) {
      const buffer = carry.length ? Buffer.concat([carry, data]) : data;
      const usable = buffer.length - (buffer.length % 2);
      for (let offset = 0; offset < usable; offset += 2) {
        const sample = buffer.readInt16LE(offset);
        squares += sample * sample;
        if (++samples === frameSamples) {
          levels.push(squares ? 10 * Math.log10(squares / samples / full) : -Infinity);
          squares = 0;
          samples = 0;
        }
      }
      carry = buffer.subarray(usable);
    }
    if (samples) levels.push(squares ? 10 * Math.log10(squares / samples / full) : -Infinity);
    const code = await exited;
    if (code !== 0)
      throw new MediaError('invalid_media', 'Audio level analysis failed', false, {
        tool: 'ffmpeg',
        exitCode: code,
      });
    return { frameMs, levels };
  }
  /** Removes a chunk this adapter wrote; anything outside the attempt workspace is left alone. */
  async release(artifact: Artifact, context: AdapterContext): Promise<void> {
    const directory = resolve(this.options.files.workspace(context));
    const target = resolve(artifact.uri);
    if (dirname(target) !== directory || !/^chunk-\d+\.[a-z0-9]+$/.test(basename(target))) return;
    await rm(target, { force: true });
  }
  /**
   * Removes this attempt's workspace and those of earlier attempts of the same job: a later
   * attempt only runs once the earlier lease is gone, so a crashed attempt's files are leftovers.
   */
  async cleanup(context: AdapterContext): Promise<void> {
    const workspace = this.options.files.workspace(context);
    await rm(workspace, { recursive: true, force: true });
    const job = dirname(workspace);
    const earlier = (await readdir(job).catch(() => [] as string[])).filter(
      (name) => /^\d{1,9}$/.test(name) && Number(name) < context.attempt,
    );
    for (const name of earlier) await rm(join(job, name), { recursive: true, force: true });
  }
}
