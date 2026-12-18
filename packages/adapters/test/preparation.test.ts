import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { articleResultSchema, type Submission } from '@media-ingest/contracts';
import {
  MediaError,
  MediaSdk,
  MemoryJobRepository,
  type ArticleAdapter,
  type CaptionOutcome,
  type ChunkOutput,
  type JobRepository,
  type ProviderAdapter,
  type SdkOptions,
  type SourceAdapter,
} from '@media-ingest/sdk';
import {
  lockDatabase,
  testDatabaseUrl,
  verifyDisposableDatabase,
} from '../../../test/support/database.js';
import { createDatabase } from '../src/database.js';
import { NodeFiles } from '../src/files.js';
import { applyMigrations, PostgresJobRepository } from '../src/postgres.js';
import * as commands from '../src/run-command.js';
import * as network from '../src/safe-fetch.js';
import { YtDlpSourceRegistry } from '../src/source-registry.js';
import { YouTubeSource } from '../src/sources/youtube.js';

const url = testDatabaseUrl();
const owner = 'viewer';
const source = { kind: 'youtube', uri: 'https://youtu.be/abc12345678' } as const;
const question = { kind: 'understanding', source, prompt: 'Describe the chart.' } as const;
const transcription = { kind: 'transcription', source } as const;
const article = { kind: 'article', source } as const;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const segment = (text: string, startMs = 400, endMs = 9_000) => ({ text, startMs, endMs });
const speech: ChunkOutput = {
  text: 'Recorded speech',
  segments: [segment('Recorded speech')],
  timeRanges: [],
  detectedLanguage: 'en',
  provenance: { transcription: { provider: 'local', engine: 'sherpa-onnx', model: 'parakeet' } },
};
function captions(text: string): CaptionOutcome {
  return {
    trackKind: 'manual',
    language: 'en',
    format: 'vtt',
    trackId: 'en',
    durationMs: 10_000,
    bytes: Buffer.from(`WEBVTT\n\n00:00:00.400 --> 00:00:09.000\n${text}\n`),
    segments: [segment(text)],
  };
}

function fixture(repository: JobRepository, clock: () => number) {
  const bytes = new Map<string, Uint8Array>();
  const blobs = {
    async put(ownerId: string, data: Uint8Array) {
      const ref = randomUUID();
      bytes.set(`${ownerId}/${ref}`, Uint8Array.from(data));
      return ref;
    },
    async get(ownerId: string, ref: string) {
      return bytes.get(`${ownerId}/${ref}`) ?? null;
    },
  };
  const sources = {
    resolve: vi.fn<SourceAdapter['resolve']>(async (input) => ({
      source: input,
      fileName: 'talk.mp4',
      metadata: {
        mediaId: input.uri.split('/').at(-1),
        durationMs: 10_000,
        downloadProvider: input.kind,
      },
    })),
    captions: vi.fn<NonNullable<SourceAdapter['captions']>>(async () => ({ reason: 'missing' })),
    materialize: vi.fn<SourceAdapter['materialize']>(async () => ({
      uri: '/fixture/talk.mp4',
      fileName: 'talk.mp4',
      sizeBytes: 42,
      fingerprint: digest('video'),
    })),
  };
  const media = {
    inspect: vi.fn(async () => ({ durationMs: 10_000, hasAudio: true, hasVideo: true })),
    chunk: vi.fn<SdkOptions['media']['chunk']>(async (artifact, window) => ({
      ...artifact,
      durationMs: window.endMs - window.startMs,
    })),
    cleanup: vi.fn(async () => {}),
  };
  const provider = {
    localChecksum: digest('model'),
    frameIntervalMs: 5000,
    resolveModel: vi.fn<ProviderAdapter['resolveModel']>((request) =>
      request.provider === 'local' ? 'parakeet' : 'writer',
    ),
    chunkDurationMs: vi.fn<ProviderAdapter['chunkDurationMs']>((request) =>
      request.kind === 'transcription' ? 600_000 : 60_000,
    ),
    process: vi.fn<ProviderAdapter['process']>(async () => structuredClone(speech)),
    visuals: vi.fn<NonNullable<ProviderAdapter['visuals']>>(async (_artifact, window, strategy) => [
      { id: 'f1', atMs: window.startMs + 1000, bytes: Buffer.from(`${strategy}-${window.index}`) },
    ]),
    reason: vi.fn<NonNullable<ProviderAdapter['reason']>>(async (_input, request) => ({
      text: request.prompt,
      segments: [segment('Answer', 100, 500)],
      timeRanges: [],
      detectedLanguage: 'en',
    })),
    synthesize: vi.fn<NonNullable<ProviderAdapter['synthesize']>>(async () => ({
      text: 'Summary',
      timeRanges: [],
    })),
    translate: vi.fn<NonNullable<ProviderAdapter['translate']>>(async () => 'Ответ'),
  };
  const frameId = digest('figure');
  const writer = {
    write: vi.fn<ArticleAdapter['write']>(async ({ frames }) => ({
      sourceLanguage: 'en',
      article: {
        title: 'Reading the chart',
        dek: 'The figures',
        language: 'en',
        audience: 'Analysts',
        categories: [],
        takeaways: [1, 2].map((index) => ({
          atMs: index * 1000,
          label: `Point ${index}`,
          text: 'Observation',
        })),
        sections: [1, 2, 3].map((index) => ({
          atMs: index * 1000,
          heading: `Section ${index}`,
          paragraphs: ['Prose'],
          ...(index === 1
            ? { figure: { atMs: frames[0]!.atMs, caption: 'Chart', alt: 'Bars' } }
            : {}),
        })),
      },
    })),
    render: vi.fn<ArticleAdapter['render']>(async ({ draft }) => ({
      article: {
        ...draft.article,
        sections: draft.article.sections.map(({ figure, ...section }) =>
          figure ? { ...section, figure: { ...figure, frameId } } : section,
        ),
      },
      frames: [
        { id: frameId, atMs: 1000, width: 1280, height: 720, contentType: 'image/webp', bytes: 6 },
      ],
    })),
  };
  const makeSdk = (revisions: SdkOptions['revisions'] = {}) =>
    new MediaSdk({
      repository,
      clock,
      providerAttempts: 1,
      chunkConcurrency: 1,
      blobs,
      sources,
      media,
      provider,
      article: writer,
      revisions,
    });
  const sdk = makeSdk();
  async function run(input: Submission, client = sdk, ownerId = owner, key?: string) {
    const job = await client.submit(ownerId, input, key);
    expect(await client.runNext()).toBe(true);
    const view = await client.get(ownerId, job.id);
    expect(view.error).toBeNull();
    expect(view.status).toBe('completed');
    const result = await client.getResult(ownerId, job.id);
    expect(result.result).toEqual(view.result);
    return result;
  }
  return { sdk, run, makeSdk, bytes, blobs, sources, media, provider, writer };
}

it('shares a bitexact yt-dlp rendition only across local frame consumers', async ({
  onTestFinished,
}) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'renditions-'));
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await rm(workRoot, { recursive: true, force: true });
  });
  const youtube = new YouTubeSource(
    { files: new NodeFiles({ workRoot }) },
    new YtDlpSourceRegistry(),
  );
  const { sources, run, provider } = fixture(new MemoryJobRepository(), Date.now);
  sources.materialize.mockImplementation(youtube.materialize.bind(youtube));
  vi.spyOn(network, 'publicUrl').mockImplementation(async (uri) => ({
    url: new URL(uri),
    address: '1.1.1.1',
    family: 4,
  }));
  const renditions: string[][] = [];
  vi.spyOn(commands, 'runCommand').mockImplementation(async (_binary, args) => {
    const rendition = args.slice(args.indexOf('-f'), args.indexOf('-f') + 2);
    for (const step of ['Merger', 'FixupM3u8', 'FixupM4a'])
      expect(args).toContain(step + '+ffmpeg_o:-fflags +bitexact');
    renditions.push(rendition);
    const template = args[args.indexOf('-o') + 1]!;
    await writeFile(
      template.replace('%(id)s.%(ext)s', 'abc12345678.mp4'),
      JSON.stringify(rendition),
    );
    return '';
  });

  await run(question);
  await run({ ...question, mode: 'detailed' });
  await run(article);
  const capped = ['-f', 'bv*[height<=720]+ba/b[height<=720]/bv*+ba/b'];
  expect(renditions).toEqual([capped, capped, capped]);
  expect(provider.process).toHaveBeenCalledTimes(1);

  await run(transcription);
  await run({ ...question, provider: 'google-gemini' });
  const context = {
    ownerId: owner,
    jobId: randomUUID(),
    attempt: 1,
    signal: new AbortController().signal,
  };
  await youtube.materialize(await sources.resolve(source, context), context, { maxBytes: 1024 });
  expect(renditions.slice(3)).toEqual([
    ['-f', 'bestaudio/worst[vcodec!=none][acodec!=none]/best[ext=mp4]/best'],
    ['-f', 'best[ext=mp4]/best/bv*+ba/b'],
    ['-f', 'best[ext=mp4]/best/bv*+ba/b'],
  ]);
});

for (const backend of ['memory', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !url)(`prepared inputs: ${backend}`, () => {
    const database = backend === 'postgres' && url ? createDatabase(url, 4) : undefined;
    let unlock: (() => Promise<void>) | undefined;
    let now: number;
    let fresh: ReturnType<typeof fixture>;
    const reset = async () => {
      if (database) await sql`TRUNCATE media_v3.jobs, media_v3.media CASCADE`.execute(database);
    };
    beforeAll(async () => {
      if (!database) return;
      await verifyDisposableDatabase(database, url!);
      unlock = await lockDatabase(database);
      await applyMigrations(database);
    }, 600_000);
    afterAll(async () => {
      try {
        if (unlock) await reset();
      } finally {
        await unlock?.();
        await database?.destroy();
      }
    });
    beforeEach(async () => {
      await reset();
      now = Date.UTC(2026, 0, 1);
      const clock = () => now;
      fresh = fixture(
        database ? new PostgresJobRepository(database, clock) : new MemoryJobRepository(),
        clock,
      );
    });

    it('answers five questions with one ASR pass and scan, then reuses the exact result and shares both inputs with other writers', async () => {
      const { run, provider, writer, sources } = fresh;
      const prompts = Array.from({ length: 5 }, (_, index) => ({
        ...question,
        prompt: `Question ${index}`,
      }));
      for (const input of prompts) {
        const receipt = await run(input);
        expect(receipt.result).toMatchObject({
          provider: 'codex',
          text: input.prompt,
          segments: [segment('Answer', 100, 500)],
          provenance: { mode: 'overview', visuals: { strategy: 'scenes', count: 1 } },
        });
        expect(receipt.result.provenance).not.toHaveProperty('frameIntervalMs');
      }
      const repeat = await run(prompts[4]!);
      expect(repeat.cachedFrom).toBeDefined();
      expect(provider.reason).toHaveBeenCalledTimes(5);
      await run({ ...question, provider: 'claude-code' });
      const written = await run(article);
      expect(articleResultSchema.parse(written.result)).toMatchObject({
        segments: speech.segments,
        text: expect.stringContaining('Prose'),
        frames: [{ atMs: 1000 }],
      });
      expect(writer.write).toHaveBeenCalledTimes(1);
      expect(writer.render).toHaveBeenCalledTimes(1);
      expect(provider.reason).toHaveBeenCalledTimes(6);
      expect(provider.process).toHaveBeenCalledTimes(1);
      expect(provider.visuals).toHaveBeenCalledTimes(1);
      expect(provider.synthesize).not.toHaveBeenCalled();
      expect(provider.translate).not.toHaveBeenCalled();
      expect(sources.resolve).toHaveBeenCalledTimes(8);
      expect(sources.materialize).toHaveBeenCalledTimes(8);
      expect(
        sources.materialize.mock.calls.every(([, , options]) => options?.maxVideoHeight === 720),
      ).toBe(true);
    });

    it('refreshes captions without acquiring media and adds only visuals for the article', async () => {
      const { sources, media, provider, run, writer } = fresh;
      sources.captions.mockResolvedValue(captions('First words'));
      const hit = await run(transcription);
      expect(hit.result).toMatchObject({
        provider: 'youtube',
        model: null,
        text: 'First words',
        segments: [segment('First words')],
        timeRanges: [],
        detectedLanguage: 'en',
        provenance: {
          transcription: {
            provider: 'youtube',
            trackKind: 'manual',
            format: 'vtt',
            language: 'en',
          },
        },
      });
      expect(hit.fingerprint).toBeNull();
      expect(hit.media?.inspection.basis).toBe('source-metadata');
      expect(hit.media).not.toHaveProperty('sizeBytes');
      expect(sources.materialize).not.toHaveBeenCalled();
      expect(media.inspect).not.toHaveBeenCalled();
      expect(media.chunk).not.toHaveBeenCalled();
      expect(provider.visuals).not.toHaveBeenCalled();
      expect(provider.reason).not.toHaveBeenCalled();
      expect((await run(transcription)).cachedFrom).toBe(hit.id);
      expect(sources.materialize).not.toHaveBeenCalled();
      const written = await run(article);
      expect(written.result.provenance?.evidenceDigests).toContain(
        hit.result.provenance?.evidenceDigests?.[0],
      );
      expect(writer.write.mock.calls[0]![0].transcript.segments).toEqual(hit.result.segments);
      expect(sources.materialize).toHaveBeenCalledTimes(1);
      expect(provider.visuals).toHaveBeenCalledTimes(1);
      sources.captions.mockResolvedValue(captions('Edited words'));
      const edited = await run(transcription);
      expect(edited.cachedFrom).toBeUndefined();
      expect(edited.result.segments).toEqual([segment('Edited words')]);
      expect(sources.captions).toHaveBeenCalledTimes(4);
      expect(provider.process).not.toHaveBeenCalled();
    });

    it('isolates captions by source and parser revision even with identical video bytes', async () => {
      const { sources, run, provider, makeSdk } = fresh;
      sources.captions
        .mockResolvedValueOnce(captions('Original'))
        .mockResolvedValue(captions('Other'));
      await run(question);
      const other = { ...question, source: { ...source, uri: 'https://youtu.be/xyz12345678' } };
      await run(other);
      await run(other, makeSdk({ parser: 'new-parser' }));
      expect(provider.reason.mock.calls.map(([input]) => input.transcript.text)).toEqual([
        'Original',
        'Other',
        'Other',
      ]);
      expect(provider.visuals).toHaveBeenCalledTimes(2);
      expect(provider.process).not.toHaveBeenCalled();
    });

    it('does not cache a caption miss, and never probes for explicit local or non-YouTube speech', async () => {
      const { sources, run, provider } = fresh;
      const fallback = await run(transcription);
      expect(fallback.result).toMatchObject({
        provider: 'local',
        provenance: { fallbackReason: 'missing' },
      });
      expect(sources.materialize.mock.calls[0]![2]?.audioOnly).toBe(true);
      sources.captions.mockResolvedValue(captions('Now available'));
      expect((await run(transcription)).result.provider).toBe('youtube');
      expect((await run({ ...transcription, provider: 'local' })).result.provider).toBe('local');
      expect(
        (
          await run({
            ...transcription,
            source: { kind: 'http', uri: 'https://example.test/talk.mp4' },
          })
        ).result.provider,
      ).toBe('local');
      expect(sources.captions).toHaveBeenCalledTimes(2);
      expect(provider.process).toHaveBeenCalledTimes(2);
    });

    it('shares speech with detailed windows and clips each side of a crossing exactly once', async () => {
      const { media, run, provider } = fresh;
      media.inspect.mockResolvedValue({ durationMs: 70_000, hasAudio: true, hasVideo: true });
      provider.process.mockResolvedValue({
        ...speech,
        segments: [segment('Recorded speech', 59_000, 61_000)],
      });
      await run(question);
      provider.reason
        .mockResolvedValueOnce({ ...speech, segments: [segment('Shared event', 57_100, 57_500)] })
        .mockResolvedValueOnce({
          ...speech,
          segments: [segment('Shared event', 1100, 1500), segment('Answer', 4100, 4500)],
        });
      const result = await run({ ...question, mode: 'detailed' as const });
      expect(provider.process).toHaveBeenCalledTimes(1);
      expect(
        provider.visuals.mock.calls.map(([, window, strategy]) => [
          strategy,
          window.startMs,
          window.endMs,
        ]),
      ).toEqual([
        ['scenes', 0, 70_000],
        ['periodic', 0, 60_000],
        ['periodic', 56_000, 70_000],
      ]);
      expect(provider.reason.mock.calls.map(([input]) => input.transcript.segments)).toEqual([
        [segment('Recorded speech', 59_000, 61_000)],
        [segment('Recorded speech', 59_000, 60_000)],
        [segment('Recorded speech', 3000, 5000)],
      ]);
      expect(provider.reason.mock.calls.slice(1).map(([input]) => input.segmentIds)).toEqual([
        [0],
        [0],
      ]);
      expect(provider.synthesize).toHaveBeenCalledTimes(1);
      expect(result.result).toMatchObject({
        segments: [segment('Shared event', 57_100, 57_500), segment('Answer', 60_100, 60_500)],
        provenance: {
          mode: 'detailed',
          visuals: { strategy: 'periodic', count: 2 },
          frameIntervalMs: 5000,
        },
      });
    });

    it('partitions large overviews without losing cues or double-counting frames at the cut', async () => {
      const { run, provider } = fresh;
      const early = 'a'.repeat(130_000);
      const late = 'b'.repeat(130_000);
      provider.process.mockResolvedValue({
        ...speech,
        text: `${early} ${late}`,
        segments: [segment(early, 0, 4000), segment(late, 5000, 9900)],
      });
      provider.visuals.mockResolvedValue(
        [4999, 5000, 10000].map((atMs) => ({
          id: `f${atMs}`,
          atMs,
          bytes: Buffer.from(String(atMs)),
        })),
      );
      const receipt = await run(question);
      expect(provider.reason.mock.calls.map(([input]) => input.transcript.segments)).toEqual([
        [segment(early, 0, 4000)],
        [segment(late, 0, 4900)],
      ]);
      expect(
        provider.reason.mock.calls.map(([input]) => input.frames.map((frame) => frame.atMs)),
      ).toEqual([[4999], [0, 5000]]);
      expect(provider.synthesize).toHaveBeenCalledTimes(1);
      expect(receipt.result.segments).toEqual([
        segment('Answer', 100, 500),
        segment('Answer', 5100, 5500),
      ]);
    });

    it.each([true, false])(
      'uses only the available modality when hasAudio=%s',
      async (hasAudio) => {
        const { run, media, provider } = fresh;
        media.inspect.mockResolvedValue({ durationMs: 10_000, hasAudio, hasVideo: !hasAudio });
        await run(question);
        expect(provider.process).toHaveBeenCalledTimes(hasAudio ? 1 : 0);
        expect(provider.visuals).toHaveBeenCalledTimes(hasAudio ? 0 : 1);
        const [input] = provider.reason.mock.calls[0]!;
        expect(input.transcript.segments).toEqual(hasAudio ? speech.segments : []);
        expect(input.frames).toHaveLength(hasAudio ? 0 : 1);
      },
    );

    it('invalidates only the affected component when sampler or model changes', async () => {
      const { run, provider, makeSdk } = fresh;
      await run(question);
      await run(question, makeSdk({ sampler: 'new-sampler' }));
      expect(provider.process).toHaveBeenCalledTimes(1);
      expect(provider.visuals).toHaveBeenCalledTimes(2);
      provider.localChecksum = digest('replacement');
      await run(question, makeSdk({ sampler: 'new-sampler' }));
      expect(provider.process).toHaveBeenCalledTimes(2);
      expect(provider.visuals).toHaveBeenCalledTimes(2);
      expect(provider.reason).toHaveBeenCalledTimes(3);
    });

    it('rebuilds a damaged preview before a hit and does not renew the original speech TTL', async () => {
      const { run, provider, bytes } = fresh;
      const original = await run(question);
      expect(bytes.size).toBe(1);
      for (const data of bytes.values()) data.fill(0);
      now += 23 * 3600_000;
      await run({ ...question, prompt: 'After damage' });
      expect(provider.visuals).toHaveBeenCalledTimes(2);
      expect(provider.process).toHaveBeenCalledTimes(1);
      now += 3600_000;
      await run({ ...question, prompt: 'After expiry' });
      expect(provider.process).toHaveBeenCalledTimes(2);
      expect(provider.visuals).toHaveBeenCalledTimes(2);
      expect(await fresh.sdk.getResult(owner, original.id)).toEqual(original);
    });

    it('rejects a different reconstruction of a corrupted pin on retry', async () => {
      const { sdk, provider, bytes } = fresh;
      provider.reason.mockRejectedValueOnce(new MediaError('provider_timeout', 'timeout', true));
      const job = await sdk.submit(owner, question);
      await sdk.runNext();
      expect((await sdk.get(owner, job.id)).error?.code).toBe('provider_timeout');
      bytes.clear();
      provider.visuals.mockResolvedValue([
        { id: 'f1', atMs: 1000, bytes: Buffer.from('different') },
      ]);
      await sdk.retry(owner, job.id);
      await sdk.runNext();
      expect((await sdk.get(owner, job.id)).error?.code).toBe('source_changed');
      expect(provider.reason).toHaveBeenCalledTimes(1);
      expect(provider.process).toHaveBeenCalledTimes(1);
    });

    it('separates owners and bypasses cross-job reuse only for a new forced submission', async () => {
      const { run, sdk, provider } = fresh;
      const first = await run(question);
      await expect(sdk.getResult('other', first.id)).rejects.toMatchObject({ code: 'not_found' });
      await run(question, sdk, 'other');
      const force = { ...question, force: true };
      const forced = await sdk.submit(owner, force, 'fresh');
      await sdk.updateDefaults({
        understanding: 'claude-code',
        article: 'claude-code',
        transcription: 'auto',
      });
      expect((await sdk.submit(owner, force, 'fresh')).id).toBe(forced.id);
      await expect(sdk.submit(owner, question, 'fresh')).rejects.toMatchObject({
        code: 'idempotency_conflict',
      });
      expect(await sdk.runNext()).toBe(true);
      expect((await sdk.getResult(owner, forced.id)).result.provider).toBe('codex');
      expect(await sdk.runNext()).toBe(false);
      for (const call of [provider.process, provider.visuals, provider.reason])
        expect(call).toHaveBeenCalledTimes(3);
    });

    it('remembers the caption miss even if downloading fails', async () => {
      const { sdk, sources, provider } = fresh;
      sources.materialize.mockRejectedValueOnce(
        new MediaError('source_timeout', 'download failed', true),
      );
      const job = await sdk.submit(owner, question);
      await sdk.runNext();
      expect((await sdk.get(owner, job.id)).error?.code).toBe('source_timeout');
      sources.captions.mockResolvedValue(captions('New track'));
      await sdk.retry(owner, job.id);
      await sdk.runNext();
      expect((await sdk.getResult(owner, job.id)).result.text).toBe(question.prompt);
      expect(sources.captions).toHaveBeenCalledTimes(1);
      expect(provider.process).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])(
      'pins caption bytes before interrupted publication, changed=%s',
      async (changed) => {
        const { sdk, sources, blobs, provider } = fresh;
        sources.captions.mockResolvedValue(captions('Original'));
        vi.spyOn(blobs, 'put').mockRejectedValueOnce(
          new MediaError('source_timeout', 'storage failed', true),
        );
        const job = await sdk.submit(owner, question);
        await sdk.runNext();
        expect((await sdk.get(owner, job.id)).error?.code).toBe('source_timeout');
        if (changed) sources.captions.mockResolvedValue(captions('Updated'));
        await sdk.retry(owner, job.id);
        await sdk.runNext();
        const view = await sdk.get(owner, job.id);
        if (changed) expect(view.error?.code).toBe('source_changed');
        else expect(view.status).toBe('completed');
        expect(provider.process).not.toHaveBeenCalled();
      },
    );

    it('resumes the pinned local route at the failed speech chunk despite new captions', async () => {
      const { sdk, sources, media, provider } = fresh;
      media.inspect.mockResolvedValue({ durationMs: 620_000, hasAudio: true, hasVideo: true });
      provider.process
        .mockResolvedValueOnce(speech)
        .mockRejectedValueOnce(new MediaError('provider_timeout', 'second chunk failed', true))
        .mockResolvedValueOnce({
          ...speech,
          text: 'Closing remarks',
          segments: [segment('Closing remarks', 5000, 7000)],
        });
      const job = await sdk.submit(owner, question);
      await sdk.runNext();
      expect((await sdk.get(owner, job.id)).error?.code).toBe('provider_timeout');
      expect(provider.reason).not.toHaveBeenCalled();
      sources.captions.mockResolvedValue(captions('Now available'));
      await sdk.retry(owner, job.id);
      await sdk.runNext();
      expect((await sdk.getResult(owner, job.id)).result.text).toBe(question.prompt);
      expect(sources.captions).toHaveBeenCalledTimes(1);
      expect(provider.process).toHaveBeenCalledTimes(3);
      expect(media.chunk.mock.calls.map(([, window]) => window.index)).toEqual([0, 1, 1]);
      expect(provider.reason).toHaveBeenCalledTimes(1);
      const second = media.chunk.mock.calls[1]![1];
      expect(media.chunk.mock.calls[2]![1]).toEqual(second);
      expect(provider.reason.mock.calls[0]![0].transcript.segments).toEqual([
        ...speech.segments,
        segment('Closing remarks', second.startMs + 5000, second.startMs + 7000),
      ]);
    });

    it('completes a saved draft without figures without reacquiring the source', async () => {
      const { sdk, writer, sources } = fresh;
      const original = writer.write.getMockImplementation()!;
      writer.write.mockImplementationOnce(async (...args) => {
        const draft = await original(...args);
        for (const section of draft.article.sections) delete section.figure;
        return draft;
      });
      writer.render.mockRejectedValueOnce(new MediaError('provider_timeout', 'interrupted', true));
      const job = await sdk.submit(owner, article);
      await sdk.runNext();
      await sdk.retry(owner, job.id);
      await sdk.runNext();
      expect((await sdk.getResult(owner, job.id)).result).toMatchObject({
        kind: 'article',
        frames: [],
        segments: speech.segments,
      });
      for (const call of [sources.resolve, sources.materialize, writer.write, writer.render])
        expect(call).toHaveBeenCalledTimes(1);
    });

    it('reuses the checkpointed draft on render retry', async () => {
      const { sdk, writer, provider } = fresh;
      writer.render.mockRejectedValueOnce(
        new MediaError('provider_timeout', 'render failed', true),
      );
      const job = await sdk.submit(owner, article);
      await sdk.runNext();
      expect((await sdk.get(owner, job.id)).error?.code).toBe('provider_timeout');
      await sdk.retry(owner, job.id);
      await sdk.runNext();
      expect((await sdk.getResult(owner, job.id)).result.kind).toBe('article');
      expect(writer.write).toHaveBeenCalledTimes(1);
      expect(writer.render).toHaveBeenCalledTimes(2);
      expect(provider.process).toHaveBeenCalledTimes(1);
      expect(provider.visuals).toHaveBeenCalledTimes(1);
    });

    it('finishes translation from saved answers without accessing the source again', async () => {
      const { sdk, provider, sources } = fresh;
      provider.translate.mockRejectedValueOnce(
        new MediaError('provider_timeout', 'translate failed', true),
      );
      const job = await sdk.submit(owner, { ...question, targetLanguage: 'ru' });
      await sdk.runNext();
      expect((await sdk.get(owner, job.id)).error?.code).toBe('provider_timeout');
      await sdk.retry(owner, job.id);
      await sdk.runNext();
      expect((await sdk.getResult(owner, job.id)).result).toMatchObject({
        translatedText: 'Ответ',
      });
      expect(sources.resolve).toHaveBeenCalledTimes(1);
      expect(provider.reason).toHaveBeenCalledTimes(1);
      expect(provider.translate).toHaveBeenCalledTimes(2);
    });
  });
}
