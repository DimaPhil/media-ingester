import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  spawn: vi.fn(),
  release: vi.fn(async () => {}),
}));
vi.mock('../src/subscription-runtime.js', async (original) => ({
  ...(await original<typeof import('../src/subscription-runtime.js')>()),
  acquireCredentialLock: async () => mocks.release,
  subscriptionEnvironment: () => ({ PATH: '/bin' }),
  runSubscriptionProcess: mocks.run,
}));
vi.mock(import('node:child_process'), async (original) => ({
  ...(await original()),
  spawn: mocks.spawn,
}));

import { toChunkOutput, transcribeCodexAudio } from '../src/codex-audio.js';

type Reply = (params: any, server: FakeServer) => unknown;
interface FakeServer {
  child: any;
  sent: { method: string; params: any }[];
  notify(method: string, params: unknown): void;
}

const answer = (segments: { start: number; text: string }[], language: string | null = 'ru') =>
  JSON.stringify({ heard: true, language, segments });

/** A scripted `codex app-server`: replies to requests by method and records what it received. */
function fakeServer(replies: Record<string, Reply>): FakeServer {
  const child: any = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 4242;
  child.exitCode = null;
  child.signalCode = null;
  const server: FakeServer = {
    child,
    sent: [],
    notify: (method, params) => child.stdout.write(JSON.stringify({ method, params }) + '\n'),
  };
  let buffered = '';
  child.stdin.on('data', (data: Buffer) => {
    buffered += data.toString();
    let newline: number;
    while ((newline = buffered.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      server.sent.push({ method: message.method, params: message.params });
      if (message.id === undefined || !message.method) continue;
      const reply = replies[message.method];
      if (!reply) continue;
      setImmediate(() => {
        const result = reply(message.params, server);
        if (result instanceof Error)
          child.stdout.write(
            JSON.stringify({ id: message.id, error: { message: result.message } }) + '\n',
          );
        else if (result !== undefined)
          child.stdout.write(JSON.stringify({ id: message.id, result }) + '\n');
      });
    }
  });
  mocks.spawn.mockReturnValue(child);
  return server;
}

const astra = {
  id: 'gpt-6.3-astra',
  model: 'gpt-6.3-astra',
  inputModalities: ['text', 'image', 'audio'],
};
function happyReplies(turn: Reply): Record<string, Reply> {
  return {
    initialize: () => ({}),
    'account/read': () => ({ account: { type: 'chatgpt' } }),
    'model/list': () => ({ data: [{ ...astra, id: 'gpt-6.2-astra', inputModalities: [] }, astra] }),
    'thread/start': () => ({ thread: { id: 'thread-1' } }),
    'turn/start': (params, server) => {
      setImmediate(() => turn(params, server));
      return { turn: { id: 'turn-1' } };
    },
  };
}
const complete = (text: string) => (_params: unknown, server: FakeServer) => {
  server.notify('item/completed', {
    threadId: 'thread-1',
    item: { type: 'agentMessage', text: 'draft' },
  });
  server.notify('item/completed', { threadId: 'other', item: { type: 'agentMessage', text: 'x' } });
  server.notify('item/completed', { threadId: 'thread-1', item: { type: 'agentMessage', text } });
  server.notify('turn/completed', { threadId: 'thread-1', turn: { status: 'completed' } });
};

const artifact = {
  uri: '/tmp/chunk-0.mp3',
  fileName: 'chunk-0.mp3',
  fingerprint: 'hash',
  durationMs: 600_000,
};
const options = { codexHome: '/auth/codex', model: 'gpt-6.3-astra', inputLanguage: 'ru' };
const context = () => ({
  ownerId: 'owner',
  jobId: 'job',
  attempt: 1,
  signal: new AbortController().signal,
});

beforeEach(() => {
  mocks.run.mockResolvedValue({ stdout: 'lavfi.astats.Overall.Peak_level=-3.1\n', stderr: '' });
  vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
    const child = mocks.spawn.mock.results.at(-1)?.value;
    if (pid === -4242 && child) setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    return true;
  }) as typeof process.kill);
});
afterEach(() => {
  vi.restoreAllMocks();
  mocks.spawn.mockReset();
  mocks.run.mockReset();
  mocks.release.mockClear();
});

describe('Codex audio transcription', () => {
  it('lets the model listen to the clip and returns chunk-relative segments', async () => {
    const server = fakeServer(
      happyReplies(
        complete(
          answer([
            { start: 0.4, text: ' Привет,  всем. ' },
            { start: 12, text: 'My name is Maria.' },
            { start: 11, text: 'Out of order.' },
            { start: 30, text: '   ' },
          ]),
        ),
      ),
    );
    const output = await transcribeCodexAudio(artifact, context(), options);
    expect(output).toEqual({
      text: 'Привет, всем. My name is Maria. Out of order.',
      segments: [
        { startMs: 400, endMs: 12_000, text: 'Привет, всем.' },
        { startMs: 12_000, endMs: 12_000, text: 'My name is Maria.' },
        { startMs: 12_000, endMs: 600_000, text: 'Out of order.' },
      ],
      timeRanges: [],
      detectedLanguage: 'ru',
      provenance: {
        transcription: { provider: 'codex', protocol: 'audio-input', model: 'gpt-6.3-astra' },
      },
    });
    const [executable, args, spawnOptions] = mocks.spawn.mock.calls[0]!;
    expect(executable).toBe('codex');
    expect(args).toEqual(expect.arrayContaining(['app-server', 'features.shell_tool=false']));
    expect(spawnOptions).toMatchObject({ detached: true, env: { PATH: '/bin' } });
    const thread = server.sent.find((message) => message.method === 'thread/start')!;
    expect(thread.params).toMatchObject({
      ephemeral: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      model: 'gpt-6.3-astra',
    });
    const turn = server.sent.find((message) => message.method === 'turn/start')!;
    expect(turn.params).toMatchObject({
      threadId: 'thread-1',
      model: 'gpt-6.3-astra',
      outputSchema: { required: ['heard', 'language', 'segments'] },
    });
    expect(turn.params.input[0].text).toContain('600 seconds');
    expect(turn.params.input[0].text).toContain('expected to use ru');
    expect(turn.params.input[1]).toEqual({ type: 'localAudio', path: '/tmp/chunk-0.mp3' });
    expect(server.sent.map((message) => message.method)).toContain('initialized');
    expect(mocks.release).toHaveBeenCalled();
    expect(process.kill).toHaveBeenCalledWith(-4242, 'SIGTERM');
  });

  it('refuses tool requests from the server', async () => {
    const server = fakeServer(
      happyReplies((params, fake) => {
        fake.child.stdout.write(
          JSON.stringify({ id: 99, method: 'item/commandExecution/requestApproval', params: {} }) +
            '\n',
        );
        complete(answer([]))(params, fake);
      }),
    );
    await expect(transcribeCodexAudio(artifact, context(), options)).resolves.toMatchObject({
      text: '',
      segments: [],
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      server.sent.some((message) => message.method === undefined),
      'the refusal is a response without a method',
    ).toBe(true);
  });

  it.each([
    [
      'a model without audio input',
      { 'model/list': () => ({ data: [{ ...astra, inputModalities: ['text', 'image'] }] }) },
      { code: 'subscription_model_unavailable', retryable: false },
      'does not accept audio',
    ],
    [
      'a model missing from the catalog',
      { 'model/list': () => ({ data: [] }) },
      { code: 'subscription_model_unavailable', retryable: false },
      'not available',
    ],
    [
      'an API-key login',
      { 'account/read': () => ({ account: { type: 'apiKey' } }) },
      { code: 'subscription_auth_required', retryable: false },
      'ChatGPT',
    ],
    [
      'a refused thread',
      { 'thread/start': () => new Error('usage limit reached') },
      { code: 'subscription_quota_exhausted', retryable: false },
      'usage limit',
    ],
  ])('fails before the turn on %s', async (_name, overrides, expected, message) => {
    const server = fakeServer({ ...happyReplies(complete(answer([]))), ...overrides });
    const error = await transcribeCodexAudio(artifact, context(), options).catch((e) => e);
    expect(error).toMatchObject(expected);
    expect(error.message).toContain(message);
    expect(server.sent.some((m) => m.method === 'turn/start')).toBe(false);
  });

  it.each([
    ['The audio input is too long.', 'provider_input_too_large', false],
    ['You have hit your usage limit', 'subscription_quota_exhausted', false],
    ['something else', 'subscription_failed', true],
  ])('classifies a failed turn: %s', async (message, code, retryable) => {
    fakeServer(
      happyReplies((_params, server) => {
        server.notify('error', { threadId: 'thread-1', willRetry: true, error: { message: 'x' } });
        server.notify('error', { threadId: 'thread-1', willRetry: false, error: { message } });
        server.notify('turn/completed', { threadId: 'thread-1', turn: { status: 'failed' } });
      }),
    );
    await expect(transcribeCodexAudio(artifact, context(), options)).rejects.toMatchObject({
      code,
      retryable,
    });
  });

  it.each([
    ['usageLimitExceeded', 'subscription_quota_exhausted', false],
    ['unauthorized', 'subscription_auth_required', false],
    ['modelNotFound', 'subscription_model_unavailable', false],
    ['rateLimitExceeded', 'subscription_rate_limited', true],
    ['serverOverloaded', 'subscription_failed', true],
    ['badRequest', 'subscription_failed', false],
    [{ httpConnectionFailed: { httpStatusCode: 429 } }, 'subscription_rate_limited', true],
  ])('retains structured turn errors %j', async (codexErrorInfo, code, retryable) => {
    fakeServer(
      happyReplies((_params, server) => {
        server.notify('error', {
          willRetry: true,
          error: { codexErrorInfo: 'usageLimitExceeded' },
        });
        server.notify('error', { willRetry: false, error: { message: 'generic' } });
        server.notify('turn/completed', {
          turn: { status: 'failed', error: { message: 'PRIVATE', codexErrorInfo } },
        });
      }),
    );
    const error = await transcribeCodexAudio(artifact, context(), options).catch(
      (reason) => reason,
    );
    expect(error).toMatchObject({ code, retryable });
    expect(JSON.stringify(error) + String(error)).not.toContain('PRIVATE');
  });

  it('keeps the terminal quota notification when completion has only a generic message', async () => {
    fakeServer(
      happyReplies((_params, server) => {
        server.notify('error', {
          willRetry: false,
          error: { codexErrorInfo: 'usageLimitExceeded', message: '429' },
        });
        server.notify('turn/completed', {
          turn: { status: 'failed', error: { message: 'request failed' } },
        });
      }),
    );
    await expect(transcribeCodexAudio(artifact, context(), options)).rejects.toMatchObject({
      code: 'subscription_quota_exhausted',
      retryable: false,
    });
  });

  it('fails retryably when the server exits mid-turn', async () => {
    fakeServer(
      happyReplies((_params, server) => {
        server.child.exitCode = 1;
        server.child.emit('exit', 1, null);
      }),
    );
    await expect(transcribeCodexAudio(artifact, context(), options)).rejects.toMatchObject({
      code: 'subscription_unavailable',
      retryable: true,
    });
  });

  it('stops the server when the job is cancelled', async () => {
    const controller = new AbortController();
    fakeServer(happyReplies(() => controller.abort()));
    await expect(
      transcribeCodexAudio(artifact, { ...context(), signal: controller.signal }, options),
    ).rejects.toMatchObject({ code: 'subscription_aborted' });
    expect(process.kill).toHaveBeenCalledWith(-4242, 'SIGTERM');
    expect(mocks.release).toHaveBeenCalled();
  });

  it('rejects a clip Codex would refuse before starting it', async () => {
    await expect(
      transcribeCodexAudio({ ...artifact, durationMs: 16 * 60_000 }, context(), options),
    ).rejects.toMatchObject({ code: 'invalid_media', retryable: false });
    await expect(
      transcribeCodexAudio({ ...artifact, uri: 'relative.mp3' }, context(), options),
    ).rejects.toMatchObject({ code: 'subscription_configuration' });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('skips digitally silent clips without starting Codex', async () => {
    mocks.run.mockResolvedValue({ stdout: 'lavfi.astats.Overall.Peak_level=-inf\n', stderr: '' });
    await expect(transcribeCodexAudio(artifact, context(), options)).resolves.toEqual({
      text: '',
      segments: [],
      timeRanges: [],
      detectedLanguage: null,
    });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});

describe('Codex audio answers', () => {
  it.each([
    ['not JSON', 'subscription_invalid_output', true],
    [JSON.stringify({ heard: true, segments: [] }), 'subscription_invalid_output', true],
    [
      JSON.stringify({ heard: false, language: null, segments: [] }),
      'subscription_model_unavailable',
      false,
    ],
    [answer([{ start: 70, text: 'late' }]), 'subscription_invalid_output', true],
    [answer([{ start: -1, text: 'early' }]), 'subscription_invalid_output', true],
  ])('rejects %s', (text, code, retryable) => {
    expect(() => toChunkOutput(text, 60_000, 'm')).toThrow(
      expect.objectContaining({ code, retryable }),
    );
  });

  it('clamps a slightly late start and drops an unusable language', () => {
    const output = toChunkOutput(answer([{ start: 62, text: 'tail' }], 'Russian'), 60_000, 'm');
    expect(output.segments).toEqual([{ startMs: 60_000, endMs: 60_000, text: 'tail' }]);
    expect(output.detectedLanguage).toBeNull();
    expect(toChunkOutput(answer([], 'pt-BR'), 1000, 'm').detectedLanguage).toBe('pt-BR');
  });
});
