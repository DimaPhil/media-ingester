import { spawn } from 'node:child_process';
import { commandError } from './command-error.js';

export interface RunCommandOptions {
  envOverrides?: Record<string, string | undefined>;
}

const stdoutLimit = 4 * 1024 * 1024;
const stderrLimit = 128 * 1024;

/** Arguments and output stay out of the error message even on cancellation or overflow. */
export async function runCommand(
  binary: string,
  args: string[],
  signal: AbortSignal,
  timeout = 15 * 60_000,
  { envOverrides }: RunCommandOptions = {},
): Promise<string> {
  signal.throwIfAborted();
  const detached = process.platform !== 'win32';
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(binary, args, {
        detached,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // spawn omits undefined values from the environment.
        env: envOverrides ? { ...process.env, ...envOverrides } : undefined,
      });
      const stdout: Buffer[] = [];
      let bytes = 0;
      let stderr = Buffer.alloc(0);
      let stopped: 'timeout' | 'abort' | 'overflow' | undefined;
      const kill = (name: NodeJS.Signals) => {
        if (!child.pid) return;
        try {
          if (detached) process.kill(-child.pid, name);
          else child.kill(name);
        } catch {
          // The group may have exited between the deadline and the signal.
        }
      };
      const stop = (reason: typeof stopped) => {
        if (stopped) return;
        stopped = reason;
        kill('SIGTERM');
        // The group leader can exit while a grandchild still holds the output files.
        setTimeout(() => kill('SIGKILL'), 2000).unref();
      };
      const abort = () => stop('abort');
      signal.addEventListener('abort', abort, { once: true });
      const timer = Number.isFinite(timeout)
        ? setTimeout(() => stop('timeout'), Math.max(1, Math.ceil(timeout))).unref()
        : undefined;
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > stdoutLimit) stop('overflow');
        else stdout.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = Buffer.concat([stderr, chunk]).subarray(-stderrLimit);
      });
      child.once('error', reject);
      child.once('close', (code, exitSignal) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        const output = Buffer.concat(stdout).toString();
        if (signal.aborted) reject(signal.reason);
        else if (code === 0 && !stopped) resolve(output);
        else
          reject(
            Object.assign(new Error(), {
              code: stopped === 'overflow' ? 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' : code,
              killed: stopped === 'timeout',
              signal: exitSignal,
              stdout: output,
              stderr: stderr.toString(),
            }),
          );
      });
    });
  } catch (error) {
    throw commandError(binary, error, signal);
  }
}
