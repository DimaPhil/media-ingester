-- Columns hold what SQL filters, joins, orders, locks or constrains. Whole documents that the
-- service reads and writes as a unit are JSONB, validated by the SDK and contract schemas.
CREATE TYPE media_v3.job_status AS ENUM ('queued', 'running', 'completed', 'failed');
CREATE TYPE media_v3.chunk_stage AS ENUM ('speech', 'answer');
CREATE TYPE media_v3.evidence_kind AS ENUM ('transcript', 'scenes', 'periodic');
CREATE TYPE media_v3.upload_state AS ENUM ('awaiting_submit', 'pending');

-- Verified source identity per owner; anchors owner-scoped foreign keys and serializes publishers.
CREATE TABLE media_v3.media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL,
  namespace text NOT NULL,
  source_key text NOT NULL,
  UNIQUE (owner_id, namespace, source_key),
  UNIQUE (owner_id, id)
);

CREATE TABLE media_v3.jobs (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  media_id uuid,
  idempotency_key text,
  submitted_hash text CHECK (submitted_hash ~ '^[0-9a-f]{64}$'),
  request jsonb NOT NULL CHECK (jsonb_typeof(request) = 'object'),
  -- Upload cleanup must find unfinished jobs by upload ID; IDs are stored lowercased.
  upload_id text GENERATED ALWAYS AS (
    CASE WHEN request #>> '{source,kind}' = 'upload' THEN lower(request #>> '{source,uri}') END
  ) STORED,
  status media_v3.job_status NOT NULL,
  stage text,
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  interrupted_attempts integer CHECK (interrupted_attempts >= 0),
  lease_token uuid,
  lease_expires_at bigint,
  settings jsonb CHECK (jsonb_typeof(settings) = 'object'),
  preparation jsonb CHECK (jsonb_typeof(preparation) = 'object'),
  planned_media jsonb CHECK (jsonb_typeof(planned_media) = 'object'),
  source_fingerprint text,
  -- The answer chunk plan; NULL until planned, [] for jobs without answer chunks.
  plan jsonb CHECK (jsonb_typeof(plan) = 'array'),
  finalization jsonb CHECK (jsonb_typeof(finalization) = 'object'),
  error jsonb CHECK (jsonb_typeof(error) = 'object'),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz,
  UNIQUE (owner_id, idempotency_key),
  UNIQUE (owner_id, media_id, id),
  FOREIGN KEY (owner_id, media_id) REFERENCES media_v3.media (owner_id, id),
  CONSTRAINT running_token CHECK ((status = 'running') = (lease_token IS NOT NULL)),
  CONSTRAINT running_expiry CHECK ((status = 'running') = (lease_expires_at IS NOT NULL)),
  CONSTRAINT failed_error CHECK ((status = 'failed') = (error IS NOT NULL))
);
CREATE INDEX jobs_dispatch_idx ON media_v3.jobs (created_at, id) WHERE status IN ('queued', 'running');
CREATE INDEX jobs_owner_idx ON media_v3.jobs (owner_id, created_at DESC, id DESC);
CREATE INDEX jobs_expiry_idx ON media_v3.jobs (expires_at, id) WHERE expires_at IS NOT NULL;
CREATE INDEX jobs_unfinished_upload_idx ON media_v3.jobs (owner_id, upload_id)
  WHERE status <> 'completed' AND upload_id IS NOT NULL;

-- Saved chunk outputs, keyed by position in the job's answer plan or speech plan.
CREATE TABLE media_v3.job_chunks (
  job_id uuid NOT NULL REFERENCES media_v3.jobs (id) ON DELETE CASCADE,
  stage media_v3.chunk_stage NOT NULL,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  output jsonb NOT NULL CHECK (jsonb_typeof(output) = 'object'),
  PRIMARY KEY (job_id, stage, chunk_index)
);

CREATE TABLE media_v3.evidence (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  media_id uuid NOT NULL,
  kind media_v3.evidence_kind NOT NULL,
  input_key text NOT NULL CHECK (input_key ~ '^[0-9a-f]{64}$'),
  output_digest text NOT NULL CHECK (output_digest ~ '^[0-9a-f]{64}$'),
  version integer NOT NULL,
  transcript jsonb CHECK (jsonb_typeof(transcript) = 'object'),
  is_current boolean NOT NULL,
  reusable boolean NOT NULL,
  expires_at timestamptz NOT NULL,
  CHECK (NOT is_current OR reusable),
  CHECK ((kind = 'transcript') = (transcript IS NOT NULL)),
  FOREIGN KEY (owner_id, media_id) REFERENCES media_v3.media (owner_id, id),
  UNIQUE (owner_id, media_id, id)
);
CREATE UNIQUE INDEX evidence_current_idx ON media_v3.evidence (owner_id, media_id, kind, input_key)
  WHERE is_current;
CREATE INDEX evidence_expiry_idx ON media_v3.evidence (expires_at);

-- Ordered blobs of one evidence row; the file sweep keeps every referenced blob_ref.
CREATE TABLE media_v3.evidence_blobs (
  evidence_id uuid NOT NULL REFERENCES media_v3.evidence (id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  blob_ref text NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  frame_id text,
  at_ms double precision CHECK (at_ms >= 0 AND at_ms < 'Infinity'),
  PRIMARY KEY (evidence_id, ordinal),
  CHECK ((frame_id IS NULL) = (at_ms IS NULL))
);
CREATE INDEX evidence_blob_ref_idx ON media_v3.evidence_blobs (blob_ref);

-- Evidence a running job uses, by slot. Pins keep evidence past expiry until the job ends.
CREATE TABLE media_v3.job_evidence (
  owner_id text NOT NULL,
  media_id uuid NOT NULL,
  job_id uuid NOT NULL,
  slot text NOT NULL,
  evidence_id uuid NOT NULL,
  PRIMARY KEY (job_id, slot),
  FOREIGN KEY (owner_id, media_id, job_id)
    REFERENCES media_v3.jobs (owner_id, media_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, media_id, evidence_id) REFERENCES media_v3.evidence (owner_id, media_id, id)
);
CREATE INDEX job_pin_idx ON media_v3.job_evidence (evidence_id);

-- Retained snapshots of completed jobs. The ID equals the job ID without a foreign key, so a
-- result outlives its job.
CREATE TABLE media_v3.results (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  media_id uuid NOT NULL,
  external_id text NOT NULL,
  result_key text CHECK (result_key ~ '^[0-9a-f]{64}$'),
  reused_from uuid,
  fingerprint text,
  request jsonb NOT NULL CHECK (jsonb_typeof(request) = 'object'),
  details jsonb CHECK (jsonb_typeof(details) = 'object'),
  output jsonb NOT NULL CHECK (jsonb_typeof(output) = 'object'),
  created_at timestamptz NOT NULL,
  completed_at timestamptz NOT NULL,
  UNIQUE (owner_id, media_id, id),
  FOREIGN KEY (owner_id, media_id) REFERENCES media_v3.media (owner_id, id),
  FOREIGN KEY (owner_id, media_id, reused_from) REFERENCES media_v3.results (owner_id, media_id, id)
);
CREATE INDEX result_key_idx ON media_v3.results (owner_id, media_id, result_key, completed_at DESC, id DESC)
  WHERE result_key IS NOT NULL;
CREATE INDEX result_history_idx ON media_v3.results (owner_id, completed_at DESC, id DESC);
CREATE INDEX result_external_idx ON media_v3.results (owner_id, external_id, completed_at DESC, id DESC);

-- Published article figures: content-addressed WebP files kept while a result references them.
CREATE TABLE media_v3.article_frames (
  owner_id text NOT NULL,
  id text NOT NULL CHECK (id ~ '^[0-9a-f]{64}$'),
  job_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id, id, job_id)
);
CREATE INDEX article_frames_created_at_idx ON media_v3.article_frames (created_at);

CREATE TABLE media_v3.upload_retention (
  owner_id text NOT NULL,
  upload_id text NOT NULL,
  state media_v3.upload_state NOT NULL,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, upload_id)
);
CREATE INDEX upload_retention_pending_idx ON media_v3.upload_retention (next_attempt_at)
  WHERE state = 'pending';

CREATE TABLE media_v3.auth_entries (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX auth_expiry_idx ON media_v3.auth_entries (expires_at);

-- Admin-chosen default providers; values are validated by the contracts schema.
CREATE TABLE media_v3.processing_defaults (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  transcription text NOT NULL,
  understanding text NOT NULL,
  article text NOT NULL
);
