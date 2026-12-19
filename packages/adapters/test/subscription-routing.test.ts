import { readFile } from 'node:fs/promises';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NodeProviders } from '../src/providers.js';
import { CodexReasoner } from '../src/reasoning/codex.js';
import { ClaudeReasoner } from '../src/reasoning/claude.js';
import { transcribeCodexAudio } from '../src/codex-audio.js';
import {
  understandSubscription,
  translateSubscription,
} from '../src/subscription-understanding.js';
import type { MediaRequest } from '@media-ingest/contracts';

vi.mock('../src/codex-audio.js', () => ({ transcribeCodexAudio: vi.fn() }));
vi.mock('../src/subscription-understanding.js', () => ({
  understandSubscription: vi.fn(),
  translateSubscription: vi.fn(),
}));
const context = {
  ownerId: 'owner',
  jobId: 'job',
  attempt: 1,
  signal: new AbortController().signal,
};
const artifact = { uri: '/tmp/clip', fileName: 'clip.mp4', fingerprint: 'hash' };
const source = { kind: 'upload' as const, uri: 'clip' };
const output = { text: 'spoken words', segments: [], timeRanges: [], detectedLanguage: null };
const prepared = { transcript: output, durationMs: 1000, frames: [] };
const transcriber = { configured: true, transcribe: vi.fn() };
const subscription = { codexHome: '/auth/codex', claudeHome: '/auth/claude', transcriber };
beforeEach(() => vi.resetAllMocks());

describe('subscription provider dispatch', () => {
  it('routes automatic fallback only to the pinned local transcriber', async () => {
    const provider = new NodeProviders({ subscription });
    const request: MediaRequest = { kind: 'transcription', provider: 'auto', source };
    expect(provider.resolveModel(request)).toEqual(
      provider.resolveModel({ ...request, provider: 'local' }),
    );
    expect(
      await readFile(new URL('../../../scripts/fetch-asr-model.sh', import.meta.url), 'utf8'),
    ).toContain(provider.localChecksum);
    expect(provider.sourceMedia(request)).toBe('audio');
    expect(provider.alternatives(request)).toEqual([]);
    transcriber.transcribe.mockResolvedValue(output);
    await expect(provider.process(artifact, request, context)).resolves.toEqual(output);
    expect(transcriber.transcribe).toHaveBeenCalledOnce();
    expect(transcribeCodexAudio).not.toHaveBeenCalled();
    expect(() => new NodeProviders().assertConfigured(request)).toThrow('MEDIA_ASR_MODEL_DIR');
    expect(() => provider.assertConfigured({ ...request, targetLanguage: 'fr' })).toThrow(
      'does not translate',
    );
  });
  it('listens with the audio model and preserves explicit understanding models', () => {
    const provider = new NodeProviders({
      models: { codexUnderstanding: 'chosen-codex', claudeUnderstanding: 'chosen-claude' },
    });
    const request: MediaRequest = { kind: 'transcription', provider: 'codex', source };
    expect(provider.resolveModel(request)).toBe('gpt-6.3-astra');
    expect(provider.resolveModel({ ...request, model: 'gpt-anything' })).toBe('gpt-anything');
    expect(
      new NodeProviders({ models: { codexAudio: 'chosen-audio' } }).resolveModel(request),
    ).toBe('chosen-audio');
    expect(
      provider.resolveModel({
        kind: 'understanding',
        provider: 'codex',
        prompt: 'Describe',
        source,
      }),
    ).toBe('chosen-codex');
    expect(
      provider.resolveModel({
        kind: 'understanding',
        provider: 'claude-code',
        prompt: 'Describe',
        source,
      }),
    ).toBe('chosen-claude');
    expect(
      provider.resolveModel({
        kind: 'understanding',
        provider: 'codex',
        prompt: 'Describe',
        source,
        model: 'explicit',
      }),
    ).toBe('explicit');
    expect(provider.chunkDurationMs(request)).toBe(600000);
    expect(
      provider.chunkDurationMs({ kind: 'understanding', provider: 'codex', prompt: 'x', source }),
    ).toBe(60000);
    const audio = { durationMs: 1000, hasAudio: true, hasVideo: true };
    expect(provider.inputFormat(request, audio)).toBe('audio');
  });
  it('lets Codex listen for subscription jobs without the local model', () => {
    const provider = new NodeProviders({ subscription: { codexHome: '/auth/codex' } });
    for (const kind of ['understanding', 'article'] as const)
      expect(() =>
        provider.assertConfigured({ kind, provider: 'codex', speech: 'codex' }),
      ).not.toThrow();
    expect(() => provider.assertConfigured({ kind: 'article', provider: 'codex' })).toThrow(
      'MEDIA_ASR_MODEL_DIR',
    );
  });
  it('transcribes with the Codex audio model and records it', async () => {
    const provenance = {
      transcription: { provider: 'codex' as const, protocol: 'audio-input' as const, model: 'm' },
    };
    vi.mocked(transcribeCodexAudio).mockResolvedValue({ ...output, provenance });
    const provider = new NodeProviders({
      subscription,
      openaiApiKey: 'unused',
      geminiApiKey: 'unused',
    });
    const request: MediaRequest = { kind: 'transcription', provider: 'codex', source };
    expect(await provider.process(artifact, { ...request, inputLanguage: 'ru' }, context)).toEqual({
      ...output,
      provenance,
    });
    // One deadline covers the whole ASR operation; its signal also carries the job's.
    expect(transcribeCodexAudio).toHaveBeenCalledWith(
      artifact,
      { ...context, signal: expect.any(AbortSignal) },
      expect.objectContaining({
        codexHome: '/auth/codex',
        model: 'gpt-6.3-astra',
        inputLanguage: 'ru',
      }),
    );
    // The explicit Codex route never touches the local engine.
    expect(transcriber.transcribe).not.toHaveBeenCalled();
    vi.mocked(transcribeCodexAudio).mockResolvedValue({ ...output, text: '' });
    expect((await provider.process(artifact, request, context)).provenance).toBeUndefined();
    vi.mocked(transcribeCodexAudio).mockRejectedValue(new Error('Native auth required'));
    await expect(provider.process(artifact, request, context)).rejects.toThrow(
      'Native auth required',
    );
    expect(understandSubscription).not.toHaveBeenCalled();
    await expect(new NodeProviders().process(artifact, request, context)).rejects.toThrow(
      'MEDIA_CODEX_HOME',
    );
  });
  it('turns a Codex ASR deadline into subscription_timeout', async () => {
    vi.mocked(transcribeCodexAudio).mockImplementation(
      (_artifact, { signal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    );
    const provider = new NodeProviders({ subscription: { ...subscription, timeoutMs: 20 } });
    await expect(
      provider.process(artifact, { kind: 'transcription', provider: 'codex', source }, context),
    ).rejects.toMatchObject({ code: 'subscription_timeout', retryable: true });
  });
  it.each([
    ['codex', { transcriber }, 'codex', 'MEDIA_CODEX_HOME'],
    ['claude-code', { codexHome: '/auth/codex', transcriber }, 'claude-code', 'MEDIA_CLAUDE_HOME'],
    ['codex', { codexHome: '/auth/codex' }, 'local', 'MEDIA_ASR_MODEL_DIR'],
    [
      'claude-code',
      { claudeHome: '/auth/claude', transcriber: { ...transcriber, configured: false } },
      'local',
      'MEDIA_ASR_MODEL_DIR',
    ],
  ] as const)(
    'reports the setting %s understanding lacks before any work',
    (providerId, settings, provider, setting) => {
      const request: MediaRequest = {
        kind: 'understanding',
        provider: providerId,
        prompt: 'Describe',
        source,
      };
      expect(() => new NodeProviders({ subscription: settings }).assertConfigured(request)).toThrow(
        expect.objectContaining({
          code: 'provider_not_configured',
          details: { provider, setting },
        }),
      );
      expect(() =>
        new NodeProviders({ subscription }).assertConfigured({ ...request, targetLanguage: 'fr' }),
      ).not.toThrow();
    },
  );
  it('needs no Codex login for Claude understanding and no local model for Codex transcription', () => {
    const claudeOnly = new NodeProviders({
      subscription: { claudeHome: '/auth/claude', transcriber },
    });
    expect(() =>
      claudeOnly.assertConfigured({
        kind: 'understanding',
        provider: 'claude-code',
        prompt: 'Describe',
        source,
      }),
    ).not.toThrow();
    expect(() =>
      claudeOnly.assertConfigured({
        kind: 'article',
        provider: 'claude-code',
        source: { kind: 'youtube', uri: 'https://youtu.be/abc' },
      }),
    ).not.toThrow();
    expect(claudeOnly.alternatives({ kind: 'article', provider: 'claude-code', source })).toEqual(
      [],
    );
    expect(() =>
      new NodeProviders({ subscription: { codexHome: '/auth/codex' } }).assertConfigured({
        kind: 'transcription',
        provider: 'codex',
        source,
      }),
    ).not.toThrow();
  });
  it('never routes subscription understanding to Codex transcription', async () => {
    vi.mocked(understandSubscription).mockResolvedValue(output);
    const provider = new NodeProviders({ subscription });
    await expect(
      provider.process(
        artifact,
        { kind: 'understanding', provider: 'codex', prompt: 'Describe', source },
        context,
      ),
    ).rejects.toThrow('prepared evidence');
    for (const id of ['codex', 'claude-code'] as const)
      await provider.reason(
        prepared,
        { kind: 'understanding', provider: id, prompt: 'Describe', source },
        context,
      );
    expect(transcribeCodexAudio).not.toHaveBeenCalled();
  });
  it.each(['codex', 'claude-code'] as const)(
    'passes %s clips and translations to its native adapter',
    async (providerId) => {
      const request: MediaRequest = {
        kind: 'understanding',
        provider: providerId,
        prompt: 'Describe',
        source,
        targetLanguage: 'fr',
      };
      const provider = new NodeProviders({ subscription });
      const video = { durationMs: 1000, hasAudio: true, hasVideo: true };
      expect(provider.inputFormat(request, video)).toBe('video');
      expect(provider.inputFormat(request, { ...video, hasVideo: false })).toBe('audio_pcm');
      vi.mocked(understandSubscription).mockResolvedValue(output);
      expect(await provider.reason(prepared, request, context)).toEqual(output);
      expect(understandSubscription).toHaveBeenCalledWith(
        prepared,
        request,
        context,
        subscription,
        expect.any(providerId === 'codex' ? CodexReasoner : ClaudeReasoner),
      );
      vi.mocked(translateSubscription).mockResolvedValue('bonjour');
      expect(await provider.translate('hello', request, context)).toBe('bonjour');
    },
  );
  it('uses the configured reasoning model for Codex ASR translation', async () => {
    vi.mocked(translateSubscription).mockResolvedValue('bonjour');
    const request: MediaRequest = {
      kind: 'transcription',
      provider: 'codex',
      source,
      model: 'gpt-6.3-astra',
      targetLanguage: 'fr',
    };
    await new NodeProviders({
      subscription,
      models: { codexUnderstanding: 'chosen-model' },
    }).translate('hello', request, context);
    expect(translateSubscription).toHaveBeenCalledWith(
      'hello',
      { ...request, model: 'chosen-model' },
      context,
      subscription,
      expect.any(CodexReasoner),
    );
  });
});
