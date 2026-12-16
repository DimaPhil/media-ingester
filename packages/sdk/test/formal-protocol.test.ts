import { describe, expect, it } from 'vitest';
import { MAX_INTERRUPTED_ATTEMPTS } from '../src/index.js';

/**
 * Exhaustive explicit-state BFS model checker for the two concurrency-critical protocols:
 *   1. Multi-worker durable job lease fencing & crash recovery (ADRs 0003, 0016; formal/JobLease.tla)
 *   2. Upload retention lifecycle with shared inputs, reuploads & expiry (ADRs 0006, 0007)
 *
 * Unlike randomized tests, this explores 100% of the reachable finite state space and verifies
 * safety invariants on every state/transition and liveness (reachability of terminal goals)
 * from every non-terminal state.
 */

interface LeaseState {
  status: 'queued' | 'running' | 'completed' | 'failed';
  leaseToken: number; // 0 = none, 1..MAX_EPOCH = active token
  leaseExpired: boolean;
  epoch: number;
  planSaved: boolean;
  chunksMask: number; // bitmask for 2 chunks: 0..3
  interrupted: number;
  resultArchived: boolean;
  w0Token: number;
  w1Token: number;
}

const MAX_EPOCH = 5;
const ALL_CHUNKS_MASK = 0b11;

function leaseKey(s: LeaseState): string {
  return `${s.status}|${s.leaseToken}|${s.leaseExpired ? 1 : 0}|${s.epoch}|${s.planSaved ? 1 : 0}|${s.chunksMask}|${s.interrupted}|${s.resultArchived ? 1 : 0}|${s.w0Token}|${s.w1Token}`;
}

function holdsLiveFence(s: LeaseState, worker: 0 | 1): boolean {
  const token = worker === 0 ? s.w0Token : s.w1Token;
  return s.status === 'running' && !s.leaseExpired && token !== 0 && token === s.leaseToken;
}

function leaseSuccessors(
  s: LeaseState,
): Array<{ action: string; next: LeaseState; writer?: 0 | 1 }> {
  const out: Array<{ action: string; next: LeaseState; writer?: 0 | 1 }> = [];
  // 1. Lease expiry while running
  if (s.status === 'running' && !s.leaseExpired) {
    out.push({ action: 'expireLease', next: { ...s, leaseExpired: true } });
  }
  // 2. Claim by worker 0 or worker 1 (queued, or expired running).
  // Matches real Claim + JobWorker: claiming an expired job that already hit MAX_INTERRUPTED_ATTEMPTS
  // still succeeds so the worker can durably transition it to `failed (attempts_exhausted)` -> `retry`.
  if (
    (s.status === 'queued' || (s.status === 'running' && s.leaseExpired)) &&
    s.epoch < MAX_EPOCH
  ) {
    const nextInterrupted =
      s.status === 'running'
        ? Math.min(MAX_INTERRUPTED_ATTEMPTS, s.interrupted + 1)
        : s.interrupted;
    const nextEpoch = s.epoch + 1;
    for (const worker of [0, 1] as const) {
      out.push({
        action: `claim(w${worker})`,
        next: {
          ...s,
          status: 'running',
          leaseToken: nextEpoch,
          leaseExpired: false,
          epoch: nextEpoch,
          interrupted: nextInterrupted,
          ...(worker === 0 ? { w0Token: nextEpoch } : { w1Token: nextEpoch }),
        },
      });
    }
  }
  // 3. Fenced writes attempted by either worker (only live fence holder succeeds)
  for (const worker of [0, 1] as const) {
    if (!holdsLiveFence(s, worker)) continue;
    // If interrupted reached MAX_INTERRUPTED_ATTEMPTS, worker must fail with attempts_exhausted.
    if (s.interrupted >= MAX_INTERRUPTED_ATTEMPTS) {
      out.push({
        action: `failExhausted(w${worker})`,
        writer: worker,
        next: { ...s, status: 'failed', leaseToken: 0, leaseExpired: false },
      });
      continue;
    }
    if (!s.planSaved) {
      out.push({
        action: `savePlan(w${worker})`,
        writer: worker,
        next: { ...s, planSaved: true, interrupted: 0 },
      });
    }
    if (s.planSaved) {
      for (const bit of [0b01, 0b10]) {
        if ((s.chunksMask & bit) === 0) {
          out.push({
            action: `saveChunk(w${worker},${bit})`,
            writer: worker,
            next: { ...s, chunksMask: s.chunksMask | bit, interrupted: 0 },
          });
        }
      }
      if (s.chunksMask === ALL_CHUNKS_MASK) {
        out.push({
          action: `complete(w${worker})`,
          writer: worker,
          next: {
            ...s,
            status: 'completed',
            leaseToken: 0,
            leaseExpired: false,
            resultArchived: true,
          },
        });
      }
    }
    out.push({
      action: `fail(w${worker})`,
      writer: worker,
      next: { ...s, status: 'failed', leaseToken: 0, leaseExpired: false },
    });
  }
  // 4. A client cancels a queued or running job: it fails and its lease is cleared, so the
  //    running attempt's token no longer fences any write.
  if (s.status === 'queued' || s.status === 'running') {
    out.push({
      action: 'cancel',
      next: { ...s, status: 'failed', leaseToken: 0, leaseExpired: false },
    });
  }
  // 5. Retry a failed job (resets interrupted counter, keeps plan & saved chunks)
  if (s.status === 'failed') {
    out.push({
      action: 'retry',
      next: { ...s, status: 'queued', interrupted: 0, leaseToken: 0, leaseExpired: false },
    });
  }
  return out;
}

describe('formal verification: exhaustive BFS model checking', () => {
  it('proves all safety and liveness properties on 100% of reachable states of the JobLease protocol', () => {
    const initial: LeaseState = {
      status: 'queued',
      leaseToken: 0,
      leaseExpired: false,
      epoch: 0,
      planSaved: false,
      chunksMask: 0,
      interrupted: 0,
      resultArchived: false,
      w0Token: 0,
      w1Token: 0,
    };

    const states = new Map<string, LeaseState>();
    const reverseGraph = new Map<string, string[]>();
    const queue: LeaseState[] = [initial];
    states.set(leaseKey(initial), initial);
    let transitionCount = 0;

    while (queue.length > 0) {
      const state = queue.shift()!;
      const fromKey = leaseKey(state);

      // Safety 1: status === 'running' iff leaseToken !== 0
      expect(state.status === 'running').toBe(state.leaseToken !== 0);
      // Safety 2: at most one worker holds a live fence at any moment
      expect(holdsLiveFence(state, 0) && holdsLiveFence(state, 1)).toBe(false);
      // Safety 3: completed requires saved plan, all chunks, and archived result
      if (state.status === 'completed') {
        expect(state.planSaved).toBe(true);
        expect(state.chunksMask).toBe(ALL_CHUNKS_MASK);
        expect(state.resultArchived).toBe(true);
      }
      // Safety 4: archived result exists iff job is completed
      expect(state.resultArchived).toBe(state.status === 'completed');
      // Safety 5: bounded crash loop
      expect(state.interrupted).toBeLessThanOrEqual(MAX_INTERRUPTED_ATTEMPTS);

      const edges = leaseSuccessors(state);
      // Safety 6: completed is strictly absorbing
      if (state.status === 'completed') expect(edges).toHaveLength(0);

      for (const { action, next, writer } of edges) {
        transitionCount++;
        // Safety 9: after a cancel no worker holds a live fence, so none can write again
        if (action === 'cancel')
          expect(holdsLiveFence(next, 0) || holdsLiveFence(next, 1)).toBe(false);
        // Safety 7: every fenced write is performed strictly by the live fence holder
        if (writer !== undefined) expect(holdsLiveFence(state, writer)).toBe(true);
        // Safety 8: monotonicity of plan, chunks, and archive across all transitions
        if (state.planSaved) expect(next.planSaved).toBe(true);
        expect(next.chunksMask & state.chunksMask).toBe(state.chunksMask);
        if (state.resultArchived) expect(next.resultArchived).toBe(true);

        const toKey = leaseKey(next);
        const rev = reverseGraph.get(toKey) ?? [];
        rev.push(fromKey);
        reverseGraph.set(toKey, rev);
        if (!states.has(toKey)) {
          states.set(toKey, next);
          queue.push(next);
        }
      }
    }

    expect(states.size).toBeGreaterThan(200);
    expect(transitionCount).toBeGreaterThan(500);

    // Liveness check (reverse BFS from completed states): every state with remaining claim budget
    // (epoch < MAX_EPOCH or already holding a live fence) can still reach `completed`.
    const canComplete = new Set<string>();
    const revQueue: string[] = [];
    for (const [k, s] of states) {
      if (s.status === 'completed') {
        canComplete.add(k);
        revQueue.push(k);
      }
    }
    while (revQueue.length > 0) {
      const curr = revQueue.shift()!;
      for (const prev of reverseGraph.get(curr) ?? []) {
        if (!canComplete.has(prev)) {
          canComplete.add(prev);
          revQueue.push(prev);
        }
      }
    }
    for (const [k, s] of states) {
      // States needing an exhausted-fail + retry + reclaim need 2 epochs; all others need at most 1.
      const epochsNeeded =
        s.status === 'completed'
          ? 0
          : s.status === 'running' && !s.leaseExpired && s.interrupted < MAX_INTERRUPTED_ATTEMPTS
            ? 0
            : s.status === 'running' &&
                s.leaseExpired &&
                s.interrupted >= MAX_INTERRUPTED_ATTEMPTS - 1
              ? 2
              : 1;
      if (s.epoch + epochsNeeded <= MAX_EPOCH) expect(canComplete.has(k)).toBe(true);
    }
  });

  it('proves safety and reclamation liveness on 100% of reachable states of the UploadRetention protocol', () => {
    // Models ADR 0006 + ADR 0007: one uploaded file referenced by up to 2 jobs (j0, j1).
    type JobLifecycle = 'none' | 'active' | 'failed' | 'completed' | 'expired_after_fail';
    interface UploadState {
      j0: JobLifecycle;
      j1: JobLifecycle;
      /** Mirrors `upload_retention.reusable_pending` / fresh reupload after prior submission. */
      standaloneProtected: boolean;
      /** A job completed referencing this upload; candidate for deletion when no active/failed remain. */
      hadCompletion: boolean;
      bytesDeleted: boolean;
    }

    const uKey = (s: UploadState) =>
      `${s.j0}|${s.j1}|${s.standaloneProtected ? 1 : 0}|${s.hadCompletion ? 1 : 0}|${s.bytesDeleted ? 1 : 0}`;
    const hasNeedyJob = (s: UploadState) =>
      s.j0 === 'active' || s.j0 === 'failed' || s.j1 === 'active' || s.j1 === 'failed';

    const initial: UploadState = {
      j0: 'none',
      j1: 'none',
      standaloneProtected: true, // fresh standalone upload starts protected until a job submits
      hadCompletion: false,
      bytesDeleted: false,
    };

    const states = new Map<string, UploadState>([[uKey(initial), initial]]);
    const queue: UploadState[] = [initial];

    while (queue.length > 0) {
      const s = queue.shift()!;

      // Safety 1: Never delete bytes while any job is active/failed or while standalone-protected.
      if (s.bytesDeleted) {
        expect(hasNeedyJob(s)).toBe(false);
        expect(s.standaloneProtected).toBe(false);
        expect(s.hadCompletion).toBe(true);
      }

      const nextStates: UploadState[] = [];
      if (!s.bytesDeleted) {
        // Reupload same bytes: restores standalone protection so an in-flight completion won't delete it.
        nextStates.push({ ...s, standaloneProtected: true });
        // Enqueue job 0 or 1 referencing this upload (clears standalone protection: jobs now own it).
        for (const slot of ['j0', 'j1'] as const) {
          if (s[slot] === 'none') {
            nextStates.push({ ...s, [slot]: 'active', standaloneProtected: false });
          } else if (s[slot] === 'active') {
            nextStates.push({ ...s, [slot]: 'completed', hadCompletion: true });
            nextStates.push({ ...s, [slot]: 'failed' });
          } else if (s[slot] === 'failed') {
            nextStates.push({ ...s, [slot]: 'active' }); // retry
            // Expiring a failed job record preserves the upload as a standalone input (ADR 0007).
            nextStates.push({
              ...s,
              [slot]: 'expired_after_fail',
              standaloneProtected: true,
            });
          }
        }
        // Drain deletes bytes iff at least one job completed, no active/failed jobs remain, and not standalone-protected.
        if (s.hadCompletion && !hasNeedyJob(s) && !s.standaloneProtected) {
          nextStates.push({ ...s, bytesDeleted: true });
        }
      }

      for (const next of nextStates) {
        const k = uKey(next);
        if (!states.has(k)) {
          states.set(k, next);
          queue.push(next);
        }
      }
    }

    expect(states.size).toBeGreaterThan(30);
    // Liveness: whenever all referencing jobs completed (none active/failed) and no standalone
    // protection holds, bytes can immediately transition to deleted.
    for (const s of states.values()) {
      if (!s.bytesDeleted && s.hadCompletion && !hasNeedyJob(s) && !s.standaloneProtected) {
        expect(states.has(uKey({ ...s, bytesDeleted: true }))).toBe(true);
      }
    }
  });
});
