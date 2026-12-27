# Architecture decisions

| Decision | Read when changing |
| --- | --- |
| [0001 · Share one operation catalog](0001-operation-catalog.md) | REST, MCP, CLI, operation scopes or wire schemas |
| [0002 · Give each provider a concrete adapter](0002-provider-adapters.md) | Sources, model providers, SDK ports or server wiring |
| [0003 · Fence durable work and checkpoint each chunk](0003-worker-recovery.md) | Persistence, retries, concurrency or idempotency |
| [0004 · Run subscriptions through isolated native clients](0004-subscription-clients.md) (ASR part superseded by 0018) | Codex, Claude Code, authentication or translation |
| [0005 · Run a single-owner container with durable storage](0005-deployment-and-identity.md) | Ubuntu, Neon, ingress, owner access or OAuth identity |
| [0006 · Release uploaded inputs after successful processing](0006-upload-retention.md) | Upload ownership, shared inputs, retry or cleanup |
| [0007 · Keep outputs and expire terminal job records](0007-retained-results-and-job-expiry.md) | Processing history, job expiry and the admin workspace |
| [0008 · Reuse retained results for equivalent requests](0008-result-reuse.md) | Result caching, `force`, request equivalence |
| [0009 · Cut chunks in pauses, download only needed streams](0009-pause-aligned-chunks.md) | Chunk planning, aggregation, source format selection |
| [0010 · Synthesize one answer for multi-chunk understanding](0010-whole-media-synthesis.md) | Long-media understanding output |
| [0011 · Let Gemini read public YouTube videos by URL](0011-gemini-youtube-urls.md) | Remote media, source identity, Gemini input |
| [0012 · Lock Codex ASR only while a session starts](0012-parallel-codex-asr.md) | Codex ASR concurrency, credential locks, speechless audio |
| [0013 · Wake workers in process, keep the idle database quiet](0013-idle-database-quiet.md) | Worker polling, background cleanup timers, Neon idle cost |
| [0014 · Tell agents what failed, where a job is, and what to call next](0014-agent-facing-errors-and-progress.md) | Error codes, job stage, next steps, failure logs, CLI errors |
| [0015 · Checkpoint synthesis and translate in bounded pieces](0015-checkpointed-finalization.md) | Synthesis, translation, finalization checkpoints |
| [0016 · Retry transient failures in the worker and survive brief database errors](0016-worker-resilience.md) | Worker retries, heartbeats, terminal writes, attempt limits |
| [0017 · Finish Codex ASR on final text and recover locks after a restart](0017-codex-asr-completion-and-lock-recovery.md) | Codex ASR completion, credential locks, subscription error codes |
| [0018 · Transcribe locally for subscription paths and write articles in one call](0018-local-transcription-and-article-jobs.md) (frame selection replaced by 0023) | Local ASR, the `local` provider, article jobs, frames |
| [0019 · Prepare evidence independently of the question](0019-reusable-evidence.md) | Caption policy, overview and detailed reasoning, verified reuse, v2 lifecycle (storage rule amended by 0020) |
| [0020 · Store whole documents as JSONB and rebuild the schema as media_v3](0020-document-columns.md) | Database schema, migrations, JSONB documents, cutover from media_v2 |
| [0021 · Cancel jobs through the lease fence and retry only transient unclassified failures](0021-job-cancel-and-failure-retryability.md) | Job cancel, `processing_failed` details and retryability |
| [0022 · Record a bounded job timeline in the job's own writes and give each job a page](0022-job-timeline-and-job-page.md) | Job events, `events` operation, `/admin/jobs/{id}` |
| [0023 · Detect scene changes between keyframes and read candidate frames by seeking](0023-keyframe-scene-detection.md) | Article and overview frame selection speed, `sampler` revision 2 |
| [0024 · Extract public web media and choose renditions within download budgets](0024-web-media-extraction-and-download-budgets.md) | HTTP pages, manifests, egress restrictions, rendition selection and size limits |
| [0025 · Let a Codex model listen to audio chunks, on request](0025-codex-audio-input.md) | `codex` transcription, `speech: codex`, `MEDIA_CODEX_AUDIO_MODEL`, realtime engine retired |
| [0026 · Read large stored documents only when they can have changed](0026-bounded-database-transfer.md) | Database transfer, job polling, document check in `migrate` |

These records explain accepted choices. For a change that alters a boundary or recovery guarantee, add a numbered record with status, context, decision, consequences, and links to the implementing code and tests. If a new decision replaces one here, mark the earlier record superseded and link both ways. Keep operational procedures in the [README](../../README.md) and the [Ubuntu runbook](../ubuntu-deployment.md).
