import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MediaError } from '@media-ingest/sdk';

export type SubscriptionProvider = 'codex' | 'claude-code';

export async function validateCredentialHome(home: string): Promise<string> {
  if (
    !isAbsolute(home) ||
    [homedir(), join(homedir(), '.codex'), join(homedir(), '.claude')].includes(resolve(home))
  ) {
    throw new MediaError(
      'subscription_configuration',
      'A dedicated absolute CLI credential directory is required',
    );
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  const info = await lstat(home);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new MediaError(
      'subscription_configuration',
      'CLI credential directory must not be a symlink',
    );
  const canonical = await realpath(home);
  if (canonical !== resolve(home))
    throw new MediaError(
      'subscription_configuration',
      'CLI credential directory must use its canonical path',
    );
  await access(home, constants.R_OK | constants.W_OK);
  return canonical;
}

/** Native CLIs keep auth in their dedicated stores; inherited API/proxy/tool overrides are absent. */
export function subscriptionEnvironment(
  provider: SubscriptionProvider,
  credentialHome: string,
  workspace: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    HOME: workspace,
    TMPDIR: workspace,
    XDG_CONFIG_HOME: join(workspace, '.config'),
    XDG_CACHE_HOME: join(workspace, '.cache'),
    NO_COLOR: '1',
  };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  if (provider === 'codex') env.CODEX_HOME = credentialHome;
  else {
    env.CLAUDE_CONFIG_DIR = credentialHome;
    env.CLAUDE_CODE_SAFE_MODE = '1';
    env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';
  }
  return env;
}

/** True when a signal was aborted by an `AbortSignal.timeout` deadline rather than cancelled. */
function deadlineExpired(signal: AbortSignal): boolean {
  return (
    signal.aborted && signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
  );
}

/**
 * Runs one subscription operation under the job signal and a single deadline. Missing the
 * deadline becomes `subscription_timeout`, wherever the work was waiting (process, ffmpeg, encoder
 * or lock); a specific service error raised meanwhile is kept. Worker cancellation propagates.
 */
export async function withSubscriptionDeadline<T>(
  signal: AbortSignal,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    return await run(AbortSignal.any([signal, deadline]));
  } catch (error) {
    const specific = error instanceof MediaError && error.code !== 'subscription_aborted';
    if (deadline.aborted && !signal.aborted && !specific)
      throw new MediaError(
        'subscription_timeout',
        `Subscription operation did not finish within ${Math.round(timeoutMs / 1000)} s`,
        true,
        { timeoutMs },
      );
    throw error;
  }
}

const lockName = '.media-subscription.lock';
/** Distinguishes this process from an earlier one that had the same host name and PID. */
const processInstance = randomUUID();
interface LockOwner {
  pid?: number;
  host?: string;
  instance?: string;
}

async function readOwner(lock: string): Promise<LockOwner | undefined> {
  try {
    return JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8')) as LockOwner;
  } catch {
    /* Creator may still be writing the ownership record. */
    return undefined;
  }
}

/**
 * True only with proof that a lock's owner stopped: it ran on this host and its PID is gone, or
 * its PID is this process's but it was an earlier process, as after a container restart.
 */
function ownerStopped(owner: LockOwner | undefined): boolean {
  if (owner?.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid! <= 0)
    return false;
  if (owner.pid === process.pid) return owner.instance !== processInstance;
  try {
    process.kill(owner.pid!, 0);
    return false;
  } catch (probe) {
    return probe instanceof Error && 'code' in probe && probe.code === 'ESRCH';
  }
}

/**
 * Removes credential locks that earlier processes on this host left behind, such as after a
 * crash or container restart. Call once at startup, before workers run. A lock owned by another
 * host or a live process stays. A lock without an ownership record is removed once it is a
 * minute old, since its creator writes the record immediately. Returns the homes cleared.
 */
export async function removeStaleCredentialLocks(
  homes: readonly (string | undefined)[],
): Promise<string[]> {
  const cleared: string[] = [];
  for (const home of new Set(homes)) {
    if (!home || !isAbsolute(home)) continue;
    const lock = join(resolve(home), lockName);
    const info = await lstat(lock).catch(() => null);
    if (!info?.isDirectory() || info.isSymbolicLink()) continue;
    const owner = await readOwner(lock);
    if (owner ? ownerStopped(owner) : Date.now() - info.mtimeMs > 60_000) {
      await rm(lock, { recursive: true, force: true });
      cleared.push(home);
    }
  }
  return cleared;
}

/** Cross-process exclusive ownership; a crashed owner's lock is never stolen while workers run. */
export async function withCredentialLock<T>(
  home: string,
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T> {
  const release = await acquireCredentialLock(home, signal);
  try {
    return await fn();
  } finally {
    await release();
  }
}

const lockTimeout = () =>
  new MediaError(
    'subscription_lock_timeout',
    'Credential store stayed busy with other subscription work until the deadline',
    true,
  );

/**
 * Acquires the credential lock and returns an idempotent release, for callers that need the
 * lock only while a native client authenticates rather than for its whole session. A deadline
 * that passes while waiting is reported as `subscription_lock_timeout`.
 */
export async function acquireCredentialLock(
  home: string,
  signal: AbortSignal,
): Promise<() => Promise<void>> {
  const canonical = await validateCredentialHome(home);
  const lock = join(canonical, lockName);
  const waitDeadline = Date.now() + 600_000;
  for (;;) {
    if (deadlineExpired(signal) || Date.now() >= waitDeadline) throw lockTimeout();
    signal.throwIfAborted();
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
      const info = await lstat(lock).catch((probe: unknown) => {
        if (probe instanceof Error && 'code' in probe && probe.code === 'ENOENT') return null;
        throw probe;
      });
      // The previous holder can release between mkdir(EEXIST) and inspection.
      if (!info) continue;
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new MediaError('subscription_lock_invalid', 'Credential lock is not a directory');
      const owner = await readOwner(lock);
      if (ownerStopped(owner))
        throw new MediaError(
          'subscription_lock_stale',
          `A stopped server process left a credential lock; restart the service to clear it, or verify no process uses ${lockName} and remove it`,
        );
      // One server owns a credential home (ADR 0017), so another host name means a server from
      // before a host-name change, such as an upgrade, or a second server: an operator decides.
      if (owner?.host !== undefined && owner.host !== hostname())
        throw new MediaError(
          'subscription_lock_stale',
          `Another host holds the credential lock; verify no other server uses this credential home, then remove ${lockName}`,
          false,
          { reason: 'other_host' },
        );
      try {
        await delay(100, undefined, { signal });
      } catch (aborted) {
        if (deadlineExpired(signal)) throw lockTimeout();
        throw aborted;
      }
    }
  }
  let released: Promise<void> | undefined;
  const release = () => {
    if (!released) {
      released = rm(lock, { recursive: true, force: true });
      // Early releases are fire-and-forget; the final awaited release still sees any failure.
      released.catch(() => {});
    }
    return released;
  };
  try {
    await writeFile(
      join(lock, 'owner.json'),
      JSON.stringify({ pid: process.pid, host: hostname(), instance: processInstance }),
      { flag: 'wx', mode: 0o600 },
    );
    signal.throwIfAborted();
  } catch (error) {
    await release();
    throw error;
  }
  return release;
}

export interface SubscriptionProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  timeoutMs: number;
  input?: string;
  maxOutputBytes?: number;
  /** Resolve a non-zero exit that wrote stdout, so the caller can read a structured error. */
  returnFailure?: boolean;
}

/** Failures never reflect stdout/stderr, which can contain private prompts or CLI diagnostics. */
export async function runSubscriptionProcess(
  binary: string,
  args: string[],
  options: SubscriptionProcessOptions,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  options.signal.throwIfAborted();
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    throw new MediaError(
      'subscription_configuration',
      'A positive subprocess deadline is required',
    );
  if (Buffer.byteLength(options.input ?? '') > 10 * 1024 * 1024)
    throw new MediaError('subscription_input_too_large', 'Prepared CLI context exceeds 10 MiB');
  return new Promise((resolveResult, reject) => {
    const child = spawn(binary, args, {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch {
        /* The process may already have exited. */
      }
    };
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 1000);
      killTimer.unref();
    };
    const aborted = () =>
      stop(new MediaError('subscription_aborted', 'Subscription operation was cancelled', true));
    const deadline = setTimeout(
      () =>
        stop(
          new MediaError('subscription_timeout', 'Subscription CLI exceeded its deadline', true),
        ),
      options.timeoutMs,
    );
    const collect = (target: Buffer[], chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > (options.maxOutputBytes ?? 4 * 1024 * 1024))
        stop(
          new MediaError(
            'subscription_output_too_large',
            'Subscription CLI exceeded its output limit',
          ),
        );
      else target.push(chunk);
    };
    child.stdout.on('data', (chunk) => collect(stdout, chunk));
    child.stderr.on('data', (chunk) => collect(stderr, chunk));
    options.signal.addEventListener('abort', aborted, { once: true });
    if (options.signal.aborted) aborted();
    child.on('error', () => {
      failure ??= new MediaError(
        'subscription_unavailable',
        'Subscription CLI could not be started',
      );
    });
    child.stdin.on('error', () => {
      /* Early CLI exit closes stdin; close event owns the error. */
    });
    child.on('close', (code) => {
      // Closing the leader's pipes does not prove its detached descendants stopped.
      // Kill the entire group before returning/releasing its credential lock.
      if (failure) kill('SIGKILL');
      clearTimeout(deadline);
      if (killTimer) clearTimeout(killTimer);
      options.signal.removeEventListener('abort', aborted);
      if (failure) return reject(failure);
      if (code !== 0) {
        const diagnostic =
          Buffer.concat(stderr).toString('utf8') + Buffer.concat(stdout).toString('utf8');
        // The caller classifies a structured failure report on stdout itself.
        if (!options.returnFailure || !stdout.length) return reject(cliExitError(code, diagnostic));
      }
      resolveResult({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        exitCode: code,
      });
    });
    child.stdin.end(options.input ?? '');
  });
}

/**
 * Classifies a failed native CLI from its exit code and private diagnostics. The diagnostics only
 * select the code; they never enter the error. An unclassified failure may be transient.
 */
export function cliExitError(code: number | null, diagnostic: string): MediaError {
  return subscriptionFailure(diagnostic, { exitCode: code });
}

/** Only the caller's public context is retained. A 429 alone does not prove exhaustion. */
export function subscriptionFailure(
  diagnostic: string,
  details: MediaError['details'],
  status?: number,
): MediaError {
  if (
    /usage[_ ]?limit[_ ]?(?:exceeded|reached)|insufficient_quota|quota[_ ](?:exhausted|exceeded)/i.test(
      diagnostic,
    ) ||
    /(?:hit|reached|exceeded) (?:your |the )?(?:weekly|daily|monthly|session|usage|claude(?: code)?) (?:usage )?limit\b/i.test(
      diagnostic,
    ) ||
    /hit your limit[^\n]{0,40}resets|exceeded your (?:current )?quota|out of credits|credit balance is too low/i.test(
      diagnostic,
    )
  )
    return new MediaError(
      'subscription_quota_exhausted',
      'Subscription usage limit reached',
      false,
      details,
    );
  if (
    /model_?not_?found|model_not_in_accessible_catalog|unsupported_model|model (?:is )?(?:not supported|not found|not available)/i.test(
      diagnostic,
    ) ||
    /model [^\n]{1,100} (?:is not available|does not exist)|(?:no|do not have|don't have|does not have) access to (?:this |the )?(?:model|claude code)/i.test(
      diagnostic,
    ) ||
    /not (?:available|supported) (?:on|for|with) (?:your |this )?(?:current )?plan|requires? (?:a )?(?:paid|pro|max) (?:plan|subscription)|upgrade your plan/i.test(
      diagnostic,
    )
  )
    return new MediaError(
      'subscription_model_unavailable',
      'The selected model is not available to this subscription account',
      false,
      details,
    );
  if (
    status === 401 ||
    status === 403 ||
    /not logged in|login required|authentication[_ ](?:required|failed|error)|unauthorized|sign in|please (?:log in|run \/login)|\b401\b/i.test(
      diagnostic,
    ) ||
    /(?:invalid|expired) (?:access |refresh |oauth )?token|token (?:has )?expired|refresh_token_(?:expired|reused|invalidated)|invalid api key/i.test(
      diagnostic,
    )
  )
    return new MediaError(
      'subscription_auth_required',
      'Native CLI login is required',
      false,
      details,
    );
  if (status === 429 || /rate[_ -]?limit|too many requests|throttl|\b429\b/i.test(diagnostic))
    return new MediaError(
      'subscription_rate_limited',
      'Subscription requests temporarily rate limited',
      true,
      details,
    );
  if (status !== undefined && status >= 400 && status < 500 && status !== 408)
    return new MediaError(
      'subscription_failed',
      'Subscription provider rejected the request',
      false,
      details,
    );
  return new MediaError('subscription_failed', 'Subscription CLI failed', true, details);
}
