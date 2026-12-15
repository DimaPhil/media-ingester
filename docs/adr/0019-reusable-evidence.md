# ADR 0019 · Prepare evidence independently of the question

**Status** Accepted. The storage paragraph under Decision is replaced by [ADR 0020](0020-document-columns.md). Replaces the identity and lookup rules in [ADR 0008](0008-result-reuse.md) and the preparation and speech defaults in [ADR 0018](0018-local-transcription-and-article-jobs.md).

## Context

Changing the question should not require another transcription or scene scan. But a URL or site ID can keep working while its video, captions or access rights change. An article draft, unlike a transcript, depends on the prompt and must stay tied to the exact frames shown to its writer.

## Decision

Use the existing worker and queue. A job owns its resolved settings, progress and answers. Evidence means a versioned timed transcript or frame set, reusable only within the same owner and verified media identity. Results are independent snapshots, not pointers into expiring preparation work.

```mermaid
flowchart TD
  Client -->|1. Job request: source reference and settings| API
  API -->|Job ID| Client
  API -->|Queue and lease| Worker
  Client -. Upload bytes .-> API
  API -. Private upload .-> Volume[(Private volume)]
  Worker -->|Authorize and identify| Source
  Source -. Captions or media bytes .-> Worker
  Volume -. Verified upload bytes .-> Worker
  Worker <-->|2. Pin matching evidence or prepare missing parts| DB[(PostgreSQL v2)]
  DB -->|Exact result hit| Result[(Retained output)]
  Worker <-->|Raw captions and previews| Volume
  Worker -->|Transcript only| Result
  Worker -->|3. Prompt plus prepared inputs| Writer
  Worker -->|Native URL or media| Gemini
  Writer --> Result
  Gemini --> Result
  Client -->|4. Poll or request history| API
  Result -->|Authorized result| API
  Volume -. Published WebP on authorized request .-> API
  API -->|Result or figure bytes| Client
```

The job message carries references; uploads transfer separately through the API. A new job checks access and verifies mutable inputs before reuse. Automatic speech prefers validated original YouTube captions, otherwise local recognition. Re-fetch the bounded caption track to detect edits. Caption-only success needs no media bytes. Explicit engines bypass selection. Overview and articles share scene previews; detailed windows use periodic frames but the same speech. Direct Gemini understanding needs neither. Without a trustworthy URL revision it cannot reuse a final answer across jobs.

Key each component by its verified input, stream, effective options and algorithm versions. Digest canonical outputs including timestamps and blob hashes, not paths or row IDs. Match final results on those recipes and digests plus all output-affecting settings and revisions, including prompt, model, language and rendering. Keep current request diagnostics distinct from the reused output. Resolve defaults once; idempotent replay returns the original job. Force skips only cross-job reads.

Store raw captions and previews privately outside attempt directories. Write a unique temporary file and rename it atomically on the same volume. Verify size and SHA-256 on read. Commit references, manifest and pin under a valid lease in one transaction. The publisher takes a shared transaction advisory lock; the orphan sweep takes its exclusive counterpart per batch and checks references **after** acquiring it. This coordinates deletion, not computation. A crash before commit leaves only unreferenced bytes. Never republish an abandoned path: identical bytes get a fresh name on write.

Store fields the service filters, joins or validates as typed columns, enums and child rows: request inputs, media details, plan chunks keyed by index, ordered evidence links (one row per manifest position, so repeated blobs keep their order), settings, errors, preparation and receipts. Keep JSONB only for whole documents read and written as a unit: chunk outputs, transcripts, result outputs, source metadata, error details and drafts. A job's planned media and its preparation share one set of detail columns, so a plan whose details differ from the prepared media is rejected, and a flag keeps whether planned media was saved. Lock the job row before reading its plan rows. Migrations refuse legacy rows the columns cannot represent instead of guessing.

## Consequences

Warm URL jobs can still transfer media. Concurrent cold jobs can duplicate work; uniqueness selects a current version without changing pinned inputs. A fixed 24-hour lifetime and a 32 MiB reusable entry limit bound reuse, not total disk use. Pins outlive expiry through completion or failed-job purge. A new job can rebuild corrupt evidence; a retry must verify the pinned identity or fail. Saved answers can finish without source access. A saved article draft needs verified video only for pending rendering, never a second writer call for that retry. Published figures remain independent of previews. External calls can repeat before checkpoint commit.

The evidence TTL does not expire completed results or their published figures. Exact result reuse has no age limit when freshly verified inputs and evidence digests still match. There is no public evidence endpoint, second queue, legacy reader or history import. See [offline cutover and rollback](../../README.md#offline-cutover-and-rollback).

Implementation: [request and result schemas](../../packages/contracts/src/media.ts), [worker](../../packages/sdk/src/worker.ts), [schema](../../packages/adapters/migrations/v3/001_initial.sql) with its [types](../../packages/adapters/src/database.generated.ts), [repository](../../packages/adapters/src/postgres.ts) and [blob store](../../packages/adapters/src/evidence-blobs.ts). Tests: [SDK](../../packages/sdk/test/sdk.test.ts), [repository parity](../../packages/adapters/test/repository-differential.test.ts), [cutover](../../test/e2e/cutover.test.ts) and [storage races](../../packages/adapters/test/evidence-blobs.test.ts).
