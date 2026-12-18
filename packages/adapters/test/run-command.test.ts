import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CommandError, commandError, sanitizeStderr } from '../src/command-error.js';
import { runCommand } from '../src/run-command.js';

const node = process.execPath;
const secret = 'https://private.example/token=abc';

describe('runCommand failures', () => {
  it('reports the exit without arguments or output in the message or serialized error', async () => {
    const failure = await runCommand(
      node,
      [
        '-e',
        'console.log(process.argv[1]); console.error(process.argv[1]); process.exit(3)',
        secret,
      ],
      new AbortController().signal,
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CommandError);
    expect(failure).toMatchObject({ exitCode: 3, timedOut: false, missing: false });
    const error = failure as CommandError;
    expect(error.message).toBe(`${error.tool} exited with code 3`);
    expect(error.stderr).toContain(secret);
    expect(JSON.stringify(error)).not.toContain('private.example');
    expect(Object.keys(error)).not.toContain('stderr');
  });
  it('distinguishes a missing binary, its own timeout and caller cancellation', async () => {
    await expect(
      runCommand('/nonexistent/media-tool', [], new AbortController().signal),
    ).rejects.toMatchObject({ missing: true, message: 'media-tool could not be started' });
    await expect(
      runCommand(node, ['-e', 'setTimeout(() => {}, 10000)'], new AbortController().signal, 50),
    ).rejects.toMatchObject({ timedOut: true, message: expect.stringContaining('in time') });
    const controller = new AbortController();
    const cancelled = runCommand(node, ['-e', 'setTimeout(() => {}, 10000)'], controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      runCommand(
        node,
        ['-e', 'process.stdout.write("x".repeat(5 * 1024 * 1024))'],
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ timedOut: false, exitCode: null });
  });
  it('accepts a fractional time limit, which Node rejects for execFile', async () => {
    // 7414621 ms / 4: the frame limit of a 2 h video that used to fail before ffmpeg started.
    await expect(
      runCommand(node, ['-e', ''], new AbortController().signal, 7_414_621 / 4),
    ).resolves.toBe('');
  });
  it('reports a Node validation error as such, not as a signal', () => {
    const invalid = Object.assign(new RangeError('The value of "timeout" is out of range.'), {
      code: 'ERR_OUT_OF_RANGE',
    });
    const error = commandError('/usr/bin/ffmpeg', invalid, new AbortController().signal);
    expect(error).toMatchObject({
      tool: 'ffmpeg',
      exitCode: null,
      signal: null,
      errorCode: 'ERR_OUT_OF_RANGE',
      message: 'ffmpeg could not be run (ERR_OUT_OF_RANGE)',
    });
  });
  it('keeps a sanitized stderr tail without addresses, paths or tokens', async () => {
    const failure = (await runCommand(
      node,
      [
        '-e',
        'console.error("Error opening input /data/v3/work/job/a.webm\\nvia https://h.example/v?sig=1 token " + "a".repeat(40)); process.exit(1)',
      ],
      new AbortController().signal,
    ).catch((error: unknown) => error)) as CommandError;
    expect(failure.stderrTail).toBe('Error opening input <path> via <url> token <redacted>');
    expect(Object.keys(failure)).not.toContain('stderrTail');
    expect(sanitizeStderr('word '.repeat(100))).toMatch(/^…(word ){35}word$/);
    // A long output is cut at whitespace, so a cut address never survives in part.
    expect(sanitizeStderr(`https://h.example/${'a/'.repeat(5000)} done`)).toBe('done');
    expect(sanitizeStderr(`${'x'.repeat(20_000)}`)).toBe('');
    expect(
      sanitizeStderr("[Parsed_select_0 @ 0x5921ec2cb300] Error while parsing expression 'eq(t,1)'"),
    ).toBe("[Parsed_select_0] Error while parsing expression 'eq(t,1)'");
    expect(sanitizeStderr('C:\\Users\\me\\a.mp4: Invalid data, ratio 1/2, N/A, ./x/y ~/z')).toBe(
      '<path>: Invalid data, ratio 1/2, N/A, <path>',
    );
  });
  it('redacts short credentials whole and paths with spaces through their end', () => {
    const cases: [string, string][] = [
      ['Authorization: Bearer short-private-token', 'Authorization: <redacted>'],
      ['proxy rejected Basic dXNlcjpw, retrying', 'proxy rejected Basic <redacted>, retrying'],
      ['Cookie: SID=xyz; HSID=abc', 'Cookie: <redacted>'],
      [
        'token=abc password=hunter2 api_key: "a b c" X-Api-Key: k1 secret: s3',
        'token=<redacted> password=<redacted> api_key: <redacted> X-Api-Key: <redacted>',
      ],
      [
        "Error opening input file '/home/user/Private Files/video.mov'.",
        "Error opening input file '<path>'.",
      ],
      ['"relative dir/Private Files/video.mov": Permission denied', '"<path>": Permission denied'],
      [
        '/data/My Videos/secret name.mp4: No such file or directory',
        '<path>: No such file or directory',
      ],
      [
        'Could not open /data/My Videos/secret name.mp4\nConversion failed!',
        'Could not open <path> Conversion failed!',
      ],
      ['C:\\Users\\Me\\My Videos\\a b.mp4: Invalid data', '<path>: Invalid data'],
      ['[download] Destination: My Videos/secret name.mp4', '[download] Destination: <path>'],
      // A cut long output starts at a line, so the end of a cut path is not kept either.
      [
        `${'x'.repeat(2000)} /data/Private Files/video.mov\nmore: Invalid data`,
        'more: Invalid data',
      ],
      [`${'y/'.repeat(1000)}Private Files/video.mov: Invalid\r`, '<path>: Invalid'],
    ];
    for (const [stderr, tail] of cases) expect(sanitizeStderr(stderr)).toBe(tail);
    // Diagnostics without private data stay readable.
    for (const kept of [
      '[download] 50.0% of 10.00MiB at 1.00MiB/s ETA 00:05',
      "ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication.",
    ])
      expect(sanitizeStderr(kept)).toBe(kept);
    expect(
      sanitizeStderr('[out#0/mp4 @ 0x5921ec2cb300] Error writing trailer: No space left on device'),
    ).toBe('[out#0/mp4] Error writing trailer: No space left on device');
  });
});

it('merges child overrides, removes undefined keys and bounds a verbose stderr tail', async () => {
  const signal = new AbortController().signal;
  const error = (await runCommand(
    node,
    [
      '-e',
      `
    process.stdout.write([process.env.TEST_RUN_COMMAND, 'PATH' in process.env].join(','));
    process.stderr.write('x'.repeat(256 * 1024) + '\\nERROR: last line\\n');
    process.exitCode = 1;
  `,
    ],
    signal,
    Infinity,
    { envOverrides: { TEST_RUN_COMMAND: 'ok', PATH: undefined } },
  ).catch((e: CommandError) => e)) as CommandError;
  expect(error.stdout).toBe('ok,false');
  expect(error.stderr.length).toBe(128 * 1024);
  expect(error.stderrTail).toBe('ERROR: last line');
});

it.skipIf(process.platform === 'win32')(
  'cancellation reaches the whole child process group',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'process-group-'));
    const path = join(directory, 'marker');
    const controller = new AbortController();
    try {
      const grandchild = `
      const write = value => require('node:fs').writeFileSync(process.argv[1],value);
      process.on('SIGTERM',()=>{write('terminated');process.exit(0)});
      write('ready');
      setTimeout(()=>process.exit(1),5000);
    `;
      const command = runCommand(
        node,
        [
          '-e',
          `
      require('node:child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{stdio:'inherit'});
    `,
          grandchild,
          path,
        ],
        controller.signal,
      );
      await vi.waitFor(async () => expect(await readFile(path, 'utf8')).toBe('ready'), {
        timeout: 3000,
      });
      controller.abort();
      await expect(command).rejects.toMatchObject({ name: 'AbortError' });
      expect(await readFile(path, 'utf8')).toBe('terminated');
    } finally {
      controller.abort();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
