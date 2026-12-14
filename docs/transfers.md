# Follow one recording

Start with `media transcribe <source>`. The CLI runs on your computer. The API and worker run on the server. The initial transcription default, `local`, means the server's CPU, not your laptop. A job ID is a receipt, not a file or upload link.

```mermaid
flowchart TD
  Start[CLI: source] --> Kind{On your computer?}
  Kind -->|Yes| Upload[Send bytes once in JSON to API; get upload ID]
  Kind -->|No| Link[Send URL only]
  Link --> Submit[Submit request]
  Upload --> Submit
  Submit --> Choice{Provider supplied?}
  Choice -->|Yes| Check{Selected method configured?}
  Choice -->|No| Default[Read Admin default for this kind]
  Default --> Check
  Check -->|No| Stop[Reject without switching providers]
  Check -->|Yes| Pin[Save chosen provider and model on job]
  Pin --> Queue[API returns job ID; worker claims job]
  Queue --> Ready{Only text work left?}
  Ready -->|Yes, saved metadata and all clips| Text
  Ready -->|No| Resolve[Look up source metadata]
  Resolve --> Cache{Matching retained result by site ID?}
  Cache -->|Yes| Read
  Cache -->|No| Direct{Eligible YouTube + Gemini?}
  Direct -->|Yes| Remote[Send public URL and time offsets to Gemini]
  Remote --> Save
  Direct -->|No| Bytes[Server fetches media or copies uploaded input]
  Bytes --> Match{Matching result by content?}
  Match -->|Yes| Read
  Match -->|No| Probe[Inspect and plan missing clips]
  Probe -->|Transcription| Audio[Audio clips only]
  Probe -->|Understanding| Video[Video or sampled frames when available]
  Probe -->|Article| Article[Local speech and frames, agent writes, server renders]
  Audio --> Model[Run locally or send clip to selected provider]
  Video --> Model
  Model --> Save[Save each successful clip in Postgres]
  Save --> Text[Combine text, synthesize or translate if needed]
  Text --> Archive[Save result]
  Article --> Archive
  Archive --> Read[Poll get; read result and requested frames]
```

The two cache checks require the same owner and equivalent settings. `--force` bypasses result reuse, not submission idempotency. A stable site ID is not proof that the publisher never edited a video. Use a new submission key and `--force` for a fresh run.

## Where do the bytes go?

- **Public YouTube → Gemini:** No media passes through your computer or the worker. The worker resolves metadata, checks the video ID, public availability, age and live flags and duration, then sends a canonical watch link for each time window. This is a provider capability, not a universal URL shortcut. A provider error does not silently switch paths halfway through a plan.
- **X, Instagram, other YouTube paths:** The server asks yt-dlp for audio alone for transcription, falling back to a combined file if needed. Articles need local video for frames. No blanket resolution cap: a lower video rendition can require a separate audio download.
- **Telegram, Drive and HTTP:** The server fetches the source under its own access and size checks. A single combined source may require downloading the whole file. Hashing happens while saving, not in a second pass. The worker does not hand a private download URL to Gemini.
- **Local path:** CLI upload is one base64 JSON request (32 MiB decoded limit), not a signed URL. A broken upload must restart; an identical retry uses the same owner, filename and content identity. Reuse an existing upload ID while available instead of sending bytes again. The server can discard uploaded bytes after all related jobs succeed. An embedded SDK with filesystem access can use `local_file` directly.
- **Results:** Polling does not download the original recording. Completed text is in the job view and retained result; article image bytes are fetched separately. Explicit media download is a different operation.

## What survives interruption?

```mermaid
sequenceDiagram
  participant W as Worker
  participant G as Gemini Files
  participant P as Postgres
  W->>G: Start one encoded clip, declare length
  G-->>W: Temporary upload URL, not sent to CLI
  W->>G: First 8 MiB at offset 0
  G-->>W: Active
  W-xG: Remaining bytes at offset 8388608 interrupted
  W->>G: Retry same part at same offset once
  G-->>W: Final file reference
  W->>G: Wait for readiness, request inference
  G-->>W: Clip text and timings
  W->>P: Save validated clip under current worker lease
```

A part is a group of bytes; a clip is a time span. Multipart network failures and server errors without a retry delay get one same-session retry per part under the original deadline. The worker does not query the server for a lost acknowledgement. A rejected offset, expired session or process restart can require a fresh upload. Small clips use one body. Provider retries within an attempt reuse the encoded file, not the provider file handle. Calls can be billed again before a checkpoint is saved.

After a worker crash, another worker can claim the job after its lease (temporary right to write) expires. Partial jobs recheck source identity and duration before continuing. A fully saved non-article plan with metadata needs only the saved outputs; this finishes the original snapshot even if the link is now dead. Older plans without metadata take the normal path.

## Database map · media_v1 after migration 007

[Processing defaults](../packages/adapters/migrations/007_processing_defaults.sql) has at most one row. Jobs copy the choice instead of linking to it: changing tomorrow's default must not change yesterday's retry. Gemini is opt-in and metered; `media methods` shows configuration and billing for each route.

```mermaid
erDiagram
  processing_defaults {
    boolean singleton PK
    text transcription
    text understanding
    text article
  }
  jobs ||--o{ job_chunks : owns
  jobs }o..o| processed_media : produces_or_reuses
  jobs }o..o| upload_retention : references_upload
  processed_media |o..o{ article_frames : retains
  jobs {
    uuid id PK
    text owner_id
    text idempotency_key
    text status
    uuid lease_token
    bigint lease_expires_at
    timestamptz created_at
    timestamptz expires_at
    jsonb data
  }
  job_chunks {
    uuid job_id PK,FK
    integer chunk_index PK
    text output_text
    text detected_language
    jsonb segments
    jsonb time_ranges
    jsonb provenance
  }
  processed_media {
    uuid id PK
    text owner_id
    text media_id
    timestamptz completed_at
    jsonb data
  }
  article_frames {
    text owner_id PK
    text id PK
    uuid job_id PK
    integer bytes
    timestamptz created_at
  }
  upload_retention {
    text owner_id PK
    text upload_id PK
    text state
    timestamptz next_attempt_at
  }
  auth_entries {
    text key PK
    jsonb value
    bigint expires_at
  }
  migrations {
    integer version PK
    timestamptz applied_at
  }
```

Solid means enforced foreign key. Dotted means the application matches IDs, not that deleting one row deletes another. Jobs expire; results must survive. Frame rows can exist before a result. Upload retention tracks cleanup, not every file. PostgreSQL stores metadata; the media volume stores the actual uploads and frames.

**Why split chunks but keep JSONB?** Each clip is written independently. The job lock protects the counter and the child write in one transaction; a repeated index cannot inflate progress. Deleting the job removes its clips. The plan, request, inspection and text-finalization state still travel together in the job document. A completed result is a snapshot. Timings are ordered arrays read with their clip, not independently edited entities. JSONB alone is not a type system: database checks enforce outer shapes, while contracts and worker validation enforce nested values. Authentication entries hold different payloads by key.

**Why not Kysely?** This repository already isolates parameterized SQL in adapters. The important behavior is PostgreSQL-specific: claims skip locked jobs, advisory locks coordinate file cleanup and migration, and lease checks reject stale writes. Switching query builders would not enforce nested JSON shapes or change those guarantees. Revisit typed query building if joins and dynamic reporting expand.

**Identity:** Replaying an owner and submission key compares the normalized request by value, not serialized property order. Source hashes still prevent mixing changed bytes, and ordered translation pieces must match their saved boundaries. Temporary encoded clips need no digest.

**Read the code in order:** [CLI](../packages/cli/src/media-commands.ts) → [submission](../packages/sdk/src/sdk.ts) → [worker](../packages/sdk/src/worker.ts) → [source adapters](../packages/adapters/src/sources/download.ts) or [Gemini](../packages/adapters/src/providers/gemini.ts) → [repository](../packages/adapters/src/postgres.ts) and [migration](../packages/adapters/migrations/006_job_chunks.sql).
