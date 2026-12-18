import { readFile } from 'node:fs/promises';
import { MediaError } from '@media-ingest/sdk';
import {
  cliExitError,
  runSubscriptionProcess,
  type SubscriptionProcessOptions,
} from '../subscription-runtime.js';
import type {
  ReasoningInput,
  SubscriptionReasoner,
  SubscriptionUnderstandingOptions,
} from './reasoner.js';

const details = { provider: 'claude-code' };

/** Print mode with no tools, MCP servers, settings, hooks, sessions or permission prompts. */
export const claudeIsolationArgs = [
  '-p',
  '--safe-mode',
  '--tools',
  '',
  '--strict-mcp-config',
  '--mcp-config',
  '{"mcpServers":{}}',
  '--setting-sources',
  '',
  '--settings',
  '{"disableAllHooks":true}',
  '--no-session-persistence',
  '--no-chrome',
  '--disable-slash-commands',
  '--permission-mode',
  'dontAsk',
  '--permission-prompts',
  'none',
];

export class ClaudeReasoner implements SubscriptionReasoner {
  readonly provider = 'claude-code';
  readonly homeSetting = 'MEDIA_CLAUDE_HOME';
  credentialHome(options: SubscriptionUnderstandingOptions) {
    return options.claudeHome;
  }

  async run(
    { prompt, frames, jsonSchema, model }: ReasoningInput,
    options: SubscriptionUnderstandingOptions,
    processOptions: SubscriptionProcessOptions,
  ): Promise<unknown> {
    await requireClaudeSubscription(options, processOptions);
    const content: unknown[] = [{ type: 'text', text: prompt }];
    for (const frame of frames) {
      content.push({
        type: 'text',
        text: frame.label ?? `Frame timestamp: ${frame.timestampMs} ms`,
      });
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/jpeg',
          data: (await readFile(frame.path)).toString('base64'),
        },
      });
    }
    const result = await runSubscriptionProcess(
      options.claudePath ?? 'claude',
      [
        ...claudeIsolationArgs,
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        model,
        '--json-schema',
        jsonSchema,
      ],
      {
        ...processOptions,
        returnFailure: true,
        input:
          JSON.stringify({
            type: 'user',
            message: { role: 'user', content },
            parent_tool_use_id: null,
            session_id: '',
          }) + '\n',
      },
    );
    const final = resultEvent(result.stdout);
    if (!final) {
      if (result.exitCode !== 0) throw cliExitError(result.exitCode, result.stderr + result.stdout);
      throw new MediaError(
        'subscription_invalid_output',
        'Claude returned no result event',
        true,
        details,
      );
    }
    if (final.is_error) throw claudeFailure(final, result.exitCode);
    if (!final.structured_output)
      throw new MediaError(
        'subscription_invalid_output',
        'Claude did not return structured output',
        true,
        { ...details, exitCode: result.exitCode },
      );
    return final.structured_output;
  }
}

/**
 * Refuses anything but a native claude.ai subscription login, so no run falls back to API-key
 * billing. `auth status` exits 1 when logged out, still printing its JSON report.
 */
export async function requireClaudeSubscription(
  options: SubscriptionUnderstandingOptions,
  processOptions: SubscriptionProcessOptions,
): Promise<void> {
  const status = await runSubscriptionProcess(
    options.claudePath ?? 'claude',
    ['auth', 'status', '--json'],
    { ...processOptions, returnFailure: true },
  );
  let auth: { loggedIn?: boolean; authMethod?: string; apiProvider?: string };
  try {
    auth = JSON.parse(status.stdout);
  } catch {
    if (status.exitCode !== 0) throw cliExitError(status.exitCode, status.stderr + status.stdout);
    throw new MediaError(
      'subscription_auth_required',
      'Native Claude subscription login is required',
    );
  }
  if (
    auth?.loggedIn !== true ||
    auth.authMethod !== 'claude.ai' ||
    auth.apiProvider !== 'firstParty'
  )
    throw new MediaError(
      'subscription_auth_required',
      'Native Claude subscription login is required',
    );
}

interface ClaudeResult {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  api_error_status?: number | null;
  result?: unknown;
  structured_output?: unknown;
}

/** The last `result` event of a stream-json transcript; lines that are not JSON are skipped. */
function resultEvent(stdout: string): ClaudeResult | undefined {
  let final: ClaudeResult | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as ClaudeResult;
      if (event?.type === 'result') final = event;
    } catch {
      /* A partial or diagnostic line carries no result. */
    }
  }
  return final;
}

/**
 * Classifies a failed Claude result by its subtype and API status. Only enumerated values enter
 * the details; the result text can hold private content and is never kept.
 */
function claudeFailure(final: ClaudeResult, exitCode: number | null): MediaError {
  const subtype =
    typeof final.subtype === 'string' && /^[a-z_]{1,64}$/.test(final.subtype)
      ? final.subtype
      : 'unknown';
  const status = Number.isSafeInteger(final.api_error_status) ? final.api_error_status! : undefined;
  const context = {
    ...details,
    subtype,
    exitCode,
    ...(status === undefined ? {} : { httpStatus: status }),
  };
  if (subtype === 'error_max_structured_output_retries')
    return new MediaError(
      'subscription_invalid_output',
      'Claude could not produce output matching the schema',
      true,
      context,
    );
  if (status === 401 || status === 403)
    return new MediaError(
      'subscription_auth_required',
      'Native Claude subscription login is required',
      false,
      context,
    );
  if (status === 429)
    return new MediaError('subscription_rate_limited', 'Claude usage limit reached', true, context);
  if (status !== undefined && status >= 400 && status < 500 && status !== 408)
    return new MediaError('subscription_failed', 'Claude rejected the request', false, context);
  // Without a status, the CLI's error text selects login or usage-limit codes; it is not kept.
  const byText = cliExitError(exitCode, typeof final.result === 'string' ? final.result : '');
  if (byText.code !== 'subscription_failed')
    return new MediaError(byText.code, byText.message, byText.retryable, context);
  return new MediaError('subscription_failed', 'Claude reported an error', true, context);
}
