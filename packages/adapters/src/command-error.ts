import { basename } from 'node:path';

/** Longest stderr tail kept for diagnostics; job error details are capped at 200 characters. */
const STDERR_TAIL = 180;

/**
 * The end of a tool's stderr with anything that could name a private resource replaced:
 * addresses, absolute paths (workspace, cookie and credential files), query parameters and long
 * token-like runs. Control characters and repeated whitespace are collapsed.
 */
export function sanitizeStderr(stderr: string, limit = STDERR_TAIL): string {
  // Only the end is kept; cut at whitespace so no fragment of an address or path survives.
  const window = stderr.length > 8 * limit ? stderr.slice(-8 * limit) : stderr;
  const tail = window === stderr ? window : window.slice(window.search(/\s/) + 1 || window.length);
  const printable = Array.from(tail, (character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? ' ' : character;
  }).join('');
  const clean = printable
    .replace(/[a-z][a-z\d+.-]*:\/\/\S*/gi, '<url>')
    .replace(/(^|[\s'"(=:])(?:~|\.{1,2})?\/[^\s'"),;]+/g, '$1<path>')
    .replace(/[A-Za-z]:\\[^\s'"),;]+/g, '<path>')
    .replace(/[?&][\w.-]+=[^\s&'"]*/g, '<param>')
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, '<redacted>')
    .replace(/ @ 0x[0-9a-f]+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > limit ? `…${clean.slice(clean.length - limit + 1)}` : clean;
}

/**
 * A failed child process, described without its arguments or output. Arguments can hold private
 * URLs or paths and output can echo them, so the message names only the tool and how it ended.
 * `stdout` and `stderr` stay available, non-enumerable, for classification by the caller only;
 * `stderrTail` is their sanitized end for diagnostics.
 */
export class CommandError extends Error {
  declare readonly stdout: string;
  declare readonly stderr: string;
  declare readonly stderrTail: string;
  /** Node's code when the process did not run or was stopped by Node, such as `ERR_OUT_OF_RANGE`. */
  readonly errorCode: string | null;
  constructor(
    readonly tool: string,
    readonly exitCode: number | null,
    readonly signal: string | null,
    /** The command's own time limit ended it; cancellation by the caller is rethrown instead. */
    readonly timedOut: boolean,
    /** The binary could not be started (ENOENT, EACCES). */
    readonly missing: boolean,
    output: { stdout?: unknown; stderr?: unknown; code?: unknown } = {},
  ) {
    const errorCode =
      typeof output.code === 'string' && /^[A-Z0-9_]{2,60}$/.test(output.code) ? output.code : null;
    super(
      missing
        ? `${tool} could not be started`
        : timedOut
          ? `${tool} did not finish in time`
          : exitCode !== null
            ? `${tool} exited with code ${exitCode}`
            : errorCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
              ? `${tool} produced more output than allowed`
              : signal !== null
                ? `${tool} was stopped by ${signal}`
                : errorCode !== null
                  ? `${tool} could not be run (${errorCode})`
                  : `${tool} failed`,
    );
    this.name = 'CommandError';
    this.errorCode = errorCode;
    for (const key of ['stdout', 'stderr'] as const)
      Object.defineProperty(this, key, {
        value: typeof output[key] === 'string' ? output[key] : '',
        enumerable: false,
      });
    Object.defineProperty(this, 'stderrTail', {
      value: sanitizeStderr(this.stderr),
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
