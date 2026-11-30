import { spawn, type ChildProcess } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { RTCPeerConnection, MediaStreamTrack } from 'werift';
import {
  MediaError,
  type AdapterContext,
  type Artifact,
  type ChunkOutput,
} from '@media-ingest/sdk';
import type { CodexAudioOptions } from './codex-audio.js';
import { startCodexAppServer } from './codex-app-server.js';
import { mediaInputPolicy } from './media-input.js';
import { deadlineExpired } from './subscription-runtime.js';

const maxOutputBytes = 4 * 1024 * 1024;
/** Audio flushes voice detection after the stream; then the transcript must stay quiet this long. */
const trailingMs = 5000;
const quietMs = 3000;
/**
 * How long after the stream ends a speech turn may still be waiting for its final text. Late
 * finals arrived 6–9 s after the stream under concurrent sessions; a turn that never finalizes
 * fails retryable instead of saving a chunk without its words.
 */
const finalizationMs = 60_000;
/**
 * Nothing links a `turn.created` to its transcript item, and Codex may open turns that never
 * produce input text (an assistant turn or a voice-detection false start). Once some text is
 * final, an unmatched turn therefore only delays completion by this grace, which still covers
 * the observed late finals; a session with turns but no text at all keeps the longer wait.
 */
const partialGraceMs = 15_000;
/** A WebRTC `disconnected` state can recover; give it this long before failing. */
const disconnectGraceMs = 5000;

const realtimeError = (
  code: string,
  message: string,
  retryable = true,
  details?: Record<string, number>,
) => new MediaError(code, message, retryable, { provider: 'codex', ...details });

/** Only finalized input transcription events are authoritative; assistant deltas are ignored. */
export class CodexTranscript {
  private readonly items = new Map<string, { startMs: number; endMs: number; text: string }>();
  constructor(private readonly durationMs: number) {}
  add(event: unknown): boolean {
    const value = event as {
      type?: string;
      start_ms?: number;
      end_ms?: number;
      item?: { id?: string; text?: string };
    };
    if (value?.type !== 'input_transcript.added') return false;
    const { start_ms: startMs, end_ms: endMs, item } = value;
    if (
      !item?.id ||
      typeof item.text !== 'string' ||
      !Number.isFinite(startMs) ||
      !Number.isFinite(endMs) ||
      startMs! < 0 ||
      endMs! < startMs!
    )
      throw realtimeError(
        'subscription_invalid_output',
        'Codex returned invalid or out-of-bounds transcript timestamps',
      );
    const next = { startMs: startMs!, endMs: endMs!, text: item.text };
    const prior = this.items.get(item.id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(next))
      throw realtimeError(
        'subscription_invalid_output',
        'Codex returned conflicting transcript item',
      );
    this.items.set(item.id, next);
    return !prior;
  }
  /** Distinct transcript items that have final text. */
  get finalized(): number {
    return this.items.size;
  }
  /**
   * Without any detected speech turn an empty transcript means the clip has no speech, such as
   * room tone or music. After a turn, missing words remain an error.
   */
  result(speechDetected = true): ChunkOutput {
    const segments = [...this.items.values()].sort(
      (a, b) => a.startMs - b.startMs || a.endMs - b.endMs,
    );
    const text = segments
      .map((s) => s.text)
      .join('')
      .trim();
    if (!text && !speechDetected)
      return { text: '', segments: [], timeRanges: [], detectedLanguage: null };
    if (!text)
      throw realtimeError(
        'subscription_invalid_output',
        'Codex returned an empty audio transcript',
      );
    return {
      text,
      segments: segments
        .filter((segment) => segment.startMs <= this.durationMs)
        .map((segment) => ({ ...segment, endMs: Math.min(segment.endMs, this.durationMs) })),
      timeRanges: [],
      detectedLanguage: null,
    };
  }
}

export async function streamAudio(
  artifact: Artifact,
  context: AdapterContext,
  options: CodexAudioOptions,
  workspace: string,
  env: NodeJS.ProcessEnv,
  durationMs: number,
  hooks: { connected?: () => void } = {},
): Promise<ChunkOutput> {
  const peer = new RTCPeerConnection({ iceServers: [] });
  // Bundling drops one gathered ICE transport from the peer; its sockets still need closing.
  const iceConnections = new Set<{ close(): Promise<void> }>();
  const track = new MediaStreamTrack({ kind: 'audio' });
  peer.addTrack(track);
  const channel = peer.createDataChannel('oai-events');
  const socket = createSocket('udp4');
  const transcript = new CodexTranscript(durationMs);
  let server: ChildProcess | undefined;
  let encoder: ChildProcess | undefined;
  let settled = false;
  let lastTranscript = Date.now();
  let speechTurns = 0;
  let outputBytes = 0;
  let completionTimer: ReturnType<typeof setInterval> | undefined;
  let disconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectResult: (error: Error) => void = () => {};
  let resolveResult: (output: ChunkOutput) => void = () => {};
  const result = new Promise<ChunkOutput>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // Attach a rejection handler while asynchronous WebRTC setup is in flight.
  void result.catch(() => {});
  const turns = () => ({ speechTurns, finalizedTurns: transcript.finalized });
  /** Every failure is a service error; an unexpected one keeps only its class name. */
  const fail = (error: unknown) => {
    if (!settled) {
      settled = true;
      rejectResult(
        error instanceof MediaError
          ? error
          : new MediaError('subscription_failed', 'Codex audio failed', true, {
              provider: 'codex',
              errorName: error instanceof Error ? error.name : 'UnknownError',
            }),
      );
    }
  };
  // The caller owns the one deadline; its expiry is a timeout, anything else a cancellation.
  const abort = () =>
    fail(
      deadlineExpired(context.signal)
        ? realtimeError(
            'subscription_timeout',
            speechTurns > transcript.finalized
              ? 'Codex audio did not finalize every speech turn before the deadline'
              : 'Codex audio exceeded its deadline',
            true,
            turns(),
          )
        : realtimeError('subscription_aborted', 'Codex audio aborted'),
    );
  const countOutput = (bytes: number) => {
    outputBytes += bytes;
    if (outputBytes > maxOutputBytes)
      throw realtimeError(
        'subscription_output_too_large',
        'Codex audio output limit exceeded',
        false,
      );
  };

  try {
    context.signal.addEventListener('abort', abort, { once: true });
    if (context.signal.aborted) abort();
    socket.on('error', fail);
    socket.on('message', (packet) => {
      if (!settled) {
        try {
          track.writeRtp(packet);
        } catch (error) {
          fail(error);
        }
      }
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, '127.0.0.1', () => {
        socket.removeListener('error', reject);
        resolve();
      });
    });
    channel.onMessage.subscribe((raw) => {
      if (settled) return;
      try {
        const text = raw.toString();
        countOutput(Buffer.byteLength(text));
        let event;
        try {
          event = JSON.parse(text);
        } catch {
          throw realtimeError('subscription_invalid_output', 'Codex sent an unreadable event');
        }
        if (event?.type === 'error')
          throw realtimeError('subscription_unavailable', 'Codex realtime transcription error');
        // Codex opens a turn when its voice detection hears speech.
        if (event.type === 'turn.created') speechTurns++;
        if (transcript.add(event)) lastTranscript = Date.now();
      } catch (error) {
        fail(error);
      }
    });
    peer.connectionStateChange.subscribe((state) => {
      if (settled) return;
      const lost = () =>
        fail(realtimeError('subscription_unavailable', 'Codex audio connection lost'));
      if (state === 'disconnected') {
        disconnectTimer ??= setTimeout(lost, disconnectGraceMs);
        return;
      }
      clearTimeout(disconnectTimer);
      disconnectTimer = undefined;
      if (state === 'failed' || state === 'closed') {
        lost();
        return;
      }
      if (state !== 'connected' || encoder) return;
      hooks.connected?.();
      const address = socket.address();
      if (typeof address === 'string') {
        fail(realtimeError('subscription_failed', 'Invalid local audio socket'));
        return;
      }
      encoder = spawn(
        options.ffmpegPath ?? 'ffmpeg',
        [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-re',
          ...mediaInputPolicy,
          '-i',
          artifact.uri,
          '-vn',
          '-af',
          'apad=pad_dur=3',
          '-ar',
          '48000',
          '-ac',
          '2',
          '-c:a',
          'libopus',
          '-payload_type',
          '96',
          '-f',
          'rtp',
          `rtp://127.0.0.1:${address.port}`,
        ],
        { cwd: workspace, env, detached: ownGroup, stdio: ['ignore', 'ignore', 'pipe'] },
      );
      encoder.on('error', () =>
        fail(realtimeError('subscription_configuration', 'Audio encoder could not start', false)),
      );
      encoder.stderr?.on('data', (data: Buffer) => {
        try {
          countOutput(data.length);
        } catch (error) {
          fail(error);
        }
      });
      encoder.on('exit', (code) => {
        if (settled) return;
        if (code !== 0) {
          fail(realtimeError('subscription_failed', 'Audio encoder failed'));
          return;
        }
        const finishedAt = Date.now();
        completionTimer = setInterval(() => {
          // A disconnected peer is silent, not quiet: its pending events arrive after it
          // reconnects, or the disconnect timer fails the attempt.
          if (settled || disconnectTimer) return;
          const sinceEnd = Date.now() - finishedAt;
          // Trailing silence flushes VAD. Wait for a quiet transcript window after all audio is
          // sent, and for final text from every speech turn Codex opened.
          if (sinceEnd < trailingMs || Date.now() - lastTranscript < quietMs) return;
          const unmatched =
            speechTurns > transcript.finalized &&
            !(transcript.finalized > 0 && sinceEnd >= trailingMs + partialGraceMs);
          if (unmatched) {
            if (sinceEnd >= trailingMs + finalizationMs)
              fail(
                realtimeError(
                  'subscription_timeout',
                  'Codex audio did not finalize every speech turn',
                  true,
                  turns(),
                ),
              );
            return;
          }
          try {
            const output = transcript.result(speechTurns > 0);
            settled = true;
            resolveResult(output);
          } catch (error) {
            fail(error);
          }
        }, 100);
      });
    });
    await Promise.race([
      (async () => {
        await peer.setLocalDescription(await peer.createOffer());
        for (const transport of peer.iceTransports) iceConnections.add(transport.connection);
      })(),
      result,
    ]);
    if (settled) return await result;
    server = startCodexAppServer(
      options.codexPath ?? 'codex',
      workspace,
      env,
      peer.localDescription!.sdp,
      {
        acceptAnswer: (sdp) => peer.setRemoteDescription({ type: 'answer', sdp }),
        finished: () => settled,
        countOutput,
        fail,
      },
    );
    return await result;
  } finally {
    settled = true;
    context.signal.removeEventListener('abort', abort);
    clearTimeout(disconnectTimer);
    clearInterval(completionTimer);
    try {
      socket.close();
    } catch {
      /* Socket may already be closed after setup failure. */
    }
    track.stop();
    await Promise.all([stopProcess(encoder), stopProcess(server), closePeer(peer, iceConnections)]);
  }
}

/** Cleanup never throws: a stalled shutdown must not discard a finished transcript. */
async function closePeer(
  peer: RTCPeerConnection,
  iceConnections: Set<{ close(): Promise<void> }>,
): Promise<void> {
  for (const transport of peer.iceTransports) iceConnections.add(transport.connection);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closed = await Promise.race([
    peer.close().then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), 2000);
    }),
  ]);
  clearTimeout(timer);
  if (!closed)
    // Graceful SCTP shutdown stalled or failed; stop the underlying socket transports directly.
    await bounded(
      Promise.allSettled(
        [...peer.dtlsTransports, ...peer.iceTransports].map((transport) => transport.stop()),
      ),
    );
  // ICE connections own the gathered UDP sockets; closing an already closed one is harmless.
  await bounded(Promise.allSettled([...iceConnections].map((connection) => connection.close())));
}

async function bounded(work: Promise<unknown>, ms = 2000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

/** Children lead their own process group, so stopping them also stops what they spawned. */
const ownGroup = process.platform !== 'win32';

/**
 * Stops a child and its process group: SIGTERM, then SIGKILL after one second. `codex` is a Node
 * launcher for a native binary, so signalling only the leader could orphan the binary. Waiting is
 * bounded because a descendant holding the leader's pipes would otherwise delay cleanup forever.
 */
async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  const pid = child?.pid;
  if (!child || pid === undefined) return;
  const signal = (name: NodeJS.Signals) => {
    try {
      if (ownGroup) process.kill(-pid, name);
      else child.kill(name);
    } catch {
      /* The group has already exited. */
    }
  };
  if (child.exitCode !== null || child.signalCode !== null) {
    // The leader exited by itself; descendants may still hold its group.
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
