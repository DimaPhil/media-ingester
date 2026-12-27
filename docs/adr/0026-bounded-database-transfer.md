# ADR 0026 · Read large stored documents only when they can have changed

**Status** Accepted. Narrows the document check of [ADR 0020](0020-document-columns.md).

## Context

The Neon Free plan allows 5 GB of database transfer a month and suspends the compute above it. In December 2026 the service used 4.1 GB by the 26th, and two reads repeated bytes that had not changed. Clients poll `GET /v1/jobs/{id}` every few seconds until a job ends, and each poll read the job's request, whose prompt averages 8 KB: 10 to 14 KB per poll, about 1 GB in the month. The document check in `migrate` read the whole database on every deploy, results twice: about 415 MB per run by then, growing with retained results, which never expire.

## Decision

The repository keeps the last 256 job requests it read in memory. Job reads name the jobs whose request the process already holds, and PostgreSQL returns null for those. No statement updates a stored request, so an entry cannot go stale, and the API response is unchanged. A statement that starts updating `jobs.request` must drop this memory.

`migrate` records the document format of the last clean check and when it started. The format is a hash of the compiled modules that define the document schemas and invariants (`media.js` in contracts, `documents.js` and `invariants.js` in the SDK), the zod release and the schema version. When the format is the same, the check reads only rows written since that time, less one hour for clock differences and writes in flight. Otherwise it reads everything. A failed check is not recorded. Each result is read once, together with its job while that exists. Saved chunks of completed jobs are not checked, because nothing reads them again.

The record is a one-row table created next to the migrations ledger, not a numbered migration: the API starts only on its exact schema version, so a migration would stop the previous image from starting after a rollback.

## Consequences

A poll of a running job transfers about 1.4 KB after the first. A deploy that leaves the document format alone transfers what was written since the last one. A deploy that changes it still reads every job, retained result and live evidence row, and that cost keeps growing with retained results. Rows that an older version writes after a check, before the new version starts or after a rollback, are read by the next check. A schema or invariant that affects stored documents and moves to another module must be added to the hashed list.

Implementation: [repository](../../packages/adapters/src/postgres.ts), [document check](../../packages/adapters/src/document-check.ts), [migrate](../../apps/api/src/migrate.ts). Tests: [repository](../../packages/adapters/test/postgres.test.ts), [migration](../../test/e2e/migrate.test.ts).
