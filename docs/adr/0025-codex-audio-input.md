# ADR 0025 · Let a Codex model listen to audio chunks, on request

**Status** Accepted. Replaces the realtime engine of [ADR 0012](0012-parallel-codex-asr.md) and [ADR 0017](0017-codex-asr-completion-and-lock-recovery.md) for the `codex` transcription provider; their credential-lock rule still applies. Adds a speech choice to [ADR 0018](0018-local-transcription-and-article-jobs.md) and [ADR 0019](0019-reusable-evidence.md) without changing their defaults.

## Context

Subscription understanding and articles hear speech through original YouTube captions or the local Parakeet model. Parakeet is fast and free, but it garbles names and jargon and drops passages in a second language. On a 73-minute Russian webinar full of English examples it left four 10–16 second gaps exactly where the English role-play was, and wrote "стади стади" for "study buddy".

Codex 0.177.4 lists `gpt-6.3-astra` with `audio` among its input modalities, the only GPT model that does; `gpt-6.2-astra` with the same clip answers that it cannot hear it. `codex exec` has no audio option, but an app-server turn accepts a `localAudio` input. The realtime engine, the only earlier Codex audio path, streams at playback speed and checks for exactly Codex 0.173.0, the version this upgrade replaces.

## Decision

**Engine.** The `codex` transcription provider transcribes each chunk in one ephemeral app-server thread: one turn carries the instructions and the clip as `localAudio`, and an output schema asks for `{heard, language, segments: [{start, text}]}` with `start` in seconds from the clip start. The model is `MEDIA_CODEX_AUDIO_MODEL` (default `gpt-6.3-astra`) or the request's `model`. Before the turn the adapter reads the account (it must be a ChatGPT login) and the model list; a model that does not list `audio` fails with non-retryable `subscription_model_unavailable`, so a CLI or account without audio never silently answers without hearing. `heard: false` fails the same way. The credential lock covers startup until the thread exists; chunks then listen in parallel up to `MEDIA_CHUNK_CONCURRENCY`.

**Chunks.** Codex accepted a 15-minute clip and refused a 20-minute one ("The audio input is too long"), which maps to non-retryable `provider_input_too_large`. The provider plans 10-minute pause-aligned chunks of 64 kb/s mono MP3 and refuses clips over 15 minutes before calling Codex. Starts are clamped into the clip, kept in spoken order, and a start more than five seconds past its end fails the chunk as retryable `subscription_invalid_output`. Each segment ends where the next begins. Digitally silent chunks still skip the call.

**Routing.** Understanding (`codex`, `claude-code`) and article jobs accept `speech: "codex"`. It skips captions, does not need the local model, and needs the Codex login even when Claude Code writes. It is never chosen automatically: `auto` stays the default, and `media methods` lists `codex` among speech choices only when the Codex home is configured. The transcript evidence key names the model and protocol, so it is never shared with local or caption speech. Results record `provenance.transcription = { provider: "codex", protocol: "audio-input", model }`; stored `realtime-v3` receipts stay readable.

**Retirement.** The realtime WebRTC engine and its `werift` dependency are removed. The image installs Codex 0.177.4.

## Consequences

Codex speech is slower than local and uses the subscription. On the webinar, eight 10-minute chunks took 408 seconds two at a time, against 147 seconds for Parakeet, and each call reported about 32,000 input tokens, of which about 24,000 are Codex's own instructions. In return it kept 974 more words and 292 more Latin-script words, recovered every gap, and its timestamps stayed within two seconds of Parakeet's, with a median offset near zero. It also writes fillers and stutters verbatim and can join two words. A hard cut can lose a word; pause-aligned planning makes that rarer. Quota per hour of audio on the production account, languages Parakeet lacks and the exact length limit are unmeasured.

[Engine](../../packages/adapters/src/codex-audio.ts) · [App-server client](../../packages/adapters/src/codex-app-server.ts) · [Codex provider](../../packages/adapters/src/providers/codex.ts) · [Worker speech stage](../../packages/sdk/src/worker.ts) · [Routing](../../packages/sdk/src/routing.ts) · [Engine tests](../../packages/adapters/test/codex-audio.test.ts) · [Routing tests](../../packages/adapters/test/subscription-routing.test.ts) · [SDK tests](../../packages/sdk/test/sdk.test.ts)

## Evidence

On 2026-12-18 Codex 0.177.4 on the development host was given a 3.6-second clip of two low and three high beeps: `gpt-6.3-astra` answered five beeps with rising pitch; without the clip, and `gpt-6.2-astra` with it, both said they could not hear audio. The webinar measurements above came from that CLI through a local proxy, because the direct login's weekly limit was used up; the direct login's model list showed the same `audio` modality.
