# Context for future sessions

Use [architecture](architecture.md) for invariants and class hierarchies, [accepted ADRs](adr/README.md) for the reasoning behind them, [media providers](media-providers.md) for integration limits, and [Ubuntu deployment](ubuntu-deployment.md) for operator configuration. The [original rewrite plan](reimplementation-plan.md) records the initial scope. Use current code and tests for implemented behavior.

## Decisions to preserve

- Fresh rewrite: the old repository/database are references, with no migration or compatibility requirement.
- Private, single-owner service. CLI/API authentication and owner-approved MCP OAuth are mandatory. OAuth client registration alone grants no access.
- Long-running Node/container deployment. The Vercel proposal was withdrawn. The owner will provision and attach Neon; keep database and media-volume backups separate.
- One public operation catalog drives REST, CLI, MCP, validation and schemas. CLI media actions always call the API. SDK embedding calls the processing engine directly through replaceable ports.
- Successful outputs and media metadata live in durable `processed_media`; terminal execution records expire after 30 days. The `/admin` workspace reads the shared history/result operations. Preserve the atomic completion/archive write and migration 003 backfill before enabling cleanup; see [ADR 0007](adr/0007-retained-results-and-job-expiry.md).
- Equivalent requests reuse the newest retained output indefinitely; `request.force` (CLI `--force`) always processes from scratch. Transcription ignores its prompt hint for matching; understanding requires the exact prompt. See [ADR 0008](adr/0008-result-reuse.md).
- Native subscription providers are explicitly selected. `codex` supports transcription, understanding and articles; `claude-code` supports understanding and articles. Neither subscription path may silently use a paid API, including for translation.
- Subscription understanding prepares timestamped frames and, when audio exists, a transcript from the local CPU engine (Parakeet TDT through sherpa-onnx) before starting Codex or Claude. Both are supplied in the initial agent context. Silent video uses frames without ASR. The same engine is the transcription provider `local`. Codex realtime transcription runs only for a request that names `codex` as its transcription provider. See [ADR 0018](adr/0018-local-transcription-and-article-jobs.md).
- An `article` job downloads video at up to 720p, transcribes locally, offers the writer at most 40 scene-change frames and makes one call to the selected subscription agent. Its transcript is the one chunk of its plan and its validated draft lives in `finalization`. Frames are WebP files addressed by SHA-256 with an owner record; they live as long as a retained result of their job. The result field names are shared with a downstream service and must not be renamed.
- Use dedicated persistent writable CLI credential homes and native login. Do not copy a host's agent home or bake credentials into images. Remove inherited API-key overrides; no private credential parsing or direct token reuse.
- Chunk boundaries fall in measured pauses; without one, neighbors overlap and aggregation stitches them. Saved plans stay authoritative. Audio-only providers download audio-only formats. See [ADR 0009](adr/0009-pause-aligned-chunks.md).
- Exactly silent decoded audio is never decoded: the local engine skips all-zero windows, and the Codex route checks for all-zero samples before attributing a transcript to Codex. On nonzero audio, an empty transcript is valid only when Codex opened no speech turn; missing words after a turn remain an error. Codex ASR holds the credential lock only until its session connects. A session waits for final text from every speech turn it opened: 15 seconds once some text is final (then it keeps what it has), 60 seconds when none is (then it fails retryable). Startup removes this host's provably stale credential locks; running workers never steal one. See [ADR 0012](adr/0012-parallel-codex-asr.md) and [ADR 0017](adr/0017-codex-asr-completion-and-lock-recovery.md).
- Multi-chunk understanding ends with one whole-media synthesis call ([ADR 0010](adr/0010-whole-media-synthesis.md)). The synthesis output and each translated piece (at most 12,000 characters) are checkpointed in `finalization`, so a retry does not repeat them ([ADR 0015](adr/0015-checkpointed-finalization.md)). Gemini reads public YouTube videos by URL, identified by site media ID ([ADR 0011](adr/0011-gemini-youtube-urls.md)).
- Job failures carry a specific code, `retryable`, flat sanitized `details` (stage, chunk, provider, model, finish reason, HTTP status) and computed `nextSteps`; active jobs carry `stage` and a poll step. Gemini output is constrained by `responseJsonSchema` and re-requested within three calls. Source and media adapters throw specific codes (`source_unavailable`, `source_not_found`, `source_auth_required`, `source_timeout`, `source_not_configured`, `media_too_large`, `invalid_media`) instead of plain errors. See [ADR 0014](adr/0014-agent-facing-errors-and-progress.md).
- The worker retries transient provider and source failures with backoff before failing a job, lets running sibling chunks finish and checkpoint, tolerates heartbeat errors until the local lease expires, and fails a job with `attempts_exhausted` after three interrupted attempts in a row. See [ADR 0016](adr/0016-worker-resilience.md).
- The Neon Free compute must be able to scale to zero. Idle workers and housekeeping issue no queries more often than the configured fallback timers; submit/retry wake workers in process. No `LISTEN/NOTIFY`. See [ADR 0013](adr/0013-idle-database-quiet.md).

```mermaid
flowchart LR
  Media[Materialized chunk] --> Frames[Timestamped frames]
  Media --> Audio{Audio track?}
  Audio -->|yes| ASR[Local CPU engine]
  Audio -->|no| Silent[Explicit no-audio context]
  ASR --> Initial[Initial understanding context]
  Frames --> Initial
  Silent --> Initial
  Initial --> Agent[Codex or Claude Code]
  Agent --> Check[Validate output and timestamps]
  Check --> Save[Lease-fenced chunk checkpoint]
```

## Where changes belong

| Area                                                  | Owning source                                                                                                                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Wire DTOs, provider IDs, operation catalog            | `packages/contracts/src/media.ts`, `operations.ts`, `documents.ts`                                                                   |
| Durable jobs, interfaces, chunk planning, aggregation | `packages/sdk/src/ports.ts`, `sdk.ts`, `worker.ts`, `workers.ts`, `chunks.ts`                                                        |
| Job stage, failure details and next steps             | `packages/sdk/src/job-view.ts`, `packages/adapters/src/providers/shared.ts`, `apps/api/src/logging.ts`, `packages/cli/src/output.ts` |
| Result reuse policy                                   | `packages/sdk/src/cache.ts`, `worker.ts`, `packages/adapters/src/postgres.ts`                                                        |
| Retained results, job expiry and admin UI             | `packages/sdk/src/history.ts`, `packages/adapters/src/job-retention.ts`, `apps/api/src/admin-page.ts`, `admin-client.ts`             |
| Source registration and implementations               | `packages/adapters/src/sources.ts`, `sources/`, `source-registry.ts`                                                                 |
| Media inspection, model routing and API providers     | `packages/adapters/src/media.ts`, `providers.ts`, `providers/`                                                                       |
| Local speech recognition                              | `packages/adapters/src/local-asr.ts`, `sherpa-recognizer.ts`, `providers/local.ts`, `scripts/fetch-asr-model.sh`                     |
| Article jobs and frames                               | `packages/sdk/src/worker.ts`, `article.ts`, `packages/adapters/src/article/`, `frame-store.ts`, `prompts/article-style-guide.md`     |
| Codex realtime transcription (explicit provider only) | `packages/adapters/src/codex-audio.ts`, `codex-realtime.ts`, `codex-app-server.ts`                                                   |
| Subscription understanding and process isolation      | `packages/adapters/src/subscription-understanding.ts`, `subscription-media.ts`, `subscription-runtime.ts`                            |
| Server config and composition                         | `apps/api/src/config.ts`, `main.ts`, `background.ts`                                                                                 |
| HTTP middleware, REST/MCP and shared dispatch         | `apps/api/src/application.ts`, `rest.ts`, `mcp.ts`, `operations.ts`                                                                  |
| Owner and OAuth authentication                        | `apps/api/src/auth/`                                                                                                                 |
| HTTP client and distributable CLI                     | `packages/client`, `packages/cli`                                                                                                    |
| Release and dependency enforcement                    | `scripts/check-boundaries.ts`, `prepare-release.ts`, `.github/workflows`                                                             |

## Checks and operating constraints

Trace a remote request from the [operation catalog](../packages/contracts/src/operations.ts) through the [dispatcher](../apps/api/src/operations.ts), [SDK API](../packages/sdk/src/sdk.ts), [worker](../packages/sdk/src/worker.ts) and [ports](../packages/sdk/src/ports.ts). The [server composition root](../apps/api/src/main.ts) binds concrete adapters. The [application tests](../apps/api/test/application.test.ts) exercise authorization and transport parity. The [adapter tests](../packages/adapters/test/) cover provider routing, network policy and PostgreSQL. The [end-to-end suite](../test/e2e/service.test.ts) exercises the running service, CLI, MCP and worker together.

The CLI binds saved credentials to the normalized API URL. Supply an explicit token when overriding it with a different endpoint. Both destructive PostgreSQL suites verify the connected database name before migrations. PostgreSQL workers use database time after acquiring the row lock and check expiry again on write.

Run `pnpm check` with ffmpeg and a disposable PostgreSQL database. Use `compose.test.yml` and `TEST_DATABASE_URL`; tests reset `media_v1` and must not target live data. The gate includes typecheck, oxlint/oxfmt, dependency/release boundaries, coverage, HTTP/CLI/MCP/PostgreSQL E2E and offline CLI installation. Build Docker after changing runtime tools or authentication storage. Paid provider calls are not part of deterministic tests.

Preserve atomic owner-scoped idempotency, source fingerprints and lease fencing on every checkpoint/final write. External calls are at least once. A crash before a checkpoint can repeat provider usage. Original server uploads follow the [completion-based cleanup policy](adr/0006-upload-retention.md). New operations need dispatcher behavior and parity/security tests.

## Evidence that must stay separate

Codex 0.163.0 transcribed a short synthetic recording through native ChatGPT-authenticated WebRTC v3 on the Mac and Linux server during the feasibility investigation. That proves the route works for the sample; it does not establish broad ASR accuracy, long-session reliability or production deployment. The ASR backend model identity was not established: `codex-realtime-v3` is a route label and provenance records `model: null`.

ASR completion uses trailing silence, a transcript quiet window and final text for every opened speech turn, not a verified final acknowledgement. The one-turn-per-utterance assumption behind the turn count has not been verified live. Preserve that limitation in user-facing claims. Canonical artifact duration and PCM extraction avoid treating codec padding as media content. The authenticated scope-neutral `info` endpoint enables write-only clients to perform contract preflight without granting job reads.

The local engine and the article pipeline were exercised on 2026-12-06 on the development host, outside any container: a 17.5-minute English talk was transcribed in 46 seconds with four threads (peak resident size 1.9 GB), frame selection took 28 seconds and returned 40 candidates, and one Claude Code 2.1.332 call (host login, `sonnet`) returned a valid article in 16 seconds with five figures rendered at 1280x720. A whole job then ran through the SDK worker with the real YouTube source (yt-dlp 2026.11.23, 720p AV1 merged with Opus), producing a Russian article with categories taken from a Russian prompt, four figures of which the writer cropped all to the slide area, and a second identical request completed from the retained result. The built image loaded the model and decoded the same audio as the `node` user. Codex as article writer, non-English speech, hour-scale media, the dedicated container logins and the PostgreSQL frame store under a real job have not been exercised.

Container login, credential refresh/revocation, live image-plus-transcript inference, representative site downloads and production deployment require their own evidence. Threads remains disabled until canonical-post selection is verified. Do not turn existing-host observations, a built image, local tests or a PR into a claim of deployment. Read the current PR/CI state when needed; no fixed PR status is maintained here.

## Pitfalls

- `pnpm test` and the pre-commit hook skip the PostgreSQL persistence and frame-store suites when `TEST_DATABASE_URL` is unset, so a green run proves nothing about `postgres.ts` or `frame-store.ts`. Only `pnpm check` refuses to pass without the database, because the E2E suite throws.
