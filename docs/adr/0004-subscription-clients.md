# ADR 0004 · Run subscriptions through isolated native clients

**Status** Accepted. Its speech-recognition choice is superseded by [ADR 0018](0018-local-transcription-and-article-jobs.md): transcripts for subscription understanding now come from the local CPU engine, not Codex realtime.

## Context

A subscription selection determines which account pays for processing, how its credentials refresh, and what input the model can actually see. Passing a host agent's settings into a worker can introduce tools, hooks, or credentials that the service did not authorize.

## Decision

Use pinned native CLIs with separate persistent credential homes, bounded process lifetimes and an allowlisted environment. Stage timestamped frames and any Codex realtime transcript before invoking the chosen understanding client. Skip ASR for silent media. Claude Code handles understanding, with Codex providing ASR when needed. Keep translation on the selected subscription route. A subscription failure fails the operation rather than spending paid API credits. [Preparation](../../packages/adapters/src/subscription-understanding.ts) · [Subprocess isolation](../../packages/adapters/src/subscription-runtime.ts) · [Provider classes](../../packages/adapters/src/providers/)

## Consequences

Operators perform native login and maintain the credential volumes. Frame sampling can miss events between samples. Preserve the distinction between deterministic behavior tests and live evidence for a particular account, CLI version and media sample. [Routing tests](../../packages/adapters/test/subscription-routing.test.ts)

## Evidence

These are feasibility probes for one account and CLI version, not accuracy or deployment evidence.

- Codex's documented `exec` interface has no audio-file flag. Codex 0.163.0 app-server's protocol accepts `audio` and `localAudio` inputs, but the account's model catalog advertised only text and images, and a probe with a short WAV was accepted while the model said it could not access the audio. Protocol acceptance is not evidence of audio understanding.
- On 2026-10-24 unmodified Codex CLI 0.163.0 transcribed a synthetic recording on the Mac and on the Linux server through `codex app-server`, an ephemeral thread and `thread/realtime/start` with WebRTC transport, `version=v3` and audio output. A headless werift peer exchanged SDP through app-server, ffmpeg sent paced Opus/RTP, and `input_transcript.added` events carried the recognized input words with offsets. WebSocket transport fails with "realtime conversation requires API key auth" and default WebRTC v1 fails on a protocol header ([transport-specific headers](https://github.com/openai/codex/blob/rust-v0.163.0/codex-rs/core/src/realtime_conversation.rs)).
- On 2026-11-10 a 4.6-minute English video ran through six consecutive and three concurrent sessions on one account. Hour-scale media, language coverage, account concurrency limits and container login refresh remain unverified.
- The ChatGPT backend offers models per CLI version: Codex 0.163.0 rejected `gpt-6.2-astra` (`model_not_in_accessible_catalog`) while 0.173.0 accepted it on the same account.
- Claude Code's documented model inputs are text and images. Its [voice dictation](https://code.claude.com/docs/en/voice-dictation) is a microphone flow, not a batch file interface, and neither its CLI flags nor Agent SDK 0.3.310 types expose file transcription. Cowork's success with video files may come from sandbox preprocessing; no trace was taken.
