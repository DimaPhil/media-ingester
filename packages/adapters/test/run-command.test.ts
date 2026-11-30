import { describe, expect, it } from 'vitest';
import { CommandError } from '../src/command-error.js';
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
});
