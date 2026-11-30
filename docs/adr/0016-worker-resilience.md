# ADR 0016 · Retry transient failures in the worker and survive brief database errors

**Status** Accepted. Amends the lease handling of [ADR 0003](0003-worker-recovery.md) and the lease-loss wake-up of [ADR 0013](0013-idle-database-quiet.md); keeps the error codes of [ADR 0014](0014-agent-facing-errors-and-progress.md).

## Context

A three-hour video is 18 Gemini chunks or about 180 Codex ASR sessions. Providers classify HTTP 429/5xx, network failures and deadlines as retryable, but nothing acted on the flag: the first failing chunk aborted its siblings, discarding their in-flight paid calls, and the job waited for a manual retry that re-resolved and re-downloaded the source. Any heartbeat error, including a connection reset or a Neon compute restart, aborted the attempt although the 60-second lease had two more renewals left. A failed `complete` or `fail` write left the job running with no wake-up scheduled, so it waited for the 30-minute idle poll, and a failed progress-only stage write failed the attempt. Nothing limited automatic reclaims: a job that crashed the process (for example out of memory) was reclaimed first after every restart. Every heartbeat rewrote the whole job document with all chunk outputs, and job reads returned them although no view uses them.

## Decision

**Transient retries.** Source resolution and download, each chunk, synthesis call and translation piece are called again in place after `provider_http_error` (retryable), `provider_unavailable`, `provider_timeout` or retryable `source_unavailable`. A source deadline (`source_timeout`) is not repeated, since the same slow transfer would usually expire again; it fails retryable. Retries continue up to `SdkOptions.providerAttempts` calls (default 3). The wait starts at `retryDelayMs` (default one second), doubles per retry, and is raised to an adapter's `details.retryAfterMs` (HTTP Retry-After), capped at one minute. Output failures (`provider_invalid_output`, `provider_output_truncated`, `invalid_provider_output`) and subscription failures are not repeated here, because providers already re-request output and subscription calls spend quota. After the budget the job fails with the last cause, which keeps manual retry.

**Siblings finish.** After a chunk fails for good, no new chunk starts, but chunks already running finish and are checkpointed, so a manual retry reuses them. A lost lease, shutdown or failed checkpoint still cancels every running chunk.

**Heartbeats.** A renewal that fails with anything other than `LeaseLostError` is retried on the next tick. The worker aborts only on a fenced rejection or once its local lease bound (the send time of the last successful renewal plus the lease length) has passed. PostgreSQL renews only the `lease_expires_at` column under the row lock and no longer rewrites the document or `updatedAt`; fenced writes copy the column into the document they write, and reads report the column.

**Terminal writes.** `complete`, cached completion and `fail` are repeated up to three times after a repository error that is not a `MediaError`. An attempt that ends without a successful terminal write, for any reason other than shutdown, schedules the in-process wake-up just after its lease expires. A failed stage write is ignored unless it reports a lost lease.

**Interrupted attempts.** Claiming an expired running job increments `interruptedAttempts`; the first plan, a new chunk, a finalization checkpoint and a manual retry reset it. A claim that finds three consecutive interruptions fails the job with `attempts_exhausted` (not retryable, `details.interruptedAttempts`); its `nextSteps` still offer `retry`, which resets the count, because restarts and deploys also count as interruptions. Normal failures never count, because they end with a terminal write.

**Reads.** `JobRepository.get` and `list` return a `JobSnapshot` without chunk outputs, plan or finalization. Only leases carry the full record.

## Consequences

A transient failure costs up to two more calls and about three seconds of waiting before the job fails; a 503 on chunk 17 of 18 usually no longer fails the job. A provider deadline can now take up to three times its timeout per chunk. A failing chunk delays the failure until its running siblings finish. A database blip shorter than the lease no longer restarts a job, and a failed final write is retried within the lease and recovered about one lease length later instead of at the idle poll. Three crashes, deploys or lease losses in a row before any checkpoint fail the job; an operator retry starts the count again. Heartbeats no longer grow with chunk count, but checkpoints still rewrite the document (a separate chunk table remains out of scope). Embedding repositories must keep the lease column and document consistent the same way; `MemoryJobRepository` shows the expected behavior.

[Worker](../../packages/sdk/src/worker.ts) · [Ports](../../packages/sdk/src/ports.ts) · [Memory repository](../../packages/sdk/src/memory-repository.ts) · [PostgreSQL](../../packages/adapters/src/postgres.ts) · [Worker tests](../../packages/sdk/test/resilience.test.ts) · [Storage tests](../../packages/adapters/test/postgres.test.ts)
