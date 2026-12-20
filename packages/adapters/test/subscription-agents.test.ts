import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentProvider } from '@media-ingest/contracts';
import { MediaError } from '@media-ingest/sdk';
import type { SubscriptionReasoner } from '../src/reasoning/reasoner.js';

const mocks = vi.hoisted(() => ({ process: vi.fn(), release: vi.fn(), lock: vi.fn() }));
vi.mock('../src/subscription-runtime.js', async (original) => ({
  ...(await original<typeof import('../src/subscription-runtime.js')>()),
  acquireCredentialLock: (home: string, signal: AbortSignal) => {
    mocks.lock(home, signal);
    return Promise.resolve(mocks.release);
  },
  subscriptionEnvironment: (provider: string, home: string) => ({ provider, home }),
  runSubscriptionProcess: mocks.process,
}));
import { SubscriptionAgents } from '../src/subscription-agents.js';

const options = { codexHome: '/credentials/codex', claudeHome: '/credentials/claude' };
const signal = new AbortController().signal;
const loggedIn = JSON.stringify({
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
});

function reasoner(provider: AgentProvider, answer: unknown) {
  return {
    provider,
    homeSetting: provider === 'codex' ? 'MEDIA_CODEX_HOME' : 'MEDIA_CLAUDE_HOME',
    credentialHome: (value: typeof options) =>
      provider === 'codex' ? value.codexHome : value.claudeHome,
    run: vi.fn().mockResolvedValue(answer),
  } satisfies SubscriptionReasoner;
}

beforeEach(() => {
  mocks.process.mockReset();
  mocks.release.mockReset();
  mocks.lock.mockReset();
});

describe('SubscriptionAgents.models', () => {
  it('lists the Codex catalog without hidden models, under the credential lock', async () => {
    mocks.process.mockResolvedValue({
      stdout: JSON.stringify({
        models: [
          { slug: 'gpt-a', display_name: 'GPT A', visibility: 'list' },
          { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide' },
          { slug: 'gpt-b', visibility: 'list' },
        ],
      }),
      stderr: '',
      exitCode: 0,
    });
    const models = await new SubscriptionAgents(options).models('codex', signal);
    expect(models).toEqual([
      { id: 'gpt-a', name: 'GPT A' },
      { id: 'gpt-b', name: 'gpt-b' },
    ]);
    const [binary, args, process] = mocks.process.mock.calls[0]!;
    expect(binary).toBe('codex');
    expect(args.slice(0, 2)).toEqual(['debug', 'models']);
    expect(args).toContain('forced_login_method="chatgpt"');
    expect(process.env).toEqual({ provider: 'codex', home: '/credentials/codex' });
    expect(mocks.lock.mock.calls[0]![0]).toBe('/credentials/codex');
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('reads Claude models from the initialize handshake after checking the subscription login', async () => {
    mocks.process
      .mockResolvedValueOnce({ stdout: loggedIn, stderr: '', exitCode: 0 })
      .mockResolvedValueOnce({
        stdout: [
          'not json',
          JSON.stringify({ type: 'system', subtype: 'init' }),
          JSON.stringify({
            type: 'control_response',
            response: {
              subtype: 'success',
              response: {
                models: [
                  {
                    value: 'sonnet',
                    displayName: 'Sonnet 5.5',
                    resolvedModel: 'claude-sonnet-5-5',
                  },
                  { value: 'claude-opus-5' },
                ],
              },
            },
          }),
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      });
    const models = await new SubscriptionAgents(options).models('claude-code', signal);
    expect(models).toEqual([
      { id: 'sonnet', name: 'Sonnet 5.5' },
      { id: 'claude-opus-5', name: 'claude-opus-5' },
    ]);
    const [, args, process] = mocks.process.mock.calls[1]!;
    expect(args).toEqual(
      expect.arrayContaining(['-p', '--safe-mode', '--input-format', 'stream-json']),
    );
    expect(JSON.parse(process.input)).toMatchObject({
      type: 'control_request',
      request: { subtype: 'initialize' },
    });
  });

  it('refuses a Claude login that would bill an API key', async () => {
    mocks.process.mockResolvedValueOnce({
      stdout: JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' }),
      stderr: '',
      exitCode: 0,
    });
    await expect(
      new SubscriptionAgents(options).models('claude-code', signal),
    ).rejects.toMatchObject({
      code: 'subscription_auth_required',
    });
    expect(mocks.process).toHaveBeenCalledOnce();
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('reports an unreadable catalog as retryable invalid output', async () => {
    mocks.process.mockResolvedValue({ stdout: 'oops', stderr: '', exitCode: 0 });
    const error = await new SubscriptionAgents(options).models('codex', signal).catch((e) => e);
    expect(error).toBeInstanceOf(MediaError);
    expect(error).toMatchObject({ code: 'subscription_invalid_output', retryable: true });
  });
});

describe('SubscriptionAgents.complete', () => {
  it('runs the instructions and input as one prompt without frames and returns the text', async () => {
    const codex = reasoner('codex', { text: 'Summary' });
    const agents = new SubscriptionAgents(options, { codex });
    const text = await agents.complete(
      { provider: 'codex', model: 'gpt-a', instructions: '  Summarize.  ', input: 'Post body' },
      signal,
    );
    expect(text).toBe('Summary');
    const [input, , process] = codex.run.mock.calls[0]!;
    expect(input).toMatchObject({ prompt: 'Summarize.\n\nPost body', frames: [], model: 'gpt-a' });
    expect(JSON.parse(input.jsonSchema)).toMatchObject({ required: ['text'] });
    expect(process.env).toEqual({ provider: 'codex', home: '/credentials/codex' });
    // Lock wait and run together stay under the 300 s header timeout of Node's fetch.
    expect(process.timeoutMs).toBe(180_000);
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('rejects an answer without text', async () => {
    const claude = reasoner('claude-code', { summary: 'wrong field' });
    await expect(
      new SubscriptionAgents(options, { 'claude-code': claude }).complete(
        { provider: 'claude-code', model: 'sonnet', instructions: '', input: 'Post' },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'subscription_invalid_output' });
  });

  it('requires the agent credential home', async () => {
    await expect(
      new SubscriptionAgents({ codexHome: '/credentials/codex' }).complete(
        { provider: 'claude-code', model: 'sonnet', instructions: '', input: 'Post' },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'provider_not_configured', retryable: false });
    expect(mocks.lock).not.toHaveBeenCalled();
  });
});

const rpc = vi.hoisted(() => ({ request: vi.fn(), close: vi.fn() }));
vi.mock('../src/codex-app-server.js', () => ({
  CodexAppServer: class {
    request = rpc.request;
    close = rpc.close;
    notify() {}
  },
}));

describe('subscription preflight', () => {
  it.each([true, false, null])(
    'uses only explicit Codex permission (%s)',
    async (ordinaryUsageAllowed) => {
      rpc.request
        .mockReset()
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ account: { type: 'chatgpt' } })
        .mockResolvedValueOnce({ ordinaryUsageAllowed });
      const check = new SubscriptionAgents(options).check('codex', signal);
      if (ordinaryUsageAllowed === false)
        await expect(check).rejects.toMatchObject({
          code: 'subscription_quota_exhausted',
          retryable: false,
          details: { provider: 'codex', preflight: true },
        });
      else await expect(check).resolves.toBeUndefined();
      expect(rpc.request.mock.calls.map(([method]) => method)).toEqual([
        'initialize',
        'account/read',
        'account/rateLimits/read',
      ]);
      expect(rpc.close).toHaveBeenCalled();
      expect(mocks.release).toHaveBeenCalledOnce();
    },
  );

  it('allows work on an unavailable quota read and propagates cancellation', async () => {
    const agents = new SubscriptionAgents(options);
    rpc.request
      .mockReset()
      .mockRejectedValue(new MediaError('subscription_unavailable', 'Unavailable', true));
    await expect(agents.check('codex', signal)).resolves.toBeUndefined();
    await expect(agents.check('codex', AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('blocks Claude only after a confirmed failure, without extending the block from preflight', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const agents = new SubscriptionAgents(options);
      const error = {
        code: 'subscription_quota_exhausted',
        message: 'Exhausted',
        retryable: false,
        details: { provider: 'claude-code' },
      };
      agents.observe(error);
      now.mockReturnValue(300000);
      await expect(agents.check('claude-code', signal)).rejects.toMatchObject({
        code: error.code,
        retryable: false,
      });
      agents.observe({ ...error, details: { ...error.details, preflight: true } });
      expect(mocks.process).not.toHaveBeenCalled();
      now.mockReturnValue(302000);
      mocks.process.mockResolvedValue({ stdout: loggedIn, exitCode: 0 });
      await expect(agents.check('claude-code', signal)).resolves.toBeUndefined();
      expect(mocks.process).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
    }
  });
});
