/**
 * Runs a background task one pass at a time. A trigger during a pass schedules exactly one more
 * pass, so a completion that lands mid-pass is never missed and concurrent triggers coalesce.
 */
export function coalescedTask(task: () => Promise<unknown>, onError: (error: unknown) => void) {
  let running: Promise<void> | undefined;
  let again = false;
  const run = async () => {
    do {
      again = false;
      try {
        await task();
      } catch (error) {
        onError(error);
      }
    } while (again);
    running = undefined;
  };
  return {
    trigger(): void {
      if (running) {
        again = true;
        return;
      }
      running = run();
    },
    /** Resolves once no pass is running. */
    async settled(): Promise<void> {
      while (running) await running;
    },
  };
}

/** Repeats a bounded batch while it reports a full batch, so a backlog clears in one pass. */
export function drainAll(batch: () => Promise<number>, batchSize: number) {
  return async () => {
    while ((await batch()) >= batchSize);
  };
}

export interface MaintenanceOptions {
  /** Releases server uploads whose jobs have all completed. */
  cleanUploads: () => Promise<unknown>;
  /** Deletes expired terminal job records. */
  expireJobs: () => Promise<unknown>;
  /** Deletes expired authentication entries. */
  pruneAuth: () => Promise<unknown>;
  /** Deletes article frames whose job left no retained result. */
  sweepFrames?: () => Promise<unknown>;
  sweepEvidence: () => Promise<unknown>;
  /** Period of the fallback pass that runs every task. */
  intervalMs: number;
  /** Receives the failed task and its error; log it with `operationalErrorLog`. */
  onError: (task: 'uploads' | 'jobs' | 'auth' | 'frames' | 'evidence', error: unknown) => void;
}

/**
 * Database housekeeping that stays quiet while the service is idle. Upload cleanup runs when the
 * workers go idle (startup, after jobs, after submissions and on their fallback poll). Every task
 * also runs at startup and on one rare shared timer, so a scale-to-zero database is not kept awake.
 */
export function startMaintenance(options: MaintenanceOptions) {
  const uploads = coalescedTask(options.cleanUploads, (error) => options.onError('uploads', error));
  const jobs = coalescedTask(options.expireJobs, (error) => options.onError('jobs', error));
  const auth = coalescedTask(options.pruneAuth, (error) => options.onError('auth', error));
  const frames = coalescedTask(options.sweepFrames ?? (async () => {}), (error) =>
    options.onError('frames', error),
  );
  const evidence = coalescedTask(options.sweepEvidence, (error) =>
    options.onError('evidence', error),
  );
  const tasks = [uploads, jobs, auth, frames, evidence];
  const runAll = () => {
    for (const task of tasks) task.trigger();
  };
  runAll();
  const timer = setInterval(runAll, options.intervalMs);
  timer.unref?.();
  return {
    /** Workers found the queue empty; a completed job may have released an upload. */
    workersIdle: () => uploads.trigger(),
    async stop(): Promise<void> {
      clearInterval(timer);
      await Promise.all(tasks.map((task) => task.settled()));
    },
  };
}
