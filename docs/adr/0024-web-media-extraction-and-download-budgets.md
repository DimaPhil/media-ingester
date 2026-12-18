# ADR 0024 · Extract public web media and choose renditions within download budgets

**Status** Accepted.

## Context

The HTTP adapter saved HTML pages and HLS or DASH manifests as if they were media files. Some course pages embed one player that a generic extractor misses. Long recordings can exceed 1 GiB even when a smaller rendition would work. A page can also point a server-side downloader at private networks or unbounded streams.

## Decision

Keep the existing `http` contract and locator identity. Stream direct files as before. On the API, inspect the final response type and delegate public pages and manifests to yt-dlp. Standalone Node adapters require explicit opt-in. Keep registered top-level sites on their existing extractors and never pass their credentials to web extraction.

Read at most 2 MiB of HTML for iframe discovery. Try the page first, then one eligible player with an origin-only referrer. Reject multiple known players, playlists and live web media. Keep the target and extraction in the private attempt workspace. Refresh expired links from the original source once. Extractor IDs and signed targets stay out of HTTP metadata and cache keys.

For web extraction, bind a temporary HTTP and CONNECT proxy to loopback. Permit only ports 80 and 443 and pin connections to validated public DNS answers. A denied request that causes failure is terminal. Count aggregate responses and tunnels, with 16 MiB for resolution and a bounded overhead allowance for downloads. Stop the child process group on cancellation, timeout or overflow. The image includes AES support for native HLS. Host or container egress rules must still contain any tool that ignores proxy settings.

Rank saved formats using reported sizes or estimated bitrate and duration, including split audio. Prefer 1 GiB or less. When all sized choices exceed the preference, take the smallest within the 4 GiB limit. Use unknown sizes last and enforce the exact limit on the artifact. Caller caps reduce both budgets. Use bitexact merging and remuxing so retries can reuse checkpoints.

## Consequences

A larger download may occupy a worker for up to the 30-minute phase deadline. Plan space for fragments, merged output and simultaneous jobs. Signed URLs can expire, and extraction cannot handle every dynamic page. Set `MEDIA_ALLOW_WEB_EXTRACTION=false` to restore direct HTTP behavior. See the [Ubuntu runbook](../ubuntu-deployment.md).

[HTTP adapter](../../packages/adapters/src/sources/http.ts) · [Proxy](../../packages/adapters/src/egress-proxy.ts) · [Selector](../../packages/adapters/src/sources/yt-dlp-formats.ts) · [Runner](../../packages/adapters/src/sources/yt-dlp-runner.ts) · [HTTP tests](../../packages/adapters/test/http-source.test.ts) · [Proxy tests](../../packages/adapters/test/egress-proxy.test.ts) · [Selection tests](../../packages/adapters/test/yt-dlp-formats.test.ts)
