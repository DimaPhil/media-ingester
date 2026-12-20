import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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

const details = { provider: 'codex' };

export class CodexReasoner implements SubscriptionReasoner {
  readonly provider = 'codex';
  readonly homeSetting = 'MEDIA_CODEX_HOME';
  credentialHome(options: SubscriptionUnderstandingOptions) {
    return options.codexHome;
  }

  async run(
    { prompt, frames, jsonSchema, model }: ReasoningInput,
    options: SubscriptionUnderstandingOptions,
    processOptions: SubscriptionProcessOptions,
  ): Promise<unknown> {
    const schemaPath = join(processOptions.cwd, 'response-schema.json');
    const outputPath = join(processOptions.cwd, 'response.json');
    await writeFile(schemaPath, jsonSchema, { mode: 0o600 });
    const result = await runSubscriptionProcess(
      options.codexPath ?? 'codex',
      [
        'exec',
        '--json',
        '--ignore-user-config',
        '--ignore-rules',
        '--ephemeral',
        '--skip-git-repo-check',
        '-s',
        'read-only',
        '-m',
        model,
        '-c',
        'features.shell_tool=false',
        '-c',
        'forced_login_method="chatgpt"',
        '-c',
        'cli_auth_credentials_store="file"',
        '-c',
        'features.unified_exec=false',
        '-c',
        'features.hooks=false',
        '-c',
        'features.multi_agent=false',
        '-c',
        'mcp_servers={}',
        '-c',
        'web_search="disabled"',
        '-c',
        'project_doc_max_bytes=0',
        '--output-schema',
        schemaPath,
        '-o',
        outputPath,
        ...frames.flatMap((frame) => ['--image', frame.path]),
        '-',
      ],
      {
        ...processOptions,
        input: prompt,
        returnFailure: true,
      },
    );
    if (result.exitCode !== 0) {
      // Only error events carry diagnostics. Other events can quote arbitrary source material.
      let diagnostic = '';
      for (const line of result.stdout.split('\n')) {
        try {
          const event = JSON.parse(line);
          const message =
            event?.type === 'turn.failed'
              ? event.error?.message
              : event?.type === 'error'
                ? event.message
                : undefined;
          if (typeof message === 'string' && message) diagnostic = message;
        } catch {
          // Ignore partial event lines.
        }
      }
      throw cliExitError(result.exitCode, diagnostic || result.stderr);
    }
    const size = (await stat(outputPath).catch(() => null))?.size;
    if (size === undefined)
      throw new MediaError(
        'subscription_invalid_output',
        'Codex wrote no structured response',
        true,
        details,
      );
    if (size > 4 * 1024 * 1024)
      throw new MediaError('subscription_output_too_large', 'Structured response exceeds 4 MiB');
    const text = await readFile(outputPath, 'utf8');
    try {
      return JSON.parse(text);
    } catch (error) {
      const position = /position (\d+)/.exec(error instanceof Error ? error.message : '')?.[1];
      throw new MediaError(
        'subscription_invalid_output',
        'Codex returned a structured response that is not valid JSON',
        true,
        {
          ...details,
          outputChars: text.length,
          ...(position ? { parseErrorPosition: Number(position) } : {}),
        },
      );
    }
  }
}
