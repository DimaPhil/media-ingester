import { openAsBlob } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { MediaRequest } from '@media-ingest/contracts';
import {
  MediaError,
  type AdapterContext,
  type Artifact,
  type ChunkOutput,
} from '@media-ingest/sdk';
import { z } from 'zod';
import { checked, conform, key, parseTranslation, readJson } from './shared.js';
import { ApiProvider, type ApiTranslation } from './api-provider.js';

interface OpenAiOptions {
  apiKey?: string;
  model?: string;
  translationModel?: string;
  timeoutMs?: number;
}
const openAiSchema = z.object({
  text: z.string(),
  language: z.string().optional(),
  segments: z
    .array(
      z.object({
        start: z.number().nonnegative(),
        end: z.number().nonnegative(),
        text: z.string(),
        speaker: z.string().optional(),
      }),
    )
    .optional(),
});
/**
 * Normalizes an OpenAI transcription. Segment ends can land just past the chunk (encoder padding,
 * quantized Whisper ends): with the chunk duration known, segments starting after it are dropped
 * and ends are clamped to it, as for Google Speech.
 */
export function parseOpenAi(value: unknown, durationMs?: number): ChunkOutput {
  const data = openAiSchema.parse(value);
  const limit = durationMs ?? Infinity;
  return {
    text: data.text,
    detectedLanguage: data.language ?? null,
    timeRanges: [],
    segments: (data.segments ?? [])
      .map((segment) => ({
        startMs: Math.round(segment.start * 1000),
        endMs: Math.min(Math.round(segment.end * 1000), limit),
        text: segment.text,
        ...(segment.speaker ? { speaker: segment.speaker } : {}),
      }))
      .filter((segment) => segment.startMs <= segment.endMs),
  };
}

/**
 * Models whose documented output limit is 2,000 tokens (gpt-4o-transcribe and
 * gpt-4o-mini-transcribe, https://developers.openai.com/api/docs/models/gpt-4o-transcribe). Their
 * plain `json` answer has no finish reason, so a dense chunk could otherwise be cut silently.
 */
const cappedModel = /^gpt-4o(?:-mini)?-transcribe(?:-\d{4}-\d{2}-\d{2})?$/;
const cappedOutputTokens = 2_000;
/**
 * Three minutes leave about 11 output tokens per second of audio, above dense speech; Gemini's
 * densest observed chunks needed about 12 per second including JSON and timestamps.
 */
const cappedChunkMs = 3 * 60_000;

export class OpenAiProvider extends ApiProvider {
  static readonly capabilities = {
    transcription: true,
    understanding: false,
  } as const;

  static translator({ apiKey, translationModel = 'gpt-4.1-mini' }: OpenAiOptions): ApiTranslation {
    return {
      missingSetting: () => (apiKey ? undefined : 'OPENAI_API_KEY'),
      translate: (prompt, call) =>
        call((signal) => translateOpenAi(prompt, translationModel, apiKey, signal)),
    };
  }

  constructor(
    private readonly options: OpenAiOptions = {},
    translator = OpenAiProvider.translator(options),
  ) {
    super('openai', options.timeoutMs, translator);
  }

  protected defaultModel(): string {
    return this.options.model ?? 'gpt-4o-transcribe';
  }

  protected missingSetting(): string | undefined {
    return this.options.apiKey ? undefined : 'OPENAI_API_KEY';
  }

  override chunkDurationMs(request?: MediaRequest): number {
    return request && cappedModel.test(this.resolveModel(request))
      ? cappedChunkMs
      : super.chunkDurationMs();
  }

  async process(
    artifact: Artifact,
    request: MediaRequest,
    context: AdapterContext,
  ): Promise<ChunkOutput> {
    if (request.kind !== 'transcription')
      throw new MediaError(
        'invalid_request',
        'OpenAI transcribes only; use google-gemini, codex or claude-code for understanding',
      );
    const model = this.resolveModel(request);
    const apiKey = key(this.options.apiKey, 'OPENAI_API_KEY');
    if ((await stat(artifact.uri)).size > 24 * 1024 * 1024)
      throw new MediaError('media_too_large', 'OpenAI chunk exceeds 24 MiB', false, {
        provider: 'openai',
      });
    const form = new FormData();
    form.set(
      'file',
      // Read from disk while sending instead of buffering the chunk.
      await openAsBlob(artifact.uri, { type: artifact.mimeType ?? 'audio/mpeg' }),
      artifact.fileName,
    );
    form.set('model', model);
    form.set(
      'response_format',
      model.includes('diarize')
        ? 'diarized_json'
        : model.startsWith('whisper-')
          ? 'verbose_json'
          : 'json',
    );
    if (model.includes('diarize')) form.set('chunking_strategy', 'auto');
    if (request.inputLanguage) form.set('language', request.inputLanguage);
    return this.withDeadline(context, async (signal) => {
      const response = await checked(
        'https://api.openai.com/v1/audio/transcriptions',
        { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal },
        'openai',
      );
      const value = await readJson(response, 'openai', signal);
      const output = conform(value, (raw) => parseOpenAi(raw, artifact.durationMs), 'openai', {
        model,
      });
      const outputTokens = (value as { usage?: { output_tokens?: unknown } }).usage?.output_tokens;
      // Reaching the documented cap means the text was probably cut. The cap follows from the
      // chunk's speech density, so asking again would fail the same way.
      if (
        cappedModel.test(model) &&
        typeof outputTokens === 'number' &&
        outputTokens >= cappedOutputTokens
      )
        throw new MediaError(
          'provider_output_truncated',
          `OpenAI reached its output token limit (${outputTokens} of ${cappedOutputTokens} tokens) before finishing the transcript`,
          false,
          { provider: 'openai', model, outputTokens, maxOutputTokens: cappedOutputTokens },
        );
      return output;
    });
  }
}
async function translateOpenAi(
  prompt: string,
  model: string,
  apiKey: string | undefined,
  signal: AbortSignal,
): Promise<string> {
  const token = key(apiKey, 'OPENAI_API_KEY');
  const response = await checked(
    'https://api.openai.com/v1/chat/completions',
    {
      method: 'POST',
      signal,
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: prompt }],
      }),
    },
    'openai',
  );
  const data = (await readJson(response, 'openai', signal)) as {
    choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
  };
  const choice = data.choices?.[0];
  const details = { provider: 'openai', model };
  if (choice?.finish_reason === 'length')
    throw new MediaError(
      'provider_output_truncated',
      'OpenAI reached its output token limit before finishing the translation',
      false,
      { ...details, finishReason: 'length' },
    );
  if (choice?.finish_reason === 'content_filter')
    throw new MediaError('provider_blocked', 'OpenAI filtered the translation', false, {
      ...details,
      finishReason: 'content_filter',
    });
  return parseTranslation(choice?.message?.content ?? '', 'openai');
}
