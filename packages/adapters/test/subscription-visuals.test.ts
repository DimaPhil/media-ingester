import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaSdk } from '@media-ingest/sdk';
import { expect, it, vi } from 'vitest';
import { NodeFiles } from '../src/files.js';
import { NodeMedia, runCommand } from '../src/media.js';
import { NodeProviders } from '../src/providers.js';
import { NodeSources } from '../src/sources.js';
import { runSubscriptionProcess } from '../src/subscription-runtime.js';

vi.mock('../src/subscription-runtime.js', async (original) => ({
  ...(await original<typeof import('../src/subscription-runtime.js')>()),
  runSubscriptionProcess: vi.fn(),
}));

it.for([
  { extension: 'png', mode: 'overview', count: 1 },
  { extension: 'jpg', mode: 'detailed', count: 1 },
  { extension: 'mp4', mode: 'detailed', count: 2 },
] as const)(
  'completes $mode subscription understanding of $extension',
  async ({ extension, mode, count }, { onTestFinished }) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'subscription-visuals-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const path = join(root, `source.${extension}`);
    await runCommand(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=blue:s=32x30:r=1',
        '-frames:v',
        extension === 'mp4' ? '6' : '1',
        path,
      ],
      new AbortController().signal,
    );
    const runner = vi
      .mocked(runSubscriptionProcess)
      .mockReset()
      .mockImplementation(async (_, args) => {
        const images = args.filter((_, index) => args[index - 1] === '--image');
        expect(images).toHaveLength(count);
        for (const image of images) expect((await readFile(image)).readUInt16BE()).toBe(0xffd8);
        await writeFile(
          args[args.indexOf('-o') + 1]!,
          JSON.stringify({ text: 'Blue', segments: [], timeRanges: [], detectedLanguage: null }),
        );
        return { stdout: '', stderr: '', exitCode: 0 };
      });
    const files = new NodeFiles({ workRoot: root });
    const sdk = new MediaSdk({
      sources: new NodeSources({ files }),
      media: new NodeMedia({ files }),
      provider: new NodeProviders({
        subscription: {
          codexHome: join(root, 'home'),
          transcriber: { configured: true, transcribe: vi.fn() },
        },
      }),
      providerAttempts: 1,
    });
    const job = await sdk.submit('owner', {
      kind: 'understanding',
      provider: 'codex',
      mode,
      prompt: 'Describe the color',
      source: (await files.upload('owner', 'media', (await readFile(path)).toString('base64')))
        .source,
    });
    await sdk.runNext();
    expect(await sdk.get('owner', job.id)).toMatchObject({
      status: 'completed',
      error: null,
      result: {
        text: 'Blue',
        provenance: {
          mode,
          visuals: { count, strategy: mode === 'overview' ? 'scenes' : 'periodic' },
          ...(mode === 'detailed' ? { frameIntervalMs: 5000 } : {}),
        },
      },
    });
    expect(runner).toHaveBeenCalledTimes(1);
  },
);
