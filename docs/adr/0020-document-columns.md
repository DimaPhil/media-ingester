# ADR 0020 · Store whole documents as JSONB and rebuild the schema as media_v3

**Status** Accepted. Replaces the storage paragraph of [ADR 0019](0019-reusable-evidence.md) ("Store fields the service filters, joins or validates as typed columns…"). The rest of ADR 0019 stands.

## Context

ADR 0019 split requests, media details, settings, errors, preparation, finalization and receipts into typed columns, enums and child rows. The `jobs` table reached 68 columns, `result_receipts` 18, and the schema 20 enum types. Most of those columns were never filtered, joined or ordered: the adapter flattened each document on write and rebuilt it on read, with `has_*` flags for object presence, all-or-nothing `num_nonnulls` CHECKs, and SQL that reassembled receipts with `jsonb_build_object`. The SDK and contract zod schemas already validate every one of those documents on each read and write. The service was not yet relied on in production, so its history could be dropped.

## Decision

A column exists only for a value SQL filters, joins, orders, locks or constrains. A document that the service reads and writes as a unit is one JSONB column, validated by its zod schema: the request, settings, preparation (including the speech plan), planned media, answer plan, finalization, error, chunk outputs, transcripts and result outputs, including provenance. Enums remain for the four closed sets that SQL compares (job status, chunk stage, evidence kind, upload state); job stage and provider names are text validated by the contracts. Chunk counters are derived from the plans and saved outputs instead of being stored. Upload cleanup matches unfinished jobs through a generated, lowercased `upload_id` column.

Evidence keeps ordered blob rows (`evidence_blobs`), because the file sweep must see every referenced blob in the same database transaction that it checks. Owner-scoped composite foreign keys, the `media` row lock, pins, leases and the separate `results` table are unchanged.

The rebuilt schema is `media_v3` with one migration, and files move to `<work root>/v3`. A new name keeps the old binary and schema usable for rollback: a reused name with a reset ledger would let the old migrator report a new schema as current, and the new file sweep would delete old evidence. A one-time `migrate --carry-over-v2` step copied unexpired OAuth entries and the processing defaults; jobs, results, evidence and uploads were not carried over. After the only installation moved to `media_v3`, `media_v2` was dropped and the step removed (2026-12-15).

## Consequences

The schema has 12 tables and 4 enums instead of 15 and 20, `jobs` has 23 columns instead of 68, and the adapter no longer has mapping modules for inputs, workflow state or receipts. Adding an optional document field needs no migration. Ad-hoc SQL reads document fields with `->>`, and PostgreSQL no longer enforces the internal shape of documents; a malformed row fails on read instead of on write. Documents carry no version and their schemas are strict, so a document change other than a new optional field ships with a migration that rewrites the stored JSON; `migrate` reads stored documents and auth records with the new schemas (which ones: [ADR 0026](0026-bounded-database-transfer.md)) and exits non-zero if any is unreadable, so the deploy stops before the new version starts. Old job and result IDs stop resolving after the cutover. Dropping `media_v2` and `<work root>/v2` is a separate, approved step.

Implementation: [schema](../../packages/adapters/migrations/v3/001_initial.sql), [repository](../../packages/adapters/src/postgres.ts), [evidence](../../packages/adapters/src/postgres-evidence.ts), [document types](../../packages/adapters/src/database-documents.ts). Tests: [repository](../../packages/adapters/test/postgres.test.ts), [evidence](../../packages/adapters/test/postgres-evidence.test.ts), [migration](../../test/e2e/migrate.test.ts).
