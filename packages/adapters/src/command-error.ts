import { basename } from 'node:path';

/** Longest stderr tail kept for diagnostics; job error details are capped at 200 characters. */
const STDERR_TAIL = 180;

/** Ends of a path, a quoted string or a header value in ffmpeg and yt-dlp messages. */
const QUOTES = `'"\u2018\u2019\u201c\u201d\``;
/** A field that can carry a credential, such as `token=`, `api_key:` or `X-Session-Id:`. */
const CREDENTIAL_FIELD =
  /\b([\w-]*(?:token|secret|passw(?:or)?d|pwd|key|auth|credentials?|session(?:[_-]?id)?|signature|sig|cookie))(\s*[=:]\s*)(?:"[^"\n]*"?|'[^'\n]*'?|[^\s,;&]+)/gi;
/** A whole header or scheme whose value is a credential, to the end of its line. */
const CREDENTIAL_LINE =
  /\b((?:proxy-)?authorization|(?:set-)?cookie|x-[\w-]*(?:key|token|auth))\b\s*[:=].*$/gim;
const CREDENTIAL_SCHEME = /\b(bearer|basic|digest|token)(\s+)[^\s,;]+/gi;
/** Quoted text holding a path separator: a file name in quotes can contain anything. */
const QUOTED_PATH = new RegExp(
  `([${QUOTES}])[^${QUOTES}\\n]*[/\\\\][^${QUOTES}\\n]*(?:[${QUOTES}]|$)`,
  'gm',
);
/** Splits a line at `: ` and quotes, which end an unquoted path in ffmpeg and yt-dlp messages. */
const SEGMENT_END = new RegExp(`(:(?= |$)|[${QUOTES}])`);
/** Start of an absolute path: `/`, `~/`, `./`, `../` or a drive letter, after a word boundary. */
const ABSOLUTE_PATH = /(^|[\s(=[,])(?:(?:~|\.{1,2})?\/|[A-Za-z]:\\|\\\\)/;
/**
 * A relative path such as `Videos/name.mp4` or `a/secret`: letters on at least one side of a
 * separator, two or more on one. `1/2`, `N/A` and rates such as `MiB/s` stay readable.
 */
const RELATIVE_PATH = /[A-Za-z]{2}[/\\]+(?!s\b)\w|\w[/\\]+[A-Za-z]{2}/;

/**
 * Replaces paths in one line. An absolute path runs, spaces included, from its start to the next
 * `: `, quote or end of line; a segment holding a relative path is replaced whole.
 */
function redactPaths(line: string): string {
  return line
    .split(SEGMENT_END)
    .map((segment, index) => {
      if (index % 2 === 1 || segment.includes('<path>')) return segment;
      const absolute = ABSOLUTE_PATH.exec(segment);
      if (absolute) return `${segment.slice(0, absolute.index)}${absolute[1]}<path>`;
      // ffmpeg context tags such as `[out#0/mp4]` name a muxer, not a file.
      if (RELATIVE_PATH.test(segment.replace(/\[[\w#:/.-]*\]/g, '')))
        return `${segment.match(/^\s*/)![0]}<path>`;
      return segment;
    })
    .join('');
}

/**
 * The end of a tool's stderr with anything that could name a private resource replaced:
 * credentials (whole header values and `key=value` fields), addresses, quoted strings and paths
 * holding a separator (through spaces, up to `: `, a quote or the end of the line), query
 * parameters and long token-like runs. It errs toward replacing too much. Control characters and
 * repeated whitespace are collapsed.
 */
export function sanitizeStderr(stderr: string, limit = STDERR_TAIL): string {
  // Only the end is kept, from a line start (else a whitespace) so no fragment of a path,
  // address or credential survives the cut. Carriage returns end progress lines.
  const text = stderr.replace(/\r\n?/g, '\n');
  const window = text.length > 8 * limit ? text.slice(-8 * limit) : text;
  const line = window.indexOf('\n');
  const tail =
    window === text
      ? window
      : line >= 0 && window.slice(line + 1).trim()
        ? window.slice(line + 1)
        : window.slice(window.search(/\s/) + 1 || window.length);
  const printable = Array.from(tail, (character) => {
    const code = character.charCodeAt(0);
    return character !== '\n' && (code < 0x20 || code === 0x7f) ? ' ' : character;
  }).join('');
  const clean = printable
    .replace(CREDENTIAL_LINE, '$1: <redacted>')
    .replace(CREDENTIAL_SCHEME, '$1$2<redacted>')
    .replace(CREDENTIAL_FIELD, (match, key: string, separator: string) =>
      /<redacted>$/.test(match) ? match : `${key}${separator}<redacted>`,
    )
    .replace(/ @ 0x[0-9a-f]+/gi, '')
    .replace(/[a-z][a-z\d+.-]*:\/\/\S*/gi, '<url>')
    .replace(QUOTED_PATH, (_match, quote: string) => `${quote}<path>${quote}`)
    .split('\n')
    .map(redactPaths)
    .join('\n')
    .replace(/[?&][\w.-]+=[^\s&'"]*/g, '<param>')
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, '<redacted>')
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
