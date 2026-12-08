# Media providers and server integration

Architecture and integration reference, updated 2026-12-06. The subscription adapters implement the selected design in the rewritten service. Local implementation/tests, the earlier live feasibility probe, dedicated-container validation and production deployment are separate evidence categories; current acceptance limits are recorded below.

## Provider boundaries

| Provider | Transcription | Understanding | Authentication |
| --- | --- | --- | --- |
| Gemini API | Audio or native video | Native video/audio | API key |
| OpenAI Audio API | Extracted audio | No native video path in this adapter | API key |
| Google Speech | Extracted audio | None | Google credentials |
| Codex (`codex`) | Experimental native WebRTC v3 audio | Timestamped frames plus local transcript in initial context | Dedicated ChatGPT login |
| Claude Code (`claude-code`) | Not exposed as a transcription provider | Timestamped frames plus local transcript in initial context | Dedicated Claude login |
| Local (`local`) | Parakeet TDT 0.6b v3 on the server CPU | None | None; needs the model directory |

`codex` and `claude-code` also write `article` jobs; see [Article jobs](#article-jobs).

Every Gemini call sends `generationConfig.responseJsonSchema` with `responseMimeType: application/json`, so constrained decoding returns valid JSON. Chunk calls cap `maxOutputTokens` by chunk duration, so a repetition loop stops early. Unusable or truncated chunk output is requested again within three calls; truncation then fails retryable with `provider_output_truncated`, and refusals or blocked prompts fail with non-retryable `provider_blocked` ([ADR 0014](adr/0014-agent-facing-errors-and-progress.md), [structured output](https://ai.google.dev/gemini-api/docs/structured-output)). Gemini supports video files directly; preserve video when the inspected source contains it, including transcription requests. Public, finished YouTube videos are passed to Gemini by URL with per-chunk clip offsets instead of being downloaded ([ADR 0011](adr/0011-gemini-youtube-urls.md)). OpenAI transcription extracts audio first. `gpt-4o-transcribe` and `gpt-4o-mini-transcribe` document a 2,000-token output cap, so they use 3-minute chunks and a response that reaches the cap fails non-retryable `provider_output_truncated`. Results from these models made before 1.7.0 used 10-minute chunks and may be cut short without an error; result reuse still returns them, so submit such media again with `--force` (`force: true`) when a complete transcript matters; Whisper and diarize models keep 10-minute chunks and their segments are clamped to the chunk. Gemini uploads stream from disk. `MEDIA_PROVIDER_TIMEOUT_MS` applies to each provider call, not to a whole chunk. Google Speech requires `GOOGLE_PROJECT_ID` or `GOOGLE_SPEECH_RECOGNIZER`. Provider format selection belongs to the provider port; the SDK must not switch on vendor names. See [Gemini video input](https://ai.google.dev/gemini-api/docs/video-understanding) and [OpenAI audio workflows](https://developers.openai.com/api/docs/guides/audio).

Codex's documented `exec` interface supports image attachments and structured output, but no audio-file transcription flag. This is not the whole native interface: Codex 0.163.0 app-server's generated protocol also accepts `audio` and `localAudio` inputs. Inspection of the installed desktop application's attachment code shows that it adds local audio only when `model/list` advertises the `audio` input modality. A native ChatGPT-authenticated probe using a short synthetic WAV was accepted, but the selected `gpt-6-astra` model reported it could not access the audio. The same account's model catalog advertised only text/images for every returned model. Thus protocol acceptance alone is insufficient evidence of audio understanding. See [app-server](https://learn.chatgpt.com/docs/app-server) and [CLI reference](https://learn.chatgpt.com/docs/cli/reference).

The installed desktop application separately contains a dictation transcription request path; this is distinct from sending an audio attachment to the main model. The Sign in with ChatGPT token-sharing integration excludes transcription and audio/video for that particular flow; it does not establish that every subscription product lacks speech recognition. No supported batch adapter for the desktop dictation service has been established. Third-party tools that reuse private transcription endpoints would be a separate experimental integration. See [token-sharing limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations).

### Verified Codex subscription transcription prototype

On 2026-10-24, unmodified Codex CLI 0.163.0 successfully transcribed a synthetic recording on both the local Mac and `lilfeel-ai-mf`, using existing native ChatGPT login with API-key environment overrides removed. The working route is `codex app-server` → ephemeral thread → `thread/realtime/start` with `transport.type=webrtc`, `version=v3`, and `outputModality=audio`. A headless WebRTC peer (werift) exchanges SDP through app-server; ffmpeg sends the recording as paced Opus/RTP. The peer receives `input_transcript.added` events with text and time offsets, while app-server also emits `thread/realtime/transcript/delta` with `role=user`. These are recognized input words, not a generated assistant paraphrase. Native CLI owns authentication; the prototype neither reads credential files nor calls a transcription endpoint directly.

The Linux server returned: “The copper lantern costs forty-seven dollars. Delivery is on Thursday.” This matches the synthetic recording, including its final word. The local run recognized the same words with capitalization/punctuation differences. WebSocket transport fails with “realtime conversation requires API key auth”; default WebRTC v1 fails with a protocol-header error. Explicit v3 succeeds without modifying the CLI or injecting headers. The implementation's [transport-specific auth and version headers](https://github.com/openai/codex/blob/rust-v0.163.0/codex-rs/core/src/realtime_conversation.rs) explain the difference.

This was a feasibility probe using a short synthetic sample, not production acceptance. It established a working subscription route, not general ASR accuracy or native video understanding. The integrated adapter retains the experimental label, pins CLI/protocol, streams bounded clips at playback speed, validates finalized input-transcript events, and closes its CLI, encoder, WebRTC and UDP resources. On 2026-11-10 a 4.6-minute English video ran through six consecutive sessions and three concurrent sessions on one account. A session in which Codex opens no speech turn returns an empty transcript instead of failing. Hour-scale recordings, language coverage, account concurrency limits and dedicated-container refresh/restart remain separate live validation work. Faster-than-playback ingestion is not promised.

Completion waits for final text from every opened speech turn, with about 15 seconds of grace once some text is final and a one-minute limit when none is ([ADR 0017](adr/0017-codex-asr-completion-and-lock-recovery.md)). It is still inferred from events and timers, not a verified final-transcript acknowledgement, and whether Codex opens exactly one turn per utterance has not been verified live; keep this visible as an experimental limitation. PCM extraction and the artifact's canonical `durationMs` exclude codec padding from the 60-second chunk limit and timestamp checks.

Claude supports native `claude -p` subscription use. Its documented model inputs are text and images, but Claude Code also has a separate subscription-backed [voice dictation service](https://code.claude.com/docs/en/voice-dictation). That documented microphone flow is not a batch audio-file interface. Neither the inspected CLI flags nor public Agent SDK 0.3.310 types establish a file-transcription bridge. Cowork can process files with sandbox tools, so successful video attachment processing must not be dismissed based solely on model modalities. A trace of a successful Cowork task is needed to identify whether it used preprocessing, local ASR or a connector. See [Cowork architecture](https://support.claude.com/en/articles/14479288-claude-cowork-architecture-overview), [subscription usage](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan), and [headless output](https://code.claude.com/docs/en/headless#get-structured-output).

## Selected subscription pipeline

```mermaid
flowchart LR
  Source[Source adapter] --> Video[Verified local media]
  Video --> Audio[Bounded audio chunks]
  Video --> Frames[Timestamped sampled frames]
  Audio --> ASR[Local CPU engine]
  ASR --> Transcript[Transcript with provenance]
  Transcript --> Initial[Prepared initial context]
  Frames --> Initial
  Initial --> CLI[Native Codex or Claude CLI]
  CLI --> Check[Schema and timestamp validation]
  Check --> Store[Durable chunk checkpoint]
```

Select `provider: "codex"` for subscription transcription or understanding, and `provider: "claude-code"` for subscription understanding. Claude transcription is rejected structurally by the request schema. For both understanding providers, the adapter prepares timestamped sampled frames and a transcript from the local CPU engine before starting the understanding agent ([ADR 0018](adr/0018-local-transcription-and-article-jobs.md)). Codex realtime transcription is not part of this pipeline any more: it runs only for a transcription request that names `codex`. They are present in its initial context; the agent is not expected to discover the media, transcribe it itself, or retrieve missing context through tools. Audio-only understanding supplies the transcript; silent video skips ASR and supplies frames with explicit no-audio context.

Subscription chunks are capped at 60 seconds and end in a measured pause when one exists near the limit; otherwise neighbors overlap and are stitched ([ADR 0009](adr/0009-pause-aligned-chunks.md)). Frames are sampled every 5 seconds. Sampling is not full-motion video perception, and events between frames can be missed. Final results retain optional `provenance.transcription = { provider: "local", engine: "sherpa-onnx", model: "parakeet-tdt-0.6b-v3" }` and `provenance.frameIntervalMs`; results made before 1.8.0 carry `{ provider: "codex", protocol: "realtime-v3", model: null }`. The top-level provider/model identify the requested understanding backend. For standalone Codex ASR, `model: "codex-realtime-v3"` identifies the route, not the unknown service-selected ASR model. Do not attribute that ASR to the Codex reasoning model or to Claude.

No subscription path falls back to a paid API. Translation uses the selected subscription agent; Codex ASR translation uses the configured Codex understanding model rather than passing the route label as a reasoning model. API-backed Gemini/OpenAI/Google Speech remain separately and explicitly selectable. A failed subscription call fails the job; successful chunks retain the normal SDK checkpoints. The ChatGPT backend offers models per CLI version: Codex 0.163.0 rejected `gpt-6.2-astra` with HTTP 400 `model_not_found` (`model_not_in_accessible_catalog`) while 0.173.0 accepted it on the same account. A model the account's CLI does not offer fails non-retryable `subscription_model_unavailable`, with a next step to submit without `model`; upgrade the pinned CLI when a newer model is needed.

Run the native unmodified CLI with argument arrays, bounded input/output, a deadline, and cancellation. Use an isolated job directory and allowlisted environment, excluding inherited API-key, proxy and integration overrides. Disable unrelated tools, MCP servers, hooks and user instructions. Supply prepared images and text in the initial request rather than allowing model-directed downloads. Validate structured output and chunk-relative timestamps; fail on empty or malformed results.

The runtime serializes access to each dedicated credential home across processes with `.media-subscription.lock`. Codex ASR releases it once its realtime session connects, so ASR chunks run in parallel up to `MEDIA_CHUNK_CONCURRENCY`; reasoning calls hold it for their whole run ([ADR 0012](adr/0012-parallel-codex-asr.md)). Running workers never replace a lock. At startup the server removes this host's provably stale locks (dead PID, or the same PID recorded by an earlier process instance); the Compose file pins the container hostname so a recreated container still recognizes them. A lock from another host still needs operator verification before removal ([ADR 0017](adr/0017-codex-asr-completion-and-lock-recovery.md)). A credential home must be an absolute writable canonical directory, not a symlink or the ordinary host agent home. Native CLI failures distinguish required login, usage limits, deadline and cancellation without reflecting private stdout/stderr into job errors.

The [Codex provider](../packages/adapters/src/providers/codex.ts) and [Claude Code provider](../packages/adapters/src/providers/claude-code.ts) supply their respective [CLI reasoners](../packages/adapters/src/reasoning/). They share frame and transcript preparation in `subscription-media.ts` and `subscription-understanding.ts`, and process isolation in `subscription-runtime.ts`. The transcript comes from `local-asr.ts`. `codex-audio.ts` serves only the explicit Codex transcription provider. The SDK invokes each through `ProviderAdapter`.

## Local speech recognition

The `local` provider and every subscription path use one engine: NVIDIA Parakeet TDT 0.6b v3 (int8, the sherpa-onnx export) through `sherpa-onnx-node` 2.0.3 on the CPU. The Docker image carries the model in `/opt/asr/parakeet-tdt-0.6b-v3`; [`scripts/fetch-asr-model.sh`](../scripts/fetch-asr-model.sh) pins the archive by SHA-256 and also serves a host run (`scripts/fetch-asr-model.sh <dir>`, then `MEDIA_ASR_MODEL_DIR=<dir>`). The model is loaded once per process by the first transcription and stays in memory, about 1.9 GB resident.

| Server setting | Purpose |
| --- | --- |
| `MEDIA_ASR_MODEL_DIR` | Directory with `encoder.int8.onnx`, `decoder.int8.onnx`, `joiner.int8.onnx` and `tokens.txt`; set by the image |
| `MEDIA_ASR_THREADS` | CPU threads of one decode, default 4 (1 to 64) |
| `MEDIA_ASR_CONCURRENCY` | Windows decoded at once across all jobs, default 1 (1 to 8); each concurrent decode adds memory |
| `MEDIA_ARTICLE_TIMEOUT_MS` | Deadline of the one writer call of an article job, default 1200000 ms (120000 to 3600000) |

Audio is decoded in windows of at most 30 seconds, each cut at the quietest point of its last 8 seconds, and token timestamps are grouped into sentence-like segments. The model covers 25 European languages including English and Russian and does not report which one it heard, so `detectedLanguage` is null. It does not translate: a `local` request with `targetLanguage` is rejected at submit. Without `MEDIA_ASR_MODEL_DIR`, `local` requests, subscription understanding and article jobs are rejected at submit with `provider_not_configured` naming the setting. Measured on the 16-core deployment host on 2026-12-06: a 17.5-minute talk in 46 seconds with four threads.

## Article jobs

`{ "kind": "article", "source": …, "provider": "claude-code" | "codex", "prompt"?: …, "model"?: …, "force"?: … }` turns a video into a short structured article with real frames. The prompt is optional and carries reader focus, output language and the category names to choose from. The pipeline downloads video at up to 720p, transcribes the whole audio locally, offers the writer at most 40 distinct scene-change frames and makes one call to the selected subscription agent with the [style guide](../packages/adapters/prompts/article-style-guide.md). Job stages are `downloading`, `inspecting`, `transcribing`, `framing`, `writing` and `rendering`. A source without video yields an article without figures; a source without audio is written from its frames.

The completed `result` has `kind: "article"`, `article` (`title`, `dek`, `takeaways[]`, `sections[]` with an optional `figure`, `audience`, `categories[]`, `language`), `frames[]` (`id`, `atMs`, `width`, `height`, `contentType: "image/webp"`, `bytes`) for the frames figures refer to, `text` (a plain-text rendering), `segments` (the transcript), `detectedLanguage`, `provider`, `model` and `provenance`. `figure.frameId` equals a `frames[].id`, the SHA-256 of the stored bytes. `GET /v1/frames/{id}` with the bearer token returns the WebP bytes; an unknown frame, or another owner's, is 404. Frames are kept as long as the result is retained. `categories` contains only names that appear in the prompt.

An unusable article (fewer than three or more than six sections, fewer than two takeaways, an empty field, a timestamp outside the media) fails with retryable `provider_invalid_output`; `media retry` reuses the saved transcript and makes a new writer call. A faulty figure is dropped instead. Other writer failures use the `subscription_*` codes. Nothing in this pipeline calls a paid API.

## Earlier server observation — not deployment evidence

The host `lilfeel-ai-mf` has Codex CLI 0.163.0 logged in with ChatGPT and Claude Code 2.1.309 logged in through Claude.ai. Codex subscription transcription was subsequently verified with the short synthetic recording described above. Claude live inference and credential refresh remain untested.

At inspection time, the existing `media-ingest-api-1` container had neither CLI installed. Its mounts were an application config file, a temporary media volume, and a read-only host Firefox profile under `/root/.mozilla/firefox`; yt-dlp was 2026.03.17. No Firefox process was observed, so mounting that profile alone did not keep website cookies fresh. EasyCLIProxyAPI was running on the host, but this design uses native CLIs directly. These observations describe the old deployment and must be rechecked before operational changes.

The Telegram proxy repository has a persistent session volume and a separate interactive authentication profile. No Telegram proxy container or listener on its default port 4040 was observed. This does not rule out a differently configured remote proxy; actual Telegram availability remains unverified.

## Dedicated container authentication

Use a dedicated persistent writable credential directory per CLI, owned by the container UID. The image pins Codex 0.173.0 and Claude Code 2.1.309. Never bind-mount a host shim or bake credentials into image layers. Authenticate each dedicated container identity using the CLI's own flow; do not copy the server's entire agent home, with its unrelated settings, histories and integrations.

| Server setting | Purpose |
| --- | --- |
| `MEDIA_CODEX_HOME` | Dedicated Codex credential directory for `codex` requests; Compose uses `/auth/codex` |
| `MEDIA_CLAUDE_HOME` | Dedicated Claude credential directory for `claude-code`; Compose uses `/auth/claude` |
| `MEDIA_CODEX_PATH`, `MEDIA_CLAUDE_PATH` | Optional native binary overrides; pinned compatible binaries are still required |
| `MEDIA_CODEX_MODEL` | Codex understanding/translation model, default `gpt-6.1-sol` |
| `MEDIA_CLAUDE_MODEL` | Claude understanding/translation model, default `sonnet` |
| `MEDIA_SUBSCRIPTION_TIMEOUT_MS` | Per chunk/translation operation deadline including credential-lock waits; default 600000 ms, configurable 90000–1800000 ms; not a whole-job limit |

The normal host `CODEX_HOME` and `CLAUDE_CONFIG_DIR` are not implicitly reused. Compose mounts dedicated persisted auth volumes separately from `/data`. CLI login operates on those same volumes; auth records must survive container replacement and remain writable for native refresh.

```sh
docker compose run --rm --no-deps -e CODEX_HOME=/auth/codex api codex -c 'cli_auth_credentials_store="file"' login --device-auth
docker compose run --rm --no-deps -e CLAUDE_CONFIG_DIR=/auth/claude api claude auth login --claudeai
```

Perform these interactive logins as the owner. Do not print or inspect credential files, pass login tokens in shell arguments, or copy refreshed token files between simultaneously active host/container stores. Login-command availability is checked against the pinned CLI; successful login and refresh still need verification in the intended deployment.

For Codex, use a dedicated `CODEX_HOME`, file-backed auth, and native device login. Let Codex refresh credentials and retain the updated file. Do not reset it from an old seed at container startup or share one refresh-token copy across concurrent host/container users. This is the documented trusted-private automation pattern; revocation can still require another login. See [Codex refresh and persistence](https://learn.chatgpt.com/docs/auth/ci-cd-auth).

For Claude, use a writable `CLAUDE_CONFIG_DIR` and native login. Alternatively, the native `setup-token` flow provides a long-lived token with a finite lifetime; that is a different renewal tradeoff. Remove inherited API-key/provider overrides when subscription mode is selected, and do not use `--bare`, which ignores subscription OAuth. See [Claude authentication](https://code.claude.com/docs/en/iam) and [container persistence](https://code.claude.com/docs/en/devcontainer#persist-authentication-and-settings-across-rebuilds).

The service remains single-owner. Do not expose the owner's subscription as a shared multi-user inference service. Native authentication can refresh persisted credentials, but account revocation or changed login requirements may still require owner action. Native login is not a promise of unattended lifetime access.

## Source extension and reauthentication

Keep download sources independent of model providers. A source registry binds an ID to exact hosts, permitted extractor names and per-site authentication settings. Generic `yt_dlp` dispatches through that registry; an extra hostname must never enable every extractor. Embedding applications can replace the SDK source port for a new platform without changing orchestration.

YouTube, Instagram single posts/reels and X status videos have yt-dlp extractors. Account access, age restrictions and upstream site changes still affect individual downloads. Telegram should use the existing authenticated proxy and its persistent MTProto session for private posts. Direct public HTTP, Google Drive, uploads and SDK-local files retain their own adapters.

Threads has no built-in extractor in the inspected server. Do not advertise it as working through generic yt-dlp. The third-party `yt-dlp-threads` 0.1.0 plugin was inspected but not installed: its [share-link fallback](https://github.com/tribixbite/yt-dlp-threads/blob/c4c44141cb10715f94296a808f5d89a0d24dfe94/yt_dlp_plugins/extractor/threads.py#L186-L194) can take the first video when it cannot identify the requested post, risking unrelated content. A dedicated adapter or repaired plugin needs canonical-post identity validation and representative public/private URL tests before being enabled. Playlist and multi-media post selection also need an explicit contract rather than silently taking one item.

For website credentials, read a dedicated persistent browser profile at job time or use separate cookie jars per site. A static cookie export is not an automatic renewal system. An authenticated browser can accept refreshed cookies during normal use, but passwords, MFA, CAPTCHA and revoked sessions still require owner intervention. Keep the browser profile separate from the CLI auth stores. Schedule no automatic account login or challenge bypass.

YouTube may require a JavaScript runtime and proof-of-origin token provider in addition to cookies. Pin and validate the downloader/runtime/plugin versions together. Any optional browser or PO-token sidecar should bind privately; downloader subprocesses need deployment-level egress restrictions because validating an initial URL does not constrain every extractor/CDN request. See [yt-dlp supported sites](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md), [cookie guidance](https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp), [YouTube guidance](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#youtube), and [PO-token guide](https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide).

## Remaining acceptance evidence

The selected adapter design is implemented: local CPU speech recognition, then prepared transcript/frames for Codex or Claude understanding and article writing, with no paid fallback. The figures below describe the 2026-10-25 state, before local recognition replaced Codex realtime in these paths; the last paragraph of this section records the 2026-12-06 exercise of the local engine and the article pipeline. On 2026-10-25, `pnpm check` passed with 185 unit/integration tests and 6 end-to-end tests, including typecheck, lint/format, contract/package boundaries and offline CLI installation. Coverage was 97.13% lines, 90.14% branches and 97.82% functions. Docker built successfully; its pinned CLIs, writable credential directories and native missing-login rejection/cleanup were checked. Deterministic tests cover initial-context ordering, provenance, silent video, native auth gating, cancellation (including process descendants), locks and malformed output.

Live acceptance remains distinct: native image-plus-transcript inference, isolated-container login/restart/refresh, representative long recordings/languages and account-limit behavior. Codex ASR has the successful short-recording feasibility probe described above; no Claude-native batch ASR is implemented or required by this design. Site availability requires representative URLs through the deployment's own network/account permissions. Unit tests establish routing/restrictions, not universal download success. Threads remains disabled until a dedicated implementation passes canonical-post checks. No production deployment or Neon attachment is claimed.

The local engine and the article pipeline were exercised on 2026-12-06 on the development host, outside any container: a 17.5-minute English talk was transcribed in 46 seconds with four threads (peak resident size 1.9 GB), frame selection took 28 seconds and returned 40 candidates, and one Claude Code 2.1.332 call (host login, `sonnet`) returned a valid article in 16 seconds with five figures rendered at 1280x720. A whole job then ran through the SDK worker with the real YouTube source (yt-dlp 2026.11.23, 720p AV1 merged with Opus), producing a Russian article with categories taken from a Russian prompt, four figures of which the writer cropped all to the slide area, and a second identical request completed from the retained result. The built image loaded the model and decoded the same audio as the `node` user. Codex as article writer, non-English speech, hour-scale media, the dedicated container logins and the PostgreSQL frame store under a real job have not been exercised.
