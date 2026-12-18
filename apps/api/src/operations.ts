import { createHash, randomUUID } from 'node:crypto';
import {
  contractDocument,
  MAX_INLINE_MEDIA_BYTES,
  operations,
  RELEASE_VERSION,
  type OperationId,
} from '@media-ingest/contracts';
import {
  MediaError,
  type MediaSdk,
  type SourceAdapter,
  type MediaAdapter,
  type AdapterContext,
  type Artifact,
} from '@media-ingest/sdk';
import type { SubscriptionAgents } from '@media-ingest/adapters';

export const contractHash = createHash('sha256')
  .update(JSON.stringify(contractDocument()))
  .digest('hex');

export interface OperationDependencies {
  sdk: Pick<
    MediaSdk,
    | 'methods'
    | 'updateDefaults'
    | 'submit'
    | 'get'
    | 'list'
    | 'retry'
    | 'cancel'
    | 'events'
    | 'history'
    | 'getResult'
  >;
  sources: SourceAdapter;
  media: Pick<MediaAdapter, 'cleanup'>;
  files: {
    upload(ownerId: string, fileName: string, data: string): Promise<unknown>;
    readArtifact(artifact: Artifact, maxBytes: number, signal: AbortSignal): Promise<Uint8Array>;
  };
  /** Stored article frames; without it the `frame` operation reports every frame as missing. */
  frames?: { read(ownerId: string, id: string): Promise<Uint8Array | null> };
  /** Subscription agents for text prompts; without it those operations report no provider. */
  agents?: Pick<SubscriptionAgents, 'models' | 'complete'>;
}

/** Caps a direct agent call; the agent's own lock and run deadlines normally end it first. */
const AGENT_REQUEST_TIMEOUT_MS = 30 * 60_000;

function agentsOf(options: OperationDependencies) {
  if (!options.agents)
    throw new MediaError('provider_not_configured', 'Subscription agents are not configured');
  return options.agents;
}

const DIRECT_SOURCE_TIMEOUT_MS = 120_000;

function sourceContext(ownerId: string): AdapterContext {
  return {
    ownerId,
    jobId: randomUUID(),
    attempt: 0,
    signal: AbortSignal.timeout(DIRECT_SOURCE_TIMEOUT_MS),
  };
}

/**
 * Runs a direct source call under its request deadline. The deadline is this signal's only
 * abort, so any failure after it fired is the deadline, reported like a source deadline.
 */
async function direct<T>(context: AdapterContext, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!context.signal.aborted) throw error;
    throw new MediaError(
      'source_timeout',
      `Source did not finish within ${DIRECT_SOURCE_TIMEOUT_MS / 1000} s`,
      true,
      { timeoutMs: DIRECT_SOURCE_TIMEOUT_MS },
    );
  }
}

export type OperationDispatcher = ReturnType<typeof createDispatcher>;

export function createDispatcher(options: OperationDependencies) {
  return async (
    ownerId: string,
    scopes: string[],
    id: OperationId,
    input: unknown,
  ): Promise<unknown> => {
    const operation = operations[id];
    if (operation.scope !== null && !scopes.includes(operation.scope))
      throw new MediaError('forbidden', 'Required scope was not granted');
    let output: unknown;
    switch (id) {
      case 'methods':
        operations.methods.input.parse(input);
        output = await options.sdk.methods();
        break;
      case 'submit': {
        const value = operations.submit.input.parse(input);
        output = await options.sdk.submit(ownerId, value.request, value.idempotencyKey);
        break;
      }
      case 'get':
        output = await options.sdk.get(ownerId, operations.get.input.parse(input).id);
        break;
      case 'list':
        output = { items: await options.sdk.list(ownerId, operations.list.input.parse(input)) };
        break;
      case 'retry':
        output = await options.sdk.retry(ownerId, operations.retry.input.parse(input).id);
        break;
      case 'cancel':
        output = await options.sdk.cancel(ownerId, operations.cancel.input.parse(input).id);
        break;
      case 'events':
        output = {
          items: await options.sdk.events(ownerId, operations.events.input.parse(input).id),
        };
        break;
      case 'history':
        output = await options.sdk.history(ownerId, operations.history.input.parse(input));
        break;
      case 'result':
        output = await options.sdk.getResult(ownerId, operations.result.input.parse(input).id);
        break;
      case 'frame': {
        const { id: frameId } = operations.frame.input.parse(input);
        const bytes = await options.frames?.read(ownerId, frameId);
        if (!bytes) throw new MediaError('not_found', 'Frame not found');
        output = {
          id: frameId,
          contentType: 'image/webp',
          data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
        };
        break;
      }
      case 'info':
        operations.info.input.parse(input);
        output = { version: RELEASE_VERSION, contractHash };
        break;
      case 'upload': {
        const value = operations.upload.input.parse(input);
        output = await options.files.upload(ownerId, value.fileName, value.data);
        break;
      }
      case 'resolve': {
        const { source } = operations.resolve.input.parse(input);
        const context = sourceContext(ownerId);
        try {
          output = await direct(context, () => options.sources.resolve(source, context));
        } finally {
          // A source may save its extraction in the workspace for a download that never follows.
          await options.media.cleanup(context);
        }
        break;
      }
      case 'download': {
        const { source } = operations.download.input.parse(input);
        const context = sourceContext(ownerId);
        try {
          output = await direct(context, async () => {
            const resolved = await options.sources.resolve(source, context);
            // Stop the transfer at the inline cap instead of fetching the server download limit.
            const artifact = await options.sources.materialize(resolved, context, {
              maxBytes: MAX_INLINE_MEDIA_BYTES,
            });
            const bytes = await options.files.readArtifact(
              artifact,
              MAX_INLINE_MEDIA_BYTES,
              context.signal,
            );
            return {
              fileName: artifact.fileName,
              data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
                'base64',
              ),
              mimeType: artifact.mimeType,
            };
          });
        } finally {
          await options.media.cleanup(context);
        }
        break;
      }
      case 'agentModels': {
        const { provider } = operations.agentModels.input.parse(input);
        output = {
          models: await agentsOf(options).models(
            provider,
            AbortSignal.timeout(AGENT_REQUEST_TIMEOUT_MS),
          ),
        };
        break;
      }
      case 'complete': {
        const value = operations.complete.input.parse(input);
        output = {
          text: await agentsOf(options).complete(
            value,
            AbortSignal.timeout(AGENT_REQUEST_TIMEOUT_MS),
          ),
        };
        break;
      }
      default:
        throw new Error(`Unknown operation: ${id satisfies never}`);
    }
    const validated = operation.output.safeParse(output);
    if (!validated.success) throw new Error('Operation produced an invalid response');
    return validated.data;
  };
}
