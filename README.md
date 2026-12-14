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

Requires Node 22+, pnpm 10.6.1, PostgreSQL (Neon works), ffmpeg/ffprobe 5.1 or newer (with libwebp for article frames; on macOS Homebrew's `ffmpeg` lacks it, install `ffmpeg-full`) and yt-dlp. Docker includes the media tools and the local speech model; for a host run, `scripts/fetch-asr-model.sh <dir>` downloads the model and `MEDIA_ASR_MODEL_DIR=<dir>` enables it.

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

Attach your Neon URL in `.env`. Migrations explicitly create only `media_v1`. Startup checks the schema but never migrates it. The API binds to loopback on the host through Compose. Back up PostgreSQL for jobs, results and checkpoints, and the `media-data` volume for inputs still needed. After successful processing, background cleanup deletes the server's uploaded copy once every job referencing it has succeeded. Queued, running and failed jobs retain the bytes for retries. Standalone uploads and uploads used only by historical completions stay on disk. To submit a new job after cleanup, upload the file again. Your original local file and completed results are preserved. Multiple API processes need the same media volume and synchronized clocks.

**Choose a method.** Run `media methods`, call `GET /v1/methods` with read access or use MCP `media_methods`. Each method pairs a job kind with a provider, billing category and configuration flag. This checks server settings, not live login, model files or quota. The initial defaults are local CPU for transcription, Codex for understanding and Claude Code for articles. Subscription methods use account quota. Select defaults in Admin or use the owner token to `PUT /admin/settings` with all three choices: `{"transcription":"local","understanding":"codex","article":"claude-code"}`. Migration 007 stores these settings across restarts.

Set `request.provider` (CLI `--provider`) to override the default for one job. An unavailable method fails rather than switching providers. The service disables metered providers even with keys present unless you explicitly set `MEDIA_ALLOW_METERED_PROVIDERS=true` and restart. This also applies to queued jobs and retries.

Configure only the providers you use. API-backed options use `OPENAI_API_KEY`, `GEMINI_API_KEY`, or Google service account/ADC with `GOOGLE_SPEECH_RECOGNIZER`. Models can be overridden with `MEDIA_OPENAI_MODEL`, `MEDIA_GEMINI_TRANSCRIPTION_MODEL`, `MEDIA_GEMINI_UNDERSTANDING_MODEL`, `MEDIA_GOOGLE_SPEECH_MODEL`, and `MEDIA_TRANSLATION_MODEL`. Google Speech uses the v2 API and short synchronous chunks. OpenAI `gpt-4o-transcribe` and `gpt-4o-mini-transcribe` cap output at 2,000 tokens, so they use 3-minute chunks and fail with `provider_output_truncated` at the cap; their results from before 1.7.0 may be cut short silently, so submit such media again with `--force` when a complete transcript matters. Gemini reads public YouTube videos by URL without downloading them; set `MEDIA_GEMINI_YOUTUBE_URLS=false` to always download. Gemini supports both operations; OpenAI and Google Speech support transcription. The `local` provider transcribes on the server's CPU with NVIDIA Parakeet TDT 0.6b v3 (about 25 times faster than playback, no account, no translation; 25 European languages including English and Russian, `detectedLanguage` is null, and `targetLanguage` is rejected at submit); `MEDIA_ASR_THREADS` and `MEDIA_ASR_CONCURRENCY` tune it.

Subscription options use native CLI login in dedicated persisted credential homes: `MEDIA_CODEX_HOME` and, for Claude, `MEDIA_CLAUDE_HOME`. `codex` supports experimental subscription transcription through app-server WebRTC v3, understanding and articles; `claude-code` supports understanding and articles. Both understanding paths receive prepared timestamped frames and a transcript from the local CPU engine in the initial agent context; Codex realtime transcription runs only for a transcription request that names `codex` ([ADR 0018](docs/adr/0018-local-transcription-and-article-jobs.md)). Silent video skips ASR. Translation stays on the selected subscription agent, and subscription failures never fall back to paid APIs.

The container pins Codex 0.173.0 and Claude Code 2.1.309. Compose persists their separate auth volumes at `/auth/codex` and `/auth/claude`. Log in through the native CLIs as the owner:

```sh
docker compose run --rm --no-deps -e CODEX_HOME=/auth/codex api codex -c 'cli_auth_credentials_store="file"' login --device-auth
docker compose run --rm --no-deps -e CLAUDE_CONFIG_DIR=/auth/claude api claude auth login --claudeai
```

Do not mount the host's normal agent home or copy live refresh-token stores. `MEDIA_CODEX_MODEL` and `MEDIA_CLAUDE_MODEL` select understanding models; defaults are `gpt-6.1-sol` and `sonnet`. `MEDIA_SUBSCRIPTION_TIMEOUT_MS` defaults to ten minutes per chunk/translation operation, including credential-lock waits; it is not a whole-job limit. See [subscription logins](docs/ubuntu-deployment.md#subscription-logins) for credential care and lock recovery.

HTTP, YouTube, Instagram single posts/reels, X status videos, Google Drive, Telegram proxy, and uploaded media have adapters. SDK consumers may also supply local files. The source registry restricts both hosts and extractor names. Generic `yt_dlp` selects a registered site; custom `YT_DLP_SITES_JSON` entries must specify hosts and extractors. A host allowlist alone no longer enables arbitrary extractors. Site availability still depends on account access and upstream behavior; Threads is not enabled.

Use `YT_DLP_AUTH_JSON` for per-site cookie/profile paths (see `.env.example`). Legacy `YT_DLP_COOKIES_PATH` and `YT_DLP_COOKIES_FROM_BROWSER` apply only to YouTube. Browser profiles can be mounted read-only into the downloader; cookie jars need a writable private copy if yt-dlp saves updated cookies. Static exports do not renew browser sessions. Third-party extractors require deployment egress controls; public HTTP downloads pin validated DNS and reject private networks. Telegram proxy URLs are trusted operator configuration.

Gemini uses audio for downloaded transcription inputs and preserves available video for understanding. Eligible YouTube links go directly to Gemini for both operations. Subscription understanding uses sampled frames rather than native full-motion video input; it may miss events between samples. Live evidence for each subscription route, and what is still unverified, is recorded in [ADR 0004](docs/adr/0004-subscription-clients.md) and [ADR 0018](docs/adr/0018-local-transcription-and-article-jobs.md). Threads remains disabled: the inspected third-party `yt-dlp-threads` plugin can return an unrelated video when it cannot identify the requested post.

## CLI and MCP

```sh
# Development CLI:
pnpm cli --help
# Released CLI (self-contained, no unpublished workspace dependencies):
npm install -g ./media-ingest-cli-1.8.1.tgz
export MEDIA_API_URL=http://localhost:4000
# Set MEDIA_API_TOKEN securely, or use media setup --token-stdin.
media transcribe ./recording.mp3 --idempotency-key recording-001
media transcribe ./recording.mp3 --provider codex
media understand ./recording.mp4 --provider claude-code --prompt 'Summarize the demonstration'
# Same media and settings return the retained result; --force processes from scratch.
media understand ./recording.mp4 --provider claude-code --prompt 'Summarize the demonstration' --force
# A short article with real video frames, written by one subscription agent call:
media article https://youtu.be/abc --provider claude-code --prompt 'Write in Russian. Categories: AI, Infra'
media get <job-id>
media frame <frame-id> -o figure.webp
media completion zsh
```

Package installation installs the bundled skill into `~/.agents/skills/media-cli` with a Claude symlink. If lifecycle scripts are disabled, run `media skill install`. Existing unmanaged or edited skills are protected. Shell activation instructions are in the CLI README.

Connect MCP clients to `https://your-media-host/mcp`. The official SDK implements protocol `2026-07-28` and its legacy compatibility transport. OAuth advertises client metadata documents and DCR fallback; authorize through the server's owner-consent page. Tokens are short-lived, resource-bound and scope-checked. See [authentication details](apps/api/src/auth/README.md) for supported grants and limits.

Uploads/downloads through JSON are capped at 32 MiB; URL processing defaults to a 1 GiB download cap. Source/provider timeouts and chunk concurrency are bounded. Chunk boundaries fall in speech pauses, overlapping and stitching only where audio never pauses. Subscription chunks are at most 60 seconds, with frames sampled every 5 seconds; their speech is recognized locally in a second or two per chunk. The `codex` transcription provider streams at playback speed, with chunks in parallel up to `MEDIA_CHUNK_CONCURRENCY`. Understanding of multi-chunk media returns one synthesized answer for the whole media. Submission is asynchronous: save the returned job ID and poll `get`. Job views report `stage` (`queued`, `resolving`, `downloading`, `inspecting`, `planning`, `processing`, `transcribing`, `framing`, `writing`, `rendering`, `synthesizing`, `translating`, `completed`, `failed`) and, while active, a `get` step in `nextSteps` with `pollAfterSeconds`. A failed job's `error` has a specific `code` such as `provider_http_error`, `provider_timeout`, `provider_invalid_output`, `provider_output_truncated`, `provider_blocked`, `source_unavailable`, `source_not_found`, `source_auth_required`, `source_timeout`, `media_too_large`, `invalid_media` or `attempts_exhausted`, `retryable`, flat `details` (stage, chunk range, provider, model, finish reason, HTTP status) and `nextSteps`: retry, an alternative configured provider, or a source check. REST and MCP return steps as data; the CLI also prints them as `help` commands. Failed CLI commands print `{"error":…,"help":[…]}` to stdout and exit 1, or 2 for usage errors. See [ADR 0014](docs/adr/0014-agent-facing-errors-and-progress.md). Transient provider and source failures are retried inside the job before it fails. Failed jobs can be retried; partial media work requires the same source identity. Once all non-article chunks and media metadata are saved, text-only retries use those checkpoints without fetching the source again. An interrupted provider call can consume usage again on recovery—execution is at least once.

Repeated requests reuse saved results indefinitely. A job for the same owner and media (same site media ID, or identical content bytes) with the same kind, provider, resolved model and languages completes from the newest retained output without downloading or calling the provider; understanding and articles also require the exact same prompt, while transcription ignores its prompt hint. The job's `cachedFrom` names the reused result. Set `force: true` in the request (CLI `--force`) to process from scratch, for example while iterating on prompts; the fresh output becomes the one later requests reuse. See [ADR 0008](docs/adr/0008-result-reuse.md).

## Articles

An `article` job turns a video into a short structured article: a title, a one- or two-sentence dek, about three takeaways, three to six sections with timestamps, an audience line, categories picked from those the prompt lists, and figures that are real frames of the video. The server downloads the video at up to 720p, transcribes it locally, offers the writer at most 40 distinct scene-change frames and makes one call to `claude-code` or `codex`; nothing falls back to a paid API. The result lists the frames its figures use; `GET /v1/frames/{id}` with the bearer token (`media frame <id> -o file`) returns each as WebP, and frames are kept as long as the result. The writer follows [one style guide file](packages/adapters/prompts/article-style-guide.md). `MEDIA_ARTICLE_TIMEOUT_MS` (default 20 minutes) bounds the writer call. `media schema result` shows the result fields. An unusable article (too few or too many sections or takeaways, an empty field, a timestamp outside the media) fails with retryable `provider_invalid_output`, and `media retry` reuses the saved transcript for a new writer call; a faulty figure is dropped instead.

## Admin and retained history

Open your Media Ingest origin or `/admin` and enter the owner API token. The dashboard shows running/queued work, recent failed jobs with explicit retry, and paginated successful history. Open a saved result to read its output, translation, timestamps and media identifiers, or download text/JSON. The token stays in tab memory and is cleared on sign-out.

Successful outputs and their media metadata are retained in `processed_media`. Completed and failed execution records, including checkpoints, expire after 30 days; active jobs are excluded. Cleanup runs at startup and on the maintenance timer (`MEDIA_MAINTENANCE_INTERVAL_MS`, default hourly) in batches of 100. Failed uploads remain available as standalone files when their job records expire. Successful-upload cleanup continues independently. History contains source links and available metadata, while raw media follows the existing file lifecycle.

```sh
media history
media result <original-job-id>
media history --input '{"limit":20,"before":"<last-result-id>"}'
```

Migration 003 preserves existing successful outputs before enabling expiry. Historical results retain their original request and fingerprint but may lack filenames or inspection metadata. Stop older API/worker instances before applying this migration. Migration 004 only adds the result-reuse fingerprint index and can be applied while older instances run. Migration 005 adds the article frame table, changes no existing data and must be applied before 1.8.0 starts.

**Migration 006:** Stop old API and worker processes before running `pnpm db:migrate`. It copies saved chunks into child rows, removes the embedded copies and obsolete request hashes, and adds document checks. Do not restart old binaries against this layout.

After changing SQL migrations, run `pnpm db:generate` with the disposable `TEST_DATABASE_URL` below and commit `packages/adapters/src/database.generated.ts`. `pnpm check` runs `pnpm db:verify` against the migrated test schema. Builds use the committed Kysely types without connecting to Postgres.

## Verification

```sh
docker compose -f compose.test.yml up -d --wait
export TEST_DATABASE_URL=postgres://postgres:test-only@127.0.0.1:54329/media_ingest_test
pnpm check
docker compose -f compose.test.yml down
```

`pnpm check` builds, typechecks, runs oxlint/oxfmt, verifies dependency and release boundaries, runs Vitest with 80% lines/statements/functions and 75% branch gates, runs real HTTP/CLI/MCP/PostgreSQL E2E, and installs the CLI tarball offline in an isolated home. The E2E database must be disposable and named with `test`; suites reset its `media_v1` tables. Run persistence tests and E2E sequentially when sharing a database. `pnpm test` fails without `TEST_DATABASE_URL` unless `MEDIA_SKIP_DB_TESTS=1` skips the PostgreSQL suites explicitly, as the pre-commit hook does. Tests use deterministic provider doubles; they do not spend external provider credits. An adapter test invokes real ffmpeg.

## Releases

All packages and the API use one version. Update the root/package versions and `RELEASE_VERSION` together; `check:boundaries` rejects drift. Tag `v<version>` to run the release workflow. It runs all gates, builds the API image, packs the self-contained CLI and libraries, and publishes one GitHub release only after all assets are uploaded to a draft. No npm registry is required for CLI installation. SDK consumers can install the matching contracts, SDK and adapters tarballs together, or publish the library set to their registry.

`pnpm release:prepare` creates local tarballs, OpenAPI and a revision/contract/hash manifest under `release/<version>`. CI adds the matching container image and checksums. The CLI checks the deployed contract before each mutation; the server also rejects mismatched supplied fingerprints. Source boundary checks forbid CLI/client imports of SDK or adapters. REST routes, MCP tools and CLI commands derive from the same catalog.
