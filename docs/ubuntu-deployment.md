# Ubuntu configuration and deployment

The [Compose service](../docker-compose.yml) binds Media Ingest to host loopback on port 4000 and persists uploads, private evidence, published figures and subscription credentials in named volumes. Provision the database and ingress before starting the replacement service. The [configuration schema](../apps/api/src/config.ts) defines accepted values.

| Setting | What to supply |
| --- | --- |
| `DATABASE_URL` | The owner's PostgreSQL or Neon connection string. Use a separate disposable database for tests. |
| `MEDIA_PUBLIC_URL` | The exact client-facing HTTPS origin of **Media Ingest**, including a nonstandard port if used. The server derives OAuth issuer, consent URLs and the MCP resource from it and checks the incoming Host. Configure a TLS reverse proxy to preserve that authority and forward to `127.0.0.1:4000`. Loopback HTTP is supported for local development. |
| `MEDIA_OWNER_TOKEN` | An operator-generated secret of at least 32 characters. Generate 32 random bytes with `openssl rand -hex 32` in a private terminal or use a password manager. Store it in the service's protected environment and configure trusted clients with the same value as their bearer token. It grants full owner access and authorizes OAuth consent. |
| `TELEGRAM_PROXY_URL` | The Telegram Proxy API origin reachable **from the worker container**. On the same Docker host, use the shared network configuration below and `http://telegram-proxy:4040`. On different hosts, use the proxy's HTTPS endpoint and verify container reachability. |
| `TELEGRAM_PROXY_TOKEN` | The proxy operator's `API_BEARER_TOKEN` when proxy bearer authentication is enabled. Media Ingest sends it only to the configured Telegram proxy. |

## Keep an idle Neon compute suspended

Neon suspends a compute after five minutes without queries; on the Free plan that delay is fixed and compute time counts against the monthly CU-hour allowance. Idle workers therefore issue no queries: submissions and retries wake them inside the API process, and housekeeping runs when the queue empties. Two optional settings control the remaining periodic queries ([ADR 0013](adr/0013-idle-database-quiet.md)). Both timers start together, so an idle service wakes the compute about twice an hour by default.

- `MEDIA_WORKER_IDLE_POLL_MS` (default `1800000`, 30 minutes; 1000 to 86400000): fallback claim that recovers jobs whose lease expired without a process restart and jobs queued by another process. A job interrupted by a restart or deploy resumes about a minute after startup, once its lease expires. Values below five minutes keep a Neon compute awake.
- `MEDIA_MAINTENANCE_INTERVAL_MS` (default `3600000`, one hour; 60000 to 86400000): fallback pass for completed-upload cleanup, 30-day job expiry, expired unpinned evidence and orphan file cleanup, and auth pruning.
- `MEDIA_DOWNLOAD_TIMEOUT_MS` (default `900000`, 15 minutes; 60000 to 86400000): deadline for resolving and downloading one source. Raise it with `MEDIA_MAX_DOWNLOAD_BYTES` for slow hosts.
- `MEDIA_PROVIDER_TIMEOUT_MS` (default `600000`, 10 minutes; 60000 to 7200000): deadline for each API provider call (upload, processing wait, each generation).
- `MEDIA_INTERNAL_HOSTS` (Compose default `media-ingester-api-1:4000`): comma-separated `host[:port]` values accepted as `Host` besides the public origin, for services on a shared Docker network that cannot resolve the public name. Any other `Host` is refused with `invalid_host`.
- `MEDIA_ASR_MODEL_DIR` (set by the image to `/opt/asr/parakeet-tdt-0.6b-v3`), `MEDIA_ASR_THREADS` (default `4`), `MEDIA_ASR_CONCURRENCY` (default `1`) and `MEDIA_ARTICLE_TIMEOUT_MS` (default `1200000`) configure local speech recognition and article jobs; none needs a value in a Compose deployment. Leave about 2 GB of memory for the loaded model.
- `GOOGLE_SERVICE_ACCOUNT_JSON` must be a JSON object; an invalid value stops startup with only the variable name.

At startup the server removes attempt workspaces whose lease no process holds (judged by the database clock), direct resolve and download workspaces older than ten minutes, its container's subscription temporary directories and this host's stale subscription credential locks. Run one API process per container and credential home. A subscription lock left by a container with another host name, such as a 1.6.1 container killed during a subscription call, fails subscription jobs with `subscription_lock_stale` until you confirm no other server uses that credential home and remove its `.media-subscription.lock` directory. The image pins yt-dlp; rebuild deliberately to upgrade it.

An open, visible `/admin` page refreshes every 4 seconds while jobs are running or queued and about every 30 seconds otherwise, and stops while hidden; a visible tab still keeps the compute awake, so close it or switch tabs when finished. Docker's `/healthz` check does not query the database.

## Check the routes

On Ubuntu, run `tailscale serve status` to identify which external origin forwards to Media Ingest. A raw TCP forward to the HTTP listener does not provide HTTPS. Choose a free HTTPS listener or a dedicated hostname and route it to host port 4000. For example, if port 8446 is available, `tailscale serve --bg --https=8446 http://127.0.0.1:4000` creates a tailnet-only HTTPS listener. Set `MEDIA_PUBLIC_URL` to the exact HTTPS origin it reports with no path. The MCP endpoint is the origin plus `/mcp`. Test health and OAuth discovery through that same origin.

For Telegram on the same Docker host, start the proxy project first, then add the following non-secret settings to the Media Ingest deployment environment. The [optional Compose override](../compose.telegram.yml) attaches the API to the proxy's existing network while retaining its own default network. Set `TELEGRAM_PROXY_NETWORK` if the proxy uses a different Compose project/network name.

```sh
COMPOSE_FILE=docker-compose.yml:compose.telegram.yml
TELEGRAM_PROXY_URL=http://telegram-proxy:4040
# TELEGRAM_PROXY_NETWORK=telegram-proxy-api_default
```

The proxy can keep its host port bound to `127.0.0.1`. A port bound to host loopback cannot be reached through the host's tailnet IP from another bridge container; the Docker service name reaches the proxy directly on the shared network. Laptop clients use the proxy's HTTPS endpoint instead. Test reachability from the **Media Ingest** container and print only the HTTP status. A 401 confirms reachability when the proxy requires authentication.

```sh
docker compose exec -T api node -e 'fetch(new URL("/healthz", process.env.TELEGRAM_PROXY_URL), {signal: AbortSignal.timeout(5000)}).then(r => console.log(r.status))'
```

## Subscription logins

The image pins Codex 0.173.0 and Claude Code 2.1.309; `MEDIA_CODEX_PATH` and `MEDIA_CLAUDE_PATH` may point elsewhere only at those versions. Each CLI keeps its login in its own Compose volume (`MEDIA_CODEX_HOME=/auth/codex`, `MEDIA_CLAUDE_HOME=/auth/claude`), owned by the container user and writable so the CLI can refresh it; the host's normal `CODEX_HOME` and `CLAUDE_CONFIG_DIR` are never reused. Log in once as the owner with the commands in the [README](../README.md#run), then verify one representative subscription job.

Never bind-mount a host shim, bake credentials into an image, print or inspect credential files, pass login tokens as shell arguments, or reset a store from an old copy at startup: a refresh rotates the token, so two stores sharing one refresh token break each other ([Codex refresh](https://learn.chatgpt.com/docs/auth/ci-cd-auth)). For Claude, the native `setup-token` flow is an alternative with a finite lifetime; never use `--bare`, which ignores subscription login ([Claude authentication](https://code.claude.com/docs/en/iam)). Revocation or changed login requirements still need the owner. The service is single-owner and must not expose the subscription to other users.

## Refresh YouTube cookies

YouTube downloads read a YouTube-only cookie jar from the media volume. Set `YT_DLP_COOKIES_PATH=/data/cookies/youtube.txt` (or the YouTube entry of `YT_DLP_AUTH_JSON`) in the deployment environment. Public videos download without cookies; the jar matters for content that needs an account.

YouTube rotates session cookies only inside a live browser, so a static export goes stale. Sign in on youtube.com itself (not only to the Google account) in a normal window of the host's snap Firefox on the desktop session, then quit Firefox. Prefer a secondary account. The [refresh script](../scripts/refresh-youtube-cookies.py) reads the default profile (or the profile directory named as its argument) read-only and keeps unexpired first-party `youtube.com` cookies only. With `--visit` it first opens YouTube in the desktop Firefox so the session rotates, then quits the browser if it started it; with Firefox already open it only adds a tab. Before replacing the jar atomically through a one-off `api` container, it checks the export against a login-only YouTube feed. A logged-out or failed export leaves the previous jar in place and exits non-zero. The jar goes to the checkout's default Compose project unless `--project` names one; repeat `--project` to feed several stacks from one export, and pass the same flags with `--install-timer` so the timer keeps them.

```sh
scripts/refresh-youtube-cookies.py --visit         # refresh once
scripts/refresh-youtube-cookies.py --install-timer # weekly systemd user timer running --visit
scripts/refresh-youtube-cookies.py --install-timer --project media-ingester --project media-v2 # one export, two stacks
systemctl --user status media-ingest-youtube-cookies.service
```

YouTube may also require a JavaScript runtime and a proof-of-origin token provider; pin and validate yt-dlp, the runtime and any plugin together ([PO-token guide](https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide)).

The timer needs user lingering (`loginctl enable-linger`) and opens Firefox on the desktop session when one exists, headless otherwise. A failed run means the YouTube session was revoked: sign in again in Firefox and start the service. The script never signs in or answers account challenges.

## Configure Telegram bearer authentication

The proxy operator supplies a shared secret. In the proxy's protected environment, set `API_AUTH_ENABLED=true` and `API_BEARER_TOKEN` to a newly generated secret. Set the identical value in Media Ingest as `TELEGRAM_PROXY_TOKEN` and update any other proxy clients. Keep the Media Ingest owner token separate. The proxy compares bearer credentials against its configured secret. If authentication is disabled, the client can omit the token and any caller that can reach the proxy has the same unauthenticated access. See the proxy's [settings](https://github.com/DimaPhil/telegram-proxy-api/blob/13784b00ea283f7ff15745f08235bbc68d39bdb0/src/telegram_proxy_api/config.py) and [authorization check](https://github.com/DimaPhil/telegram-proxy-api/blob/13784b00ea283f7ff15745f08235bbc68d39bdb0/src/telegram_proxy_api/dependencies.py).

Recreate the affected services after changing their environment. Verify that a protected route such as `/me` returns 401 without credentials and 200 with the intended bearer. Discard response bodies and keep tokens out of commands, logs and chat.

Proxy failures that only the operator can fix fail Telegram jobs at once with `source_not_configured` instead of being retried: a rejected `TELEGRAM_PROXY_TOKEN` (401), a revoked or expired proxy Telegram session (503 `telegram-auth-required`; run `telegram-proxy-auth` on the proxy and restart it) and a frozen account (403 `account-frozen`). Fix the proxy, then retry the job. A proxy 429 waits for its `Retry-After`, up to one minute per retry. Recognizing the problem types needs a proxy release that includes [telegram-proxy-api#9](https://github.com/DimaPhil/telegram-proxy-api/pull/9); an older proxy's failures are retried as unavailable.

## Start the service

For Neon, link the desired project and branch with `neon init` and run `neon deploy` from the repository root. The [Neon policy](../neon.ts) uses Postgres. Transfer the pulled `DATABASE_URL` and `DATABASE_URL_UNPOOLED` to the service environment over SSH. The API uses the pooled connection and the explicit migration command prefers the direct connection. Keep both URLs out of Git.

To upgrade a `media_v2` installation follow [offline cutover and rollback](../README.md#offline-cutover-and-rollback), including the drain and paired snapshot before migration. Keep the existing Compose project (for example `COMPOSE_PROJECT_NAME=media-v2`) so the same `media-data` and credential volumes stay mounted: subscription logins and cookie jars carry over, and version 3 writes only under `/data/v3`. For a first installation use an unused Compose project, confirm the `media-data` volume is empty, set `MEDIA_INTERNAL_HOSTS` to the actual trusted internal host and port (for example `media-v2-api-1:4000`), updating internal clients too, and log in once in the new credential volumes. Never copy refresh tokens.

Prepare the private service environment from the deployment example and configure [providers](../README.md#run). Back up all of `/data`, including `/data/v3/frames` and `/data/v3/evidence`, together with PostgreSQL. Do not expose the volume over HTTP. In the reviewed checkout with external traffic paused:

```sh
docker compose build
docker compose run --rm api node dist/migrate.js
docker compose up -d
```

When upgrading from `media_v2`, run the migration as `node dist/migrate.js --carry-over-v2` to copy OAuth entries and processing defaults. The migration creates only `media_v3`; startup checks it rather than migrating. Verify `/healthz` and authenticated `info`, then complete the [smoke and quality checks](../README.md#offline-cutover-and-rollback) before reopening traffic. Keep the old project stopped and intact for rollback; do not remove volumes.

## Read job failures

Each failed attempt writes one JSON line to the container log, without content, tokens or source URLs ([ADR 0014](adr/0014-agent-facing-errors-and-progress.md)). Version 1.6.0 replaced the earlier `Job processing failed <id> <ErrorName>` text. Filter by event:

```sh
docker compose logs api --since 24h | grep '"event":"job_failed"'
```

Worker, maintenance and request failures log `worker_failed`, `maintenance_failed` and `request_failed` lines with `errorName`, an optional `errorCode`, and `code`, `message` and `retryable` for the service's own errors.

A line carries `jobId`, `code`, `retryable`, `errorName`, an optional system or driver `errorCode` such as `ECONNRESET` or `ENOSPC`, the service's own message for known errors, and details such as `stage`, `attempt`, `provider`, `model`, `chunkIndex`, `chunkStartMs`, `chunkEndMs`, `finishReason`, `promptTokens`, `outputTokens`, `httpStatus`, `parseErrorPosition` and `calls`. The same code and details appear in the job's `error` for API, MCP and CLI callers.
