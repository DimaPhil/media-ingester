import { writeFile } from 'node:fs/promises';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { MediaRequest } from '@media-ingest/contracts';
import { MediaError } from '@media-ingest/sdk';
import { ClaudeReasoner } from '../src/reasoning/claude.js';
import { CodexReasoner } from '../src/reasoning/codex.js';
const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  transcribe: vi.fn(),
  process: vi.fn(),
  auth: vi.fn(),
}));
vi.mock('../src/run-command.js', () => ({ runCommand: mocks.command }));
vi.mock('../src/subscription-runtime.js', async (original) => ({
  ...(await original<typeof import('../src/subscription-runtime.js')>()),
  withCredentialLock: (_home: string, _signal: AbortSignal, fn: () => Promise<unknown>) => fn(),
  subscriptionEnvironment: () => ({}),
  runSubscriptionProcess: (binary: string, args: string[], options: unknown) =>
    args[0] === 'auth' ? mocks.auth(binary, args, options) : mocks.process(binary, args, options),
}));
import {
  synthesizeSubscription,
  understandSubscription,
  translateSubscription,
} from '../src/subscription-understanding.js';
const context = {
  ownerId: 'owner',
  jobId: 'job',
  attempt: 1,
  signal: new AbortController().signal,
};
const artifact = { uri: '/clip.mp4', fileName: 'clip.mp4', fingerprint: 'hash' };
const request: MediaRequest = {
  kind: 'understanding',
  provider: 'codex',
  model: 'chosen-model',
  prompt: 'Describe evidence',
  source: { kind: 'local_file', uri: '/clip.mp4' },
};
const options = {
  codexHome: '/credentials/codex',
  claudeHome: '/credentials/claude',
  transcriber: { configured: true, transcribe: mocks.transcribe },
};
const localAsr = { provider: 'local', engine: 'sherpa-onnx', model: 'parakeet-tdt-0.6b-v3' };
const claude = new ClaudeReasoner();
const codex = new CodexReasoner();
const output = { text: 'Evidence summary', segments: [], timeRanges: [], detectedLanguage: null };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({
    stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }),
    stderr: '',
  });
  mocks.command.mockImplementation(async (_binary, args) => {
    if (args.includes('-show_streams'))
      return JSON.stringify({
        format: { duration: '11' },
        streams: [{ codec_type: 'audio' }, { codec_type: 'video' }],
      });
    await writeFile(args.at(-1), Buffer.from('jpeg'));
    return '';
  });
  mocks.transcribe.mockResolvedValue({
    text: 'Full spoken words',
    segments: [{ startMs: 0, endMs: 1000, text: 'Full spoken words' }],
    timeRanges: [],
    detectedLanguage: 'en',
    provenance: { transcription: localAsr },
  });
  mocks.process.mockImplementation(async (_binary, args) => {
    if (args.includes('-o')) await writeFile(args[args.indexOf('-o') + 1], JSON.stringify(output));
    return { stdout: JSON.stringify({ type: 'result', structured_output: output }), stderr: '' };
  });
});
describe('subscription understanding', () => {
  it('rejects a mismatched native reasoner before invoking its CLI', async () => {
    await expect(
      translateSubscription('Text', { ...request, targetLanguage: 'fr' }, context, options, claude),
    ).rejects.toMatchObject({ code: 'subscription_configuration' });
    await expect(
      translateSubscription(
        'Text',
        { ...request, provider: 'claude-code', targetLanguage: 'fr' },
        context,
        { codexHome: '/credentials/codex' },
        claude,
      ),
    ).rejects.toMatchObject({
      code: 'provider_not_configured',
      details: { setting: 'MEDIA_CLAUDE_HOME' },
    });
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.process).not.toHaveBeenCalled();
  });
  it.each([
    { loggedIn: true, authMethod: 'console', apiProvider: 'firstParty' },
    { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' },
    { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'bedrock' },
    { loggedIn: false, authMethod: 'claude.ai', apiProvider: 'firstParty' },
  ])('rejects non-subscription Claude auth before reasoning: %j', async (auth) => {
    mocks.auth.mockResolvedValue({ stdout: JSON.stringify(auth), stderr: '' });
    await expect(
      translateSubscription(
        'Text',
        { ...request, provider: 'claude-code', targetLanguage: 'fr' },
        context,
        options,
        claude,
      ),
    ).rejects.toMatchObject({ code: 'subscription_auth_required' });
    expect(mocks.process).not.toHaveBeenCalled();
  });
  it('reads the logged-out report of a failing auth status and classifies a crashed one', async () => {
    const translate = () =>
      translateSubscription(
        'Text',
        { ...request, provider: 'claude-code', targetLanguage: 'fr' },
        context,
        options,
        claude,
      );
    mocks.auth.mockResolvedValueOnce({
      stdout: JSON.stringify({ loggedIn: false, authMethod: 'none' }),
      stderr: '',
      exitCode: 1,
    });
    await expect(translate()).rejects.toMatchObject({
      code: 'subscription_auth_required',
      retryable: false,
    });
    expect(mocks.auth.mock.calls[0]![2]).toMatchObject({ returnFailure: true });
    mocks.auth.mockResolvedValueOnce({ stdout: 'panic', stderr: 'crashed', exitCode: 2 });
    await expect(translate()).rejects.toMatchObject({
      code: 'subscription_failed',
      details: { exitCode: 2 },
    });
    expect(mocks.process).not.toHaveBeenCalled();
  });
  it('attaches the finished transcript and all images in the first Claude message', async () => {
    await understandSubscription(
      artifact,
      { ...request, provider: 'claude-code' },
      context,
      options,
      claude,
    );
    expect(mocks.transcribe.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.process.mock.invocationCallOrder[0]!,
    );
    const message = JSON.parse(mocks.process.mock.calls[0]![2].input);
    expect(message.message.content[0].text).toContain('Full spoken words');
    expect(message.message.content[0].text).toContain('"startMs":0,"endMs":1000');
    expect(
      message.message.content.filter((block: { type: string }) => block.type === 'image'),
    ).toHaveLength(3);
    expect(mocks.process).toHaveBeenCalledTimes(1);
  });
  it('bounds padded video audio to the canonical sixty-second clip', async () => {
    mocks.command.mockImplementation(async (_binary, args) => {
      if (args.includes('-show_streams'))
        return JSON.stringify({
          format: { duration: '60.2' },
          streams: [{ codec_type: 'audio' }, { codec_type: 'video' }],
        });
      await writeFile(args.at(-1), 'media');
      return '';
    });
    await understandSubscription(
      { ...artifact, durationMs: 60_000 },
      request,
      context,
      options,
      codex,
    );
    // The local engine reads the clip itself, limited to the planned span.
    expect(mocks.transcribe).toHaveBeenCalledWith('/clip.mp4', expect.any(AbortSignal), {
      durationMs: 60_000,
    });
    expect(mocks.process.mock.calls[0]![1].filter((arg: string) => arg === '--image')).toHaveLength(
      12,
    );
  });
  it('clamps timestamps within a second of the clip end and rejects others retryably', async () => {
    const answer = (timeRanges: unknown[], segments: unknown[] = []) =>
      mocks.process.mockResolvedValue({
        stdout: JSON.stringify({
          type: 'result',
          structured_output: { ...output, segments, timeRanges },
        }),
        stderr: '',
      });
    const run = () =>
      understandSubscription(
        artifact,
        { ...request, provider: 'claude-code' },
        context,
        options,
        claude,
      );
    answer(
      [{ startMs: 10_500, endMs: 11_300, label: null }],
      [{ startMs: 11_200, endMs: 11_900, text: 'end', speaker: null }],
    );
    expect(await run()).toMatchObject({
      timeRanges: [{ startMs: 10_500, endMs: 11_000 }],
      segments: [{ startMs: 11_000, endMs: 11_000, text: 'end' }],
    });
    answer([{ startMs: 0, endMs: 12_001, label: null }]);
    await expect(run()).rejects.toMatchObject({
      code: 'subscription_invalid_output',
      retryable: true,
      details: { durationMs: 11_000, endMs: 12_001 },
    });
    answer([{ startMs: 500, endMs: 100, label: null }]);
    await expect(run()).rejects.toThrow('outside the clip');
  });
  it('reports output that misses the schema as retryable invalid output with its path', async () => {
    mocks.process.mockResolvedValue({
      stdout: JSON.stringify({ type: 'result', structured_output: { ...output, text: 7 } }),
      stderr: '',
    });
    await expect(
      understandSubscription(
        artifact,
        { ...request, provider: 'claude-code' },
        context,
        options,
        claude,
      ),
    ).rejects.toMatchObject({
      code: 'subscription_invalid_output',
      retryable: true,
      details: { provider: 'claude-code', schemaPath: 'text' },
    });
  });
  it('guards Codex structured responses that are missing or not JSON', async () => {
    mocks.process.mockResolvedValueOnce({ stdout: '', stderr: '' });
    await expect(
      understandSubscription(artifact, request, context, options, codex),
    ).rejects.toMatchObject({
      code: 'subscription_invalid_output',
      retryable: true,
      message: 'Codex wrote no structured response',
    });
    mocks.process.mockImplementationOnce(async (_binary, args) => {
      await writeFile(args[args.indexOf('-o') + 1], '{"text": "cut');
      return { stdout: '', stderr: '' };
    });
    await expect(
      understandSubscription(artifact, request, context, options, codex),
    ).rejects.toMatchObject({
      code: 'subscription_invalid_output',
      retryable: true,
      details: { provider: 'codex', outputChars: 13 },
    });
  });
  it('turns a missed deadline into subscription_timeout wherever the work waits', async () => {
    mocks.process.mockImplementation(
      (_binary, _args, invocation: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          invocation.signal.addEventListener('abort', () =>
            reject(
              new MediaError('subscription_aborted', 'Subscription operation was cancelled', true),
            ),
          ),
        ),
    );
    await expect(
      understandSubscription(artifact, request, context, { ...options, timeoutMs: 30 }, codex),
    ).rejects.toMatchObject({
      code: 'subscription_timeout',
      retryable: true,
      details: { timeoutMs: 30 },
    });
    // Worker cancellation stays a cancellation.
    const controller = new AbortController();
    const pending = understandSubscription(
      artifact,
      request,
      { ...context, signal: controller.signal },
      options,
      codex,
    );
    await vi.waitFor(() => expect(mocks.process).toHaveBeenCalledTimes(2));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'subscription_aborted' });
  });
  it('finishes ASR before starting reasoning, with all transcript and timestamped frames initially attached', async () => {
    const result = await understandSubscription(artifact, request, context, options, codex);
    expect(mocks.transcribe.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.process.mock.invocationCallOrder[0]!,
    );
    const [, args, invocation] = mocks.process.mock.calls[0]!;
    expect(args.filter((arg: string) => arg === '--image')).toHaveLength(3);
    expect(invocation.input).toContain('Full spoken words');
    expect(invocation.input).toContain('[0,5000,10000]');
    expect(args).toContain('features.shell_tool=false');
    expect(args).toContain('chosen-model');
    expect(result.provenance).toEqual({ transcription: localAsr, frameIntervalMs: 5000 });
  });
  it('passes an empty transcript through when the audio track holds no speech', async () => {
    mocks.transcribe.mockResolvedValue({
      text: '',
      segments: [],
      timeRanges: [],
      detectedLanguage: null,
    });
    const result = await understandSubscription(artifact, request, context, options, codex);
    expect(result.provenance).toEqual({ frameIntervalMs: 5000 });
    expect(mocks.process.mock.calls[0]![2].input).toContain(
      'Complete audio transcript: {"text":"","segments":[]}',
    );
  });
  it('skips ASR for silent video and uses native Claude initial image blocks', async () => {
    mocks.command.mockImplementation(async (_binary, args) => {
      if (args.includes('-show_streams'))
        return JSON.stringify({ format: { duration: '1' }, streams: [{ codec_type: 'video' }] });
      await writeFile(args.at(-1), 'jpeg');
      return '';
    });
    const result = await understandSubscription(
      artifact,
      { ...request, provider: 'claude-code' },
      context,
      options,
      claude,
    );
    expect(mocks.transcribe).not.toHaveBeenCalled();
    const [, args, invocation] = mocks.process.mock.calls[0]!;
    expect(args).toContain('--safe-mode');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(JSON.parse(invocation.input).message.content[2].type).toBe('image');
    expect(result.provenance?.transcription).toBeUndefined();
  });
  it('fails before reasoning when audio needs the local model and none is configured', async () => {
    await expect(
      understandSubscription(
        artifact,
        request,
        context,
        { codexHome: '/credentials/codex' },
        codex,
      ),
    ).rejects.toMatchObject({
      code: 'provider_not_configured',
      retryable: false,
      details: { provider: 'local', setting: 'MEDIA_ASR_MODEL_DIR' },
    });
    expect(mocks.process).not.toHaveBeenCalled();
  });
  it('supports audio-only clips with no frame extraction', async () => {
    mocks.command.mockResolvedValue(
      JSON.stringify({ format: { duration: '10' }, streams: [{ codec_type: 'audio' }] }),
    );
    await understandSubscription(artifact, request, context, options, codex);
    expect(mocks.command).toHaveBeenCalledTimes(1);
    expect(mocks.process.mock.calls[0]![1]).not.toContain('--image');
  });
  it.each([
    [{ subtype: 'success' }, 0, 'subscription_failed', true],
    [{ subtype: 'error_max_structured_output_retries' }, 1, 'subscription_invalid_output', true],
    [{ subtype: 'success', api_error_status: 429 }, 1, 'subscription_rate_limited', true],
    [{ subtype: 'success', api_error_status: 401 }, 1, 'subscription_auth_required', false],
    [{ subtype: 'success', api_error_status: 400 }, 1, 'subscription_failed', false],
    [
      { subtype: 'success', result: 'PRIVATE_FIXTURE usage limit reached' },
      1,
      'subscription_rate_limited',
      true,
    ],
  ])('classifies a failed Claude result %j', async (result, exitCode, code, retryable) => {
    mocks.process.mockResolvedValue({
      stdout: `not json\n${JSON.stringify({ type: 'result', is_error: true, ...result })}\n`,
      stderr: '',
      exitCode,
    });
    const error = await understandSubscription(
      artifact,
      { ...request, provider: 'claude-code' },
      context,
      options,
      claude,
    ).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      code,
      retryable,
      details: { provider: 'claude-code', subtype: result.subtype, exitCode },
    });
    expect(
      JSON.stringify({ ...(error as MediaError), message: (error as Error).message }),
    ).not.toContain('PRIVATE');
  });
  it('reports Claude runs without a usable result', async () => {
    const run = () =>
      understandSubscription(
        artifact,
        { ...request, provider: 'claude-code' },
        context,
        options,
        claude,
      );
    mocks.process.mockResolvedValue({ stdout: '{"type":"result"}', stderr: '', exitCode: 0 });
    await expect(run()).rejects.toMatchObject({
      code: 'subscription_invalid_output',
      retryable: true,
    });
    mocks.process.mockResolvedValue({ stdout: '{"type":"system"}', stderr: '', exitCode: 0 });
    await expect(run()).rejects.toThrow('no result event');
    mocks.process.mockResolvedValue({ stdout: 'crash', stderr: 'unauthorized', exitCode: 1 });
    await expect(run()).rejects.toMatchObject({
      code: 'subscription_auth_required',
      details: { exitCode: 1 },
    });
  });
  it('synthesizes span analyses with the selected agent and no media or ASR', async () => {
    mocks.process.mockResolvedValue({
      stdout: JSON.stringify({
        type: 'result',
        structured_output: {
          text: 'Span answer',
          timeRanges: [{ startMs: 70_000, endMs: 71_000, label: null }],
        },
      }),
      stderr: '',
    });
    const input = {
      durationMs: 300_000,
      startMs: 60_000,
      endMs: 180_000,
      final: false,
      parts: [{ startMs: 60_000, endMs: 120_000, text: 'First', timeRanges: [] }],
    };
    expect(
      await synthesizeSubscription(
        input,
        { ...request, provider: 'claude-code' },
        context,
        options,
        claude,
      ),
    ).toEqual({ text: 'Span answer', timeRanges: [{ startMs: 70_000, endMs: 71_000 }] });
    const args = mocks.process.mock.calls[0]![1] as string[];
    expect(args).toContain('chosen-model');
    const stdin = (mocks.process.mock.calls[0]![2] as { input: string }).input;
    expect(stdin).toContain('A later step combines spans');
    expect(stdin).toContain('within 60000 to 180000');
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(mocks.command).not.toHaveBeenCalled();
    await expect(
      synthesizeSubscription(
        input,
        { ...request, provider: 'claude-code' },
        context,
        options,
        codex,
      ),
    ).rejects.toThrow('Mismatched');
  });

  it('translates with the same selected subscription model', async () => {
    mocks.process.mockResolvedValue({
      stdout: '{"type":"result","structured_output":{"text":"Translated"}}',
      stderr: '',
    });
    expect(
      await translateSubscription(
        'Source',
        { ...request, provider: 'claude-code', targetLanguage: 'fr' },
        context,
        options,
        claude,
      ),
    ).toBe('Translated');
    expect(mocks.process.mock.calls[0]![1]).toContain('chosen-model');
    expect(mocks.transcribe).not.toHaveBeenCalled();
  });
});
