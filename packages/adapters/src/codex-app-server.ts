import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { MediaError } from '@media-ingest/sdk';
import { subscriptionFailure } from './subscription-runtime.js';

/** Notifications and responses together; a transcript is a few tens of kilobytes. */
const maxOutputBytes = 8 * 1024 * 1024;

const failure = (code: string, message: string, retryable = true) =>
  new MediaError(code, message, retryable, { provider: 'codex' });

export interface AppServerMessage {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: CodexError;
}

/**
 * JSON-RPC over the standard streams of `codex app-server`, on the native ChatGPT login with
 * shell, hooks, subagents and MCP servers off. Requests the server sends back (tool approvals) are
 * refused. The first failure, including the server exiting, rejects every pending request and
 * reaches `onFailure`; `close` stops the server's process group.
 */
export class CodexAppServer {
  private readonly child: ChildProcess;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (e: unknown) => void }
  >();
  private nextId = 1;
  private outputBytes = 0;
  private failed: unknown;
  private closed = false;

  constructor(
    executable: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    private readonly onNotification: (message: AppServerMessage) => void,
    private readonly onFailure: (error: unknown) => void,
  ) {
    this.child = spawn(
      executable,
      [
        'app-server',
        '-c',
        'model_provider="openai"',
        '-c',
        'forced_login_method="chatgpt"',
        '-c',
        'cli_auth_credentials_store="file"',
        '-c',
        'features.shell_tool=false',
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
      ],
      // Own process group: closing stops the launcher and the native binary it starts.
      { cwd, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] },
    );
    this.child.on('error', () =>
      this.fail(failure('subscription_configuration', 'Codex app-server could not start', false)),
    );
    this.child.on('exit', () =>
      this.fail(failure('subscription_unavailable', 'Codex app-server exited unexpectedly')),
    );
    this.child.stdin!.on('error', () =>
      this.fail(failure('subscription_unavailable', 'Codex app-server input closed')),
    );
    this.child.stderr!.on('data', (data: Buffer) => this.count(data.length));
    const decoder = new StringDecoder('utf8');
    let buffered = '';
    this.child.stdout!.on('data', (data: Buffer) => {
      if (!this.count(data.length)) return;
      buffered += decoder.write(data);
      let newline: number;
      while ((newline = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.trim()) this.receive(line);
      }
    });
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.failed) return Promise.reject(this.failed);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ method, id, params });
    });
  }

  notify(method: string, params: unknown) {
    this.send({ method, params });
  }

  /**
   * Stops the server and its process group: SIGTERM, then SIGKILL after one second. `codex` is a
   * Node launcher for a native binary, so signalling only the leader could orphan the binary.
   * Waiting is bounded because a descendant holding the pipes could otherwise delay cleanup.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failed ??= failure('subscription_aborted', 'Codex app-server closed');
    for (const { reject } of this.pending.values()) reject(this.failed);
    this.pending.clear();
    const child = this.child;
    const pid = child.pid;
    if (pid === undefined) return;
    const signal = (name: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32') process.kill(-pid, name);
        else child.kill(name);
      } catch {
        /* The group has already exited. */
      }
    };
    if (child.exitCode !== null || child.signalCode !== null) {
      signal('SIGKILL');
      return;
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(killTimer);
        clearTimeout(deadline);
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve();
      };
      const killTimer = setTimeout(() => signal('SIGKILL'), 1000);
      const deadline = setTimeout(done, 3000);
      child.once('exit', () => {
        signal('SIGKILL');
        done();
      });
      signal('SIGTERM');
    });
  }

  private send(message: unknown) {
    if (this.failed || this.closed) return;
    try {
      this.child.stdin!.write(JSON.stringify(message) + '\n');
    } catch (error) {
      this.fail(error);
    }
  }

  private count(bytes: number): boolean {
    if (this.failed) return false;
    this.outputBytes += bytes;
    if (this.outputBytes <= maxOutputBytes) return true;
    this.fail(
      failure('subscription_output_too_large', 'Codex app-server output limit exceeded', false),
    );
    return false;
  }

  private receive(line: string) {
    let message: AppServerMessage;
    try {
      message = JSON.parse(line) as AppServerMessage;
    } catch {
      this.fail(
        failure('subscription_invalid_output', 'Codex app-server sent an unreadable message'),
      );
      return;
    }
    if (message.method && message.id !== undefined) {
      this.send({ id: message.id, error: { code: -32601, message: 'Tools are disabled' } });
      return;
    }
    if (message.id !== undefined) {
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.error) waiting.reject(requestError(message.error));
      else waiting.resolve(message.result);
      return;
    }
    if (message.method) this.onNotification(message);
  }

  private fail(error: unknown) {
    if (this.failed || this.closed) return;
    this.failed = error;
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
    this.onFailure(error);
  }
}

interface CodexError {
  message?: unknown;
  codexErrorInfo?: unknown;
  data?: { codexErrorInfo?: unknown };
}

/** CodexErrorInfo is a unit variant or an object containing transport details. */
export function requestError(error?: CodexError | null): MediaError {
  const info = error?.codexErrorInfo ?? error?.data?.codexErrorInfo;
  const message = typeof error?.message === 'string' ? error.message : '';
  if (/audio input is too long/i.test(message))
    return failure('provider_input_too_large', 'Codex rejected the audio chunk as too long', false);
  const details = { provider: 'codex' };
  if (typeof info === 'string') {
    const classified = subscriptionFailure(info, details);
    if (classified.code !== 'subscription_failed') return classified;
    if (info === 'badRequest' || info === 'contextWindowExceeded')
      return subscriptionFailure(message, details, 400);
  }
  const transport = info && typeof info === 'object' ? Object.values(info)[0] : undefined;
  const status = transport?.httpStatusCode;
  return subscriptionFailure(message, details, Number.isInteger(status) ? status : undefined);
}
