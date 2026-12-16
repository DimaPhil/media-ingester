import { describe, expect, it } from 'vitest';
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
        'console.error("Error opening input /data/v3/work/job/a.webm via https://h.example/v?sig=1 token " + "a".repeat(40)); process.exit(1)',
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
      '<path> Invalid data, ratio 1/2, N/A, <path> <path>',
    );
  });
});
