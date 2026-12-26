import { z } from 'zod';

export const sourceSchema = z
  .object({
    kind: z.enum([
      'http',
      'youtube',
      'instagram',
      'x',
      'yt_dlp',
      'google_drive',
      'telegram',
      'upload',
      'local_file',
    ]),
    uri: z.string().min(1).max(4096),
  })
  .strict();
export const remoteSourceSchema = sourceSchema.extend({
  kind: sourceSchema.shape.kind.exclude(['local_file']),
});
export type Source = z.infer<typeof sourceSchema>;
export const providerSchema = z.enum([
  'openai',
  'google-gemini',
  'google-speech',
  'codex',
  'claude-code',
  'local',
]);
const transcriptionProviderSchema = z.enum([
  'auto',
  'openai',
  'google-gemini',
  'google-speech',
  'codex',
  'local',
]);
const understandingProviderSchema = z.enum(['google-gemini', 'codex', 'claude-code']);
const writerSchema = z.enum(['claude-code', 'codex']);
/** Subscription agents that also answer plain text prompts and list their models. */
export const agentProviderSchema = z.enum(['codex', 'claude-code']);
export type AgentProvider = z.infer<typeof agentProviderSchema>;
export const agentModelSchema = z.object({
  id: z.string().describe('Value to pass as the model'),
  name: z.string(),
});
export type AgentModel = z.infer<typeof agentModelSchema>;
export const speechSchema = z
  .enum(['auto', 'local', 'codex'])
  .describe(
    'Original YouTube captions then local speech, local only, or Codex listening to the audio (slower, uses the Codex subscription)',
  );
export type Speech = z.infer<typeof speechSchema>;
export const modeSchema = z
  .enum(['overview', 'detailed'])
  .describe('Overview uses scenes and can miss brief events; detailed uses periodic samples');
const requestFields = {
  model: z.string().min(1).max(200).optional(),
  prompt: z.string().min(1).max(20000).optional(),
  inputLanguage: z.string().min(2).max(32).optional(),
  targetLanguage: z.string().min(2).max(32).optional(),
  force: z
    .boolean()
    .optional()
    .describe('Bypass cross-job evidence and result reuse. Use a new idempotency key.'),
};
const transcriptionRequest = z
  .object({
    ...requestFields,
    kind: z.literal('transcription'),
    prompt: z.never().optional(),
    source: sourceSchema,
    provider: transcriptionProviderSchema.exclude(['auto']),
  })
  .strict();
const understandingRequest = z
  .object({
    ...requestFields,
    kind: z.literal('understanding'),
    source: sourceSchema,
    provider: writerSchema,
    mode: modeSchema.optional(),
    speech: speechSchema.optional(),
    prompt: z.string().min(1).max(20000),
  })
  .strict();
const automaticRequest = transcriptionRequest.extend({
  provider: z.literal('auto'),
  model: z.never().optional(),
});
const nativeRequest = understandingRequest.extend({
  provider: z.literal('google-gemini'),
  mode: z.never().optional(),
  speech: z.never().optional(),
});
const articleRequest = z
  .object({
    kind: z.literal('article'),
    source: sourceSchema,
    provider: writerSchema,
    speech: speechSchema.optional(),
    inputLanguage: requestFields.inputLanguage,
    prompt: requestFields.prompt,
    model: requestFields.model,
    force: requestFields.force,
  })
  .strict();
export const requestSchema = z.union([
  automaticRequest,
  nativeRequest,
  transcriptionRequest,
  understandingRequest,
  articleRequest,
]);
export const remoteRequestSchema = z.union([
  automaticRequest.extend({ source: remoteSourceSchema }),
  nativeRequest.extend({ source: remoteSourceSchema }),
  transcriptionRequest.extend({ source: remoteSourceSchema }),
  understandingRequest.extend({ source: remoteSourceSchema }),
  articleRequest.extend({ source: remoteSourceSchema }),
]);
export type MediaRequest = z.infer<typeof requestSchema>;
const transcriptionInput = transcriptionRequest.partial({ provider: true });
const understandingInput = understandingRequest.partial({ provider: true });
const articleInput = articleRequest.partial({ provider: true });
export const submissionSchema = z.union([
  automaticRequest,
  nativeRequest,
  transcriptionInput,
  understandingInput,
  articleInput,
]);
export const remoteSubmissionSchema = z.union([
  automaticRequest.extend({ source: remoteSourceSchema }),
  nativeRequest.extend({ source: remoteSourceSchema }),
  transcriptionInput.extend({ source: remoteSourceSchema }),
  understandingInput.extend({ source: remoteSourceSchema }),
  articleInput.extend({ source: remoteSourceSchema }),
]);
export type Submission = z.infer<typeof submissionSchema>;
export const processingDefaultsSchema = z.strictObject({
  transcription: transcriptionProviderSchema,
  understanding: understandingProviderSchema,
  article: articleRequest.shape.provider,
});
export type ProcessingDefaults = z.infer<typeof processingDefaultsSchema>;
export const initialDefaults: ProcessingDefaults = Object.freeze({
  transcription: 'auto',
  understanding: 'codex',
  article: 'claude-code',
});
/** Requests processed chunk by chunk through a provider; an article request has its own pipeline. */
export type ChunkedRequest = Exclude<MediaRequest, { kind: 'article' }>;
export type ArticleRequest = Extract<MediaRequest, { kind: 'article' }>;
export const segmentSchema = z.strictObject({
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  text: z.string(),
  speaker: z.string().optional(),
});
export const rangeSchema = z.strictObject({
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  label: z.string().optional(),
});
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const fallbackReasonSchema = z.enum([
  'missing',
  'language',
  'invalid',
  'limit',
  'timeout',
  'unavailable',
  'duration',
]);
const captionSchema = z.strictObject({
  provider: z.literal('youtube'),
  trackKind: z.enum(['manual', 'automatic']),
  language: z.string().min(2).max(35),
  format: z.enum(['json3', 'vtt']),
  sha256: digestSchema,
  parserVersion: z.string().min(1),
});
export const transcriptionProvenanceSchema = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.literal('codex'),
    // `realtime-v3` results predate the audio-input engine (ADR 0025) and stay readable.
    protocol: z.enum(['realtime-v3', 'audio-input']),
    model: z.string().min(1).nullable(),
  }),
  z.strictObject({
    provider: z.literal('local'),
    engine: z.string().min(1),
    model: z.string().min(1),
  }),
  z.strictObject({
    provider: z.enum(['openai', 'google-speech', 'google-gemini']),
    model: z.string().min(1),
  }),
  captionSchema,
]);
const visualFields = {
  count: z.number().int().nonnegative(),
  version: z.string().min(1),
};
function provenanceWith<Receipt extends z.ZodType>(transcription: Receipt) {
  const common = {
    transcription,
    fallbackReason: fallbackReasonSchema.optional(),
    mode: modeSchema.optional(),
    evidenceDigests: z.array(digestSchema).optional(),
    reused: z.boolean().optional(),
  };
  return z.union([
    z.strictObject({
      ...common,
      visuals: z.strictObject({ ...visualFields, strategy: z.literal('scenes') }).optional(),
      frameIntervalMs: z.never().optional(),
    }),
    z.strictObject({
      ...common,
      visuals: z.strictObject({ ...visualFields, strategy: z.literal('periodic') }),
      frameIntervalMs: z.number().positive().optional(),
    }),
  ]);
}
export const provenanceSchema = provenanceWith(transcriptionProvenanceSchema.optional());
const engineResult = z.strictObject({
  kind: z.enum(['transcription', 'understanding']),
  text: z.string(),
  segments: z.array(segmentSchema),
  timeRanges: z.array(rangeSchema),
  detectedLanguage: z.string().nullable(),
  translatedText: z.string().optional(),
  provider: providerSchema,
  model: z.string(),
  provenance: provenanceSchema.optional(),
});
export const resultSchema = z.union([
  engineResult,
  engineResult.extend({
    kind: z.literal('transcription'),
    provider: z.literal('codex'),
    model: z.null(),
  }),
  engineResult.extend({
    kind: z.literal('transcription'),
    provider: z.literal('youtube'),
    model: z.null(),
    provenance: provenanceWith(captionSchema),
  }),
]);
export type MediaResult = z.infer<typeof resultSchema>;
/** SHA-256 of a stored frame's bytes, lowercase hex. */
export const frameIdSchema = digestSchema;
const articleFigureSchema = z.strictObject({
  /** One of the result's `frames[].id`. */
  frameId: frameIdSchema,
  atMs: z.number().nonnegative(),
  caption: z.string().min(1),
  alt: z.string().min(1),
});
/**
 * Most sections an article may have. At one section per 8-10 minutes, a two-and-a-half-hour talk
 * needs 15 to 20; the rest is room for longer recordings.
 */
export const MAX_ARTICLE_SECTIONS = 200;
/** A downstream service parses these field names and those of articleResultSchema: add fields, never rename or remove them. */
export const articleSchema = z.strictObject({
  title: z.string().min(1).max(120),
  /** The thesis in one or two sentences. */
  dek: z.string().min(1),
  takeaways: z
    .array(
      z.strictObject({
        label: z.string().min(1),
        text: z.string().min(1),
        atMs: z.number().nonnegative(),
      }),
    )
    .min(2)
    .max(6),
  sections: z
    .array(
      z.strictObject({
        heading: z.string().min(1),
        atMs: z.number().nonnegative(),
        /** Plain text; inline backticks mark code, no other markdown. */
        paragraphs: z.array(z.string().min(1)).min(1),
        figure: articleFigureSchema.optional(),
      }),
    )
    .min(1)
    .max(MAX_ARTICLE_SECTIONS),
  /** "Worth watching if ..." */
  audience: z.string().min(1),
  /** Names picked from those the request prompt lists; empty when it lists none. */
  categories: z.array(z.string().min(1)),
  /** Language tag of the article text. */
  language: z.string().min(2).max(35),
});
export type Article = z.infer<typeof articleSchema>;
export const articleFrameSchema = z.strictObject({
  id: frameIdSchema,
  atMs: z.number().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  contentType: z.literal('image/webp'),
  bytes: z.number().int().positive(),
});
export type ArticleFrame = z.infer<typeof articleFrameSchema>;
export const articleResultSchema = z.strictObject({
  kind: z.literal('article'),
  article: articleSchema,
  /** Only frames referenced by figures; fetch the bytes with the `frame` operation. */
  frames: z.array(articleFrameSchema),
  /** Plain-text rendering of the article. */
  text: z.string(),
  /** The transcript the article was written from. */
  segments: z.array(segmentSchema),
  detectedLanguage: z.string().nullable(),
  provider: writerSchema,
  model: z.string(),
  provenance: provenanceSchema.optional(),
});
export type ArticleResult = z.infer<typeof articleResultSchema>;
/** Any completed job's result, discriminated by `kind`. */
export const jobResultSchema = z.union([resultSchema, articleResultSchema]);
export type JobResult = z.infer<typeof jobResultSchema>;
export const statusSchema = z.enum(['queued', 'running', 'completed', 'failed']);
/** Where a job is in its lifecycle. Running stages change only at transitions, never per chunk. */
export const stageSchema = z.enum([
  'queued',
  'resolving',
  'downloading',
  'inspecting',
  'planning',
  'processing',
  'transcribing',
  'framing',
  'writing',
  'rendering',
  'synthesizing',
  'translating',
  'completed',
  'failed',
]);
export type JobStage = z.infer<typeof stageSchema>;
/**
 * What happened to a job: `created`; `started` (a worker claimed it, starting attempt `attempt`)
 * or `reclaimed` (claimed again after the previous attempt stopped renewing its lease); `stage`
 * (a stage was entered); `progress` (saved chunks at each quarter of the plan); `retried` (a client
 * queued a failed job again); and the outcome: `completed`, `cached` (a retained result was
 * reused), `failed` or `canceled`.
 */
export const jobEventTypeSchema = z.enum([
  'created',
  'started',
  'reclaimed',
  'stage',
  'progress',
  'retried',
  'canceled',
  'completed',
  'cached',
  'failed',
]);
export type JobEventType = z.infer<typeof jobEventTypeSchema>;
export const jobEventSchema = z.strictObject({
  at: z.iso.datetime(),
  /** The attempt the event belongs to; 0 before the first claim. */
  attempt: z.number().int().nonnegative(),
  type: jobEventTypeSchema,
  /** The stage entered, or the stage the job was in when it progressed, failed or was canceled. */
  stage: stageSchema.optional(),
  /** Short and content-free: chunk counts, an error code and message, a reused result ID. */
  detail: z.string().max(200).optional(),
});
export type JobEvent = z.infer<typeof jobEventSchema>;
/** Catalog operation names; a contract test keeps this list equal to the operation catalog. */
export const operationNameSchema = z.enum([
  'methods',
  'submit',
  'get',
  'list',
  'retry',
  'cancel',
  'events',
  'history',
  'result',
  'resolve',
  'upload',
  'download',
  'frame',
  'agentModels',
  'complete',
  'info',
]);
/**
 * A suggested follow-up call: a catalog operation and its complete input. REST and MCP return it
 * as data; the CLI renders it as a `media` command.
 */
export const nextStepSchema = z.object({
  operation: operationNameSchema,
  input: z.record(z.string(), z.unknown()),
  reason: z.string().max(300),
  /** Seconds to wait before calling, for polling a job that is still active. */
  pollAfterSeconds: z.number().int().positive().optional(),
});
export type NextStep = z.infer<typeof nextStepSchema>;
/** Flat diagnostic context: provider, model, chunk range, attempt, finish reason, HTTP status. */
export const errorDetailsSchema = z.record(
  z.string().max(64),
  z.union([z.string().max(500), z.number(), z.boolean(), z.null()]),
);
export type ErrorDetails = z.infer<typeof errorDetailsSchema>;
export const jobErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
  details: errorDetailsSchema.optional(),
  nextSteps: z.array(nextStepSchema).optional(),
});
export type JobError = z.infer<typeof jobErrorSchema>;
export const jobSchema = z.object({
  id: z.uuid(),
  status: statusSchema,
  /** Absent only in records written before 1.6.0. */
  stage: stageSchema.optional(),
  request: requestSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedChunks: z.number().int().nonnegative(),
  totalChunks: z.number().int().nonnegative(),
  attempt: z.number().int().nonnegative(),
  result: jobResultSchema.nullable(),
  error: jobErrorSchema.nullable(),
  /** Retained result ID reused instead of processing; absent when this job produced its result. */
  cachedFrom: z.uuid().optional(),
  /** Follow-up calls while the job is queued or running; failed jobs carry `error.nextSteps`. */
  nextSteps: z.array(nextStepSchema).optional(),
});
export type JobView = z.infer<typeof jobSchema>;
export const resolvedSourceSchema = z.object({
  source: sourceSchema,
  fileName: z.string(),
  mimeType: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()),
});
export type ResolvedSource = z.infer<typeof resolvedSourceSchema>;

export const processedMediaDetailsSchema = z.object({
  source: resolvedSourceSchema,
  sizeBytes: z.number().int().nonnegative().optional(),
  inspection: z.strictObject({
    basis: z.enum(['media', 'source-metadata']).optional(),
    durationMs: z.number().nonnegative(),
    hasAudio: z.boolean(),
    hasVideo: z.boolean(),
  }),
});
export type ProcessedMediaDetails = z.infer<typeof processedMediaDetailsSchema>;
export const processedMediaSchema = z.object({
  id: z.uuid(),
  cachedFrom: z.uuid().optional(),
  mediaId: z.string().min(1),
  request: requestSchema,
  fingerprint: z.string().nullable(),
  media: processedMediaDetailsSchema.nullable(),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime(),
  result: jobResultSchema,
});
export type ProcessedMedia = z.infer<typeof processedMediaSchema>;
export const processedMediaSummarySchema = processedMediaSchema
  .omit({ result: true })
  .extend({ preview: z.string().max(240), provenance: provenanceSchema.optional() });
export type ProcessedMediaSummary = z.infer<typeof processedMediaSummarySchema>;
export const historyInputSchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    before: z.uuid().optional(),
    mediaId: z.string().min(1).max(4096).optional(),
  })
  .strict();
export type ListHistory = z.infer<typeof historyInputSchema>;
export const historyPageSchema = z.object({
  items: z.array(processedMediaSummarySchema),
  nextBefore: z.uuid().nullable(),
});
export type HistoryPage = z.infer<typeof historyPageSchema>;
