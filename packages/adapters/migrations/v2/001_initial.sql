CREATE TABLE media_v2.media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL,
  source_kind text NOT NULL,
  namespace text NOT NULL,
  source_key text NOT NULL,
  metadata jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (owner_id, namespace, source_key),
  UNIQUE (owner_id, id)
);

CREATE TABLE media_v2.artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL,
  media_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('acquired', 'captions', 'preview')),
  rendition text NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  inspection jsonb CHECK (jsonb_typeof(inspection) = 'object'),
  blob_ref text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (owner_id, media_id) REFERENCES media_v2.media(owner_id, id),
  UNIQUE (owner_id, media_id, role, rendition, sha256),
  UNIQUE (owner_id, media_id, id)
);
CREATE INDEX artifact_ref_idx ON media_v2.artifacts (owner_id, blob_ref);
CREATE INDEX artifact_expiry_idx ON media_v2.artifacts (expires_at);

CREATE TABLE media_v2.evidence (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  media_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('transcript', 'scenes', 'periodic')),
  input_key text NOT NULL CHECK (input_key ~ '^[0-9a-f]{64}$'),
  output_digest text NOT NULL CHECK (output_digest ~ '^[0-9a-f]{64}$'),
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  is_current boolean NOT NULL,
  reusable boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  CHECK (NOT is_current OR reusable),
  FOREIGN KEY (owner_id, media_id) REFERENCES media_v2.media(owner_id, id),
  UNIQUE (owner_id, media_id, id)
);
CREATE UNIQUE INDEX evidence_current_idx ON media_v2.evidence (owner_id, media_id, kind, input_key) WHERE is_current;
CREATE INDEX evidence_expiry_idx ON media_v2.evidence (expires_at);

CREATE TABLE media_v2.evidence_artifacts (
  owner_id text NOT NULL,
  media_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  PRIMARY KEY (evidence_id, artifact_id),
  FOREIGN KEY (owner_id, media_id, evidence_id) REFERENCES media_v2.evidence(owner_id, media_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, media_id, artifact_id) REFERENCES media_v2.artifacts(owner_id, media_id, id)
);
CREATE INDEX evidence_artifact_idx ON media_v2.evidence_artifacts (artifact_id);

CREATE TABLE media_v2.jobs (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  media_id uuid,
  idempotency_key text,
  submitted_hash text CHECK (submitted_hash ~ '^[0-9a-f]{64}$'),
  request jsonb NOT NULL CHECK (jsonb_typeof(request) = 'object'),
  settings jsonb CHECK (jsonb_typeof(settings) = 'object'),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  stage text,
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  interrupted_attempts integer CHECK (interrupted_attempts >= 0),
  lease_token uuid,
  lease_expires_at bigint,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz,
  preparation jsonb CHECK (jsonb_typeof(preparation) = 'object'),
  planned_media jsonb CHECK (jsonb_typeof(planned_media) = 'object'),
  source_fingerprint text,
  plan jsonb CHECK (jsonb_typeof(plan) = 'array'),
  completed_chunks integer NOT NULL DEFAULT 0 CHECK (completed_chunks >= 0),
  total_chunks integer NOT NULL DEFAULT 0 CHECK (total_chunks >= completed_chunks),
  finalization jsonb CHECK (jsonb_typeof(finalization) = 'object'),
  error jsonb CHECK (jsonb_typeof(error) = 'object'),
  UNIQUE (owner_id, idempotency_key),
  UNIQUE (owner_id, media_id, id),
  FOREIGN KEY (owner_id, media_id) REFERENCES media_v2.media(owner_id, id),
  CHECK ((status = 'running') = (lease_token IS NOT NULL)),
  CHECK ((status = 'running') = (lease_expires_at IS NOT NULL)),
  CHECK ((status = 'failed') = (error IS NOT NULL))
);
CREATE INDEX jobs_dispatch_idx ON media_v2.jobs (status, lease_expires_at, created_at);
CREATE INDEX jobs_owner_idx ON media_v2.jobs (owner_id, created_at DESC, id DESC);
CREATE INDEX jobs_expiry_idx ON media_v2.jobs (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX jobs_unfinished_upload_idx ON media_v2.jobs (owner_id, lower(request #>> '{source,uri}'))
  WHERE status <> 'completed' AND request #>> '{source,kind}' = 'upload';

CREATE TABLE media_v2.job_chunks (
  job_id uuid NOT NULL REFERENCES media_v2.jobs(id) ON DELETE CASCADE,
  stage text NOT NULL CHECK (stage IN ('speech','answer')),
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  output jsonb NOT NULL CHECK (jsonb_typeof(output) = 'object'),
  PRIMARY KEY (job_id, stage, chunk_index)
);

CREATE TABLE media_v2.job_evidence (
  owner_id text NOT NULL,
  media_id uuid NOT NULL,
  job_id uuid NOT NULL,
  slot text NOT NULL,
  evidence_id uuid NOT NULL,
  PRIMARY KEY (job_id, slot),
  FOREIGN KEY (owner_id, media_id, job_id) REFERENCES media_v2.jobs(owner_id, media_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, media_id, evidence_id) REFERENCES media_v2.evidence(owner_id, media_id, id)
);
CREATE INDEX job_pin_idx ON media_v2.job_evidence (evidence_id);

CREATE TABLE media_v2.results (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  media_id uuid NOT NULL,
  external_id text NOT NULL,
  result_key text CHECK (result_key ~ '^[0-9a-f]{64}$'),
  evidence_digests jsonb NOT NULL CHECK (jsonb_typeof(evidence_digests) = 'object'),
  request jsonb NOT NULL CHECK (jsonb_typeof(request) = 'object'),
  fingerprint text,
  details jsonb CHECK (jsonb_typeof(details) = 'object'),
  output jsonb NOT NULL CHECK (jsonb_typeof(output) = 'object'),
  provenance jsonb CHECK (jsonb_typeof(provenance) = 'object'),
  reused_from uuid,
  created_at timestamptz NOT NULL,
  completed_at timestamptz NOT NULL,
  UNIQUE (owner_id, media_id, id),
  FOREIGN KEY (owner_id, media_id) REFERENCES media_v2.media(owner_id, id),
  FOREIGN KEY (owner_id, media_id, reused_from) REFERENCES media_v2.results(owner_id, media_id, id)
);
CREATE INDEX result_key_idx ON media_v2.results (owner_id, media_id, result_key, completed_at DESC);
CREATE INDEX result_history_idx ON media_v2.results (owner_id, completed_at DESC, id DESC);
CREATE INDEX result_external_idx ON media_v2.results (owner_id, external_id, completed_at DESC, id DESC);

CREATE TABLE media_v2.auth_entries (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX auth_expiry_idx ON media_v2.auth_entries (expires_at);

CREATE TABLE media_v2.upload_retention (
  owner_id text NOT NULL,
  upload_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('awaiting_submit', 'pending')),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, upload_id)
);
CREATE INDEX upload_retention_pending_idx ON media_v2.upload_retention (next_attempt_at) WHERE state = 'pending';

CREATE TABLE media_v2.article_frames (
  owner_id text NOT NULL,
  id text NOT NULL CHECK (id ~ '^[0-9a-f]{64}$'),
  job_id uuid NOT NULL,
  bytes integer NOT NULL CHECK (bytes > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id, id, job_id)
);
CREATE INDEX article_frames_created_at_idx ON media_v2.article_frames (created_at);

CREATE TABLE media_v2.processing_defaults (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  transcription text NOT NULL CHECK (transcription IN ('auto', 'local', 'codex', 'openai', 'google-gemini', 'google-speech')),
  understanding text NOT NULL CHECK (understanding IN ('codex', 'claude-code', 'google-gemini')),
  article text NOT NULL CHECK (article IN ('claude-code', 'codex'))
);
