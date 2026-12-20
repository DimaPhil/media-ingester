import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { AgentModel, AgentProvider, JobError } from '@media-ingest/contracts';
import { MediaError } from '@media-ingest/sdk';
import {
  ClaudeReasoner,
  claudeIsolationArgs,
  requireClaudeSubscription,
} from './reasoning/claude.js';
import { CodexAppServer } from './codex-app-server.js';
import { CodexReasoner } from './reasoning/codex.js';
import type {
  SubscriptionReasoner,
  SubscriptionUnderstandingOptions,
} from './reasoning/reasoner.js';
import {
  acquireCredentialLock,
  runSubscriptionProcess,
  subscriptionEnvironment,
  withSubscriptionDeadline,
  type SubscriptionProcessOptions,
} from './subscription-runtime.js';

const MODELS_TIMEOUT_MS = 60_000;
/**
 * A text prompt waits this long for subscription work holding the credential lock, then runs
 * for at most `COMPLETION_TIMEOUT_MS`. Together they stay under the 300-second header timeout of
 * Node's `fetch`, so a caller gets an answer or a retryable error instead of a dropped request.
 */
const COMPLETION_LOCK_WAIT_MS = 90_000;
const COMPLETION_TIMEOUT_MS = 180_000;
const answerSchema = z.object({ text: z.string() }).strict();
const answerJsonSchema = JSON.stringify({
  type: 'object',
  properties: { text: { type: 'string', description: 'The complete answer' } },
  required: ['text'],
  additionalProperties: false,
});

export interface CompletionInput {
  provider: AgentProvider;
  model: string;
  /** Standing instructions, placed before the input. */
  instructions: string;
  input: string;
}

/**
 * Text prompts and model catalogs of the subscription agents, outside the job queue. Each call
 * runs under the agent's credential lock, so it waits for subscription work already running.
 */
export class SubscriptionAgents {
  private readonly reasoners: Record<AgentProvider, SubscriptionReasoner>;

  constructor(
    private readonly options: SubscriptionUnderstandingOptions,
    reasoners: Partial<Record<AgentProvider, SubscriptionReasoner>> = {},
  ) {
    this.reasoners = {
      codex: reasoners.codex ?? new CodexReasoner(),
      'claude-code': reasoners['claude-code'] ?? new ClaudeReasoner(),
    };
  }

  // Claude exposes login status but no headless quota read. Bound stale denials after
  // a reset or account change. A rejected preflight must never extend this window.
  private claudeBlockedUntil = 0;

  observe(failure: JobError): void {
    if (
      failure.code === 'subscription_quota_exhausted' &&
      failure.details?.provider === 'claude-code' &&
      !failure.details.preflight
    )
      this.claudeBlockedUntil = Date.now() + 5 * 60_000;
  }

  async check(provider: AgentProvider, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    try {
      if (provider === 'claude-code' && Date.now() < this.claudeBlockedUntil)
        throw quotaError(provider);
      await this.inAgent(provider, signal, { lockWaitMs: 3000, limitMs: 8000 }, (process) =>
        provider === 'codex'
          ? checkCodex(this.options, process)
          : requireClaudeSubscription(this.options, process),
      );
    } catch (error) {
      signal.throwIfAborted();
      // An unavailable status endpoint or busy login says nothing about remaining usage.
      if (error instanceof MediaError && !error.retryable)
        throw new MediaError(error.code, error.message, false, {
          ...error.details,
          provider,
          preflight: true,
        });
    }
  }

  /** The models the logged-in account offers, as the agent itself lists them. */
  async models(provider: AgentProvider, signal: AbortSignal): Promise<AgentModel[]> {
    const read = provider === 'codex' ? codexModels : claudeModels;
    const limits = { lockWaitMs: MODELS_TIMEOUT_MS, limitMs: MODELS_TIMEOUT_MS };
    return this.inAgent(provider, signal, limits, (process) => read(this.options, process));
  }

  /** One answer to `instructions` and `input`, as plain text. */
  async complete(input: CompletionInput, signal: AbortSignal): Promise<string> {
    const reasoner = this.reasoners[input.provider];
    const prompt = [input.instructions.trim(), input.input].filter(Boolean).join('\n\n');
    const answer = await this.inAgent(
      input.provider,
      signal,
      { lockWaitMs: COMPLETION_LOCK_WAIT_MS, limitMs: COMPLETION_TIMEOUT_MS },
      (process) =>
        reasoner.run(
          { prompt, frames: [], model: input.model, jsonSchema: answerJsonSchema },
          this.options,
          process,
        ),
    );
    const parsed = answerSchema.safeParse(answer);
    if (!parsed.success)
      throw new MediaError('subscription_invalid_output', 'Agent answer has no text', true, {
        provider: input.provider,
      });
    return parsed.data.text;
  }

  /**
   * A temporary workspace, the agent's isolated environment and its credential lock. Waiting for
   * the lock and running have separate deadlines, so queueing behind a long job is not a timeout.
   */
  private async inAgent<T>(
    provider: AgentProvider,
    signal: AbortSignal,
    { lockWaitMs, limitMs }: { lockWaitMs: number; limitMs: number },
    run: (process: SubscriptionProcessOptions) => Promise<T>,
  ): Promise<T> {
    const reasoner = this.reasoners[provider];
    const home = reasoner.credentialHome(this.options);
    if (!home)
      throw new MediaError(
        'provider_not_configured',
        `${reasoner.homeSetting} must point to a dedicated authenticated credential directory`,
        false,
        { provider, setting: reasoner.homeSetting },
      );
    const release = await acquireCredentialLock(
      home,
      AbortSignal.any([signal, AbortSignal.timeout(lockWaitMs)]),
    );
    try {
      return await withSubscriptionDeadline(signal, limitMs, async (bounded) => {
        const workspace = await mkdtemp(join(tmpdir(), 'media-agent-'));
        try {
          return await run({
            cwd: workspace,
            env: subscriptionEnvironment(provider, home, workspace),
            signal: bounded,
            timeoutMs: limitMs,
          });
        } finally {
          await rm(workspace, { recursive: true, force: true });
        }
      });
    } finally {
      await release();
    }
  }
}

const codexCatalog = z.object({
  models: z.array(
    z.object({ slug: z.string(), display_name: z.string().optional(), visibility: z.string() }),
  ),
});

/** `codex debug models` prints the account's refreshed catalog; hidden entries stay out. */
async function codexModels(
  options: SubscriptionUnderstandingOptions,
  process: SubscriptionProcessOptions,
): Promise<AgentModel[]> {
  const { stdout } = await runSubscriptionProcess(
    options.codexPath ?? 'codex',
    [
      'debug',
      'models',
      '-c',
      'forced_login_method="chatgpt"',
      '-c',
      'cli_auth_credentials_store="file"',
    ],
    process,
  );
  const catalog = parseJson(stdout, codexCatalog, 'codex');
  return catalog.models
    .filter((model) => model.visibility === 'list')
    .map((model) => ({ id: model.slug, name: model.display_name || model.slug }));
}

const claudeInitialize = z.object({
  type: z.literal('control_response'),
  response: z.object({
    response: z.object({
      models: z.array(z.object({ value: z.string(), displayName: z.string().optional() })),
    }),
  }),
});

/**
 * Claude Code has no command that lists models; its stream-json `initialize` handshake answers
 * with the account's model choices without calling a model.
 */
async function claudeModels(
  options: SubscriptionUnderstandingOptions,
  process: SubscriptionProcessOptions,
): Promise<AgentModel[]> {
  await requireClaudeSubscription(options, process);
  const { stdout } = await runSubscriptionProcess(
    options.claudePath ?? 'claude',
    [
      ...claudeIsolationArgs,
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
    ],
    {
      ...process,
      input:
        JSON.stringify({
          type: 'control_request',
          request_id: 'models',
          request: { subtype: 'initialize' },
        }) + '\n',
    },
  );
  for (const line of stdout.split('\n')) {
    const event = claudeInitialize.safeParse(safeJson(line));
    if (event.success)
      return event.data.response.response.models.map((model) => ({
        id: model.value,
        name: model.displayName || model.value,
      }));
  }
  throw new MediaError('subscription_invalid_output', 'Claude listed no models', true, {
    provider: 'claude-code',
  });
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseJson<T>(text: string, schema: z.ZodType<T>, provider: AgentProvider): T {
  const parsed = schema.safeParse(safeJson(text));
  if (!parsed.success)
    throw new MediaError('subscription_invalid_output', 'Agent model catalog is unreadable', true, {
      provider,
    });
  return parsed.data;
}

function quotaError(provider: AgentProvider) {
  return new MediaError('subscription_quota_exhausted', 'Subscription usage limit reached', false, {
    provider,
  });
}

async function checkCodex(
  options: SubscriptionUnderstandingOptions,
  { cwd, env, signal }: SubscriptionProcessOptions,
) {
  signal.throwIfAborted();
  const server = new CodexAppServer(
    options.codexPath ?? 'codex',
    cwd,
    env,
    () => {},
    () => {},
  );
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= server.close();
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    await server.request('initialize', {
      clientInfo: { name: 'media_ingest_quota', version: '2.0.0' },
      capabilities: { experimentalApi: true },
    });
    server.notify('initialized', {});
    const account = z
      .object({ account: z.object({ type: z.string() }).nullable() })
      .safeParse(await server.request('account/read', { refreshToken: false }));
    if (account.success && account.data.account?.type !== 'chatgpt')
      throw new MediaError('subscription_auth_required', 'Native ChatGPT login is required');
    const limits = z
      .object({ ordinaryUsageAllowed: z.boolean() })
      .safeParse(
        await server.request('account/rateLimits/read', { excludeResetCreditDetails: true }),
      );
    if (limits.success && !limits.data.ordinaryUsageAllowed) throw quotaError('codex');
  } finally {
    signal.removeEventListener('abort', close);
    await (closing ?? server.close());
  }
}
