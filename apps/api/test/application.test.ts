import { randomUUID, createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  MediaError,
  MediaSdk,
  type MediaAdapter,
  type ProviderAdapter,
  type SourceAdapter,
} from '@media-ingest/sdk';
import {
  MAX_INLINE_MEDIA_BYTES,
  RELEASE_VERSION,
  operationIds,
  type JobView,
  type Source,
} from '@media-ingest/contracts';
import { createApplication, contractHash } from '../src/application.js';
import { createMediaMcpHandler } from '../src/mcp.js';
import { MemoryAuthStore } from '../src/auth/index.js';
import { MediaClient } from '../../../packages/client/src/index.js';

const publicUrl = 'http://localhost:4000';
const ownerToken = 'unit-test-owner-token-with-at-least-thirty-two-characters';
const source: Source = { kind: 'http', uri: 'https://example.com/media.wav' };
const fingerprint = createHash('sha256').update('stable').digest('hex');
const artifactPath = 'memory://bucket/fixture';
const readArtifact = vi.fn(async () => Buffer.from('fixture'));
let application: ReturnType<typeof createApplication>;
let sdk: MediaSdk;
let authStore: MemoryAuthStore;
const cleanup = vi.fn<MediaAdapter['cleanup']>(async () => {});
const resolveSource = vi.fn<SourceAdapter['resolve']>(async (input) => ({
  source: input,
  fileName: 'media.wav',
  metadata: {},
}));
const materialize = vi.fn<SourceAdapter['materialize']>(async () => ({
  uri: artifactPath,
  fileName: 'media.wav',
  mimeType: 'audio/wav',
  fingerprint,
}));
const sources: SourceAdapter = { resolve: resolveSource, materialize };
const media: MediaAdapter = {
  inspect: async () => ({ durationMs: 1000, hasAudio: true, hasVideo: false }),
  chunk: async (artifact) => artifact,
  cleanup,
};
const processChunk = vi.fn<ProviderAdapter['process']>(async () => ({
  text: 'transcript',
  segments: [],
  timeRanges: [],
  detectedLanguage: 'en',
}));
const provider: ProviderAdapter = {
  resolveModel: () => 'fixture-model',
  chunkDurationMs: () => 1000,
  process: processChunk,
};
const upload = vi.fn(async () => ({ source: { kind: 'upload', uri: randomUUID() }, size: 3 }));
const report = vi.fn();
const clearFailed = vi.fn(async () => 1);
const frameId = 'ab'.repeat(32);
const frameBytes = Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPVP8 fixture', 'latin1');
const readFrame = vi.fn(async (ownerId: string, id: string) =>
  ownerId === 'owner' && id === frameId ? frameBytes : null,
);

function request(path: string, init: RequestInit = {}, authenticated = true) {
  return application.app.request(`${publicUrl}${path}`, {
    ...init,
    headers: {
      host: 'localhost:4000',
      ...(authenticated ? { authorization: `Bearer ${ownerToken}` } : {}),
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  });
}
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  request(path, { method: 'POST', body: JSON.stringify(body), headers });
async function submit(): Promise<JobView> {
  const response = await post('/v1/jobs', {
    request: { kind: 'transcription', source, provider: 'openai' },
  });
  expect(response.status).toBe(200);
  return response.json();
}
function mcp(method: string, params: Record<string, unknown> = {}, token = ownerToken) {
  return request('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': method,
      ...(method === 'tools/call' ? { 'Mcp-Name': String(params.name) } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: randomUUID(),
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  resolveSource
    .mockReset()
    .mockImplementation(async (input) => ({ source: input, fileName: 'media.wav', metadata: {} }));
  materialize.mockReset().mockImplementation(async () => ({
    uri: artifactPath,
    fileName: 'media.wav',
    mimeType: 'audio/wav',
    fingerprint,
  }));
  processChunk.mockReset().mockResolvedValue({
    text: 'transcript',
    segments: [],
    timeRanges: [],
    detectedLanguage: 'en',
  });
  upload
    .mockReset()
    .mockImplementation(async () => ({ source: { kind: 'upload', uri: randomUUID() }, size: 3 }));
  sdk = new MediaSdk({
    sources,
    media,
    provider: {
      ...provider,
      assertConfigured({ kind, provider }) {
        if (kind === 'article' && provider === 'codex')
          throw new MediaError('provider_not_configured', 'Fixture writer unavailable');
      },
    },
    article: { write: vi.fn(), render: vi.fn() },
  });
  authStore = new MemoryAuthStore();
  application = createApplication({
    sdk,
    sources,
    media,
    files: { upload, readArtifact },
    frames: { read: readFrame },
    publicUrl,
    internalHosts: ['media-ingester-api-1:4000'],
    ownerToken,
    authStore,
    jobRetention: { clearFailed },
    logger: report,
  });
});
afterEach(async () => {
  await application.close();
});

describe('application security boundary', () => {
  it('validates explicit and default methods before work starts', async () => {
    const understand = { kind: 'understanding', source, prompt: 'Describe' };
    for (const input of [
      { kind: 'transcription', source, provider: 'auto', prompt: 'hint' },
      { kind: 'transcription', source, model: 'model' },
      { ...understand, provider: 'google-gemini', mode: 'overview' },
    ]) {
      const response = await post('/v1/jobs', { request: input });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe('invalid_request');
    }
    const detailed = await post('/v1/jobs', {
      request: { ...understand, mode: 'detailed', speech: 'local' },
    });
    expect((await detailed.json()).request).toMatchObject({
      provider: 'codex',
      mode: 'detailed',
      speech: 'local',
    });
    const invalid = await mcp('tools/call', {
      name: 'media_submit',
      arguments: { request: { ...understand, provider: 'google-gemini', speech: 'local' } },
    });
    expect((await invalid.json()).result.isError).toBe(true);
    const overview = await mcp('tools/call', {
      name: 'media_submit',
      arguments: { request: understand },
    });
    expect((await overview.json()).result.structuredContent.request).toMatchObject({
      provider: 'codex',
      mode: 'overview',
      speech: 'auto',
    });
    expect(materialize).not.toHaveBeenCalled();
  });
  it('discovers methods, resolves defaults once and honors explicit choices', async () => {
    const defaults = { transcription: 'auto', understanding: 'codex', article: 'claude-code' };
    const catalog = await (await request('/v1/methods')).json();
    expect(catalog.defaults).toEqual(defaults);
    expect(catalog.methods).toHaveLength(11);
    expect(catalog.methods).toContainEqual(
      expect.objectContaining({
        kind: 'understanding',
        provider: 'codex',
        modes: ['overview', 'detailed'],
        speech: ['auto', 'local', 'codex'],
      }),
    );
    expect(
      catalog.methods
        .filter((method: { kind: string }) => method.kind === 'transcription')
        .map((method: { provider: string }) => method.provider),
    ).toEqual(
      expect.arrayContaining([
        'auto',
        'openai',
        'google-gemini',
        'google-speech',
        'codex',
        'local',
      ]),
    );
    const save = (body: unknown) =>
      request('/admin/settings', { method: 'PUT', body: JSON.stringify(body) });
    const transcribe = async (provider?: string) =>
      (await post('/v1/jobs', { request: { kind: 'transcription', source, provider } })).json();
    const original = await transcribe();
    expect(original.request.provider).toBe('auto');
    expect((await save({ ...defaults, transcription: 'claude-code' })).status).toBe(400);
    expect((await save({ ...defaults, extra: true })).status).toBe(400);
    expect((await save({ ...defaults, article: 'codex' })).status).toBe(503);
    expect((await save({ ...defaults, transcription: 'codex' })).status).toBe(200);
    expect((await transcribe()).request.provider).toBe('codex');
    expect((await transcribe('local')).request.provider).toBe('local');
    expect((await (await request(`/v1/jobs/${original.id}`)).json()).request.provider).toBe('auto');
  });
  it('lets write-only HTTP clients preflight metadata and mutate without granting read access', async () => {
    const token = 'write-only-test-token';
    const expiresAt = Date.now() + 60000;
    await authStore.put(
      `token:${createHash('sha256').update(token).digest('hex')}`,
      { resource: publicUrl, scopes: ['media:write'], expiresAt },
      expiresAt,
    );
    const client = new MediaClient({
      baseUrl: publicUrl,
      token,
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('host', 'localhost:4000');
        return application.app.request(String(url), { ...init, headers });
      },
    });
    const job = await client.call('submit', {
      request: { kind: 'transcription', source, provider: 'openai' },
    });
    expect(job.status).toBe('queued');
    await expect(client.call('get', { id: job.id })).rejects.toMatchObject({ status: 403 });
    await expect(client.call('methods', {})).rejects.toMatchObject({ status: 403 });
    expect(
      (
        await request('/admin/settings', {
          method: 'PUT',
          headers: { authorization: `Bearer ${token}` },
          body: '{}',
        })
      ).status,
    ).toBe(403);
    expect((await request('/v1/info', {}, false)).status).toBe(401);
  });
  it('clears one or all failed jobs for the owner token only', async () => {
    const clear = (path = '', headers: Record<string, string> = {}) =>
      request(`/admin/failed-jobs${path}`, { method: 'DELETE', headers });
    const id = randomUUID();
    const one = await clear(`/${id}`);
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual({ cleared: 1 });
    expect(clearFailed).toHaveBeenLastCalledWith('owner', id);
    expect((await clear()).status).toBe(200);
    expect(clearFailed).toHaveBeenLastCalledWith('owner', undefined);
    clearFailed.mockClear();

    expect((await clear('/not-a-job-id')).status).toBe(400);
    const token = 'oauth-client-test-token';
    const expiresAt = Date.now() + 60_000;
    await authStore.put(
      `token:${createHash('sha256').update(token).digest('hex')}`,
      { resource: publicUrl, scopes: ['media:read', 'media:write'], expiresAt },
      expiresAt,
    );
    expect((await clear('', { authorization: `Bearer ${token}` })).status).toBe(403);
    expect((await request('/admin/failed-jobs', { method: 'DELETE' }, false)).status).toBe(401);
    expect(clearFailed).not.toHaveBeenCalled();
  });
  it('rejects unauthenticated streaming bodies before reading them', async () => {
    const pull = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
    const incoming = new Request(`${publicUrl}/v1/uploads`, {
      method: 'POST',
      body,
      duplex: 'half',
      headers: { host: 'localhost:4000' },
    } as RequestInit);
    const response = await application.app.fetch(incoming);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(
      `${publicUrl}/.well-known/oauth-protected-resource`,
    );
    expect(incoming.bodyUsed).toBe(false);
    expect(pull).not.toHaveBeenCalled();
    await body.cancel();
  });

  it('enforces host/origin, permits health and discovery without credentials, and emits security headers', async () => {
    expect((await request('/v1/info', { headers: { host: 'evil.example' } })).status).toBe(403);
    expect(
      (await request('/v1/info', { headers: { host: 'media-ingester-api-1:4000' } })).status,
    ).toBe(200);
    expect(
      (await request('/v1/info', { headers: { host: 'Media-Ingester-API-1:4000' } })).status,
    ).toBe(200);
    expect(
      (await request('/healthz', { headers: { host: 'container-internal' } }, false)).status,
    ).toBe(200);
    expect(
      (await request('/v1/info', { headers: { origin: 'https://evil.example' } })).status,
    ).toBe(403);
    expect((await request('/v1/info', { headers: { origin: publicUrl } })).status).toBe(200);
    const metadata = await request('/.well-known/oauth-authorization-server', {}, false);
    expect(metadata.status).toBe(200);
    const info = await request('/v1/info');
    expect(info.headers.get('x-content-type-options')).toBe('nosniff');
    expect(info.headers.get('cache-control')).toBe('no-store');
    expect(info.headers.get('x-media-contract')).toBe(contractHash);
    expect(await info.json()).toEqual({ version: RELEASE_VERSION, contractHash });
    expect((await request('/mcp', {}, false)).status).toBe(401);
  });

  it('bounds authenticated request bodies and rejects stale contract writes', async () => {
    const tooLarge = await request('/v1/uploads', {
      method: 'POST',
      headers: { 'content-length': String(47 * 1024 * 1024) },
      body: '{}',
    });
    expect(tooLarge.status).toBe(413);
    const drift = await post('/v1/jobs', {}, { 'x-media-contract': 'stale' });
    expect(drift.status).toBe(409);
    expect((await drift.json()).error.code).toBe('contract_mismatch');
    expect(
      (
        await post(
          '/v1/uploads',
          { fileName: 'a.wav', data: 'YWJj' },
          { 'x-media-contract': contractHash },
        )
      ).status,
    ).toBe(200);
  });
});

describe('catalog-backed REST operations', () => {
  it('exposes a public login shell while history and result data require authentication', async () => {
    const page = await request('/admin', {}, false);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(await page.text()).toContain('Owner API token');
    expect((await request('/', {}, false)).headers.get('location')).toBe('/admin');
    // A job page is the same shell; its script loads the job after sign-in.
    const jobPage = await request('/admin/jobs/' + randomUUID(), {}, false);
    expect(jobPage.status).toBe(200);
    expect(jobPage.headers.get('content-security-policy')).toBe(
      page.headers.get('content-security-policy'),
    );
    expect(await jobPage.text()).toContain('id="job-page"');
    // A malformed escape is still the page, which then says the job is not found.
    for (const path of ['/admin/jobs/%ZZ', '/admin/jobs/%E0%A4%A'])
      expect((await request(path, {}, false)).status).toBe(200);
    expect((await request('/v1/jobs/' + randomUUID() + '/events', {}, false)).status).toBe(401);
    const script = await request('/admin/client.js', {}, false);
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toContain('text/javascript');
    expect((await request('/v1/history', {}, false)).status).toBe(401);
    expect((await request('/v1/history/' + randomUUID(), {}, false)).status).toBe(401);
  });

  it('reads durable history and results through REST, MCP and the typed HTTP client', async () => {
    const queued = await submit();
    await sdk.runNext();
    const list = await request('/v1/history?limit=1');
    const page = await list.json();
    expect(page.items[0].id).toBe(queued.id);
    expect(page.items[0]).not.toHaveProperty('result');
    expect(page.items[0].preview).toBe('transcript');
    const output = await request('/v1/history/' + queued.id);
    expect((await output.json()).result.text).toBe('transcript');
    const client = new MediaClient({
      baseUrl: publicUrl,
      token: ownerToken,
      fetch: async (input, init) => application.app.fetch(new Request(String(input), init)),
    });
    expect((await client.call('history', {})).items[0]?.id).toBe(queued.id);
    expect((await client.call('result', { id: queued.id })).fingerprint).toBe(fingerprint);
    const tool = await mcp('tools/call', { name: 'media_result', arguments: { id: queued.id } });
    expect((await tool.json()).result.structuredContent.result.text).toBe('transcript');
    expect((await request('/v1/history?before=invalid')).status).toBe(400);
    expect((await request('/v1/history/' + randomUUID())).status).toBe(404);
  });
  it('publishes every operation and submits/gets/lists/retries a job through common validation', async () => {
    const spec = await (await request('/openapi.json')).json();
    const ids = Object.values(spec.paths).flatMap((path) =>
      Object.values(path as Record<string, { operationId: string }>).map(
        (operation) => operation.operationId,
      ),
    );
    expect(ids.sort()).toEqual([...operationIds].sort());
    const job = await submit();
    expect((await (await request(`/v1/jobs/${job.id}`)).json()).id).toBe(job.id);
    const list = await (await request('/v1/jobs?limit=1&status=queued')).json();
    expect(list.items.map((item: JobView) => item.id)).toEqual([job.id]);
    processChunk.mockRejectedValueOnce(new Error('provider secret'));
    await sdk.runNext();
    const retry = await post(`/v1/jobs/${job.id}/retry`, {});
    expect(retry.status).toBe(200);
    expect((await retry.json()).status).toBe('queued');
    expect((await post(`/v1/jobs/${job.id}/retry`, { id: job.id })).status).toBe(409);
    expect((await request(`/v1/jobs/${randomUUID()}`)).status).toBe(404);
    const canceled = await post(`/v1/jobs/${job.id}/cancel`, {});
    expect(canceled.status).toBe(200);
    const view = await canceled.json();
    expect(view).toMatchObject({
      id: job.id,
      status: 'failed',
      stage: 'failed',
      error: { code: 'canceled', message: 'Canceled by the client', retryable: false },
    });
    expect(await (await request(`/v1/jobs/${job.id}`)).json()).toEqual(view);
    const again = await post(`/v1/jobs/${job.id}/cancel`, {});
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(view);
    const unknown = randomUUID();
    const [missingGet, missingCancel] = await Promise.all([
      request(`/v1/jobs/${unknown}`),
      post(`/v1/jobs/${unknown}/cancel`, {}),
    ]);
    expect(missingCancel.status).toBe(404);
    expect(await missingCancel.json()).toEqual(await missingGet.json());
    expect((await post(`/v1/jobs/${job.id}/retry`, {})).status).toBe(200);
    const timeline = await request(`/v1/jobs/${job.id}/events`);
    expect(timeline.status).toBe(200);
    const { items } = (await timeline.json()) as { items: { type: string }[] };
    expect(items.map((event) => event.type)).toEqual(
      expect.arrayContaining(['created', 'canceled', 'retried']),
    );
    expect((await request(`/v1/jobs/${unknown}/events`)).status).toBe(404);
  });

  it('rejects malformed inputs without dispatching', async () => {
    expect(
      (
        await request('/v1/jobs', {
          method: 'POST',
          body: '{}',
          headers: { 'content-type': 'text/plain' },
        })
      ).status,
    ).toBe(415);
    expect((await request('/v1/jobs', { method: 'POST', body: '{' })).status).toBe(400);
    for (const body of [null, [], 'string'])
      expect((await post('/v1/jobs', body)).status).toBe(400);
    const invalid = await post('/v1/jobs', {
      request: {
        kind: 'transcription',
        source: { kind: 'local_file', uri: '/etc/passwd' },
        provider: 'openai',
      },
    });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.issues.length).toBeGreaterThan(0);
    expect((await post(`/v1/jobs/${randomUUID()}/retry`, { id: randomUUID() })).status).toBe(400);
    // Path-only routes accept an empty body, but a non-empty one must still be JSON.
    const bodyless = await request(`/v1/jobs/${randomUUID()}/retry`, { method: 'POST' });
    expect(bodyless.status).toBe(404);
    expect((await bodyless.json()).error).toEqual({
      code: 'not_found',
      message: 'Job not found',
      retryable: false,
    });
    expect(
      (
        await request(`/v1/jobs/${randomUUID()}/retry`, {
          method: 'POST',
          body: 'id',
          headers: { 'content-type': 'text/plain' },
        })
      ).status,
    ).toBe(415);
    expect((await request('/v1/jobs?limit=101')).status).toBe(400);
    await expect(application.dispatch('owner', [], 'list', {})).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('resolves sources and uploads using the authenticated owner', async () => {
    const resolved = await post('/v1/sources/resolve', { source });
    expect(resolved.status).toBe(200);
    expect((await resolved.json()).source).toEqual(source);
    expect(resolveSource.mock.calls[0]![1]).toMatchObject({ ownerId: 'owner', attempt: 0 });
    // A source may have saved its extraction for a download that never follows.
    expect(cleanup).toHaveBeenCalledWith(resolveSource.mock.calls[0]![1]);
    const uploaded = await post('/v1/uploads', { fileName: 'a.wav', data: 'YWJj' });
    expect(uploaded.status).toBe(200);
    expect(upload).toHaveBeenCalledWith('owner', 'a.wav', 'YWJj');
  });

  it('reports the direct request deadline as source_timeout for resolve and download', async () => {
    const deadline = vi.spyOn(AbortSignal, 'timeout');
    // The adapter sees its signal abort with a timeout and rethrows the raw abort reason.
    const expire = async (_input: unknown, context: { signal: AbortSignal }) => {
      expect(context.signal).toBe(deadline.mock.results.at(-1)!.value);
      throw context.signal.reason;
    };
    for (const path of ['/v1/sources/resolve', '/v1/downloads']) {
      const controller = new AbortController();
      controller.abort(new DOMException('The operation timed out', 'TimeoutError'));
      deadline.mockReturnValueOnce(controller.signal);
      resolveSource.mockImplementationOnce(expire as never);
      const response = await post(path, { source });
      expect([path, response.status]).toEqual([path, 504]);
      expect((await response.json()).error).toEqual({
        code: 'source_timeout',
        message: 'Source did not finish within 120 s',
        retryable: true,
      });
    }
    deadline.mockRestore();
    expect(report).not.toHaveBeenCalled();
  });

  it('maps domain errors and sanitizes backend failures and invalid output', async () => {
    for (const [code, status, retryable] of [
      ['forbidden', 403, false],
      ['idempotency_conflict', 409, false],
      ['invalid_request', 400, false],
      ['source_not_found', 404, false],
      ['media_too_large', 413, false],
      ['source_unavailable', 502, true],
      ['source_auth_required', 502, false],
      ['source_timeout', 504, true],
      ['provider_not_configured', 503, false],
      ['source_not_configured', 503, false],
      ['subscription_configuration', 503, false],
      ['unsupported_source', 501, false],
    ] as const) {
      resolveSource.mockRejectedValueOnce(new MediaError(code, 'Safe message', retryable));
      const response = await post('/v1/sources/resolve', { source });
      expect([code, response.status]).toEqual([code, status]);
      expect((await response.json()).error).toEqual({ code, message: 'Safe message', retryable });
    }
    expect(report).not.toHaveBeenCalled();
    const secret = 'postgres://private-secret@database';
    resolveSource.mockRejectedValueOnce(new Error(secret));
    const failed = await post('/v1/sources/resolve', { source });
    expect(failed.status).toBe(500);
    const body = await failed.text();
    expect(body).not.toContain(secret);
    expect(JSON.parse(body).error).toEqual({
      code: 'internal_error',
      message: 'Unexpected server error',
      retryable: true,
    });
    expect(report).toHaveBeenCalledOnce();
    upload.mockResolvedValueOnce({ source: { kind: 'upload', uri: randomUUID() }, size: -1 });
    const invalidOutput = await post('/v1/uploads', { fileName: 'a', data: 'YQ==' });
    expect(invalidOutput.status).toBe(500);
    expect((await invalidOutput.json()).error.code).toBe('internal_error');
  });
});

describe('subscription agents', () => {
  it('lists agent models and answers text prompts over REST', async () => {
    const agents = {
      models: vi.fn(async () => [{ id: 'sonnet', name: 'Sonnet 5.5' }]),
      complete: vi.fn(async () => 'Summary'),
    };
    await application.close();
    application = createApplication({
      sdk,
      sources,
      media,
      files: { upload, readArtifact },
      agents,
      publicUrl,
      ownerToken,
      authStore,
      jobRetention: { clearFailed },
    });
    const models = await request('/v1/agents/claude-code/models');
    expect(models.status).toBe(200);
    expect(await models.json()).toEqual({ models: [{ id: 'sonnet', name: 'Sonnet 5.5' }] });
    expect(agents.models).toHaveBeenCalledWith('claude-code', expect.any(AbortSignal));
    expect((await request('/v1/agents/google-gemini/models')).status).toBe(400);
    const input = { provider: 'codex', model: 'gpt-a', instructions: 'Summarize', input: 'Post' };
    const answer = await post('/v1/completions', input);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ text: 'Summary' });
    expect(agents.complete).toHaveBeenCalledWith(input, expect.any(AbortSignal));
    expect((await post('/v1/completions', { ...input, extra: 1 })).status).toBe(400);
  });
  it('reports agents that are not configured', async () => {
    const response = await request('/v1/agents/codex/models');
    expect(response.status).not.toBe(200);
    expect(await response.json()).toMatchObject({ error: { code: 'provider_not_configured' } });
  });
});

describe('article frames', () => {
  it('serves WebP bytes over REST and base64 through MCP and the typed client, for the owner only', async () => {
    const response = await request(`/v1/frames/${frameId}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(frameBytes);
    expect(readFrame).toHaveBeenCalledWith('owner', frameId);
    const tool = await mcp('tools/call', { name: 'media_frame', arguments: { id: frameId } });
    expect((await tool.json()).result.structuredContent).toEqual({
      id: frameId,
      contentType: 'image/webp',
      data: frameBytes.toString('base64'),
    });
    const client = new MediaClient({
      baseUrl: publicUrl,
      token: ownerToken,
      fetch: ((url: URL, init: RequestInit) =>
        application.app.request(url, {
          ...init,
          headers: { ...(init.headers as Record<string, string>), host: 'localhost:4000' },
        })) as typeof fetch,
    });
    expect(await client.call('frame', { id: frameId })).toEqual({
      id: frameId,
      contentType: 'image/webp',
      data: frameBytes.toString('base64'),
    });
  });
  it('answers 404 for an unknown frame, 400 for a malformed id and 401 without a token', async () => {
    const missing = await request(`/v1/frames/${'cd'.repeat(32)}`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: 'not_found' } });
    expect((await request('/v1/frames/not-a-hash')).status).toBe(400);
    expect((await request(`/v1/frames/${frameId}`, {}, false)).status).toBe(401);
    await application.close();
    application = createApplication({
      sdk,
      sources,
      media,
      files: { upload, readArtifact },
      publicUrl,
      ownerToken,
      authStore,
      jobRetention: { clearFailed },
    });
    expect((await request(`/v1/frames/${frameId}`)).status).toBe(404);
  });
  it('accepts article requests and rejects providers and fields an article does not take', async () => {
    const article = { kind: 'article', source: { kind: 'youtube', uri: 'https://youtu.be/abc' } };
    const accepted = await post('/v1/jobs', {
      request: {
        ...article,
        provider: 'claude-code',
        prompt: 'Categories: AI',
        speech: 'local',
        inputLanguage: 'en',
      },
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({
      status: 'queued',
      request: { kind: 'article', provider: 'claude-code', model: 'fixture-model' },
    });
    for (const invalid of [
      { ...article, provider: 'google-gemini' },
      { ...article, provider: 'codex', targetLanguage: 'ru' },
      { ...article, provider: 'codex', prompt: '' },
      { ...article, provider: 'codex', source: { kind: 'local_file', uri: '/etc/passwd' } },
    ])
      expect((await post('/v1/jobs', { request: invalid })).status).toBe(400);
  });
});

describe('download lifecycle', () => {
  it('returns bounded file content and cleans the materialization workspace', async () => {
    const response = await post('/v1/downloads', { source });
    expect(response.status).toBe(200);
    expect(materialize).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      maxBytes: MAX_INLINE_MEDIA_BYTES,
    });
    expect(readArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ uri: artifactPath }),
      MAX_INLINE_MEDIA_BYTES,
      expect.any(AbortSignal),
    );
    expect(await response.json()).toEqual({
      fileName: 'media.wav',
      data: Buffer.from('fixture').toString('base64'),
      mimeType: 'audio/wav',
    });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(cleanup.mock.calls[0]![0]).toMatchObject({ ownerId: 'owner', attempt: 0 });
  });

  it('cleans up oversized media and failed downloads', async () => {
    readArtifact.mockRejectedValueOnce(new MediaError('payload_too_large', 'Download too large'));
    expect((await post('/v1/downloads', { source })).status).toBe(413);
    expect(cleanup).toHaveBeenCalledOnce();
    materialize.mockRejectedValueOnce(new Error('sensitive source failure'));
    const failed = await post('/v1/downloads', { source });
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain('sensitive');
    expect(cleanup).toHaveBeenCalledTimes(2);
  });
});

describe('MCP uses the same dispatcher', () => {
  it('serves tool discovery and structured results and sanitizes tool failures', async () => {
    const list = await mcp('tools/list');
    expect(list.status).toBe(200);
    expect((await list.json()).result.tools).toHaveLength(operationIds.length);
    const info = await mcp('tools/call', { name: 'media_info', arguments: {} });
    expect((await info.json()).result.structuredContent.contractHash).toBe(contractHash);
    const missing = await mcp('tools/call', { name: 'media_get', arguments: { id: randomUUID() } });
    const missingValue = await missing.json();
    expect(missingValue.result.isError).toBe(true);
    expect(missingValue.result.content[0].text).toBe('not_found: Job not found');
    // Error objects never use structuredContent, which clients check against the output schema.
    expect(missingValue.result).not.toHaveProperty('structuredContent');
    expect(JSON.parse(missingValue.result.content[1].text)).toEqual({
      error: { code: 'not_found', message: 'Job not found', retryable: false },
    });
    resolveSource.mockRejectedValueOnce(new MediaError('source_timeout', 'Timed out', true));
    const timeout = (
      await (await mcp('tools/call', { name: 'media_resolve', arguments: { source } })).json()
    ).result;
    expect(timeout.content[0].text).toBe('source_timeout: Timed out');
    expect(JSON.parse(timeout.content[1].text).error.retryable).toBe(true);
    // Routine service-classified failures are not server errors.
    expect(report).not.toHaveBeenCalled();
    resolveSource.mockRejectedValueOnce(new Error('provider password'));
    const failed = await mcp('tools/call', { name: 'media_resolve', arguments: { source } });
    const failedValue = await failed.json();
    expect(failedValue.result.content[0].text).toBe('internal_error: Unexpected server error');
    expect(JSON.stringify(failedValue)).not.toContain('password');
    expect(report).toHaveBeenCalledOnce();
  });

  it('dispatches as the authenticated owner and reports schema failures as invalid_input', async () => {
    const dispatch = vi.fn(async () => {
      throw new z.ZodError([{ code: 'custom', path: ['fileName'], message: 'Required', input: 1 }]);
    });
    const handler = createMediaMcpHandler(dispatch, report);
    try {
      const response = await handler.fetch(
        new Request(`${publicUrl}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': 'tools/call',
            'Mcp-Name': 'media_upload',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'media_upload',
              arguments: { fileName: 'a.wav', data: 'YWJj' },
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          }),
        }),
        {
          authInfo: {
            token: 'verified',
            clientId: 'media-client',
            scopes: ['media:write'],
            extra: { ownerId: 'second-owner' },
          },
        },
      );
      const value = await response.json();
      expect(dispatch).toHaveBeenCalledWith('second-owner', ['media:write'], 'upload', {
        fileName: 'a.wav',
        data: 'YWJj',
      });
      expect(JSON.parse(value.result.content[1].text).error).toMatchObject({
        code: 'invalid_input',
        retryable: false,
        issues: [{ path: ['fileName'], message: 'Required' }],
      });
      expect(report).not.toHaveBeenCalled();
    } finally {
      await handler.close();
    }
  });

  it('propagates safe x-request-id headers, replaces unsafe ones, and correlates unexpected errors', async () => {
    const generated = await application.app.request(`${publicUrl}/healthz`);
    expect(generated.headers.get('x-request-id')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    const echoed = await application.app.request(`${publicUrl}/healthz`, {
      headers: { 'x-request-id': 'req_trace-1.2' },
    });
    expect(echoed.headers.get('x-request-id')).toBe('req_trace-1.2');
    const replaced = await application.app.request(`${publicUrl}/healthz`, {
      headers: { 'x-request-id': 'bad header with spaces' },
    });
    expect(replaced.headers.get('x-request-id')).not.toBe('bad header with spaces');
    resolveSource.mockRejectedValueOnce(new Error('secret failure'));
    const failed = await application.app.request(`${publicUrl}/v1/sources/resolve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
        'x-request-id': 'trace-500',
      },
      body: JSON.stringify({ source: { kind: 'http', uri: 'https://example.test/a.mp3' } }),
    });
    expect(failed.status).toBe(500);
    expect(failed.headers.get('x-request-id')).toBe('trace-500');
    expect(report).toHaveBeenCalledWith(expect.any(Error), { requestId: 'trace-500' });
  });
});
