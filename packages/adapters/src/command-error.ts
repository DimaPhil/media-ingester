import { basename } from 'node:path';

/**
 * A failed child process, described without its arguments or output. Arguments can hold private
 * URLs or paths and output can echo them, so the message names only the tool and how it ended.
 * `stdout` and `stderr` stay available, non-enumerable, for classification by the caller only.
 */
export class CommandError extends Error {
  declare readonly stdout: string;
  declare readonly stderr: string;
  constructor(
    readonly tool: string,
    readonly exitCode: number | null,
    readonly signal: string | null,
    /** The command's own time limit ended it; cancellation by the caller is rethrown instead. */
    readonly timedOut: boolean,
    /** The binary could not be started (ENOENT, EACCES). */
    readonly missing: boolean,
    output: { stdout?: unknown; stderr?: unknown } = {},
  ) {
    super(
      missing
        ? `${tool} could not be started`
        : timedOut
          ? `${tool} did not finish in time`
          : exitCode !== null
            ? `${tool} exited with code ${exitCode}`
            : `${tool} was stopped by ${signal ?? 'a signal'}`,
    );
    this.name = 'CommandError';
    for (const key of ['stdout', 'stderr'] as const)
      Object.defineProperty(this, key, {
        value: typeof output[key] === 'string' ? output[key] : '',
        enumerable: false,
      });
  }
}

/** Converts an execFile rejection; caller cancellation propagates unchanged. */
export function commandError(binary: string, error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted || !(error instanceof Error)) return error;
  const failure = error as Error & {
    code?: unknown;
    killed?: boolean;
    signal?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  };
  const tool = basename(binary);
  const missing = failure.code === 'ENOENT' || failure.code === 'EACCES';
  const exitCode = typeof failure.code === 'number' ? failure.code : null;
  const stopped = typeof failure.signal === 'string' ? failure.signal : null;
  // execFile also kills on an output overflow, which carries a string code instead.
  const timedOut = failure.killed === true && typeof failure.code !== 'string';
  return new CommandError(tool, exitCode, stopped, timedOut, missing, failure);
}
