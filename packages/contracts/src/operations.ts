import { z } from 'zod';
import {
  frameIdSchema,
  jobSchema,
  jobEventSchema,
  remoteRequestSchema,
  remoteSubmissionSchema,
  processingDefaultsSchema,
  providerSchema,
  modeSchema,
  speechSchema,
  remoteSourceSchema,
  resolvedSourceSchema,
  statusSchema,
  historyInputSchema,
  historyPageSchema,
  processedMediaSchema,
  processedMediaDetailsSchema,
  processedMediaSummarySchema,
  agentProviderSchema,
  agentModelSchema,
} from './media.js';

export const RELEASE_VERSION = '2.2.0';
export const API_VERSION = 'v1';
export const MAX_INLINE_MEDIA_BYTES = 32 * 1024 * 1024;
const idInput = z.object({ id: z.uuid() }).strict();
const empty = z.object({}).strict();
const submit = z
  .object({
    request: remoteSubmissionSchema,
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .strict();
const remoteJobSchema = jobSchema.extend({ request: remoteRequestSchema });
const remoteMediaFields = {
  request: remoteRequestSchema,
  media: processedMediaDetailsSchema
    .extend({ source: resolvedSourceSchema.extend({ source: remoteSourceSchema }) })
    .nullable(),
};
export const operations = {
  methods: {
    method: 'GET',
    path: '/v1/methods',
    description:
      'List defaults, modes, speech choices and billing. Configured does not verify authentication. Auto transcription tries original YouTube captions then local speech only.',
    scope: 'media:read',
    input: empty,
    output: z.object({
      defaults: processingDefaultsSchema,
      methods: z.array(
        z.object({
          kind: processingDefaultsSchema.keyof(),
          provider: providerSchema.or(z.literal('auto')),
          modes: z.array(modeSchema),
          speech: z.array(speechSchema),
          billing: z.enum(['local', 'subscription', 'metered']),
          configured: z.boolean(),
        }),
      ),
    }),
  },
  submit: {
    method: 'POST',
    path: '/v1/jobs',
    description:
      'Queue transcription, understanding or an article. Omit provider for Admin defaults. Subscription understanding defaults to overview; use detailed for brief events. Subscription speech defaults to auto. Gemini understanding uses native inputs.',
    scope: 'media:write',
    input: submit,
    output: remoteJobSchema,
  },
  get: {
    method: 'GET',
    path: '/v1/jobs/:id',
    description: 'Read job status and result',
    scope: 'media:read',
    input: idInput,
    output: remoteJobSchema,
  },
  list: {
    method: 'GET',
    path: '/v1/jobs',
    description: 'List recent jobs',
    scope: 'media:read',
    input: z
      .object({
        limit: z.coerce.number().int().min(1).max(100).default(20),
        status: statusSchema.optional(),
      })
      .strict(),
    output: z.object({ items: z.array(remoteJobSchema) }),
  },
  retry: {
    method: 'POST',
    path: '/v1/jobs/:id/retry',
    description: 'Retry a failed job using saved chunk results',
    scope: 'media:write',
    input: idInput,
    output: remoteJobSchema,
  },
  cancel: {
    method: 'POST',
    path: '/v1/jobs/:id/cancel',
    description:
      'Cancel a queued or running job; it fails with code canceled. A finished job is returned unchanged',
    scope: 'media:write',
    input: idInput,
    output: remoteJobSchema,
  },
  events: {
    method: 'GET',
    path: '/v1/jobs/:id/events',
    description:
      'Read a job timeline, oldest first: created, each attempt started or reclaimed after a lost lease, stages entered, chunk progress, retries and the outcome. Keeps the latest 200 events; jobs from before 2.2.0 have none',
    scope: 'media:read',
    input: idInput,
    output: z.object({ items: z.array(jobEventSchema) }),
  },
  history: {
    method: 'GET',
    path: '/v1/history',
    description: 'List retained processing results and media metadata',
    scope: 'media:read',
    input: historyInputSchema,
    output: historyPageSchema.extend({
      items: z.array(processedMediaSummarySchema.extend(remoteMediaFields)),
    }),
  },
  result: {
    method: 'GET',
    path: '/v1/history/:id',
    description: 'Read a retained result by original job ID',
    scope: 'media:read',
    input: idInput,
    output: processedMediaSchema.extend(remoteMediaFields),
  },
  resolve: {
    method: 'POST',
    path: '/v1/sources/resolve',
    description: 'Inspect source metadata',
    scope: 'media:read',
    input: z.object({ source: remoteSourceSchema }).strict(),
    output: resolvedSourceSchema.extend({ source: remoteSourceSchema }),
  },
  upload: {
    method: 'POST',
    path: '/v1/uploads',
    description: 'Upload a local media file (base64, maximum 32 MiB)',
    scope: 'media:write',
    input: z
      .object({
        fileName: z.string().min(1).max(255),
        // Padded base64 of 1 byte to 32 MiB.
        data: z
          .string()
          .min(4)
          .max(Math.ceil(MAX_INLINE_MEDIA_BYTES / 3) * 4),
      })
      .strict(),
    output: z.object({ source: remoteSourceSchema, size: z.number().int().positive() }),
  },
  download: {
    method: 'POST',
    path: '/v1/downloads',
    description: 'Download source bytes (maximum 32 MiB)',
    scope: 'media:read',
    input: z.object({ source: remoteSourceSchema }).strict(),
    output: z.object({ fileName: z.string(), data: z.string(), mimeType: z.string().optional() }),
  },
  frame: {
    method: 'GET',
    path: '/v1/frames/:id',
    description: 'Read an article frame (WebP) by its ID from a result',
    scope: 'media:read',
    input: z.object({ id: frameIdSchema }).strict(),
    output: z.object({
      id: frameIdSchema,
      contentType: z.literal('image/webp'),
      /** Base64 of the image bytes. REST sends the bytes themselves; see `binary`. */
      data: z.string().min(4),
    }),
    /**
     * REST answers with the decoded `data` as the body and `contentType` as its Content-Type.
     * MCP and the CLI keep the JSON form.
     */
    binary: true,
  },
  agentModels: {
    method: 'GET',
    path: '/v1/agents/:provider/models',
    description:
      'List the models a subscription agent (codex, claude-code) offers its logged-in account, as the agent lists them',
    scope: 'media:read',
    input: z.object({ provider: agentProviderSchema }).strict(),
    output: z.object({ models: z.array(agentModelSchema) }),
  },
  complete: {
    method: 'POST',
    path: '/v1/completions',
    description:
      'Answer one text prompt on a subscription agent (codex, claude-code) without tools and return the text. Waits up to 90 seconds for running subscription work, then up to 3 minutes for the answer; a busy or slow agent fails with a retryable error',
    scope: 'media:write',
    input: z
      .object({
        provider: agentProviderSchema,
        model: z.string().min(1).max(200),
        instructions: z.string().max(200_000).describe('Standing instructions, placed first'),
        input: z.string().min(1).max(2_000_000),
      })
      .strict(),
    output: z.object({ text: z.string() }),
  },
  info: {
    method: 'GET',
    path: '/v1/info',
    description: 'Read server version and contract fingerprint',
    scope: null,
    input: empty,
    output: z.object({ version: z.string(), contractHash: z.string() }),
  },
} as const;
export type OperationId = keyof typeof operations;
export type Input<K extends OperationId> = z.input<(typeof operations)[K]['input']>;
export type Output<K extends OperationId> = z.output<(typeof operations)[K]['output']>;
export type Dispatch = <K extends OperationId>(id: K, input: Input<K>) => Promise<Output<K>>;
export const operationIds = Object.keys(operations) as OperationId[];
/** True when REST returns the operation's `data` as raw bytes instead of JSON. */
export function isBinaryOperation(id: OperationId): boolean {
  const operation = operations[id];
  return 'binary' in operation && operation.binary;
}
