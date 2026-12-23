import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { createDatabase } from '../../packages/adapters/src/database.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApplication, contractHash } from '../../apps/api/src/application.js';
import {
  applyMigrations,
  PostgresAuthStore,
  PostgresJobRepository,
} from '../../packages/adapters/src/postgres.js';
import { createUploadStorage } from '../../apps/api/src/upload-storage.js';
import { PostgresJobRetention } from '../../packages/adapters/src/job-retention.js';
import { PostgresFrameStore } from '../../packages/adapters/src/frame-store.js';
import { NodeEvidenceBlobs } from '../../packages/adapters/src/evidence-blobs.js';
import { jobSchema, operationIds, type JobView } from '../../packages/contracts/src/index.js';
import {
  lockDatabase,
  requireDisposableDatabase,
  verifyDisposableDatabase,
} from '../support/database.js';
import {
  MediaSdk,
  type ArticleAdapter,
  type MediaAdapter,
  type ProviderAdapter,
  type SourceAdapter,
} from '../../packages/sdk/dist/index.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error(
    'E2E requires a disposable PostgreSQL database. Set TEST_DATABASE_URL; see README.md.',
  );
}
requireDisposableDatabase(databaseUrl);
const database = createDatabase(databaseUrl, 5);
const token = 'e2e-private-owner-token-with-more-than-32-characters';
const run = promisify(execFile);
const cliPath = resolve('packages/cli/dist/index.js');
let directory: string;
let baseUrl: string;
let server: ReturnType<typeof serve>;
let application: ReturnType<typeof createApplication>;
let sdk: MediaSdk;
let storage: ReturnType<typeof createUploadStorage>;
let failSecondChunk = false;
const processed: number[] = [];
let materializations = 0;
const captionUrl = 'https://youtu.be/captionTest';
const captionBytes = Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello there\n');
const sources: SourceAdapter = {
  async resolve(source) {
    return {
      source,
      fileName: 'fixture.wav',
      metadata:
        source.kind === 'youtube'
          ? { mediaId: new URL(source.uri).pathname.slice(1), durationMs: 2000 }
          : { fixture: true },
    };
  },
  async captions({ source }) {
    if (source.uri !== captionUrl) return { reason: 'missing' };
    return {
      trackKind: 'manual',
      language: 'en',
      format: 'vtt',
      trackId: 'fixture-en',
      durationMs: 2000,
      bytes: captionBytes,
      segments: [{ startMs: 0, endMs: 2000, text: 'Hello there' }],
    };
  },
  async materialize(source) {
    materializations++;
    const path = join(directory, 'source.wav');
    await writeFile(path, 'deterministic media fixture');
    return {
      uri: path,
      fileName: source.fileName,
      fingerprint: createHash('sha256').update('deterministic media fixture').digest('hex'),
    };
  },
};
const media: MediaAdapter = {
  async inspect() {
    return { durationMs: 2000, hasAudio: true, hasVideo: true };
  },
  async chunk(artifact, chunk) {
    return { ...artifact, uri: String(chunk.index) };
  },
  async cleanup() {},
};
const provider: ProviderAdapter = {
  resolveModel(request) {
    return request.model ?? 'deterministic-test-model';
  },
  chunkDurationMs() {
    return 1000;
  },
  async visuals() {
    return [{ id: 'F001', atMs: 1000, bytes: frameBytes }];
  },
  async process(artifact, request) {
    const index = Number(artifact.uri);
    processed.push(index);
    if (index === 1 && failSecondChunk) throw new Error('Expected test provider interruption');
    return {
      text: `chunk ${index}`,
      segments: [{ startMs: 0, endMs: 500, text: `chunk ${index}` }],
      timeRanges: [],
      detectedLanguage: 'en',
      ...(request.provider === 'local'
        ? {
            provenance: {
              transcription: {
                provider: 'local' as const,
                engine: 'fixture',
                model: 'deterministic-test-model',
              },
            },
          }
        : {}),
    };
  },
};
let frames: PostgresFrameStore;
const frameBytes = Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPVP8 e2e frame', 'latin1');
let articleWrites = 0;
/** Deterministic article pipeline; the frame goes through the real store. */
const article: ArticleAdapter = {
  async write({ request, transcript, frames }, _context, stage) {
    expect(transcript.text).toBe('chunk 0 chunk 1');
    expect(frames.map((frame) => frame.atMs)).toEqual([1000]);
    await stage('framing');
    await stage('writing');
    articleWrites++;
    const section = (heading: string) => ({ heading, atMs: 0, paragraphs: [`About ${heading}.`] });
    return {
      article: {
        title: 'A fixture article',
        dek: `Written for: ${request.prompt ?? 'nobody'}`,
        takeaways: [
          { label: 'One', text: 'First.', atMs: 0 },
          { label: 'Two', text: 'Second.', atMs: 500 },
        ],
        sections: [
          { ...section('Does it work?'), figure: { atMs: 1000, caption: 'A chart', alt: 'Bars' } },
          section('It works'),
          section('What next?'),
        ],
        audience: 'Worth watching if you test.',
        categories: ['AI'],
        language: 'en',
      },
      sourceLanguage: 'en',
    };
  },
  async render({ draft }, context) {
    const id = await frames.put(context.ownerId, context.jobId, frameBytes);
    return {
      article: {
        ...draft.article,
        sections: draft.article.sections.map(({ figure, ...rest }) =>
          figure
            ? { ...rest, figure: { frameId: id, atMs: 1000, caption: 'A chart', alt: 'Bars' } }
            : rest,
        ),
      },
      frames: [
        {
          id,
          atMs: 1000,
          width: 2,
          height: 2,
          contentType: 'image/webp',
          bytes: frameBytes.length,
        },
      ],
    };
  },
};
function newSdk() {
  return new MediaSdk({
    repository: new PostgresJobRepository(database, undefined, storage.retention),
    sources,
    media,
    provider,
    article,
    blobs: new NodeEvidenceBlobs(directory),
    chunkConcurrency: 1,
  });
}
async function cli(args: string[], override: NodeJS.ProcessEnv = {}) {
  return run(process.execPath, [cliPath, ...args], {
    env: {
      ...process.env,
      HOME: directory,
      XDG_CONFIG_HOME: join(directory, '.config'),
      MEDIA_API_URL: baseUrl,
      MEDIA_API_TOKEN: token,
      ...override,
    },
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
}
async function cliJson(args: string[]): Promise<unknown> {
  return JSON.parse((await cli(args)).stdout);
}
function rpc(
  method: string,
  params: Record<string, unknown> = {},
  version = '2026-07-28',
  authorization = token,
) {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${authorization}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': version,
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
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'media-e2e', version: '1.0.0' },
        },
      },
    }),
  });
}

let unlock: (() => Promise<void>) | undefined;
beforeAll(async () => {
  await verifyDisposableDatabase(database, databaseUrl!);
  unlock = await lockDatabase(database);
  await readFile(cliPath); // Fail early if the build step was omitted.
  directory = await mkdtemp(join(tmpdir(), 'media-e2e-'));
  storage = createUploadStorage(database, join(directory, 'storage'));
  frames = new PostgresFrameStore(database, join(directory, 'storage'));
  await applyMigrations(database);
  await new Promise<void>((done) => {
    server = serve(
      { fetch: (request) => application.app.fetch(request), hostname: '127.0.0.1', port: 0 },
      (address) => {
        baseUrl = `http://127.0.0.1:${address.port}`;
        sdk = newSdk();
        application = createApplication({
          sdk,
          sources,
          media,
          publicUrl: baseUrl,
          ownerToken: token,
          authStore: new PostgresAuthStore(database),
          jobRetention: new PostgresJobRetention(database, storage.retention),
          files: storage.files,
          frames,
        });
        done();
      },
    );
  });
}, 600_000);

beforeEach(async () => {
  await sql`TRUNCATE media_v3.media, media_v3.evidence, media_v3.evidence_blobs, media_v3.jobs, media_v3.job_chunks, media_v3.job_events, media_v3.job_evidence, media_v3.results, media_v3.auth_entries, media_v3.upload_retention, media_v3.article_frames, media_v3.processing_defaults`.execute(
    database,
  );
  processed.length = 0;
  materializations = articleWrites = 0;
  failSecondChunk = false;
});

afterAll(async () => {
  await application?.close();
  if (server)
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
  await unlock?.();
  await database.destroy();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe('real HTTP, CLI and durable worker', () => {
  it('returns the same caption receipt through CLI, MCP and REST without downloading media', async () => {
    const queued = jobSchema.parse(
      await cliJson(['transcribe', captionUrl, '--provider', 'auto', '--input-language', 'en']),
    );
    expect(await sdk.runNext()).toBe(true);
    const done = jobSchema.parse(await cliJson(['get', queued.id]));
    expect(done).toMatchObject({
      status: 'completed',
      request: { provider: 'auto' },
      result: {
        provider: 'youtube',
        model: null,
        text: 'Hello there',
        provenance: {
          reused: false,
          evidenceDigests: [expect.stringMatching(/^[a-f0-9]{64}$/)],
          transcription: {
            provider: 'youtube',
            trackKind: 'manual',
            language: 'en',
            format: 'vtt',
            sha256: createHash('sha256').update(captionBytes).digest('hex'),
            parserVersion: expect.any(String),
          },
        },
      },
    });
    const call = await rpc('tools/call', { name: 'media_get', arguments: { id: queued.id } });
    expect((await call.json()).result.structuredContent.result).toEqual(done.result);
    const history = await fetch(`${baseUrl}/v1/history`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect((await history.json()).items[0].provenance).toEqual(done.result!.provenance);
    expect(materializations).toBe(0);
    expect(processed).toEqual([]);
  });
  it('uploads a local file through the CLI, processes persisted jobs, and reads results over HTTP', async () => {
    const fixture = join(directory, 'input.wav');
    await writeFile(fixture, 'fixture bytes');
    const upload = (await cliJson(['upload', fixture])) as {
      source: { kind: string; uri: string };
      size: number;
    };
    expect(upload.source.kind).toBe('upload');
    expect(
      await readFile((await storage.files.uploadMetadata('owner', upload.source.uri)).path, 'utf8'),
    ).toBe('fixture bytes');
    const queued = jobSchema.parse(
      await cliJson(['transcribe', fixture, '--idempotency-key', 'local-fixture']),
    );
    expect(queued.status).toBe('queued');
    expect(queued.request.source.kind).toBe('upload');
    const repeated = jobSchema.parse(
      await cliJson(['transcribe', fixture, '--idempotency-key', 'local-fixture']),
    );
    expect(repeated.id).toBe(queued.id);
    expect(await sdk.runNext()).toBe(true);
    const result = jobSchema.parse(await cliJson(['get', queued.id]));
    expect(result.status).toBe('completed');
    expect(await storage.retention.drain()).toBe(1);
    await expect(storage.files.uploadMetadata('owner', upload.source.uri)).rejects.toThrow();
    const completedReplay = jobSchema.parse(
      await cliJson(['transcribe', fixture, '--idempotency-key', 'local-fixture']),
    );
    expect(completedReplay).toEqual(result);
    expect(await storage.retention.drain()).toBe(1);
    await expect(storage.files.uploadMetadata('owner', upload.source.uri)).rejects.toThrow();
    expect(await readFile(fixture, 'utf8')).toBe('fixture bytes');
    expect(result.result?.text).toBe('chunk 0 chunk 1');
    expect(result.result?.segments.map((segment) => segment.startMs)).toEqual([0, 1000]);
    const listed = (await cliJson(['list'])) as { items: JobView[] };
    expect(listed.items.map((item) => item.id)).toEqual([queued.id]);
    const durable = await database
      .selectFrom('media_v3.job_chunks')
      .select('chunk_index')
      .where('job_id', '=', queued.id)
      .where('stage', '=', 'speech')
      .orderBy('chunk_index')
      .execute();
    expect(durable.map((row) => row.chunk_index)).toEqual([0, 1]);
    const archive = (await cliJson(['result', queued.id])) as {
      mediaId: string;
      result: { text: string };
    };
    expect(archive.result.text).toBe('chunk 0 chunk 1');
    expect(archive.mediaId).toBeTruthy();
    // Result reads remain available after the separate execution row has been removed.
    await database.deleteFrom('media_v3.jobs').where('id', '=', queued.id).execute();
    expect(((await cliJson(['result', queued.id])) as typeof archive).result.text).toBe(
      'chunk 0 chunk 1',
    );
    const history = (await cliJson([
      'history',
      '--input',
      JSON.stringify({ mediaId: archive.mediaId }),
    ])) as {
      items: { id: string }[];
    };
    expect(history.items.map((item) => item.id)).toEqual([queued.id]);
    expect(await sdk.runNext()).toBe(false);
  });

  it('writes an article through the CLI, serves its frame as WebP and reuses the retained result', async () => {
    const args = [
      'article',
      'https://youtu.be/fixture',
      '--provider',
      'codex',
      '--speech',
      'local',
      '--input-language',
      'en',
      '--prompt',
      'Categories: AI',
    ];
    const queued = jobSchema.parse(await cliJson(args));
    expect(queued.request).toMatchObject({ kind: 'article', provider: 'codex' });
    expect(await sdk.runNext()).toBe(true);
    const done = jobSchema.parse(await cliJson(['get', queued.id]));
    expect(done).toMatchObject({
      status: 'completed',
      stage: 'completed',
      result: { provider: 'codex', provenance: { visuals: { strategy: 'scenes', count: 1 } } },
    });
    if (done.result?.kind !== 'article') throw new Error('Expected an article result');
    const { article: written, frames: listed } = done.result;
    expect(written.dek).toBe('Written for: Categories: AI');
    expect(listed).toHaveLength(1);
    expect(written.sections[0]!.figure!.frameId).toBe(listed[0]!.id);
    expect(done.result.text).toContain('A fixture article');
    expect(done.result.segments).toEqual([
      { startMs: 0, endMs: 500, text: 'chunk 0' },
      { startMs: 1000, endMs: 1500, text: 'chunk 1' },
    ]);
    expect(done.result.provenance?.transcription).toMatchObject({ provider: 'local' });
    const frameId = listed[0]!.id;
    const response = await fetch(`${baseUrl}/v1/frames/${frameId}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(frameBytes);
    expect((await fetch(`${baseUrl}/v1/frames/${frameId}`)).status).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/v1/frames/${'0'.repeat(64)}`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(404);
    const saved = join(directory, 'figure.webp');
    expect(await cliJson(['frame', frameId, '-o', saved])).toMatchObject({
      id: frameId,
      contentType: 'image/webp',
      bytes: frameBytes.length,
    });
    expect(await readFile(saved)).toEqual(frameBytes);
    const tool = await rpc('tools/call', { name: 'media_frame', arguments: { id: frameId } });
    expect((await tool.json()).result.structuredContent.data).toBe(frameBytes.toString('base64'));
    // The same request completes from the retained result; its frame stays readable.
    const again = jobSchema.parse(await cliJson(args));
    await sdk.runNext();
    expect(jobSchema.parse(await cliJson(['get', again.id]))).toMatchObject({
      status: 'completed',
      cachedFrom: queued.id,
    });
    expect(processed).toEqual([0, 1]);
    expect(articleWrites).toBe(1);
    await sql`UPDATE media_v3.article_frames SET created_at = clock_timestamp() - interval '40 days'`.execute(
      database,
    );
    expect(await frames.sweep()).toBe(0);
    const history = (await cliJson(['history'])) as { items: { id: string; preview: string }[] };
    expect(history.items).toHaveLength(2);
    expect(history.items[0]!.preview).toContain('A fixture article');
  });

  it('resumes completed chunks after a provider failure and a fresh worker instance', async () => {
    failSecondChunk = true;
    const queued = jobSchema.parse(
      await cliJson([
        'transcribe',
        'https://example.com/media.wav',
        '--provider',
        'local',
        '--idempotency-key',
        'retry-fixture',
      ]),
    );
    expect(queued.stage).toBe('queued');
    expect(queued.nextSteps?.[0]).toMatchObject({ operation: 'get', pollAfterSeconds: 5 });
    await sdk.runNext();
    const failedOutput = (await cliJson(['get', queued.id])) as { help?: string[] };
    const failed = jobSchema.parse(failedOutput);
    expect(failed.status).toBe('failed');
    expect(failed.stage).toBe('failed');
    expect(failed).toMatchObject({ completedChunks: 1, totalChunks: 2 });
    expect(
      await database
        .selectFrom('media_v3.job_chunks')
        .select('chunk_index')
        .where('job_id', '=', queued.id)
        .where('stage', '=', 'speech')
        .where('output', 'is not', null)
        .execute(),
    ).toEqual([{ chunk_index: 0 }]);
    expect(failed.error).toMatchObject({
      code: 'processing_failed',
      retryable: true,
      details: {
        errorName: 'Error',
        stage: 'transcribing',
        attempt: 1,
        chunkIndex: 1,
        chunkStartMs: 1000,
        chunkEndMs: 2000,
      },
    });
    expect(failedOutput.help).toEqual([
      `media retry ${queued.id}  # Failure may be transient; retry reuses 1 completed chunk`,
    ]);
    // MCP returns the same structured suggestions as data.
    const overMcp = await rpc('tools/call', {
      name: 'media_get',
      arguments: { id: queued.id },
    });
    expect((await overMcp.json()).result.structuredContent.error.nextSteps).toEqual(
      failed.error?.nextSteps,
    );
    expect(processed).toEqual([0, 1]);
    const retried = jobSchema.parse(await cliJson(['retry', queued.id]));
    expect(retried).toMatchObject({ status: 'queued', completedChunks: 1, totalChunks: 2 });
    failSecondChunk = false;
    const restartedWorker = newSdk();
    await restartedWorker.runNext();
    expect(processed).toEqual([0, 1, 1]);
    const completed = jobSchema.parse(await cliJson(['get', queued.id]));
    expect(completed.status).toBe('completed');
    expect(completed.attempt).toBe(2);
    expect(completed).toMatchObject({ completedChunks: 2, totalChunks: 2 });
    await expect(cli(['retry', queued.id])).rejects.toMatchObject({ code: 1 });
    // Cancel returns a finished job unchanged, ends a queued one and retry restarts it.
    expect(jobSchema.parse(await cliJson(['cancel', queued.id]))).toEqual(completed);
    const next = jobSchema.parse(await cliJson(['transcribe', 'https://example.com/other.wav']));
    const canceled = await rpc('tools/call', { name: 'media_cancel', arguments: { id: next.id } });
    expect((await canceled.json()).result.structuredContent).toMatchObject({
      status: 'failed',
      error: { code: 'canceled', retryable: false },
    });
    expect(await newSdk().runNext()).toBe(false);
    expect(jobSchema.parse(await cliJson(['retry', next.id])).status).toBe('queued');
    // The timeline of the first job tells its two attempts apart; the CLI and MCP read it too.
    const timeline = (await cliJson(['events', queued.id])) as {
      items: { type: string; attempt: number; stage?: string }[];
    };
    const outcomes = timeline.items.filter(({ type }) => type !== 'stage' && type !== 'progress');
    expect(outcomes.map(({ type, attempt }) => [type, attempt])).toEqual([
      ['created', 0],
      ['started', 1],
      ['failed', 1],
      ['retried', 1],
      ['started', 2],
      ['completed', 2],
    ]);
    expect(timeline.items.some(({ type }) => type === 'stage')).toBe(true);
    const timelineOverMcp = await rpc('tools/call', {
      name: 'media_events',
      arguments: { id: queued.id },
    });
    expect((await timelineOverMcp.json()).result.structuredContent).toEqual(timeline);
  });

  it('reuses retained results across CLI and MCP submissions unless forced', async () => {
    const url = 'https://example.com/media.wav';
    const first = jobSchema.parse(await cliJson(['transcribe', url]));
    await sdk.runNext();
    expect(processed).toEqual([0, 1]);

    const cached = jobSchema.parse(await cliJson(['transcribe', url]));
    await sdk.runNext();
    const cachedView = jobSchema.parse(await cliJson(['get', cached.id]));
    expect(cachedView).toMatchObject({ status: 'completed', cachedFrom: first.id });
    expect(cachedView.result?.text).toBe('chunk 0 chunk 1');
    expect(processed).toEqual([0, 1]);

    const forced = jobSchema.parse(await cliJson(['transcribe', url, '--force']));
    expect(forced.request.force).toBe(true);
    await sdk.runNext();
    expect(jobSchema.parse(await cliJson(['get', forced.id])).cachedFrom).toBeUndefined();
    expect(processed).toEqual([0, 1, 0, 1]);

    const understanding = {
      kind: 'understanding',
      source: { kind: 'http', uri: url },
      provider: 'google-gemini',
      prompt: 'Summarize',
    };
    const submitOverMcp = async (request: Record<string, unknown>) => {
      const call = await rpc('tools/call', { name: 'media_submit', arguments: { request } });
      return jobSchema.parse((await call.json()).result.structuredContent);
    };
    const understood = await submitOverMcp(understanding);
    await sdk.runNext();
    const reused = await submitOverMcp(understanding);
    await sdk.runNext();
    const changedPrompt = await submitOverMcp({ ...understanding, prompt: 'List speakers' });
    await sdk.runNext();
    const forcedMcp = await submitOverMcp({ ...understanding, force: true });
    await sdk.runNext();
    expect((await sdk.get('owner', reused.id)).cachedFrom).toBe(understood.id);
    expect((await sdk.get('owner', changedPrompt.id)).cachedFrom).toBeUndefined();
    expect((await sdk.get('owner', forcedMcp.id)).cachedFrom).toBeUndefined();
    expect(processed).toHaveLength(10);
    const history = (await cliJson(['history'])) as { items: unknown[] };
    expect(history.items).toHaveLength(7);
  });

  it('deduplicates concurrent submissions and rejects changed requests with the same key', async () => {
    const args = [
      'transcribe',
      'https://example.com/media.wav',
      '--idempotency-key',
      'concurrent-key',
    ];
    const jobs = await Promise.all([cliJson(args), cliJson(args)]);
    expect(jobSchema.parse(jobs[0]).id).toBe(jobSchema.parse(jobs[1]).id);
    await expect(cli([...args, '--force'])).rejects.toMatchObject({ code: 1 });
    expect((await new PostgresJobRepository(database).list('owner', { limit: 100 })).length).toBe(
      1,
    );
  });

  it('rejects unauthenticated, cross-origin, local filesystem and stale-contract requests', async () => {
    expect((await fetch(`${baseUrl}/v1/jobs`)).status).toBe(401);
    await expect(cli(['list'], { MEDIA_API_TOKEN: 'wrong-token' })).rejects.toMatchObject({
      code: 1,
    });
    const maliciousOrigin = await fetch(`${baseUrl}/v1/jobs`, {
      headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' },
    });
    expect(maliciousOrigin.status).toBe(403);
    const body = {
      request: {
        kind: 'transcription',
        source: { kind: 'local_file', uri: '/etc/passwd' },
        provider: 'openai',
      },
    };
    const localPath = await fetch(`${baseUrl}/v1/jobs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(localPath.status).toBe(400);
    const drift = await fetch(`${baseUrl}/v1/jobs`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-media-contract': 'obsolete',
      },
      body: JSON.stringify(body),
    });
    expect(drift.status).toBe(409);
    const info = (await cliJson(['info'])) as { contractHash: string };
    expect(info.contractHash).toBe(contractHash);
  });
});

describe('current MCP transport and owner-approved OAuth', () => {
  it('lists the same processing methods and defaults through CLI and MCP', async () => {
    const catalog = await cliJson(['methods']);
    expect(catalog).toMatchObject({
      defaults: { transcription: 'auto', understanding: 'codex', article: 'claude-code' },
      methods: expect.arrayContaining([
        expect.objectContaining({
          kind: 'transcription',
          provider: 'auto',
          billing: 'local',
          modes: [],
          speech: [],
        }),
        expect.objectContaining({
          kind: 'understanding',
          provider: 'codex',
          modes: ['overview', 'detailed'],
          speech: ['auto', 'local', 'codex'],
        }),
        expect.objectContaining({
          kind: 'transcription',
          provider: 'codex',
          billing: 'subscription',
        }),
      ]),
    });
    const call = await rpc('tools/call', { name: 'media_methods', arguments: {} });
    expect((await call.json()).result.structuredContent).toEqual(catalog);
  });

  it('discovers the current protocol and exposes exactly the REST operation catalog', async () => {
    const discovery = await rpc('server/discover');
    expect(discovery.status).toBe(200);
    const discovered = await discovery.json();
    expect(discovered.result.supportedVersions).toContain('2026-07-28');
    const list = await rpc('tools/list');
    expect(list.status).toBe(200);
    const toolList = await list.json();
    expect(toolList.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(
      operationIds.map((id) => `media_${id}`).sort(),
    );
    const call = await rpc('tools/call', { name: 'media_info', arguments: {} });
    expect(call.status).toBe(200);
    expect((await call.json()).result.structuredContent.contractHash).toBe(contractHash);
    const unsupported = await rpc('server/discover', {}, '1900-01-01');
    expect(unsupported.status).toBe(400);
    expect((await unsupported.json()).error.code).toBe(-32022);
  });

  it('registers a native OAuth client, requires owner approval and binds its read-only token to MCP', async () => {
    const registration = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'E2E native client',
        application_type: 'native',
        redirect_uris: ['http://127.0.0.1:54321/callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(registration.status).toBe(201);
    const client = await registration.json();
    const verifier = 'e2e-pkce-verifier-with-more-than-forty-three-characters';
    const authorization = new URL(`${baseUrl}/oauth/authorize`);
    authorization.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:54321/callback',
      response_type: 'code',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      resource: `${baseUrl}/mcp`,
      scope: 'media:read',
      state: 'test-state',
    }).toString();
    const consentResponse = await fetch(authorization);
    expect(consentResponse.status).toBe(200);
    const consent = /name="consent" value="([^"]+)"/.exec(await consentResponse.text())?.[1];
    expect(consent).toBeTruthy();
    const approval = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: baseUrl,
        cookie: consentResponse.headers.get('set-cookie')!.split(';')[0]!,
      },
      body: new URLSearchParams({ consent: consent!, owner_token: token, decision: 'approve' }),
    });
    expect(approval.status).toBe(303);
    const callback = new URL(approval.headers.get('location')!);
    expect(callback.searchParams.get('state')).toBe('test-state');
    expect(callback.searchParams.get('iss')).toBe(baseUrl);
    const exchange = new URLSearchParams({
      grant_type: 'authorization_code',
      code: callback.searchParams.get('code')!,
      code_verifier: verifier,
      client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:54321/callback',
      resource: `${baseUrl}/mcp`,
    });
    const tokenResponse = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: exchange,
    });
    expect(tokenResponse.status).toBe(200);
    const access = await tokenResponse.json();
    const tools = await rpc('tools/list', {}, '2026-07-28', access.access_token);
    const names = (await tools.json()).result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain('media_get');
    expect(names).not.toContain('media_submit');
    const replay = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: exchange,
    });
    expect(replay.status).toBe(400);
    const apiRequest = await fetch(`${baseUrl}/v1/jobs`, {
      headers: { authorization: `Bearer ${access.access_token}` },
    });
    expect(apiRequest.status).toBe(401);
  });
});
