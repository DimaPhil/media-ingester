import { describe, it, expect } from 'vitest';
import {
  operations,
  operationIds,
  openApiDocument,
  contractDocument,
  requestSchema,
  resultSchema,
  jobSchema,
  jobResultSchema,
  articleResultSchema,
  isBinaryOperation,
  jsonSchema,
  operationNameSchema,
} from '../src/index.js';
describe('wire contract', () => {
  it('restricts preparation options to compatible methods', () => {
    const source = { kind: 'youtube', uri: 'https://youtu.be/abc' };
    const auto = { kind: 'transcription', source, provider: 'auto' };
    const overview = { kind: 'understanding', source, provider: 'codex', prompt: 'Summarize' };
    const native = { ...overview, provider: 'google-gemini' };
    const article = {
      kind: 'article',
      source,
      provider: 'claude-code',
      speech: 'auto',
      inputLanguage: 'en',
    };
    for (const request of [
      auto,
      overview,
      native,
      article,
      { ...overview, mode: 'detailed', speech: 'local' },
      { ...overview, speech: 'codex' },
      { ...article, speech: 'codex' },
    ])
      expect(operations.submit.input.parse({ request })).toEqual({ request });
    for (const request of [
      { ...auto, model: 'm' },
      { ...auto, prompt: 'names' },
      { ...auto, provider: 'openai', prompt: 'names' },
      { kind: 'transcription', source, prompt: 'names' },
      { ...auto, speech: 'auto' },
      { ...native, mode: 'overview' },
      { ...native, speech: 'local' },
      { ...native, speech: 'codex' },
      { ...auto, speech: 'codex' },
      { ...overview, speech: 'listen' },
      { ...article, mode: 'overview' },
    ])
      expect(operations.submit.input.safeParse({ request }).success).toBe(false);
  });
  it('requires an actual caption receipt without private acquisition fields', () => {
    const transcription = {
      provider: 'youtube',
      trackKind: 'automatic',
      language: 'en',
      format: 'json3',
      sha256: 'a'.repeat(64),
      parserVersion: '1',
    };
    const result = {
      kind: 'transcription',
      text: 'hello',
      segments: [],
      timeRanges: [],
      detectedLanguage: 'en',
      provider: 'youtube',
      model: null,
      provenance: { transcription, evidenceDigests: ['b'.repeat(64)], reused: false },
    };
    expect(resultSchema.parse(result)).toEqual(result);
    for (const invalid of [
      { ...result, model: 'local' },
      { ...result, provenance: {} },
      { ...result, provenance: { transcription: { ...transcription, url: 'private' } } },
      { ...result, provenance: { transcription, frameIntervalMs: 1000 } },
    ])
      expect(resultSchema.safeParse(invalid).success).toBe(false);
  });
  it('exposes subscription understanding while attributing standalone ASR only to Codex', () => {
    for (const provider of ['codex', 'claude-code']) {
      const request = {
        kind: 'understanding',
        provider,
        prompt: 'Describe',
        source: { kind: 'upload', uri: 'clip' },
      };
      expect(operations.submit.input.safeParse({ request }).success).toBe(true);
      expect(JSON.stringify(openApiDocument())).toContain(JSON.stringify(provider));
      expect(
        operations.submit.input.safeParse({ request: { ...request, prompt: undefined } }).success,
      ).toBe(false);
      expect(
        operations.submit.input.safeParse({
          request: { kind: 'transcription', provider, source: request.source },
        }).success,
      ).toBe(provider === 'codex');
    }
  });
  it.each(['youtube', 'instagram', 'x', 'yt_dlp'])(
    'exposes %s sources through every generated contract',
    (kind) => {
      const request = {
        kind: 'transcription',
        provider: 'openai',
        source: { kind, uri: 'https://example.com/video' },
      };
      expect(operations.submit.input.safeParse({ request }).success).toBe(true);
      expect(JSON.stringify(openApiDocument())).toContain(JSON.stringify(kind));
    },
  );
  it('emits each catalog operation exactly once with path parameters and schemas', () => {
    const spec = openApiDocument();
    const descriptors = Object.values(spec.paths).flatMap((path) =>
      Object.values(path as Record<string, any>),
    );
    expect(descriptors.map((op) => op.operationId).sort()).toEqual([...operationIds].sort());
    expect((spec.paths['/v1/jobs/{id}'] as any).get.parameters).toEqual([
      expect.objectContaining({ name: 'id', in: 'path', required: true }),
    ]);
    expect(contractDocument()).toHaveLength(operationIds.length);
    expect(JSON.stringify(spec)).not.toContain('local_file');
  });
  it('keeps path parameters out of request bodies and rejects empty uploads structurally', () => {
    const spec = openApiDocument() as { paths: Record<string, any> };
    const retry = spec.paths['/v1/jobs/{id}/retry'].post;
    expect(retry.parameters).toEqual([
      expect.objectContaining({ name: 'id', in: 'path', required: true }),
    ]);
    expect(retry).not.toHaveProperty('requestBody');
    const submit = spec.paths['/v1/jobs'].post.requestBody.content['application/json'].schema;
    expect(submit.required).toEqual(['request']);
    expect(Object.keys(submit.properties).sort()).toEqual(['idempotencyKey', 'request']);
    const upload = spec.paths['/v1/uploads'].post.requestBody.content['application/json'].schema;
    expect(upload.properties.data.minLength).toBe(4);
    expect(operations.upload.input.safeParse({ fileName: 'a.wav', data: '' }).success).toBe(false);
    expect(operations.upload.input.safeParse({ fileName: 'a.wav', data: 'YQ==' }).success).toBe(
      true,
    );
    expect(
      operations.upload.output.safeParse({ source: { kind: 'upload', uri: 'a' }, size: 0 }),
    ).toMatchObject({ success: false });
  });
  it('rejects local paths and inconsistent understanding requests at the remote boundary', () => {
    const request = {
      kind: 'transcription',
      provider: 'openai',
      source: { kind: 'local_file', uri: '/private/file' },
    };
    expect(requestSchema.safeParse(request).success).toBe(true);
    expect(operations.submit.input.safeParse({ request }).success).toBe(false);
    expect(requestSchema.safeParse({ ...request, kind: 'understanding' }).success).toBe(false);
    expect(
      requestSchema.safeParse({
        ...request,
        kind: 'understanding',
        provider: 'google-gemini',
        prompt: 'Summarize',
      }).success,
    ).toBe(true);
    expect(requestSchema.safeParse({ ...request, unknown: true }).success).toBe(false);
    expect(resultSchema.safeParse({ kind: 'transcription' }).success).toBe(false);
  });
  it('names next-step operations from the catalog and keeps job additions optional', () => {
    expect(operationNameSchema.options).toEqual(operationIds);
    const legacy = {
      id: '00000000-0000-4000-8000-000000000000',
      status: 'failed',
      request: { kind: 'transcription', provider: 'openai', source: { kind: 'upload', uri: 'a' } },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      completedChunks: 1,
      totalChunks: 2,
      attempt: 1,
      result: null,
      error: { code: 'processing_failed', message: 'failed', retryable: true },
    };
    expect(jobSchema.safeParse(legacy).success).toBe(true);
    const current = {
      ...legacy,
      stage: 'failed',
      error: {
        ...legacy.error,
        details: { provider: 'openai', chunkIndex: 1, retryAfter: null, blocked: false },
        nextSteps: [{ operation: 'retry', input: { id: legacy.id }, reason: 'Transient' }],
      },
    };
    expect(jobSchema.parse(current)).toEqual(current);
    expect(
      jobSchema.safeParse({ ...current, error: { ...current.error, details: { nested: {} } } })
        .success,
    ).toBe(false);
    expect(
      jobSchema.safeParse({
        ...current,
        nextSteps: [{ operation: 'delete', input: {}, reason: 'x' }],
      }).success,
    ).toBe(false);
  });
  it('accepts article requests only for subscription agents and without language fields', () => {
    const request = {
      kind: 'article',
      provider: 'claude-code',
      source: { kind: 'youtube', uri: 'https://youtu.be/abc' },
    };
    expect(requestSchema.safeParse(request).success).toBe(true);
    expect(
      requestSchema.safeParse({
        ...request,
        provider: 'codex',
        prompt: 'x',
        model: 'm',
        force: true,
      }).success,
    ).toBe(true);
    for (const invalid of [
      { ...request, provider: 'google-gemini' },
      { ...request, provider: 'local' },
      { ...request, mode: 'overview' },
      { ...request, targetLanguage: 'ru' },
      { ...request, prompt: '' },
      { ...request, prompt: 'x'.repeat(20_001) },
    ])
      expect(requestSchema.safeParse(invalid).success).toBe(false);
    expect(
      operations.submit.input.safeParse({
        request: { ...request, source: { kind: 'local_file', uri: '/tmp/a.mp4' } },
      }).success,
    ).toBe(false);
    expect(
      requestSchema.safeParse({ kind: 'transcription', provider: 'local', source: request.source })
        .success,
    ).toBe(true);
    expect(
      requestSchema.safeParse({
        kind: 'understanding',
        provider: 'local',
        prompt: 'x',
        source: request.source,
      }).success,
    ).toBe(false);
  });
  it('keeps the article result shape shared with its consumers', () => {
    const id = 'c'.repeat(64);
    const section = { heading: 'Why?', atMs: 0, paragraphs: ['Because `x`.'] };
    const result = {
      kind: 'article',
      article: {
        title: 'Title',
        dek: 'Thesis.',
        takeaways: [
          { label: 'A', text: 'a', atMs: 0 },
          { label: 'B', text: 'b', atMs: 10 },
        ],
        sections: [
          { ...section, figure: { frameId: id, atMs: 5, caption: 'c', alt: 'a' } },
          section,
          section,
        ],
        audience: 'Worth watching if curious.',
        categories: [],
        language: 'en',
      },
      frames: [{ id, atMs: 5, width: 1280, height: 720, contentType: 'image/webp', bytes: 100 }],
      text: 'Title',
      segments: [{ startMs: 0, endMs: 10, text: 'words' }],
      detectedLanguage: null,
      provider: 'claude-code',
      model: 'sonnet',
      provenance: {
        transcription: { provider: 'local', engine: 'sherpa-onnx', model: 'parakeet-tdt-0.6b-v3' },
      },
    };
    expect(articleResultSchema.parse(result)).toEqual(result);
    expect(jobResultSchema.parse(result).kind).toBe('article');
    // Another service parses these names: a rename here breaks it, so never edit this list to
    // make a rename pass.
    const paths = (node: Record<string, unknown> | undefined, prefix = ''): string[] => {
      if (!node) return [];
      const children = [
        node.items,
        ...((node.anyOf as []) ?? []),
        ...((node.oneOf as []) ?? []),
      ] as Record<string, unknown>[];
      return [
        ...Object.entries(
          (node.properties ?? {}) as Record<string, Record<string, unknown>>,
        ).flatMap(([key, child]) => [prefix + key, ...paths(child, `${prefix}${key}.`)]),
        ...children.flatMap((child) => paths(child, prefix)),
      ];
    };
    expect([...new Set(paths(jsonSchema(articleResultSchema)))].sort()).toEqual(
      (
        'article article.audience article.categories article.dek article.language ' +
        'article.sections article.sections.atMs article.sections.figure ' +
        'article.sections.figure.alt article.sections.figure.atMs article.sections.figure.caption ' +
        'article.sections.figure.frameId article.sections.heading article.sections.paragraphs ' +
        'article.takeaways article.takeaways.atMs article.takeaways.label article.takeaways.text ' +
        'article.title detectedLanguage frames frames.atMs frames.bytes frames.contentType ' +
        'frames.height frames.id frames.width kind model provenance provenance.frameIntervalMs ' +
        'provenance.transcription provenance.transcription.engine ' +
        'provenance.transcription.model provenance.transcription.protocol ' +
        'provenance.transcription.provider provider segments segments.endMs segments.speaker ' +
        'segments.startMs segments.text text ' +
        'provenance.evidenceDigests provenance.fallbackReason provenance.mode provenance.reused ' +
        'provenance.transcription.format provenance.transcription.language provenance.transcription.parserVersion ' +
        'provenance.transcription.sha256 provenance.transcription.trackKind provenance.visuals ' +
        'provenance.visuals.count provenance.visuals.strategy provenance.visuals.version'
      )
        .split(' ')
        .sort(),
    );
    const article = result.article;
    for (const invalid of [
      { ...article, title: 'x'.repeat(121) },
      { ...article, takeaways: article.takeaways.slice(0, 1) },
      { ...article, sections: article.sections.slice(0, 2) },
      { ...article, sections: Array(17).fill(section) },
      {
        ...article,
        sections: [
          { ...section, figure: { frameId: 'short', atMs: 0, caption: 'c', alt: 'a' } },
          section,
          section,
        ],
      },
    ])
      expect(articleResultSchema.safeParse({ ...result, article: invalid }).success).toBe(false);
    expect(
      articleResultSchema.safeParse({
        ...result,
        frames: [{ ...result.frames[0], contentType: 'image/png' }],
      }).success,
    ).toBe(false);
    // Earlier results keep parsing, including Codex realtime provenance.
    expect(
      jobResultSchema.parse({
        kind: 'understanding',
        text: 't',
        segments: [],
        timeRanges: [],
        detectedLanguage: null,
        provider: 'codex',
        model: 'm',
        provenance: { transcription: { provider: 'codex', protocol: 'realtime-v3', model: null } },
      }).kind,
    ).toBe('understanding');
  });
  it('describes the frame operation as binary over REST and JSON elsewhere', () => {
    expect(isBinaryOperation('frame')).toBe(true);
    expect(isBinaryOperation('download')).toBe(false);
    const get = (
      openApiDocument().paths['/v1/frames/{id}'] as {
        get: { responses: Record<string, { content: object }> };
      }
    ).get;
    expect(Object.keys(get.responses['200']!.content)).toEqual(['image/webp']);
    expect(JSON.stringify(jsonSchema(operations.frame.input))).toContain('^[0-9a-f]{64}$');
    expect(operations.frame.input.safeParse({ id: 'A'.repeat(64) }).success).toBe(false);
  });

  it('matches the golden OpenAPI document snapshot', async () => {
    const spec = openApiDocument();
    const normalized = { ...spec, info: { ...spec.info, version: '<RELEASE_VERSION>' } };
    await expect(JSON.stringify(normalized, null, 2) + '\n').toMatchFileSnapshot(
      './__snapshots__/openapi.golden.json',
    );
  });
});
