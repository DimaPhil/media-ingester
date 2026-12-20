import {
  mkdtemp,
  rm,
  realpath,
  mkdir,
  writeFile,
  symlink,
  stat,
  readFile,
  utimes,
} from 'node:fs/promises';
import { tmpdir, homedir, hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
const race = vi.hoisted(() => ({ releaseOnInspect: false, failRemove: false }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    lstat: async (...args: Parameters<typeof fs.lstat>) => {
      if (race.releaseOnInspect && String(args[0]).endsWith('.media-subscription.lock')) {
        race.releaseOnInspect = false;
        await fs.rm(args[0], { recursive: true, force: true });
      }
      return fs.lstat(...args);
    },
    rm: async (...args: Parameters<typeof fs.rm>) => {
      if (race.failRemove && String(args[0]).endsWith('.media-subscription.lock'))
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return fs.rm(...args);
    },
  };
});
import {
  cliExitError,
  subscriptionEnvironment,
  runSubscriptionProcess,
  withCredentialLock,
  acquireCredentialLock,
  validateCredentialHome,
  removeStaleCredentialLocks,
  withSubscriptionDeadline,
} from '../src/subscription-runtime.js';
import { MediaError } from '@media-ingest/sdk';
it('excludes API keys, custom providers, proxies, and inherited hooks from CLI environment', () => {
  const env = subscriptionEnvironment('codex', '/credentials', '/workspace');
  expect(env.CODEX_HOME).toBe('/credentials');
  expect(env.HOME).toBe('/workspace');
  expect(env).not.toHaveProperty('OPENAI_API_KEY');
  expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
  expect(env).not.toHaveProperty('NODE_OPTIONS');
});
it('never overlaps concurrent credential holders', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'credential-test-')));
  const signal = new AbortController().signal;
  let release!: () => void;
  let entered!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const events: string[] = [];
  const first = withCredentialLock(home, signal, async () => {
    events.push('first-enter');
    entered();
    await gate;
    events.push('first-exit');
  });
  try {
    await firstEntered;
    const second = withCredentialLock(home, signal, async () => {
      events.push('second-enter');
    });
    await delay(150);
    expect(events).toEqual(['first-enter']);
    release();
    await Promise.all([first, second]);
    expect(events).toEqual(['first-enter', 'first-exit', 'second-enter']);
  } finally {
    release();
    await first;
    await rm(home, { recursive: true, force: true });
  }
});
it('releases an early-released lock once, never removing the next holder', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'credential-test-')));
  const signal = new AbortController().signal;
  try {
    const release = await acquireCredentialLock(home, signal);
    const next = acquireCredentialLock(home, signal);
    await delay(150);
    await release();
    const releaseNext = await next;
    // A repeated release from the first holder must leave the second holder's lock in place.
    await release();
    expect((await stat(join(home, '.media-subscription.lock'))).isDirectory()).toBe(true);
    await releaseNext();
    await expect(stat(join(home, '.media-subscription.lock'))).rejects.toThrow();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
it('retries if the previous owner releases between collision and lock inspection', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'credential-test-')));
  try {
    await mkdir(join(home, '.media-subscription.lock'));
    race.releaseOnInspect = true;
    expect(
      await withCredentialLock(home, new AbortController().signal, async () => 'acquired'),
    ).toBe('acquired');
  } finally {
    race.releaseOnInspect = false;
    await rm(home, { recursive: true, force: true });
  }
});
it('aborting a waiter preserves the active holder lock', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'credential-test-')));
  const controller = new AbortController();
  try {
    await withCredentialLock(home, new AbortController().signal, async () => {
      const waiting = withCredentialLock(home, controller.signal, async () => {
        throw new Error('must not enter');
      });
      const assertion = expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
      await delay(30);
      controller.abort();
      await assertion;
      expect((await stat(join(home, '.media-subscription.lock'))).isDirectory()).toBe(true);
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
it('refuses a stale same-host lock without removing it', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'credential-test-')));
  const lock = join(home, '.media-subscription.lock');
  try {
    await mkdir(lock);
    // Deliberately beyond Linux/macOS PID ranges, while still a valid kill integer.
    await writeFile(
      join(lock, 'owner.json'),
      JSON.stringify({ pid: 2147483647, host: hostname() }),
    );
    await expect(
      withCredentialLock(home, new AbortController().signal, async () => 'unsafe'),
    ).rejects.toMatchObject({ code: 'subscription_lock_stale' });
    expect((await stat(lock)).isDirectory()).toBe(true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
it('rejects default credential homes and symbolic links', async () => {
  for (const home of [
    homedir(),
    join(homedir(), '.codex'),
    join(homedir(), '.claude'),
    'relative',
  ]) {
    await expect(validateCredentialHome(home)).rejects.toMatchObject({
      code: 'subscription_configuration',
    });
  }
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'credential-test-')));
  try {
    await mkdir(join(directory, 'target'));
    await symlink(join(directory, 'target'), join(directory, 'link'));
    await expect(validateCredentialHome(join(directory, 'link'))).rejects.toThrow('symlink');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
it('cancels an active subprocess', async () => {
  const controller = new AbortController();
  const running = runSubscriptionProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    cwd: tmpdir(),
    env: {},
    signal: controller.signal,
    timeoutMs: 3000,
  });
  const assertion = expect(running).rejects.toMatchObject({ code: 'subscription_aborted' });
  await delay(30);
  controller.abort();
  await assertion;
});
it.skipIf(process.platform === 'win32')(
  'kills a descendant that ignores TERM and has detached stdio before returning',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'process-group-test-'));
    const pidFile = join(directory, 'pid');
    let descendant: number | undefined;
    try {
      const childCode = `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)`;
      const parentCode = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:'ignore'});setInterval(()=>{},1000)`;
      await expect(
        runSubscriptionProcess(process.execPath, ['-e', parentCode], {
          cwd: directory,
          env: {},
          signal: new AbortController().signal,
          timeoutMs: 500,
        }),
      ).rejects.toMatchObject({ code: 'subscription_timeout' });
      descendant = Number(await readFile(pidFile, 'utf8'));
      // Give the operating system a moment to reap the now-killed orphan.
      let alive = true;
      for (let attempt = 0; attempt < 50; attempt++) {
        try {
          process.kill(descendant, 0);
        } catch {
          alive = false;
          break;
        }
        await delay(20);
      }
      expect(alive).toBe(false);
    } finally {
      if (descendant) {
        try {
          process.kill(descendant, 'SIGKILL');
        } catch {
          /* Already reaped. */
        }
      }
      await rm(directory, { recursive: true, force: true });
    }
  },
);
it.each([
  ['429 usage_limit_reached', 'subscription_quota_exhausted', false],
  ["You've hit your limit · resets 12am", 'subscription_quota_exhausted', false],
  ['insufficient_quota', 'subscription_quota_exhausted', false],
  ['You have exceeded your current quota', 'subscription_quota_exhausted', false],
  ['You have hit your rate limit', 'subscription_rate_limited', true],
  ['HTTP 429', 'subscription_rate_limited', true],
  ['Throttled', 'subscription_rate_limited', true],
  ['quota check failed', 'subscription_failed', true],
  ['refresh_token_reused', 'subscription_auth_required', false],
  ['Claude Code requires a paid subscription', 'subscription_model_unavailable', false],
  ['Your account does not have access to Claude Code', 'subscription_model_unavailable', false],
])('classifies private provider diagnostics %s', (message, code, retryable) => {
  const error = cliExitError(1, 'PRIVATE_FIXTURE ' + message);
  expect(error).toMatchObject({ code, retryable });
  expect(JSON.stringify(error) + String(error)).not.toContain('PRIVATE_FIXTURE');
});
it.each([
  ['authentication required PRIVATE_FIXTURE', 'subscription_auth_required'],
  ['rate limit PRIVATE_FIXTURE', 'subscription_rate_limited'],
  [
    `ERROR: ${JSON.stringify({ type: 'error', status: 400, error: { message: "The 'PRIVATE_FIXTURE' model is not supported when using Codex with a ChatGPT account.", code: 'model_not_found', subreason: 'model_not_in_accessible_catalog' } })}`,
    'subscription_model_unavailable',
  ],
  ['unexpected PRIVATE_FIXTURE', 'subscription_failed'],
])('classifies failures while redacting child diagnostics: %s', async (diagnostic, code) => {
  const running = runSubscriptionProcess(
    process.execPath,
    ['-e', `process.stderr.write(${JSON.stringify(diagnostic)});process.exit(1)`],
    { cwd: tmpdir(), env: {}, signal: new AbortController().signal, timeoutMs: 3000 },
  );
  const error: unknown = await running.catch((reason) => reason);
  expect(error).toMatchObject({ code, details: { exitCode: 1 } });
  expect(String(error)).not.toContain('PRIVATE_FIXTURE');
});
it('bounds subprocess output and execution time without reflecting sensitive diagnostics', async () => {
  const options = {
    cwd: tmpdir(),
    env: {},
    signal: new AbortController().signal,
    timeoutMs: 3000,
    maxOutputBytes: 10,
  };
  await expect(
    runSubscriptionProcess(
      process.execPath,
      ['-e', 'process.stdout.write("secret".repeat(100))'],
      options,
    ),
  ).rejects.toThrow('output limit');
  await expect(
    runSubscriptionProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      ...options,
      timeoutMs: 30,
    }),
  ).rejects.toThrow('deadline');
});
it('serializes owners of a credential store and releases ownership on failure', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'credential-test-')));
  const signal = new AbortController().signal;
  try {
    await expect(
      withCredentialLock(home, signal, async () => {
        throw new Error('expected');
      }),
    ).rejects.toThrow('expected');
    expect(await withCredentialLock(home, signal, async () => 'released')).toBe('released');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

async function lockedHome(owner?: Record<string, unknown>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'credential-test-')));
  const lock = join(home, '.media-subscription.lock');
  await mkdir(lock);
  if (owner) await writeFile(join(lock, 'owner.json'), JSON.stringify(owner));
  return { home, lock };
}
it('treats a lock with this host and PID but another process instance as stale', async () => {
  // After a container restart the server often gets the same host name and PID again.
  const { home, lock } = await lockedHome({ pid: process.pid, host: hostname(), instance: 'old' });
  try {
    await expect(
      withCredentialLock(home, new AbortController().signal, async () => 'unsafe'),
    ).rejects.toMatchObject({ code: 'subscription_lock_stale', retryable: false });
    expect((await stat(lock)).isDirectory()).toBe(true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
it('fails fast with operator steps when another host name holds the lock', async () => {
  // A container from before the upgrade had another host name; waiting would only time out.
  const { home, lock } = await lockedHome({ pid: process.ppid, host: 'old-container-id' });
  try {
    await expect(
      withCredentialLock(home, new AbortController().signal, async () => 'unsafe'),
    ).rejects.toMatchObject({
      code: 'subscription_lock_stale',
      retryable: false,
      details: { reason: 'other_host' },
    });
    expect((await stat(lock)).isDirectory()).toBe(true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
it('records a process instance and waits for a live holder in this process', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'credential-test-')));
  try {
    const release = await acquireCredentialLock(home, new AbortController().signal);
    const owner = JSON.parse(
      await readFile(join(home, '.media-subscription.lock', 'owner.json'), 'utf8'),
    );
    expect(owner).toMatchObject({ pid: process.pid, host: hostname() });
    expect(owner.instance).toMatch(/^[0-9a-f-]{36}$/);
    // The holder is this live process: startup cleanup and waiters leave it alone.
    expect(await removeStaleCredentialLocks([home])).toEqual([]);
    const waiting = acquireCredentialLock(home, AbortSignal.timeout(150));
    await expect(waiting).rejects.toMatchObject({
      code: 'subscription_lock_timeout',
      retryable: true,
    });
    await release();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
it('removes only provably stale locks at startup', async () => {
  const restarted = await lockedHome({ pid: process.pid, host: hostname(), instance: 'old' });
  const crashed = await lockedHome({ pid: 2147483647, host: hostname() });
  const otherHost = await lockedHome({ pid: 2147483647, host: 'another-host' });
  const live = await lockedHome({ pid: process.ppid, host: hostname() });
  const fresh = await lockedHome();
  const unowned = await lockedHome();
  await utimes(unowned.lock, new Date(0), new Date(0));
  const homes = [restarted, crashed, otherHost, live, fresh, unowned].map((entry) => entry.home);
  try {
    expect(
      await removeStaleCredentialLocks([...homes, undefined, 'relative', restarted.home]),
    ).toEqual([restarted.home, crashed.home, unowned.home]);
    for (const { lock } of [restarted, crashed, unowned])
      await expect(stat(lock)).rejects.toThrow();
    for (const { lock } of [otherHost, live, fresh])
      expect((await stat(lock)).isDirectory()).toBe(true);
    // The cleared homes accept a new holder.
    expect(
      await withCredentialLock(restarted.home, new AbortController().signal, async () => 1),
    ).toBe(1);
  } finally {
    await Promise.all(homes.map((home) => rm(home, { recursive: true, force: true })));
  }
});
it('reports a lock wait cut short by the operation deadline as a lock timeout', async () => {
  const { home } = await lockedHome({ pid: process.ppid, host: hostname() });
  try {
    await expect(
      withSubscriptionDeadline(new AbortController().signal, 150, (signal) =>
        withCredentialLock(home, signal, async () => 'unreachable'),
      ),
    ).rejects.toMatchObject({ code: 'subscription_lock_timeout', retryable: true });
    // Cancellation while waiting stays a cancellation.
    const controller = new AbortController();
    const waiting = withSubscriptionDeadline(controller.signal, 10_000, (signal) =>
      withCredentialLock(home, signal, async () => 'unreachable'),
    );
    await delay(30);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
it('converts a missed operation deadline into subscription_timeout once', async () => {
  const hang = (signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) =>
      signal.addEventListener('abort', () =>
        reject(
          new MediaError('subscription_aborted', 'Subscription operation was cancelled', true),
        ),
      ),
    );
  await expect(
    withSubscriptionDeadline(new AbortController().signal, 20, hang),
  ).rejects.toMatchObject({
    code: 'subscription_timeout',
    retryable: true,
    details: { timeoutMs: 20 },
  });
  // A specific failure that happens to race the deadline keeps its code.
  await expect(
    withSubscriptionDeadline(new AbortController().signal, 20, async (signal) => {
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      throw new MediaError('subscription_invalid_output', 'bad', true);
    }),
  ).rejects.toMatchObject({ code: 'subscription_invalid_output' });
  expect(await withSubscriptionDeadline(new AbortController().signal, 1000, async () => 'ok')).toBe(
    'ok',
  );
});
it('never raises an unhandled rejection when an early release fails', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'credential-test-')));
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    const release = await acquireCredentialLock(home, new AbortController().signal);
    race.failRemove = true;
    void release();
    await delay(20);
    // The final awaited release still observes the failure.
    await expect(release()).rejects.toThrow('EIO');
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    race.failRemove = false;
    process.off('unhandledRejection', unhandled);
    await rm(home, { recursive: true, force: true });
  }
});
