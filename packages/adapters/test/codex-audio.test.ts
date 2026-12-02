import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  spawn: vi.fn(),
  peer: undefined as any,
  socket: undefined as any,
  release: vi.fn(async () => {}),
  // A plain function: a spy observes returned promises and would hide an unhandled rejection.
  plainRelease: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('../src/subscription-runtime.js', async (original) => ({
  ...(await original<typeof import('../src/subscription-runtime.js')>()),
  acquireCredentialLock: async () => mocks.plainRelease ?? mocks.release,
  subscriptionEnvironment: () => ({ PATH: '/bin' }),
  runSubscriptionProcess: mocks.run,
}));
vi.mock(import('node:child_process'), async (original) => ({
  ...(await original()),
  spawn: mocks.spawn,
}));
vi.mock('node:dgram', () => ({
  createSocket: () => {
    const socket = new EventEmitter() as any;
    socket.bind = (_p: number, _a: string, cb: () => void) => cb();
    socket.address = () => ({ port: 12345 });
    socket.close = vi.fn();
    mocks.socket = socket;
    return socket;
  },
}));
vi.mock('werift', () => ({
  MediaStreamTrack: class {
    writeRtp = vi.fn();
    stop = vi.fn();
  },
  RTCPeerConnection: class {
    localDescription = { sdp: 'offer' };
    connected: ((state: string) => void) | undefined;
    receive: ((raw: Buffer) => void) | undefined;
    connectionStateChange = {
      subscribe: (fn: (state: string) => void) => {
        this.connected = fn;
      },
    };
    addTrack() {}
    // Two transports are gathered; bundling leaves the peer listing only one.
    gathered = [
      { connection: { close: vi.fn(async () => {}) } },
      { connection: { close: vi.fn(async () => {}) } },
    ];
    iceTransports: any[] = [];
    constructor() {
      mocks.peer = this;
    }
    createDataChannel() {
      return {
        onMessage: {
          subscribe: (fn: (raw: Buffer) => void) => {
            this.receive = fn;
          },
        },
      };
    }
    async createOffer() {
      return { type: 'offer', sdp: 'offer' };
    }
    async setLocalDescription() {
      this.iceTransports = [...this.gathered];
    }
    async setRemoteDescription() {
      this.iceTransports = [this.gathered[0]];
      this.connected?.('connected');
    }
    close = vi.fn(async () => {});
  },
}));

import { CodexTranscript, transcribeCodexAudio } from '../src/codex-audio.js';
const event = (id: string, text: string, start_ms = 0, end_ms = 100) => ({
  type: 'input_transcript.added',
  start_ms,
  end_ms,
  item: { id, text },
});
const artifact = { uri: '/tmp/clip.wav', fileName: 'clip.wav', fingerprint: 'a' };
const options = { codexHome: '/tmp/dedicated-codex' };
function fixture(account = 'chatgpt') {
  mocks.run.mockImplementation(async (_path: string, args: string[]) => ({
    stdout: args[0] === '--version' ? 'codex-cli 0.173.0' : '{"format":{"duration":"1"}}',
    stderr: '',
  }));
  const children: any[] = [];
  // Children lead their own process group; group signals reach the fake child with that PID.
  vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
    const child = children.find((candidate) => candidate.pid === -pid);
    if (!child) throw new Error('unexpected process signal');
    child.kill(signal);
    return true;
  });
  mocks.spawn.mockImplementation((_path: string, args: string[], spawnOptions: any) => {
    const child = new EventEmitter() as any;
    child.spawnOptions = spawnOptions;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.pid = 90_000 + children.length;
    child.signalCode = null;
    child.kill = vi.fn((signal: string) => {
      if (child.signalCode) return true;
      child.signalCode = signal;
      child.emit('exit', null, signal);
      child.emit('close');
      return true;
    });
    children.push(child);
    if (args[0] === 'app-server')
      child.stdin.on('data', (raw: Buffer) => {
        const msg = JSON.parse(raw.toString());
        if (msg.id === 0) child.stdout.write('{"id":0,"result":{}}\n');
        if (msg.id === 1)
          child.stdout.write(
            JSON.stringify({ id: 1, result: { account: { type: account } } }) + '\n',
          );
        if (msg.id === 2) child.stdout.write('{"id":2,"result":{"thread":{"id":"thread"}}}\n');
        if (msg.id === 3)
          child.stdout.write('{"method":"thread/realtime/started","params":{"sdp":"answer"}}\n');
      });
    return child;
  });
  return children;
}
function expectGroupsStopped(children: any[]) {
  for (const child of children) {
    expect(child.spawnOptions.detached).toBe(true);
    expect(process.kill).toHaveBeenCalledWith(-child.pid, 'SIGTERM');
    expect(child.kill.mock.calls[0]).toEqual(['SIGTERM']);
  }
}
async function started(children: any[], count = 2) {
  await vi.waitFor(() => expect(children).toHaveLength(count));
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
describe('Codex transcript normalization', () => {
  it('sorts reordered final items, deduplicates, and ignores deltas', () => {
    const result = new CodexTranscript(1000);
    result.add(event('b', ' world', 300, 500));
    result.add(event('a', 'Hello', 0, 200));
    expect(result.add(event('a', 'Hello', 0, 200))).toBe(false);
    result.add({ type: 'turn.delta', text: 'DUPLICATE' });
    expect(result.result().text).toBe('Hello world');
    expect(result.result().segments.map((s) => s.startMs)).toEqual([0, 300]);
  });
  it('rejects empty, conflicting and malformed transcripts', () => {
    const result = new CodexTranscript(1000);
    expect(() => result.result()).toThrow('empty');
    expect(() => result.result(true)).toThrow('empty');
    // Without a detected speech turn, the clip simply has no speech.
    expect(result.result(false)).toEqual({
      text: '',
      segments: [],
      timeRanges: [],
      detectedLanguage: null,
    });
    result.add(event('a', 'Hi'));
    expect(() => result.add(event('a', 'Bye'))).toThrow('conflicting');
    expect(() => result.add(event('c', 'x', -1, 100))).toThrow('timestamps');
    expect(() => result.add({ type: 'input_transcript.added' })).toThrow('timestamps');
  });
  it('preserves words beyond the clip while bounding intersecting timestamps', () => {
    const result = new CodexTranscript(2635);
    result.add(event('a', 'The bicycle', 0, 2800));
    result.add(event('b', ' is outside.', 2800, 3000));
    expect(result.result()).toMatchObject({
      text: 'The bicycle is outside.',
      segments: [{ startMs: 0, endMs: 2635, text: 'The bicycle' }],
    });
  });
});
describe('Codex realtime lifecycle', () => {
  it('checks native account and fails closed before starting encoder', async () => {
    const children = fixture('apiKey');
    await expect(
      transcribeCodexAudio(artifact, { signal: new AbortController().signal } as any, options),
    ).rejects.toThrow('subscription login');
    expect(children).toHaveLength(1);
    expect(children[0].kill).toHaveBeenCalled();
    expect(mocks.peer.close).toHaveBeenCalled();
    expect(mocks.socket.close).toHaveBeenCalled();
  });
  it('aborts stream and kills encoder, server and peer', async () => {
    const children = fixture();
    const controller = new AbortController();
    const pending = transcribeCodexAudio(artifact, { signal: controller.signal } as any, options);
    const assertion = expect(pending).rejects.toThrow('aborted');
    await started(children);
    controller.abort();
    await assertion;
    expectGroupsStopped(children);
    expect(mocks.peer.close).toHaveBeenCalled();
    expect(mocks.socket.close).toHaveBeenCalled();
  });
  it('rejects encoder failure even after receiving a partial transcript', async () => {
    const children = fixture();
    const pending = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    );
    const assertion = expect(pending).rejects.toThrow('encoder failed');
    await started(children);
    mocks.peer.receive(Buffer.from(JSON.stringify(event('a', 'partial'))));
    children[1].emit('exit', 1);
    await assertion;
  });
  it('rejects realtime failure and oversized output without returning partial text', async () => {
    const children = fixture();
    const pending = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    );
    const assertion = expect(pending).rejects.toThrow('terminated');
    await started(children);
    mocks.peer.receive(Buffer.from(JSON.stringify(event('a', 'partial'))));
    children[0].stdout.write('{"method":"thread/realtime/error","params":{}}\n');
    await assertion;
    const next = fixture();
    const overflow = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    );
    const rejected = expect(overflow).rejects.toThrow('output limit');
    await started(next);
    next[0].stdout.write(Buffer.alloc(4 * 1024 * 1024));
    await rejected;
  });
  it('returns settled final input transcript after successful audio flush', async () => {
    const children = fixture();
    const pending = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    );
    await started(children);
    vi.useFakeTimers();
    mocks.peer.receive(Buffer.from(JSON.stringify(event('a', 'Hello'))));
    children[1].emit('exit', 0);
    await vi.advanceTimersByTimeAsync(5100);
    vi.useRealTimers();
    expect(await pending).toMatchObject({
      text: 'Hello',
      provenance: { transcription: { provider: 'codex', protocol: 'realtime-v3', model: null } },
    });
    expectGroupsStopped(children);
    for (const transport of mocks.peer.gathered)
      expect(transport.connection.close).toHaveBeenCalled();
  });
  it('keeps a finished transcript when shutdown stalls and kills groups ignoring SIGTERM', async () => {
    const children = fixture();
    const pending = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    );
    await started(children);
    const server = children[0];
    server.kill.mockImplementation((signal: string) => {
      if (signal !== 'SIGKILL' || server.signalCode) return true;
      server.signalCode = signal;
      server.emit('exit', null, signal);
      return true;
    });
    mocks.peer.close.mockImplementation(() => new Promise(() => {}));
    const dtls = { stop: vi.fn(async () => {}) };
    mocks.peer.dtlsTransports = [dtls];
    mocks.peer.iceTransports[0].stop = vi.fn(async () => {});
    vi.useFakeTimers();
    mocks.peer.receive(Buffer.from(JSON.stringify(event('a', 'Hello'))));
    children[1].emit('exit', 0);
    await vi.advanceTimersByTimeAsync(5100 + 5000);
    expect(await pending).toMatchObject({ text: 'Hello' });
    expect(server.kill.mock.calls.map((call: string[]) => call[0])).toEqual([
      'SIGTERM',
      'SIGKILL',
      'SIGKILL',
    ]);
    expect(dtls.stop).toHaveBeenCalled();
    expect(mocks.peer.iceTransports[0].stop).toHaveBeenCalled();
    for (const transport of mocks.peer.gathered)
      expect(transport.connection.close).toHaveBeenCalled();
  });
  it('releases the credential lock once connected and returns no text for speechless audio', async () => {
    const children = fixture();
    const pending = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    );
    await started(children);
    // The session is live and the encoder still streams; other chunks may start their sessions.
    expect(mocks.release).toHaveBeenCalled();
    vi.useFakeTimers();
    children[1].emit('exit', 0);
    await vi.advanceTimersByTimeAsync(5100);
    vi.useRealTimers();
    expect(await pending).toMatchObject({ text: '', segments: [] });

    const heard = fixture();
    const missing = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    );
    // A turn without final text keeps the session waiting, then fails retryable.
    const rejected = expect(missing).rejects.toMatchObject({
      code: 'subscription_timeout',
      retryable: true,
      details: { speechTurns: 1, finalizedTurns: 0 },
    });
    await started(heard);
    vi.useFakeTimers();
    mocks.peer.receive(Buffer.from(JSON.stringify({ type: 'turn.created', turn: {} })));
    heard[1].emit('exit', 0);
    await vi.advanceTimersByTimeAsync(5100 + 59_000);
    expect(mocks.peer.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1100);
    vi.useRealTimers();
    await rejected;
  });
  it('waits for the final text of every opened speech turn before resolving', async () => {
    const children = fixture();
    let settled = false;
    const pending = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    ).finally(() => {
      settled = true;
    });
    await started(children);
    vi.useFakeTimers();
    const turn = Buffer.from(JSON.stringify({ type: 'turn.created', turn: {} }));
    mocks.peer.receive(turn);
    mocks.peer.receive(Buffer.from(JSON.stringify(event('a', 'First.', 0, 400))));
    mocks.peer.receive(turn);
    children[1].emit('exit', 0);
    // The quiet window has long passed, but the second turn has no final text yet.
    await vi.advanceTimersByTimeAsync(8000);
    expect(settled).toBe(false);
    mocks.peer.receive(Buffer.from(JSON.stringify(event('b', ' Second.', 500, 900))));
    await vi.advanceTimersByTimeAsync(2000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1100);
    vi.useRealTimers();
    expect(await pending).toMatchObject({ text: 'First. Second.' });
  });
  it('keeps finalized text when an extra turn never produces input text', async () => {
    const children = fixture();
    let settled = false;
    const pending = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    ).finally(() => {
      settled = true;
    });
    await started(children);
    vi.useFakeTimers();
    const turn = Buffer.from(JSON.stringify({ type: 'turn.created', turn: {} }));
    mocks.peer.receive(turn);
    mocks.peer.receive(Buffer.from(JSON.stringify(event('a', 'Only words.', 0, 400))));
    // An assistant turn or a false start: no input transcript ever follows it.
    mocks.peer.receive(turn);
    children[1].emit('exit', 0);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1200);
    vi.useRealTimers();
    expect(await pending).toMatchObject({ text: 'Only words.' });
  });
  it('does not complete while the peer is disconnected', async () => {
    const children = fixture();
    let settled = false;
    const pending = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    ).finally(() => {
      settled = true;
    });
    await started(children);
    vi.useFakeTimers();
    mocks.peer.receive(Buffer.from(JSON.stringify({ type: 'turn.created', turn: {} })));
    mocks.peer.receive(Buffer.from(JSON.stringify(event('a', 'Before.', 0, 400))));
    children[1].emit('exit', 0);
    await vi.advanceTimersByTimeAsync(1000);
    mocks.peer.connected('disconnected');
    // The quiet window passes inside the disconnect grace; silence here is not quiet.
    await vi.advanceTimersByTimeAsync(4500);
    expect(settled).toBe(false);
    mocks.peer.connected('connected');
    mocks.peer.receive(Buffer.from(JSON.stringify(event('b', ' After.', 500, 900))));
    await vi.advanceTimersByTimeAsync(4000);
    vi.useRealTimers();
    expect(await pending).toMatchObject({ text: 'Before. After.' });
  });
  it('lets a disconnected peer recover briefly, then fails retryable', async () => {
    const children = fixture();
    const pending = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    );
    await started(children);
    vi.useFakeTimers();
    mocks.peer.connected('disconnected');
    await vi.advanceTimersByTimeAsync(4000);
    mocks.peer.connected('connected');
    await vi.advanceTimersByTimeAsync(2000);
    mocks.peer.receive(Buffer.from(JSON.stringify(event('a', 'Hello'))));
    mocks.peer.connected('disconnected');
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'subscription_unavailable',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(5100);
    vi.useRealTimers();
    await rejected;
    expect(children).toHaveLength(2);
  });
  it('reports the operation deadline as a timeout, not a cancellation', async () => {
    const children = fixture();
    // The caller's deadline arrives as a timeout reason on the context signal.
    const timed = transcribeCodexAudio(
      artifact,
      { signal: AbortSignal.timeout(300) } as any,
      options,
    );
    const assertion = expect(timed).rejects.toMatchObject({
      code: 'subscription_timeout',
      retryable: true,
      message: 'Codex audio exceeded its deadline',
    });
    await started(children);
    await assertion;
  });
  it('turns protocol failures into specific service errors', async () => {
    const children = fixture();
    const pending = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    );
    const assertion = expect(pending).rejects.toMatchObject({
      code: 'subscription_invalid_output',
      retryable: true,
      message: 'Codex sent an unreadable event',
    });
    await started(children);
    mocks.peer.receive(Buffer.from('{not json'));
    await assertion;
    const next = fixture();
    const errored = transcribeCodexAudio(
      artifact,
      { signal: new AbortController().signal } as any,
      options,
    );
    const failed = expect(errored).rejects.toMatchObject({
      code: 'subscription_unavailable',
      retryable: true,
    });
    await started(next);
    mocks.peer.receive(Buffer.from(JSON.stringify({ type: 'error' })));
    await failed;
  });
  it('rejects incompatible versions and oversized clips before network setup', async () => {
    fixture();
    mocks.run
      .mockResolvedValueOnce({ stdout: '{"format":{"duration":"1"}}', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'lavfi.astats.Overall.Peak_level=-90.3', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'codex-cli 9.0.0', stderr: '' });
    await expect(
      transcribeCodexAudio(artifact, { signal: new AbortController().signal } as any, options),
    ).rejects.toThrow('0.173.0');
    expect(mocks.spawn).not.toHaveBeenCalled();
    mocks.run.mockResolvedValueOnce({ stdout: '{"format":{"duration":"61"}}', stderr: '' });
    await expect(
      transcribeCodexAudio(artifact, { signal: new AbortController().signal } as any, options),
    ).rejects.toThrow('60000');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it('uses the canonical clip duration and survives a failing early lock release', async () => {
    const children = fixture();
    // Each call rejects anew, so a release without a handler would be an unhandled rejection.
    let releases = 0;
    mocks.plainRelease = () => (releases++, Promise.reject(new Error('lock volume')));
    const pending = transcribeCodexAudio(
      { ...artifact, durationMs: 60_000 },
      { signal: new AbortController().signal } as any,
      options,
    );
    const rejected = expect(pending).rejects.toThrow('lock volume');
    await started(children);
    vi.useFakeTimers();
    children[1].emit('exit', 0);
    await vi.advanceTimersByTimeAsync(5100);
    vi.useRealTimers();
    await rejected;
    mocks.plainRelease = undefined;
    expect(releases).toBe(2);
    // A clip at exactly 60 s is not re-probed, so encoder padding cannot push it over the limit.
    expect(mocks.run.mock.calls.map(([binary]) => binary)).not.toContain('ffprobe');
  });
});
