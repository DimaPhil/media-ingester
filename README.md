# Media Ingest

Private media transcription, understanding and article-writing service. The `media` CLI calls the API; the SDK runs the same processing logic inside another Node application with replaceable storage, source, media and provider adapters.

## Layout

| Module | Responsibility |
| --- | --- |
| `packages/contracts` | Zod models, operation catalog and OpenAPI |
| `packages/sdk` | Job lifecycle, leases, chunk checkpoints, aggregation; in-memory persistence |
| `packages/adapters` | PostgreSQL, filesystem uploads, ffmpeg, sources, model providers, local ASR |
| `packages/client` | Validated HTTP client; no execution logic |
| `packages/cli` | Bundled `media` executable, completion and agent skill |
| `apps/api` | REST/MCP, private-owner OAuth, worker composition |

Read the [decision records](docs/adr/README.md) for the tradeoffs. Operator and client guides cover [Ubuntu deployment](docs/ubuntu-deployment.md), [SDK embedding](packages/sdk/README.md), and [CLI setup](packages/cli/README.md). This is a fresh schema and API; old database records are not migrated.

## Run

Requires Node 22+, pnpm 10.6.1, PostgreSQL (Neon works), ffmpeg/ffprobe 7 or newer (with libwebp for article frames; on macOS Homebrew's `ffmpeg` lacks it, install `ffmpeg-full`) and yt-dlp. Docker includes the media tools and the local speech model; for a host run, `scripts/fetch-asr-model.sh <dir>` downloads the model and `MEDIA_ASR_MODEL_DIR=<dir>` enables it. Upgrading an installation? Follow [upgrade and rollback](#upgrade-and-rollback).

```sh
pnpm install
cp .env.example .env
# Fill DATABASE_URL, MEDIA_OWNER_TOKEN and the provider credentials you use.
pnpm build
node --env-file=.env apps/api/dist/migrate.js
node --env-file=.env apps/api/dist/main.js
```

Generate the owner token with `openssl rand -hex 32`. Use `MEDIA_PUBLIC_URL=https://your-media-host` in production; place a TLS reverse proxy in front and preserve its Host header. The default loopback URL is for local development. Every operation and schema route requires authentication; `/healthz` and OAuth discovery/registration/consent are public protocol endpoints. Registration alone never grants media access.

For containers:

```sh
docker compose build
docker compose run --rm api node dist/migrate.js
docker compose up -d
```

Run `pnpm db:migrate` with the service environment supplied (`DATABASE_URL_UNPOOLED` preferred, otherwise `DATABASE_URL`), or use the explicit migration command above. This bootstraps `media_v3` with its own ledger starting at version 1. Startup checks the schema but never migrates it. Compose binds the API to host loopback. Back up PostgreSQL and the matching private `MEDIA_WORK_ROOT` (`media-data` at `/data` in Compose) together, including uploads, evidence and article frames. After successful processing, background cleanup deletes the server's uploaded copy once every job referencing it has succeeded. Queued, running and failed jobs retain the bytes for retries. Standalone uploads stay on disk. To submit a new job after cleanup, upload the file again. Your original local file and completed results are preserved. Multiple API processes need the same media volume and synchronized clocks.

**Choose a method.** Run `media methods`, call `GET /v1/methods` with read access or use MCP `media_methods`. Each method pairs a job kind with a provider, billing category and configuration flag. This checks server settings, not live login, model files or quota. The initial defaults are `auto` for transcription, Codex for understanding and Claude Code for articles. Subscription methods use account quota. Select defaults in Admin or use the owner token to `PUT /admin/settings` with all three choices: `{"transcription":"auto","understanding":"codex","article":"claude-code"}`. These persist across restarts. Changing a default does not reroute accepted jobs.

Set `request.provider` (CLI `--provider`) to override the default for one job. An unavailable method fails rather than switching providers. The service disables metered providers even with keys present unless you explicitly set `MEDIA_ALLOW_METERED_PROVIDERS=true` and restart. This also applies to queued jobs and retries.

Configure only the providers you use. API-backed options use `OPENAI_API_KEY`, `GEMINI_API_KEY`, or Google service account/ADC with `GOOGLE_SPEECH_RECOGNIZER`. Models can be overridden with `MEDIA_OPENAI_MODEL`, `MEDIA_GEMINI_TRANSCRIPTION_MODEL`, `MEDIA_GEMINI_UNDERSTANDING_MODEL`, `MEDIA_GOOGLE_SPEECH_MODEL`, and `MEDIA_TRANSLATION_MODEL`. Google Speech uses the v2 API and short synchronous chunks. OpenAI `gpt-4o-transcribe` and `gpt-4o-mini-transcribe` cap output at 2,000 tokens, so they use 3-minute chunks and fail with `provider_output_truncated` at the cap. Gemini reads public YouTube videos by URL without downloading them; set `MEDIA_GEMINI_YOUTUBE_URLS=false` to always download. Gemini supports both operations; OpenAI and Google Speech support transcription. The `local` provider transcribes on the server's CPU with NVIDIA Parakeet TDT 0.6b v3 (no account, no translation; 25 European languages including English and Russian, `detectedLanguage` is null, and `targetLanguage` is rejected at submit); `MEDIA_ASR_THREADS` and `MEDIA_ASR_CONCURRENCY` tune it.

Subscription options use native CLI login in dedicated persisted credential homes: `MEDIA_CODEX_HOME` and, for Claude, `MEDIA_CLAUDE_HOME`. `codex` supports subscription transcription by letting an audio-capable model listen to each chunk (`MEDIA_CODEX_AUDIO_MODEL`, default `gpt-6.3-astra`), understanding and articles; `claude-code` supports understanding and articles. Subscription failures never fall back to paid APIs.

The container pins Codex 0.177.4 and Claude Code 2.1.309. Compose persists their separate auth volumes at `/auth/codex` and `/auth/claude`. Log in through the native CLIs as the owner:

```sh
docker compose run --rm --no-deps -e CODEX_HOME=/auth/codex api codex -c 'cli_auth_credentials_store="file"' login --device-auth
docker compose run --rm --no-deps -e CLAUDE_CONFIG_DIR=/auth/claude api claude auth login --claudeai
```

Do not mount the host's normal agent home or copy live refresh-token stores. `MEDIA_CODEX_MODEL` and `MEDIA_CLAUDE_MODEL` select understanding models; defaults are `gpt-6.1-sol` and `sonnet`. `MEDIA_SUBSCRIPTION_TIMEOUT_MS` defaults to ten minutes per chunk/translation operation, including credential-lock waits; it is not a whole-job limit. See [subscription logins](docs/ubuntu-deployment.md#subscription-logins) for credential care and lock recovery.

**Text prompts on a subscription.** `POST /v1/completions` (`media complete`, MCP `media_complete`) answers one text prompt with `{provider, model, instructions, input}` on `codex` or `claude-code` and returns `{text}`. It runs `codex exec` or `claude -p` with no tools under the same login checks as understanding, outside the job queue. It waits up to 90 seconds for the credential lock held by running subscription work (else retryable `subscription_lock_timeout`), then up to 3 minutes for the answer (else retryable `subscription_timeout`), so every response arrives within the 300-second header timeout of Node's `fetch`. `GET /v1/agents/{provider}/models` (`media agentModels`, MCP `media_agentModels`) lists the models the logged-in account offers, as the agent reports them: `codex debug models` without hidden entries, or Claude Code's stream-json `initialize` handshake, which calls no model.

HTTP, YouTube, Instagram single posts/reels, X status videos, Google Drive, Telegram proxy, and uploaded media have adapters. SDK consumers may also supply local files. The source registry restricts both hosts and extractor names. Generic `yt_dlp` selects a registered site; custom `YT_DLP_SITES_JSON` entries must specify hosts and extractors. A host allowlist alone no longer enables arbitrary extractors. Site availability still depends on account access and upstream behavior; Threads is not enabled.

Pass a public page with one embedded video or a recorded HLS/DASH manifest directly as a URL (`http`). The API enables this by default. Set `MEDIA_ALLOW_WEB_EXTRACTION=false` to stream direct files only. Standalone `NodeSources` requires `allowWebExtraction: true`. Use the registered source kind for named sites. Web extraction gets no site cookies and rejects live streams and multiple videos. Its temporary proxy pins public addresses and limits transfers on ports 80 and 443. Apply [host or container egress restrictions](docs/ubuntu-deployment.md) for tools that ignore the proxy.

Use `YT_DLP_AUTH_JSON` for per-site cookie/profile paths (see `.env.example`). Legacy `YT_DLP_COOKIES_PATH` and `YT_DLP_COOKIES_FROM_BROWSER` apply only to YouTube. Browser profiles can be mounted read-only into the downloader; cookie jars need a writable private copy if yt-dlp saves updated cookies. Static exports do not renew browser sessions. Third-party extractors require deployment egress controls; public HTTP downloads pin validated DNS and reject private networks. Telegram proxy URLs are trusted operator configuration.

## Speech and visual inputs

- For transcription choose a `provider`, not `speech`. Automatic transcription requires local Parakeet configured. It tries valid original-language YouTube captions (manual before automatic), otherwise uses local speech recognition. Other sources go straight to local. A caption hit uses source metadata and subtitle bytes only: no media download, ffmpeg, speech model or reasoning. `inputLanguage` constrains captions, never requests a translated track. Automatic transcription rejects a model or hint prompt. Neither automatic nor local transcription supports `targetLanguage`.
- An explicit engine always selects that engine. `local` skips captions; `codex` transcription sends 10-minute chunks to a Codex model that listens to the audio, in parallel up to `MEDIA_CHUNK_CONCURRENCY`; it is several times slower than local, uses the Codex subscription and handles mixed languages, names and jargon better ([ADR 0025](docs/adr/0025-codex-audio-input.md)). Gemini can process public YouTube URLs directly. For downloaded inputs it uses audio for transcription and keeps available video for understanding. Gemini understanding takes neither `mode` nor `speech`.
- Subscription understanding requires a prompt. It and articles default to `speech: auto` (the caption policy above); choose `speech: local` to skip captions, or `speech: codex` to have Codex listen instead (needs the Codex login, never chosen automatically). Video still requires acquisition for visuals. Audio-only inputs need no frames; silent video can use just frames. No usable modality means `invalid_media`.
- Subscription understanding defaults to `mode: overview`: up to 40 distinct scene previews and 240,000 serialized timed transcript characters per call. Longer transcripts split chronologically without shortening. If overlapping cues cannot fit, try `detailed`. Overview may miss brief events. Detailed uses periodic samples in windows up to 60 seconds over the same speech. Neither proves motion between samples or numbers on unreadable charts. Multiple answers are synthesized; optional `targetLanguage` translation follows on the selected subscription. Understanding segments describe the answer, not source speech.

## CLI and MCP

```sh
# Development CLI:
pnpm cli --help
# Use the matching packaged CLI for the following commands:
export MEDIA_API_URL=http://localhost:4000
# Set MEDIA_API_TOKEN securely, or use media setup --token-stdin.
media transcribe ./recording.mp3 --idempotency-key recording-001
media transcribe ./recording.mp3 --provider codex
media transcribe https://youtu.be/VIDEO_ID --provider auto --input-language en
media understand ./recording.mp4 --provider codex --mode detailed --speech local --prompt 'Summarize the demonstration'
# A new key with --force bypasses cross-job reuse:
media understand ./recording.mp4 --provider claude-code --prompt 'Summarize the demonstration' --force --idempotency-key recording-002
# A short article with real video frames, written by one subscription agent call:
media article https://youtu.be/abc --provider claude-code --prompt 'Write in Russian. Categories: AI, Infra'
media get <job-id>
media frame <frame-id> -o figure.webp
media completion zsh
```

Package installation installs the bundled skill into `~/.agents/skills/media-cli` with a Claude symlink. If lifecycle scripts are disabled, run `media skill install`. Existing unmanaged or edited skills are protected. Shell activation instructions are in the CLI README.

Connect MCP clients to `https://your-media-host/mcp`. The official SDK implements protocol `2026-07-28` and its legacy compatibility transport. OAuth advertises client metadata documents and DCR fallback; authorize through the server's owner-consent page. Tokens are short-lived, resource-bound and scope-checked. See [authentication details](apps/api/src/auth/README.md) for supported grants and limits.

Example overview submission via authenticated `POST /v1/jobs` (replace `VIDEO_ID`):

```json
{
  "idempotencyKey": "overview-1",
  "request": {
    "kind": "understanding",
    "source": { "kind": "youtube", "uri": "https://www.youtube.com/watch?v=VIDEO_ID" },
    "provider": "codex",
    "prompt": "Summarize the argument with timestamps."
  }
}
```

Uploads and downloads through JSON stay capped at 32 MiB. URL processing defaults to a 4 GiB hard limit (`MEDIA_MAX_DOWNLOAD_BYTES`). For multiple renditions, yt-dlp sources prefer up to 1 GiB (`MEDIA_PREFERRED_DOWNLOAD_BYTES`), then the smallest fitting rendition. A lower caller cap also lowers the preference. Resolution and download each get 30 minutes by default (`MEDIA_DOWNLOAD_TIMEOUT_MS=1800000`). See [ADR 0024](docs/adr/0024-web-media-extraction-and-download-budgets.md).

Submission is asynchronous: save the returned job ID and poll `get` until terminal. Follow `stage` and `nextSteps`, including `pollAfterSeconds`. Inspect a failure's `error.code`, `retryable` and `details` before retrying. REST and MCP return steps as data; the CLI also prints them as `help` commands. Failed CLI commands print `{"error":…,"help":[…]}` to stdout and exit 1, or 2 for usage errors. See [ADR 0014](docs/adr/0014-agent-facing-errors-and-progress.md).

## Reuse and recovery

Replay the same payload and idempotency key to recover the same job, even after Admin changes. Use a new key for a new question. `force` skips cross-job reuse, not checkpoints within that job. A fresh job checks access and verifies inputs; a site ID is not a revision. It can re-fetch captions or download and hash media again. Downloaded source video does not outlive attempt cleanup. Different renditions need matching verified audio to share speech.

The same owner can reuse independently prepared speech, scene previews (articles and overview) or periodic frames (detailed). A new prompt or writer can reuse preparation but needs a new answer. An exact result match includes verified inputs, recipe versions, model, prompt and language settings. Direct URLs without trustworthy revisions do not qualify. Concurrent cold jobs may duplicate work. See [ADR 0019](docs/adr/0019-reusable-evidence.md).

Compare the resolved request with the actual result `provider` and `model` (captions: `youtube` and null; articles and understanding: the writer). Inspect `provenance` for `transcription`, caption track and language or local fallback reason, `visuals`, effective mode, `evidenceDigests` and `reused` where applicable. Only periodic samples carry `frameIntervalMs`. `cachedFrom` identifies a reused final result.

Transient failures have bounded retries. Use `media retry <job-id>` to resume saved work. `POST /v1/jobs/{id}/cancel` (`media cancel <job-id>`) fails a queued or running job with code `canceled` and stops its worker; a finished job is returned unchanged and `retry` restarts a canceled one ([ADR 0021](docs/adr/0021-job-cancel-and-failure-retryability.md)). A fresh lookup rebuilds corrupt components; a retry must keep the pinned route and verify any reconstructed inputs or fail with `source_changed`. Completed answers can finish synthesis or translation without the source. A call interrupted before its checkpoint can repeat.

## Articles

An `article` job turns a video into a short structured article: a title, a one- or two-sentence dek, about three takeaways, three to six sections with timestamps, an audience line, categories picked from those the prompt lists, and figures that are real frames of the video. The server downloads the video at up to 720p, uses the prepared transcript when available, offers the writer at most 40 distinct scene-change frames and makes one call to `claude-code` or `codex`; nothing falls back to a paid API. Use the prompt for language, not `targetLanguage`; `mode` is unsupported. Article `text` is prose and `segments` are source speech. Rendering retries use the saved draft and verified video without repeating the writer. The result lists the frames its figures use; `GET /v1/frames/{id}` with the bearer token (`media frame <id> -o file`) returns each as a full-size WebP, separate from private previews, and frames are kept as long as the result. The writer follows [one style guide file](packages/adapters/prompts/article-style-guide.md). `MEDIA_ARTICLE_TIMEOUT_MS` (default 20 minutes) bounds the writer call. `media schema result` shows the result fields. An unusable article (too few or too many sections or takeaways, an empty field, a timestamp outside the media) fails with retryable `provider_invalid_output`, and `media retry` reuses the saved transcript for a new writer call; a faulty figure is dropped instead.

## Admin and retained history

Open your Media Ingest origin or `/admin` and enter the owner API token. The dashboard shows running/queued work, recent failed jobs with Retry, Clear and Clear all, and paginated successful history. Open a saved result to read its output, translation, timestamps and media identifiers, or download text/JSON. The browser remembers the token until Sign out or until the server rejects it.

Every job has a page at `<public URL>/admin/jobs/<job-id>`, linked from the active, failed and history lists, which clients can link to directly; it opens after sign-in. It shows status, stage, provider, source, attempt and chunk progress, the error with its details and suggested next steps, Retry, Cancel or the saved result, and the job's timeline with the time spent in each stage, counting up while the job runs. The timeline is `GET /v1/jobs/{id}/events` (`media events <job-id>`, MCP `media_events`): creation, each attempt started or reclaimed after a lost lease, stages entered, chunk progress at each quarter, retries, cancel and the outcome, at most the latest 200 per job, deleted with the job ([ADR 0022](docs/adr/0022-job-timeline-and-job-page.md)). Jobs created before 2.2.0 have no stored timeline; their page shows creation and outcome from the job record.

Successful outputs and metadata live independently in `media_v3.results`. Completed and failed jobs and their checkpoints expire after 30 days; active jobs do not. Clearing failed jobs in Admin, or with the owner token through `DELETE /admin/failed-jobs` (all) or `DELETE /admin/failed-jobs/{id}`, deletes them at once: they can no longer be retried, and submitting the same idempotency key starts a new job. Failed uploads remain standalone after job expiry or clearing. Use history for older results and their published figures.

Reusable evidence, raw captions and previews have a fixed 24-hour lifetime from publication, not extended by reads. The manifest plus blobs must fit 32 MiB per entry (per window for periodic frames); larger valid work stays job-only without truncation. Pins keep evidence available beyond expiry for unfinished jobs until success or failed-job purge. Startup and periodic maintenance (`MEDIA_MAINTENANCE_INTERVAL_MS`, hourly by default) prune expired unpinned data and sweep unreferenced files at least 24 hours old. Expiry is not a guarantee of immediate disk deletion.

```sh
media history
media result <original-job-id>
media history --input '{"limit":20,"before":"<last-result-id>"}'
```

## Upgrade and rollback

Schema changes ship as explicit migrations: the API starts only on the exact `media_v3` schema version it was built for and never migrates on startup. After migrating, `migrate` reads stored documents and auth records with this version's schemas and exits non-zero, listing the rows, if any cannot be read. A document change other than a new optional field therefore needs a migration that rewrites the stored JSON. The check covers all documents on the first run and after the document format changes; otherwise it covers recent ones ([ADR 0026](docs/adr/0026-bounded-database-transfer.md)). `test/e2e/migrate.test.ts` covers the refusal, a repeatable migration and the document check. See [Ubuntu deployment](docs/ubuntu-deployment.md#start-the-service) for Compose specifics.

1. Rehearse on a disposable database first.
2. Pause producers and let accepted jobs finish. Stop the API, snapshot the database and volume together and tag the running image for rollback.
3. Run `node dist/migrate.js` and continue only if it succeeds. Start the service and verify `/healthz`, authenticated `info`, `media methods` and one job of each kind you use, including history and figure retrieval.

**Rollback:** stop the new service, restore the paired snapshot if the migration changed the schema, and start the tagged image.

## Verification

After SQL changes use a fresh disposable database (especially after editing an unshipped baseline). With `TEST_DATABASE_URL` set as below, run `pnpm db:generate` twice, confirm no second diff in `packages/adapters/src/database.generated.ts`, run `pnpm db:verify` and commit the generated file with the migration. Generation migrates before introspection. `pnpm build` needs no database.

```sh
docker compose -f compose.test.yml up -d --wait
export TEST_DATABASE_URL=postgres://postgres:test-only@127.0.0.1:54329/media_ingest_test
pnpm check
docker compose -f compose.test.yml down
```

`pnpm check` starts with `pnpm db:verify`, builds, typechecks, runs oxlint/oxfmt, verifies dependency and release boundaries, runs Vitest with 80% lines/statements/functions and 75% branch gates, runs real HTTP/CLI/MCP/PostgreSQL E2E, and installs the CLI tarball offline in an isolated home. The E2E database must be disposable and named with `test`; suites reset its `media_v3` tables. Run persistence tests and E2E sequentially when sharing a database. `pnpm test` fails without `TEST_DATABASE_URL` unless `MEDIA_SKIP_DB_TESTS=1` skips the PostgreSQL suites explicitly, as the pre-commit hook does. Tests use deterministic provider doubles; they do not spend external provider credits. An adapter test invokes real ffmpeg.

## Releases

All packages and the API use one version. Update the root/package versions and `RELEASE_VERSION` together; `check:boundaries` rejects drift. Tag `v<version>` to run the release workflow. It runs all gates, builds the API image, packs the self-contained CLI and libraries, and publishes one GitHub release only after all assets are uploaded to a draft. No npm registry is required for CLI installation. SDK consumers can install the matching contracts, SDK and adapters tarballs together, or publish the library set to their registry.

`pnpm release:prepare` creates local tarballs, OpenAPI and a revision/contract/hash manifest under `release/<version>`. CI adds the matching container image and checksums. The CLI checks the deployed contract before each mutation; the server also rejects mismatched supplied fingerprints. Source boundary checks forbid CLI/client imports of SDK or adapters. REST routes, MCP tools and CLI commands derive from the same catalog.
