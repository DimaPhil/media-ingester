# ADR 0015 · Checkpoint synthesis and translate in bounded pieces

**Status** Accepted. Supersedes the unchecked synthesis and the halving rule of [ADR 0010](0010-whole-media-synthesis.md); extends the checkpoints of [ADR 0003](0003-worker-recovery.md).

## Context

After every chunk was saved, the worker sent the whole transcript or synthesized answer to `ProviderAdapter.translate` in one call. A three-hour transcript can exceed a provider's output cap (Gemini 65,536 tokens; OpenAI reports truncation) or a subscription CLI's single-run deadline, so every retry failed the same way. Neither the synthesis output nor the translation was saved, so a translation failure also repeated the synthesis call, and the finished transcript could not be fetched. Silent media sent empty text to the translator, and a blank translation of real speech was stored as success. Synthesis grouping folded a trailing single part into the previous group, so three 90,000-character analyses reached the final call as 270,000 characters, above the 200,000-character budget.

## Decision

**Finalization checkpoint.** `JobRecord.finalization` holds work done after the last chunk: the synthesis output and the translated pieces. `JobRepository.saveFinalization` is an optional fenced write that replaces it; PostgreSQL stores it in the job document, with no migration. Chunk outputs never change once saved, so the checkpoint stays valid for the job. A retry reuses a saved synthesis instead of calling the provider again. Reads (`get`, `list`) omit it.

**Bounded translation.** The final text is split into pieces of at most 12,000 characters, preferring paragraph breaks, then sentence ends (Chinese and Japanese ends need no following space), then whitespace, and translated one call per piece. A hard cut never splits a surrogate pair. Each translated piece is checkpointed with a SHA-256 of the exact pieces (text and separators), so a retry resumes at the first missing piece and never mixes pieces from a different text or a changed split rule. Translated pieces are rejoined with the original breaks, and with a space after a Chinese or Japanese sentence end so a translation into a spaced script keeps its sentences apart. Blank text is not sent; `translatedText` is then empty. A blank translation of a non-blank piece fails as retryable `invalid_provider_output` with `details.pieceIndex`. Translation configuration is checked at submit through `ProviderAdapter.assertConfigured`.

**Synthesis budget.** Groups close as soon as the next part would exceed the budget. A group of one part is carried to the next level unchanged instead of being folded into a full group. When no two neighbors fit together, parts are paired anyway so each level has fewer parts. Every call therefore stays within the budget unless one part, or two neighbors that must be paired, exceed it alone. Levels shrink by at least one part, not necessarily by half.

## Consequences

A long translation costs one call per 12,000 characters instead of one call, and pieces are translated without the text around them, which can change terms or names at a piece boundary. A failed translation no longer repeats synthesis or completed pieces on retry. A failed job still exposes no partial result; the untranslated result appears only when the job completes. Each synthesis and translated piece adds one fenced write. Synthesis may take one more level than before when parts are uneven. The checkpoint is part of the execution record and expires with it after 30 days.

[Worker](../../packages/sdk/src/worker.ts) · [Translation pieces](../../packages/sdk/src/translation.ts) · [Synthesis](../../packages/sdk/src/synthesis.ts) · [Ports](../../packages/sdk/src/ports.ts) · [PostgreSQL](../../packages/adapters/src/postgres.ts) · [Worker tests](../../packages/sdk/test/resilience.test.ts) · [Synthesis tests](../../packages/sdk/test/synthesis.test.ts) · [Storage tests](../../packages/adapters/test/postgres.test.ts)
