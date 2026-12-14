import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { contractDocument, RELEASE_VERSION } from '@media-ingest/contracts';
import { MediaClient, validateBaseUrl } from '../src/index.js';

const contractHash = createHash('sha256').update(JSON.stringify(contractDocument())).digest('hex');
const request = {
  kind: 'transcription',
  source: { kind: 'http', uri: 'https://example.com/audio.mp3' },
  provider: 'openai',
} as const;
const job = {
  id: '64e2f3cb-50ae-4ee4-9d7b-65150ba23488',
  request,
  status: 'queued',
  createdAt: '2026-10-24T00:00:00.000Z',
  updatedAt: '2026-10-24T00:00:00.000Z',
  completedChunks: 0,
  totalChunks: 0,
  attempt: 0,
  result: null,
  error: null,
};
const info = { version: RELEASE_VERSION, contractHash };
function mockClient(responses: Response[]) {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => responses.shift()!);
  return {
    client: new MediaClient({
      baseUrl: 'https://example.com',
      token: 'test-secret',
      fetch: fetcher,
    }),
    fetcher,
  };
}
describe('HTTP client', () => {
  it('checks fingerprint before every write and sends validated requests with bearer authentication', async () => {
    const { client, fetcher } = mockClient([
      Response.json(info),
      Response.json(job),
      Response.json(info),
      Response.json(job),
    ]);
    expect(await client.call('submit', { request })).toEqual(job);
    await client.call('retry', { id: job.id });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      'https://example.com/v1/info',
      'https://example.com/v1/jobs',
      'https://example.com/v1/info',
      `https://example.com/v1/jobs/${job.id}/retry`,
    ]);
    expect(fetcher.mock.calls[1]![1]).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer test-secret', 'x-media-contract': contractHash },
      body: JSON.stringify({ request }),
    });
    // The job ID travels only in the path.
    expect(fetcher.mock.calls[3]![1]).toMatchObject({ method: 'POST', body: '{}' });
  });
  it('blocks writes on drift without submitting', async () => {
    const { client, fetcher } = mockClient([Response.json({ ...info, contractHash: 'different' })]);
    await expect(client.call('submit', { request })).rejects.toMatchObject({
      code: 'contract_mismatch',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('validates inputs before network access and rejects local server paths', async () => {
    const { client, fetcher } = mockClient([]);
    await expect(client.call('get', { id: 'no' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      client.call('submit', {
        request: { ...request, source: { kind: 'local_file', uri: '/secret' } },
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('encodes query defaults and validates responses', async () => {
    const { client, fetcher } = mockClient([
      Response.json({ items: [] }),
      Response.json({ wrong: true }),
    ]);
    await client.call('list', {});
    expect(String(fetcher.mock.calls[0]![0])).toBe('https://example.com/v1/jobs?limit=20');
    await expect(client.call('get', { id: job.id })).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });
  it.each([401, 403, 404, 409, 500])(
    'maps HTTP %s without echoing untrusted response bodies',
    async (status) => {
      const { client } = mockClient([new Response('test-secret', { status })]);
      await expect(client.call('info', {})).rejects.toMatchObject({ status });
    },
  );
  it.each([
    ['invalid_request', 'media methods'],
    ['unsupported_translation', 'omit --target-language'],
  ])('explains %s without exposing the server message', async (code, hint) => {
    const { client } = mockClient([
      Response.json(info),
      Response.json({ error: { code, message: 'private detail' } }, { status: 400 }),
    ]);
    const failure = client.call('submit', { request });
    await expect(failure).rejects.toMatchObject({ code, message: expect.stringContaining(hint) });
    await expect(failure).rejects.not.toThrow('private detail');
  });
  it('handles malformed JSON and network failure', async () => {
    const { client, fetcher } = mockClient([new Response('not-json')]);
    await expect(client.call('info', {})).rejects.toMatchObject({ code: 'invalid_response' });
    fetcher.mockRejectedValueOnce(new Error('test-secret'));
    await expect(client.call('info', {})).rejects.toMatchObject({ code: 'network_error' });
  });
  it('reports a timeout separately from a network failure', async () => {
    const fetcher = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)),
        ),
    );
    const client = new MediaClient({
      baseUrl: 'https://example.com',
      token: 'test-secret',
      fetch: fetcher,
      timeoutMs: 5,
    });
    const failure = client.call('info', {});
    await expect(failure).rejects.toMatchObject({ code: 'timeout' });
    await expect(failure).rejects.toThrow('timed out');
    // Headers arrived in time, but the deadline expires while the body is still streaming.
    const slowBody = vi.fn<typeof fetch>(
      async (_url, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"service":'));
              init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason));
            },
          }),
        ),
    );
    await expect(
      new MediaClient({
        baseUrl: 'https://example.com',
        token: 'test-secret',
        fetch: slowBody,
        timeoutMs: 5,
      }).call('info', {}),
    ).rejects.toMatchObject({ code: 'timeout' });
    for (const timeoutMs of [0, -1, 1.5, Number.NaN])
      expect(
        () => new MediaClient({ baseUrl: 'https://example.com', token: 't', timeoutMs }),
      ).toThrow('timeout');
  });
  it('extends the deadline with the request body size', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const { client } = mockClient([
        Response.json(info),
        Response.json({ source: { kind: 'upload', uri: 'clip' }, size: 300_000 }),
      ]);
      const data = Buffer.alloc(300_000).toString('base64');
      await client.call('upload', { fileName: 'a.wav', data });
      const body = JSON.stringify({ fileName: 'a.wav', data });
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([
        120_000,
        120_000 + Math.ceil(body.length / 100),
      ]);
    } finally {
      timeout.mockRestore();
    }
  });
  it('allows localhost and HTTPS but rejects credential-bearing or insecure remote URLs', () => {
    expect(validateBaseUrl('http://127.0.0.1:4000/')).toBe('http://127.0.0.1:4000');
    expect(validateBaseUrl('http://[::1]:4000')).toBe('http://[::1]:4000');
    for (const url of [
      'http://example.com',
      'https://u:p@example.com',
      'https://example.com?q=x',
      'https://example.com#x',
    ])
      expect(() => validateBaseUrl(url)).toThrow();
    expect(() => new MediaClient({ baseUrl: 'https://example.com', token: '' })).toThrow();
  });
  it('returns a binary operation as the catalog JSON form and rejects another content type', async () => {
    const id = 'ab'.repeat(32);
    const bytes = Buffer.from('RIFF....WEBP');
    const { client, fetcher } = mockClient([
      new Response(bytes, { headers: { 'content-type': 'image/webp' } }),
      new Response(bytes, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
      Response.json({ error: { code: 'not_found' } }, { status: 404 }),
    ]);
    expect(await client.call('frame', { id })).toEqual({
      id,
      contentType: 'image/webp',
      data: bytes.toString('base64'),
    });
    expect(String(fetcher.mock.calls[0]![0])).toBe(`https://example.com/v1/frames/${id}`);
    expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get('accept')).toContain('image/webp');
    await expect(client.call('frame', { id })).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(client.call('frame', { id })).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    });
    await expect(client.call('frame', { id: 'short' })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
