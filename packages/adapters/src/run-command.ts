import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { commandError } from './command-error.js';

const execute = promisify(execFile);

/**
 * Runs a binary; failures become a `CommandError` that never carries arguments or output text.
 * `timeout` is rounded up to whole milliseconds, since Node rejects fractional limits; a limit
 * that is not finite means none.
 */
export async function runCommand(
  binary: string,
  args: string[],
  signal: AbortSignal,
  timeout = 15 * 60 * 1000,
): Promise<string> {
  try {
    const result = await execute(binary, args, {
      signal,
      timeout: Number.isFinite(timeout) ? Math.max(1, Math.ceil(timeout)) : 0,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    });
    return result.stdout;
  } catch (error) {
    throw commandError(binary, error, signal);
  }
}
