import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeFailure } from '@media-ingest/sdk';
import { CommandError } from '../src/command-error.js';
import { NodeFiles } from '../src/files.js';
import { NodeMedia } from '../src/media.js';
import { unreadable } from '../src/media-input.js';
import { probeMedia } from '../src/probe.js';
import { prepareVisuals } from '../src/subscription-media.js';

const transcribe = vi.fn();

const run = promisify(execFile);
/** Generates a fixture from space-separated ffmpeg arguments and an output path. */
const ffmpeg = (args: string, output: string) =>
  run('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args.split(' '), output]);
const roots: string[] = [];
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'media-probe-'));
  roots.push(root);
  return {
    root,
    files: new NodeFiles({ workRoot: root }),
    context: { ownerId: 'owner', jobId: 'job', attempt: 1, signal: new AbortController().signal },
  };
}
afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const subscription = { transcriber: { configured: true, transcribe } };

describe('media probing', () => {
  it('treats cover art as no video and still encodes a video-kind chunk', async () => {
    const { root, files, context } = await setup();
    const path = join(root, 'podcast.mp3');
    await ffmpeg(
      '-f lavfi -i sine=d=2 -f lavfi -i color=c=red:s=64x64:d=0.04 -map 0:a -map 1:v ' +
        '-c:a libmp3lame -c:v mjpeg -disposition:v attached_pic',
      path,
    );
    const artifact = await files.artifact(path, 'podcast.mp3');
    const media = new NodeMedia({ files });
    expect(await media.inspect(artifact, context)).toEqual({
      durationMs: expect.closeTo(2040, -2),
      hasAudio: true,
      hasVideo: false,
    });
    // libx264 cannot encode the attached picture into MP4; explicit maps leave it out.
    const chunk = await media.chunk(
      artifact,
      { index: 0, startMs: 0, endMs: 1500 },
      'video',
      context,
    );
    expect(await probeMedia(chunk.uri, { signal: context.signal })).toMatchObject({
      hasAudio: true,
      hasVideo: false,
    });
  });

  it('measures live-muxed WebM without a container duration', async () => {
    const { root, files, context } = await setup();
    const path = join(root, 'recording.webm');
    // Writing to a pipe leaves no duration in the header, like MediaRecorder output.
    await run('sh', [
      '-c',
      'ffmpeg -nostdin -v error -f lavfi -i sine=d=3 -c:a libopus -f webm - > "$1"',
      'sh',
      path,
    ]);
    const { stdout } = await run('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      path,
    ]);
    expect(stdout).toContain('N/A');
    const info = await new NodeMedia({ files }).inspect(
      await files.artifact(path, 'r.webm'),
      context,
    );
    expect(info).toMatchObject({ hasAudio: true, hasVideo: false });
    expect(Math.abs(info.durationMs - 3000)).toBeLessThan(100);
  });

  it('counts the last frame of a durationless video scan', async () => {
    const { root, context } = await setup();
    const path = join(root, 'slides.webm');
    // Two frames five seconds apart; the last packet starts at 5 s and shows until 10 s.
    await run('sh', [
      '-c',
      'ffmpeg -nostdin -v error -f lavfi -i color=c=red:s=64x64:r=0.2:d=10 -c:v libvpx -f webm - > "$1"',
      'sh',
      path,
    ]);
    expect(await probeMedia(path, { signal: context.signal })).toMatchObject({
      durationMs: 10_000,
      hasVideo: true,
      frameMs: 5000,
    });
  });

  it('reports unreadable files and unknown durations as invalid_media', async () => {
    const { root, files, context } = await setup();
    const path = join(root, 'page.mp4');
    await writeFile(path, '<html><body>Sign in</body></html>');
    await expect(
      new NodeMedia({ files }).inspect(await files.artifact(path, 'page.mp4'), context),
    ).rejects.toMatchObject({ code: 'invalid_media', details: { tool: 'ffprobe' } });
    const run = vi.fn(async (binary: string) =>
      binary === 'ffprobe' ? JSON.stringify({ format: {}, streams: [] }) : 'progress=end\n',
    );
    await expect(probeMedia(path, { signal: context.signal, run })).rejects.toMatchObject({
      code: 'invalid_media',
      details: { reason: 'unknown_duration' },
    });
    run.mockImplementationOnce(async () =>
      JSON.stringify({ streams: [{ codec_type: 'audio', duration: '4.5' }] }),
    );
    expect(await probeMedia(path, { signal: context.signal, run })).toMatchObject({
      durationMs: 4500,
      hasAudio: true,
    });
  });

  it('keeps a tool that ran out of disk, memory or file handles retryable, not invalid_media', async () => {
    const { root, context } = await setup();
    const path = join(root, 'clip.mp4');
    await writeFile(path, 'clip');
    const failed = (stderr: string) =>
      new CommandError('ffmpeg', 1, null, false, false, { stderr: `[out#0/mp4] ${stderr}` });
    for (const stderr of [
      'Error writing trailer: No space left on device',
      'Cannot allocate memory',
      'Too many open files',
    ]) {
      const exhausted = failed(stderr);
      const run = vi.fn(async () => Promise.reject(exhausted));
      await expect(probeMedia(path, { signal: context.signal, run })).rejects.toBe(exhausted);
      expect(unreadable(exhausted, 'Video')).toBe(exhausted);
      expect(describeFailure(exhausted, { stage: 'inspecting' })).toMatchObject({
        code: 'processing_failed',
        retryable: true,
      });
    }
    expect(unreadable(failed('Invalid data found when processing input'))).toMatchObject({
      code: 'invalid_media',
      retryable: false,
    });
  });

  it('samples only inside the canonical window despite re-encoding slack', async () => {
    const { root, files, context } = await setup();
    const path = join(root, 'slides.mp4');
    await ffmpeg('-f lavfi -i testsrc=d=6:r=1:s=64x64 -pix_fmt yuv420p', path);
    const source = await files.artifact(path, 'slides.mp4');
    const media = new NodeMedia({ files });
    const chunk = await media.chunk(
      source,
      { index: 0, startMs: 0, endMs: 2340 },
      'video',
      context,
    );
    // The encoder ends on a frame boundary, about 3 s, more than 250 ms past the planned span.
    expect((await probeMedia(chunk.uri, { signal: context.signal })).durationMs).toBeGreaterThan(
      2600,
    );
    const prepared = await prepareVisuals(
      source,
      { index: 0, startMs: 0, endMs: 2340 },
      'periodic',
      context,
      subscription,
    );
    expect(prepared).toHaveLength(1);
    expect(transcribe).not.toHaveBeenCalled();
    await expect(
      prepareVisuals(
        source,
        { index: 0, startMs: 0, endMs: 60001 },
        'periodic',
        context,
        subscription,
      ),
    ).rejects.toMatchObject({ code: 'subscription_invalid_media' });
  });

  it('stops frame sampling where a shorter video stream ends', async () => {
    const { root, files, context } = await setup();
    const path = join(root, 'intro.mp4');
    await ffmpeg(
      '-f lavfi -i sine=d=12 -f lavfi -i testsrc=d=1:r=5:s=64x64 -c:a aac -c:v libx264 -pix_fmt yuv420p',
      path,
    );
    const artifact = { ...(await files.artifact(path, 'intro.mp4')), durationMs: 12_000 };
    const prepared = await prepareVisuals(
      artifact,
      { index: 0, startMs: 0, endMs: 12000 },
      'periodic',
      context,
      subscription,
    );
    expect(transcribe).not.toHaveBeenCalled();
    expect(prepared.map((frame) => frame.atMs)).toEqual([0]);
  });

  it('distinguishes no readable frame from failed extraction', async () => {
    const { root, files, context } = await setup();
    const silent = join(root, 'silent.mp4');
    await ffmpeg('-f lavfi -i testsrc=d=2:r=5:s=64x64 -c:v libx264 -pix_fmt yuv420p', silent);
    const artifact = await files.artifact(silent, 'silent.mp4');
    // An extractor that exits 0 without writing stands in for a video with no frame at 0 s.
    await expect(
      prepareVisuals(artifact, { index: 0, startMs: 0, endMs: 2000 }, 'periodic', context, {
        ...subscription,
        ffmpegPath: 'true',
      }),
    ).resolves.toEqual([]);
    await expect(
      prepareVisuals(artifact, { index: 0, startMs: 0, endMs: 2000 }, 'periodic', context, {
        ...subscription,
        ffmpegPath: 'false',
      }),
    ).rejects.toMatchObject({ code: 'invalid_media', details: { tool: 'false', exitCode: 1 } });
    expect(transcribe).not.toHaveBeenCalled();
  });
});

describe('chunk release', () => {
  it('cleans up earlier attempts of the same job but not later ones or other jobs', async () => {
    const { files, context } = await setup();
    const media = new NodeMedia({ files });
    const at = (attempt: number, jobId = 'job') => files.workspace({ ...context, jobId, attempt });
    const dirs = [at(1), at(2), at(3), at(4), at(1, 'other')];
    for (const dir of dirs) await run('mkdir', ['-p', dir]);
    await media.cleanup({ ...context, attempt: 3 });
    const { access } = await import('node:fs/promises');
    for (const dir of [at(1), at(2), at(3)]) await expect(access(dir)).rejects.toThrow();
    for (const dir of [at(4), at(1, 'other')]) await expect(access(dir)).resolves.toBeUndefined();
  });
  it('removes a chunk inside the attempt workspace and leaves everything else', async () => {
    const { root, files, context } = await setup();
    const media = new NodeMedia({ files });
    const workspace = files.workspace(context);
    await run('mkdir', ['-p', workspace]);
    const chunk = join(workspace, 'chunk-3.mp3');
    const source = join(workspace, 'source.mp4');
    const outside = join(root, 'chunk-4.mp3');
    for (const path of [chunk, source, outside]) await writeFile(path, 'x');
    await media.release({ uri: chunk, fileName: 'chunk-3.mp3' }, context);
    await media.release({ uri: source, fileName: 'source.mp4' }, context);
    await media.release({ uri: outside, fileName: 'chunk-4.mp3' }, context);
    const { access } = await import('node:fs/promises');
    await expect(access(chunk)).rejects.toThrow();
    await expect(access(source)).resolves.toBeUndefined();
    await expect(access(outside)).resolves.toBeUndefined();
  });
});
