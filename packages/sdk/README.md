# Embedded SDK

The SDK runs the same lifecycle as the API without HTTP. Supply source, media, and provider adapters; omit `repository` for an isolated in-memory store, or reuse `PostgresJobRepository` from the adapters package. Each adapter is independently replaceable. Node crypto supplies job IDs; the SDK does not import filesystem, vendor SDKs, SQL, or an HTTP server.

```ts
import { MediaSdk } from '@media-ingest/sdk';

const sdk = new MediaSdk({ sources, media, provider, repository });
const job = await sdk.submit(
  'owner',
  {
    kind: 'transcription',
    source: { kind: 'local_file', uri: '/data/interview.mp4' },
    provider: 'openai',
  },
  'interview-2026-10-24',
);
await sdk.runNext();
const result = await sdk.get('owner', job.id);
```

`runNext(signal)` claims and processes one job and returns whether work was found. A host owns its shutdown signal. `runWorkers({ workers, idlePollMs, signal, onIdle, onError })` runs worker loops that drain the queue and then sleep without repository queries until `submit`, `retry` or `wake()` on the same instance, or until the shared `idlePollMs` fallback; use it when submissions and workers share a process, or call `runNext` from your own loop. Stopping aborts adapters and leaves the lease to expire, allowing another worker to recover. The repository must implement every atomicity and fencing rule in `src/ports.ts`; the in-memory implementation is a reference, not durable production storage.

Use `await sdk.methods()` for the catalog and `await sdk.updateDefaults({ transcription: 'local', understanding: 'codex', article: 'claude-code' })` for defaults. Pass `defaults: new PostgresDefaults(sql)` to share settings across instances; otherwise changes live only in this SDK instance. The API service gates metered credentials; embedded callers control which credentials they provide.

Jobs pin the explicit provider or current default and resolved model on submission. A replay without a provider after a default change can conflict; retry the existing job or resend its original provider and model. Idempotency keys are scoped to the owner and conflict if reused with a different normalized request. Partial retries verify source identity before processing missing chunks. Fully checkpointed non-article jobs with saved inspection metadata can finish without the source. With a media `loudness` profile, chunk boundaries fall in pauses; where none exists, neighbors overlap and keep ranges plus transcript stitching prevent duplicated or cut words. Timestamps are offset into the original media timeline. Failed jobs require explicit `retry`. Provider calls may repeat after process failure between an external response and its checkpoint; exactly-once provider billing is not guaranteed.

`article` jobs need the optional `article` adapter (`ArticleAdapter`: `transcribe`, `write`, `render`); `NodeArticles` from the adapters package implements it with local speech recognition, ffmpeg frames, one subscription agent call and a frame store. Without it such a job fails with `unsupported_request`. A source adapter receives `maxVideoHeight: 720` for these jobs. Chunk methods of a provider receive `ChunkedRequest`, which excludes the article kind. See [ADR 0018](../../docs/adr/0018-local-transcription-and-article-jobs.md).

Job views from `submit`, `get`, `list` and `retry` include a `stage` and computed `nextSteps`: a `get` poll step while active, and in `error.nextSteps` after a failure, retry, an alternative provider or a source check. Throw `MediaError(code, message, retryable, details)` from adapters with flat diagnostic details; never put provider bodies, tokens or URLs there. The worker adds stage, attempt and chunk context and records any other error as `processing_failed` with its class name. `onProcessingError(jobId, error, failure)` receives the recorded failure. Repositories may implement the optional fenced `saveStage`; providers may implement `alternatives(request)` to name providers suggested after a provider-specific failure. See [ADR 0014](../../docs/adr/0014-agent-facing-errors-and-progress.md).

Materialized sources require stable content fingerprints. Temporary encoded clips need only an opaque URI and filename; providers must leave them readable for retries. Providers return relative timestamps within their chunk. Adapters must honor `AbortSignal`; cleanup must affect only the supplied job attempt. Media cleanup failure does not erase an already persisted result and is delivered to `onCleanupError`.

Built-in repositories save successful outputs independently of job execution state. `sdk.history(ownerId, { limit, before, mediaId })` returns cursor-paginated summaries and `sdk.getResult(ownerId, originalJobId)` returns a saved output. The worker supplies resolved source metadata, inspection and available size when completing a job. Custom repositories can implement the optional history methods; processing with an older repository still works, while history calls report `unsupported_history`.

Workers reuse the newest retained output for the same owner, media (resolved `metadata.mediaId` before download, then content fingerprint) and an equivalent request; see `resultCacheKey`. Set `request.force` to process from scratch. Repositories enable reuse by implementing the optional `findResults` and `completeFromCache` methods; without them every job processes normally.

### Replace one built-in provider

The registries and concrete classes are exported by `@media-ingest/adapters`. Pass the same registries to `MediaSdk` after overriding a specific source or model. A source override implements `SourceAdapter`. A model registry override implements `NodeProviderAdapter`, including input format selection and translation, so the override controls every phase for that provider ID.

```ts
import { NodeFiles, NodeProviders, NodeSources } from '@media-ingest/adapters';
import type { NodeProviderAdapter } from '@media-ingest/adapters';
import type { SourceAdapter } from '@media-ingest/sdk';

function makeAdapters(workRoot: string, instagram: SourceAdapter, gemini: NodeProviderAdapter) {
  const files = new NodeFiles({ workRoot });
  return {
    sources: new NodeSources({ files, overrides: { instagram } }),
    provider: new NodeProviders({ overrides: { 'google-gemini': gemini } }),
  };
}
```

Every source kind has one concrete class in [`sources/`](../adapters/src/sources/): `DownloadSource` implements `SourceAdapter` and enforces the kind, deadline, byte limit and fingerprint, while each subclass supplies lookup and download. Instagram, YouTube and X keep their site policy and inherit yt-dlp handling from `YtDlpSourceBase`. Every provider ID has one concrete class in [`providers/`](../adapters/src/providers/) under `ApiProvider`, `SubscriptionProvider` or `LocalProvider`, and `NodeProviders` only selects by ID; `pnpm check:boundaries` enforces both. Article jobs bypass `ProviderAdapter`: the worker calls the `ArticleAdapter` port (`transcribe`, `write`, `render`), which `NodeArticles` implements with the local transcriber, the subscription reasoners and a `FrameStore`.
