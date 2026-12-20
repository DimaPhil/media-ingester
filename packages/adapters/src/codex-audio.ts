import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { z } from 'zod';
import {
  MediaError,
  type AdapterContext,
  type Artifact,
  type ChunkOutput,
} from '@media-ingest/sdk';
import { CodexAppServer, requestError, type AppServerMessage } from './codex-app-server.js';
import { mediaInputPolicy } from './media-input.js';
import { probeMedia } from './probe.js';
import {
  acquireCredentialLock,
  subscriptionEnvironment,
  runSubscriptionProcess,
} from './subscription-runtime.js';

/**
 * Longest clip sent in one turn. Codex accepted 15 minutes and refused 20 ("audio input is too
 * long") on 2026-12-18; the provider plans 10-minute chunks (ADR 0025).
 */
const codexAudioMaxMs = 15 * 60_000;

/** Speech placed this far past the end of the clip means the model invented its timeline. */
const lateStartMs = 5000;

export interface CodexAudioOptions {
  codexHome: string;
  codexPath?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  /** Codex model that listens to the audio; it must list `audio` among its input modalities. */
  model: string;
  /** Expected language, as the request gave it; a hint, not a constraint. */
  inputLanguage?: string;
}

const answerSchema = z.object({
  heard: z.boolean(),
  language: z.string().nullable(),
  segments: z.array(z.object({ start: z.number(), text: z.string() })),
});

/** What the transcription reads from app-server replies and notifications; the rest is ignored. */
const accountReply = z.object({ account: z.object({ type: z.string() }).nullish() });
const modelListReply = z.object({
  data: z.array(
    z.object({
      id: z.string().optional(),
      model: z.string().optional(),
      inputModalities: z.array(z.string()).nullish(),
    }),
  ),
});
const threadReply = z.object({ thread: z.object({ id: z.string() }) });
const turnFailure = z
  .object({ message: z.unknown(), codexErrorInfo: z.unknown() })
  .partial()
  .nullish();
const notificationParams = z.object({
  threadId: z.string().optional(),
  item: z.object({ type: z.string().optional(), text: z.unknown() }).optional(),
  willRetry: z.boolean().optional(),
  error: turnFailure,
  turn: z
    .object({
      status: z.string().optional(),
      error: turnFailure,
    })
    .optional(),
});

/** Parses a reply, failing the chunk retryably when the app-server protocol changed shape. */
function reply<T>(schema: z.ZodType<T>, value: unknown, method: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new MediaError(
    'subscription_invalid_output',
    `Codex app-server sent an unexpected ${method} reply`,
    true,
    { provider: 'codex', method },
  );
}

const outputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['heard', 'language', 'segments'],
  properties: {
    heard: { type: 'boolean' },
    language: { type: ['string', 'null'] },
    segments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['start', 'text'],
        properties: { start: { type: 'number' }, text: { type: 'string' } },
      },
    },
  },
};

function instructions(durationMs: number, inputLanguage: string | undefined) {
  return [
    `Transcribe the attached audio clip (${Math.round(durationMs / 1000)} seconds) verbatim, in the language actually spoken.`,
    'Write words from another language in that language, as pronounced. Do not summarize, skip, translate or correct the speaker.',
    'Return one segment per sentence or short phrase, in order. `start` is the second, from the beginning of this clip, at which the segment begins.',
    'Leave out music, silence and other sounds that are not speech; return no segments if nobody speaks.',
    '`language` is the BCP-47 code of the main spoken language, or null without speech. Set `heard` to false only if you cannot access the audio.',
    ...(inputLanguage ? [`The speakers are expected to use ${inputLanguage}.`] : []),
    'Do not use tools.',
  ].join('\n');
}

/**
 * Transcribes one clip by letting a Codex model listen to it: an ephemeral app-server thread, one
 * turn with the clip as `localAudio` and a structured answer. The caller owns the deadline and
 * passes it in `context.signal`; a timeout reason becomes subscription_timeout.
 */
export async function transcribeCodexAudio(
  artifact: Artifact,
  context: AdapterContext,
  options: CodexAudioOptions,
): Promise<ChunkOutput> {
  if (!options.codexHome || !isAbsolute(artifact.uri) || !isAbsolute(options.codexHome))
    throw new MediaError(
      'subscription_configuration',
      'Codex audio requires absolute local media and dedicated credential home paths',
    );
  const workspace = await mkdtemp(join(tmpdir(), 'media-codex-audio-'));
  try {
    const env = subscriptionEnvironment('codex', options.codexHome, workspace);
    const run = (binary: string, args: string[]) =>
      runSubscriptionProcess(binary, args, {
        cwd: workspace,
        env,
        signal: context.signal,
        timeoutMs: 60_000,
      });
    const durationMs =
      artifact.durationMs ??
      (
        await probeMedia(artifact.uri, {
          signal: context.signal,
          ffprobePath: options.ffprobePath,
          ffmpegPath: options.ffmpegPath,
          run: async (binary, args) => (await run(binary, args)).stdout,
        })
      ).durationMs;
    if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > codexAudioMaxMs)
      throw new MediaError(
        'invalid_media',
        `Codex audio requires a clip between 1 and ${codexAudioMaxMs} milliseconds; this one is ${durationMs} ms`,
        false,
        { durationMs },
      );
    // A cumulative digital peak of negative infinity means every decoded sample is exactly zero.
    // Quiet speech, including a single nonzero PCM sample, must still be heard.
    const stats = await run(options.ffmpegPath ?? 'ffmpeg', [
      '-nostdin',
      '-v',
      'error',
      ...mediaInputPolicy,
      '-i',
      artifact.uri,
      '-map',
      '0:a:0',
      '-af',
      'astats=metadata=1:reset=0:measure_perchannel=none:measure_overall=Peak_level,ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file=-',
      '-f',
      'null',
      '-',
    ]);
    const peaks = [...stats.stdout.matchAll(/^lavfi\.astats\.Overall\.Peak_level=(.+)$/gm)];
    if (peaks.length && peaks.every((match) => match[1]?.trim() === '-inf'))
      return { text: '', segments: [], timeRanges: [], detectedLanguage: null };
    const answer = await listen(artifact.uri, durationMs, context.signal, options, workspace, env);
    return toChunkOutput(answer, durationMs, options.model);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function listen(
  audioPath: string,
  durationMs: number,
  signal: AbortSignal,
  options: CodexAudioOptions,
  workspace: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const { model } = options;
  // Native login refresh happens while a client starts, so the lock covers startup only and
  // concurrent chunks listen in parallel (ADR 0012).
  const release = await acquireCredentialLock(options.codexHome, signal);
  let server: CodexAppServer | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      let threadId: string | undefined;
      let answer = '';
      let turnError: MediaError | undefined;
      const notification = (message: AppServerMessage) => {
        const parsed = notificationParams.safeParse(message.params ?? {});
        if (!parsed.success) return;
        const params = parsed.data;
        if (threadId && params.threadId && params.threadId !== threadId) return;
        if (message.method === 'item/completed' && params.item?.type === 'agentMessage')
          answer = typeof params.item.text === 'string' ? params.item.text : answer;
        else if (message.method === 'error' && !params.willRetry)
          turnError = requestError(params.error);
        else if (message.method === 'turn/completed') {
          if (params.turn?.status === 'completed') resolve(answer);
          else {
            const final = requestError(params.turn?.error);
            reject(
              !turnError ||
                !final.retryable ||
                (turnError.code === 'subscription_failed' && turnError.retryable)
                ? final
                : turnError,
            );
          }
        }
      };
      onAbort = () =>
        reject(new MediaError('subscription_aborted', 'Codex audio aborted', true, { model }));
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      server = new CodexAppServer(
        options.codexPath ?? 'codex',
        workspace,
        env,
        notification,
        reject,
      );
      const session = server;
      void (async () => {
        await session.request('initialize', {
          clientInfo: { name: 'media_ingest_audio', version: '2.0.0' },
          capabilities: { experimentalApi: true },
        });
        session.notify('initialized', {});
        const account = reply(
          accountReply,
          await session.request('account/read', { refreshToken: false }),
          'account/read',
        );
        if (account.account?.type !== 'chatgpt')
          throw new MediaError(
            'subscription_auth_required',
            'Codex audio requires native ChatGPT subscription login',
            false,
          );
        const catalog = reply(
          modelListReply,
          await session.request('model/list', { includeHidden: true, limit: 200 }),
          'model/list',
        ).data;
        const entry =
          catalog.find((candidate) => candidate.id === model) ??
          catalog.find((candidate) => candidate.model === model);
        if (!entry?.inputModalities?.includes('audio'))
          throw new MediaError(
            'subscription_model_unavailable',
            entry
              ? 'The selected Codex model does not accept audio with this Codex version'
              : 'The selected model is not available to this subscription account',
            false,
            { provider: 'codex', model },
          );
        threadId = reply(
          threadReply,
          await session.request('thread/start', {
            ephemeral: true,
            cwd: workspace,
            sandbox: 'read-only',
            approvalPolicy: 'never',
            model,
            config: { mcp_servers: {}, project_doc_max_bytes: 0 },
          }),
          'thread/start',
        ).thread.id;
        void release().catch(() => undefined);
        await session.request('turn/start', {
          threadId,
          model,
          outputSchema,
          input: [
            { type: 'text', text: instructions(durationMs, options.inputLanguage) },
            { type: 'localAudio', path: audioPath },
          ],
        });
      })().catch(reject);
    });
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    await server?.close();
    await release();
  }
}

/** Turns the model's answer into chunk-relative timed segments, or rejects it as unusable. */
export function toChunkOutput(answer: string, durationMs: number, model: string): ChunkOutput {
  let parsed: z.infer<typeof answerSchema>;
  try {
    parsed = answerSchema.parse(JSON.parse(answer));
  } catch {
    throw new MediaError(
      'subscription_invalid_output',
      'Codex returned an unreadable transcript',
      true,
      { model },
    );
  }
  if (!parsed.heard)
    throw new MediaError(
      'subscription_model_unavailable',
      'The Codex model reported that it could not hear the audio',
      false,
      { provider: 'codex', model },
    );
  const items: { startMs: number; text: string }[] = [];
  for (const segment of parsed.segments) {
    const text = segment.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const startMs = Math.round(segment.start * 1000);
    if (!Number.isFinite(startMs) || startMs < 0 || startMs > durationMs + lateStartMs)
      throw new MediaError(
        'subscription_invalid_output',
        `Codex placed speech at ${startMs} ms, outside the ${durationMs} ms audio clip`,
        true,
        { model, startMs, durationMs },
      );
    // Keep the spoken order; a start before its predecessor's is moved up to it.
    const previous = items.at(-1)?.startMs ?? 0;
    items.push({ startMs: Math.max(previous, Math.min(startMs, durationMs)), text });
  }
  const segments = items.map((item, index) => ({
    startMs: item.startMs,
    endMs: Math.max(item.startMs, items[index + 1]?.startMs ?? durationMs),
    text: item.text,
  }));
  const language = parsed.language?.trim();
  return {
    text: segments.map((segment) => segment.text).join(' '),
    segments,
    timeRanges: [],
    detectedLanguage:
      language && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(language) && language.length <= 35
        ? language
        : null,
    provenance: { transcription: { provider: 'codex', protocol: 'audio-input', model } },
  };
}
