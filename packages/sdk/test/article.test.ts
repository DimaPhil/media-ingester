import { describe, expect, it, vi } from 'vitest';
import { articleResultSchema, type Article, type MediaRequest } from '@media-ingest/contracts';
import {
  ARTICLE_MAX_VIDEO_HEIGHT,
  articleText,
  clockTime,
  MediaError,
  MediaSdk,
  MemoryJobRepository,
} from '../src/index.js';
import type { ArticleAdapter, ArticleDraft, ChunkOutput, SdkOptions } from '../src/index.js';

const frameId = 'a'.repeat(64);
const previews = [{ id: 'F1', atMs: 3000, bytes: Uint8Array.of(1, 2, 3) }];
const request: MediaRequest = {
  kind: 'article',
  source: { kind: 'youtube', uri: 'https://youtu.be/abc' },
  provider: 'claude-code',
  prompt: 'Write in English. Categories: AI, Databases',
};
const transcript: ChunkOutput = {
  text: 'First point. Second point.',
  segments: [
    { startMs: 1000, endMs: 4000, text: 'First point.' },
    { startMs: 5000, endMs: 9000, text: 'Second point.' },
  ],
  timeRanges: [],
  detectedLanguage: null,
  provenance: { transcription: { provider: 'local', engine: 'sherpa-onnx', model: 'parakeet' } },
};
const section = (heading: string, atMs: number) => ({ heading, atMs, paragraphs: ['Text.'] });
const draft: ArticleDraft = {
  article: {
    title: 'A claim worth reading',
    dek: 'The thesis.',
    takeaways: [
      { label: 'One', text: 'First.', atMs: 1000 },
      { label: 'Two', text: 'Second.', atMs: 5000 },
    ],
    sections: [
      {
        ...section('Does it work?', 1000),
        figure: { atMs: 3000, caption: 'A chart', alt: 'Bars' },
      },
      section('It scales', 5000),
      section('What is next?', 8000),
    ],
    audience: 'Worth watching if you build agents.',
    categories: ['AI'],
    language: 'en',
  },
  sourceLanguage: 'en',
};
const article: Article = {
  ...draft.article,
  sections: draft.article.sections.map(({ figure, ...rest }) =>
    figure ? { ...rest, figure: { frameId, atMs: 3000, caption: 'A chart', alt: 'Bars' } } : rest,
  ),
};
const frames = [
  {
    id: frameId,
    atMs: 3000,
    width: 1280,
    height: 720,
    contentType: 'image/webp' as const,
    bytes: 9,
  },
];

function fixture(overrides: Partial<SdkOptions> = {}, adapter: Partial<ArticleAdapter> = {}) {
  const repository = new MemoryJobRepository();
  const sources = {
    resolve: vi.fn(async (source: MediaRequest['source']) => ({
      source,
      fileName: 'talk.webm',
      metadata: { mediaId: 'abc', downloadProvider: 'youtube' },
    })),
    materialize: vi.fn<SdkOptions['sources']['materialize']>(async () => ({
      uri: '/work/talk.webm',
      fileName: 'talk.webm',
      fingerprint: 'content-v1',
      sizeBytes: 10,
    })),
  };
  const media = {
    inspect: vi.fn(async () => ({ durationMs: 10_000, hasAudio: true, hasVideo: true })),
    chunk: vi.fn(async () => ({ uri: 'speech', fileName: 'speech.wav' })),
    cleanup: vi.fn(async () => {}),
  };
  const provider = {
    resolveModel: vi.fn(
      (input: MediaRequest) => input.model ?? (input.provider === 'local' ? 'parakeet' : 'sonnet'),
    ),
    chunkDurationMs: vi.fn(() => 60_000),
    process: vi.fn(async (): Promise<ChunkOutput> => structuredClone(transcript)),
    visuals: vi.fn(async () => structuredClone(previews)),
  };
  const articles = {
    write: vi.fn<ArticleAdapter['write']>(async (_input, _context, stage) => {
      await stage('writing');
      return structuredClone(draft);
    }),
    render: vi.fn<ArticleAdapter['render']>(async () => ({ article, frames })),
    ...adapter,
  };
  const sdk = new MediaSdk({
    repository,
    sources,
    media,
    provider,
    article: articles,
    ...overrides,
  });
  return { sdk, repository, sources, media, provider, articles };
}

describe('article jobs', () => {
  it('checks the writer before downloading or starting speech', async () => {
    const checkSubscription = vi
      .fn()
      .mockRejectedValue(new MediaError('subscription_quota_exhausted', 'Exhausted'));
    const { sdk, sources, provider, articles } = fixture({ checkSubscription });
    const job = await sdk.submit('alice', { ...request, speech: 'codex' });
    await sdk.runNext();
    expect(checkSubscription).toHaveBeenCalledExactlyOnceWith(
      'claude-code',
      expect.any(AbortSignal),
    );
    expect(sources.resolve).not.toHaveBeenCalled();
    expect(provider.process).not.toHaveBeenCalled();
    expect(articles.write).not.toHaveBeenCalled();
    expect((await sdk.get('alice', job.id)).error).toMatchObject({
      code: 'subscription_quota_exhausted',
      retryable: false,
    });
  });

  it('identifies a refused Astra check separately from the Claude writer', async () => {
    const checkSubscription = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new MediaError('subscription_quota_exhausted', 'Exhausted'));
    const { sdk, provider, articles } = fixture({ checkSubscription });
    const job = await sdk.submit('alice', { ...request, speech: 'codex' });
    await sdk.runNext();
    expect(checkSubscription.mock.calls.map(([provider]) => provider)).toEqual([
      'claude-code',
      'codex',
    ]);
    expect(provider.process).not.toHaveBeenCalled();
    expect(articles.write).not.toHaveBeenCalled();
    expect((await sdk.get('alice', job.id)).error).toMatchObject({
      retryable: false,
      details: { stage: 'transcribing', provider: 'codex' },
    });
  });

  it('downloads capped video, transcribes, writes once, renders and completes with the shared result shape', async () => {
    const { sdk, repository, sources, media, provider, articles } = fixture();
    const stages: string[] = [];
    const saveStage = repository.saveStage.bind(repository);
    repository.saveStage = async (id, token, stage, now) => {
      stages.push(stage);
      return saveStage(id, token, stage, now);
    };
    const job = await sdk.submit('alice', request);
    expect(job.request.model).toBe('sonnet');
    expect(await sdk.runNext()).toBe(true);
    const done = await sdk.get('alice', job.id);
    expect(done.status).toBe('completed');
    expect(sources.materialize.mock.calls[0]![2]).toEqual({
      maxVideoHeight: ARTICLE_MAX_VIDEO_HEIGHT,
    });
    const result = articleResultSchema.parse(done.result);
    expect(result).toMatchObject({
      kind: 'article',
      article,
      frames,
      segments: transcript.segments,
      detectedLanguage: 'en',
      provider: 'claude-code',
      model: 'sonnet',
      provenance: transcript.provenance,
    });
    expect(result.text).toBe(articleText(article));
    expect(result.article.sections[0]!.figure!.frameId).toBe(result.frames[0]!.id);
    expect(articles.write).toHaveBeenCalledTimes(1);
    expect(vi.mocked(articles.write).mock.calls[0]![0]).toMatchObject({
      transcript,
      frames: previews,
      request: job.request,
    });
    expect(provider.process).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ provider: 'local' }),
      expect.anything(),
    );
    expect(provider.visuals).toHaveBeenCalledOnce();
    expect(media.chunk).toHaveBeenCalledOnce();
    expect(media.cleanup).toHaveBeenCalled();
    const retained = await sdk.getResult('alice', job.id);
    expect(retained).toMatchObject({ mediaId: 'abc', fingerprint: 'content-v1' });
    expect(retained.result.text).toContain('A claim worth reading');
    expect(stages).toEqual([
      'downloading',
      'inspecting',
      'transcribing',
      'framing',
      'writing',
      'rendering',
    ]);
  });

  it('refreshes old scene previews and article drafts while reusing speech', async () => {
    const revisions: SdkOptions['revisions'] = { sampler: '2', template: '3' };
    const { sdk, provider, articles } = fixture({ revisions });
    for (const key of ['sampler', 'template', null] as const) {
      const job = await sdk.submit('alice', request);
      await sdk.runNext();
      expect((await sdk.get('alice', job.id)).status).toBe('completed');
      if (key) delete revisions[key];
    }
    expect(provider.process).toHaveBeenCalledOnce();
    expect(provider.visuals).toHaveBeenCalledTimes(2);
    expect(articles.write).toHaveBeenCalledTimes(3);
  });

  it('reuses the saved transcript and draft when a failed job is retried', async () => {
    const render = vi
      .fn<ArticleAdapter['render']>()
      .mockRejectedValueOnce(new MediaError('provider_invalid_output', 'unusable', true))
      .mockResolvedValue({ article, frames });
    const write = vi
      .fn<ArticleAdapter['write']>()
      .mockImplementationOnce(async (_input, _context, stage) => {
        await stage('writing');
        throw new MediaError('provider_invalid_output', 'unusable', true);
      })
      .mockResolvedValue(structuredClone(draft));
    const revisions = { sampler: '1', template: '1', segmenter: '1' };
    const { sdk, provider } = fixture({ revisions }, { write, render });
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    const failed = await sdk.get('alice', job.id);
    expect(failed).toMatchObject({
      status: 'failed',
      completedChunks: 0,
      totalChunks: 0,
      error: {
        code: 'provider_invalid_output',
        retryable: true,
        details: { stage: 'writing', provider: 'claude-code', model: 'sonnet' },
      },
    });
    await sdk.retry('alice', job.id);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('failed');
    Object.assign(revisions, { sampler: '2', template: '2', segmenter: '2' });
    await sdk.retry('alice', job.id);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).status).toBe('completed');
    expect(provider.process).toHaveBeenCalledOnce();
    expect(provider.visuals).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledTimes(2);
    expect(render).toHaveBeenCalledTimes(2);
  });

  it('refuses saved work when the source bytes or duration changed', async () => {
    const write = vi
      .fn<ArticleAdapter['write']>()
      .mockRejectedValue(new MediaError('provider_invalid_output', 'unusable', true));
    const { sdk, sources, media } = fixture({}, { write });
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    media.inspect.mockResolvedValueOnce({ durationMs: 12_000, hasAudio: true, hasVideo: true });
    await sdk.retry('alice', job.id);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).error).toMatchObject({ code: 'source_changed' });
    sources.materialize.mockResolvedValueOnce({
      uri: '/work/talk.webm',
      fileName: 'talk.webm',
      fingerprint: 'content-v2',
      sizeBytes: 10,
    });
    await sdk.retry('alice', job.id);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).error).toMatchObject({ code: 'source_changed' });
  });

  it('reuses a retained article only for the same provider, model and exact prompt, unless forced', async () => {
    const { sdk, sources, articles, provider } = fixture();
    const first = await sdk.submit('alice', request);
    await sdk.runNext();
    const again = await sdk.submit('alice', request);
    await sdk.runNext();
    expect(await sdk.get('alice', again.id)).toMatchObject({
      status: 'completed',
      cachedFrom: first.id,
      result: { kind: 'article', frames },
    });
    expect(sources.materialize).toHaveBeenCalledTimes(2);
    for (const changed of [
      { ...request, prompt: 'Another focus' },
      { ...request, prompt: undefined },
      { ...request, provider: 'codex' as const },
      { ...request, model: 'other' },
      { ...request, force: true },
    ]) {
      const job = await sdk.submit('alice', changed);
      await sdk.runNext();
      const done = await sdk.get('alice', job.id);
      expect(done.status).toBe('completed');
      expect(done.cachedFrom).toBeUndefined();
    }
    expect(articles.write).toHaveBeenCalledTimes(6);
    expect(provider.process).toHaveBeenCalledTimes(2);
    expect(provider.visuals).toHaveBeenCalledTimes(2);
  });

  it('fails clearly without an article adapter and rejects fields an article does not take', async () => {
    const { sdk } = fixture({ article: undefined });
    await expect(sdk.submit('alice', request)).rejects.toMatchObject({
      code: 'unsupported_request',
      retryable: false,
    });
    await expect(
      sdk.submit('alice', { ...request, targetLanguage: 'fr' } as unknown as MediaRequest),
    ).rejects.toThrow();
    await expect(
      sdk.submit('alice', { ...request, provider: 'google-gemini' } as unknown as MediaRequest),
    ).rejects.toThrow();
  });

  it('falls back to the writer-reported source language only when the transcript has none', async () => {
    const { sdk, provider } = fixture();
    provider.process.mockResolvedValue({ ...structuredClone(transcript), detectedLanguage: 'ru' });
    const job = await sdk.submit('alice', request);
    await sdk.runNext();
    expect((await sdk.get('alice', job.id)).result).toMatchObject({ detectedLanguage: 'ru' });
  });
});

describe('article text', () => {
  it('renders plain text with clock times', () => {
    expect(clockTime(0)).toBe('0:00');
    expect(clockTime(65_900)).toBe('1:05');
    expect(clockTime(3_725_000)).toBe('1:02:05');
    expect(clockTime(-5)).toBe('0:00');
    expect(articleText(article)).toBe(
      [
        'A claim worth reading',
        'The thesis.',
        '- One: First. [0:01]\n- Two: Second. [0:05]',
        'Does it work? [0:01]',
        'Text.',
        '[Figure at 0:03: A chart]',
        'It scales [0:05]',
        'Text.',
        'What is next? [0:08]',
        'Text.',
        'Worth watching if you build agents.',
      ].join('\n\n'),
    );
  });
});
