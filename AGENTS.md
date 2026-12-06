# Working on Media Ingest

Start with the [agent map](docs/agent-context.md) for owning files, tests and outstanding live checks. Use the [README](README.md) for commands, [architecture](docs/architecture.md) for interfaces and invariants, [decision records](docs/adr/README.md) for rationale, and the [Ubuntu runbook](docs/ubuntu-deployment.md) for configuration. Keep local visual review artifacts outside Git.

- Use pnpm 10.6.1, TypeScript ESM/NodeNext, oxlint and oxfmt. Keep Markdown paragraphs on one physical line.
- Contracts are the single catalog for REST, CLI and MCP. Express constraints structurally so JSON Schema matches runtime validation. Add new behavior in the API dispatcher and parity tests.
- SDK owns lifecycle and interfaces. Never import SQL, HTTP, filesystem, child processes or vendor SDKs there. Put concrete implementations in adapters.
- Give each built-in source kind and model provider its own concrete class and file. Implement the SDK port directly or through a shared base. Keep site or model policy with the class, shared transport behavior in the base or a collaborator, and registries limited to selection and wiring.
- CLI/client must never import SDK, adapters or API internals. CLI media actions call HTTP. Local-file processing requires upload first.
- Every persistence mutation must preserve owner isolation, atomic idempotency and lease fencing. Save each chunk before aggregation; compare source fingerprints before reusing checkpoints. Provider calls are at least once.
- Authentication is mandatory. OAuth registration is not consent. Preserve PKCE, exact redirect/resource binding, scopes, single-use codes and SSRF-safe client metadata retrieval.
- Never log tokens, credentials, provider bodies or private source URLs. Do not read .env files to inspect secrets.
- Subscription providers use native CLIs and dedicated persisted credential homes. Speech for subscription understanding and article jobs is recognized by the local CPU engine (ADR 0018); Codex realtime v3 runs only when a request names `codex` as its transcription provider, and nothing may route to it automatically. Prepare frames and the transcript before starting the agent, and include them in its initial context. Silent video skips ASR. Never fall back to paid APIs, including translation.
- An article job makes exactly one writer call. Keep its transcript and validated draft checkpointed, its frames content-addressed with an owner record, and its result field names unchanged: another service parses them.
- Keep subscription subprocesses isolated from inherited API keys, host agent settings, MCP servers, hooks and unrelated files. Preserve pinned CLI versions and bounded process/session cleanup; validate upgrades with both deterministic tests and separately reported live smoke evidence.
- PostgreSQL migrations are explicit. Do not mutate a live database for tests. TEST_DATABASE_URL must point to disposable test storage; persistence and E2E suites reset tables and run sequentially.
- Required gate: pnpm check with PostgreSQL and ffmpeg available. It includes lint, format, typecheck, boundaries, coverage, E2E and offline CLI package installation. Build the Docker image for deployment changes.
- Keep all package/API versions and RELEASE_VERSION aligned. Tagged releases publish matching server and CLI assets; do not claim a local build is deployed.
- Clean up server upload bytes after the final successful job using them. Preserve queued, running, and failed jobs' inputs for recovery. Keep results, standalone uploads and historical completed-only uploads. Never delete a caller's local file.
- Prefer one writer per area; independent read-only reviews may run concurrently.
- When changing an accepted architectural choice, add a superseding ADR and link it from the decision index. Update the relevant guide and verify the affected invariant through its normal entry point.
