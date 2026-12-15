CREATE TYPE media_v2.job_status AS ENUM ('queued','running','completed','failed');
CREATE TYPE media_v2.job_stage AS ENUM ('queued','resolving','downloading','inspecting','planning','processing','transcribing','framing','writing','rendering','synthesizing','translating','completed','failed');
CREATE TYPE media_v2.chunk_stage AS ENUM ('speech','answer');
CREATE TYPE media_v2.artifact_role AS ENUM ('acquired','captions','preview');
CREATE TYPE media_v2.evidence_kind AS ENUM ('transcript','scenes','periodic');
CREATE TYPE media_v2.upload_state AS ENUM ('awaiting_submit','pending');
CREATE TYPE media_v2.transcription_provider AS ENUM ('auto','local','codex','openai','google-gemini','google-speech');
CREATE TYPE media_v2.understanding_provider AS ENUM ('codex','claude-code','google-gemini');
CREATE TYPE media_v2.article_provider AS ENUM ('claude-code','codex');

ALTER TABLE media_v2.processing_defaults
  DROP CONSTRAINT processing_defaults_transcription_check,
  DROP CONSTRAINT processing_defaults_understanding_check,
  DROP CONSTRAINT processing_defaults_article_check,
  ALTER transcription TYPE media_v2.transcription_provider USING transcription::media_v2.transcription_provider,
  ALTER understanding TYPE media_v2.understanding_provider USING understanding::media_v2.understanding_provider,
  ALTER article TYPE media_v2.article_provider USING article::media_v2.article_provider;
DROP INDEX media_v2.upload_retention_pending_idx;
ALTER TABLE media_v2.upload_retention DROP CONSTRAINT upload_retention_state_check,
  ALTER state TYPE media_v2.upload_state USING state::media_v2.upload_state;
CREATE INDEX upload_retention_pending_idx ON media_v2.upload_retention(next_attempt_at) WHERE state = 'pending';
ALTER TABLE media_v2.artifacts DROP CONSTRAINT artifacts_role_check,
  ALTER role TYPE media_v2.artifact_role USING role::media_v2.artifact_role;
ALTER TABLE media_v2.evidence DROP CONSTRAINT evidence_kind_check,
  ALTER kind TYPE media_v2.evidence_kind USING kind::media_v2.evidence_kind;

DROP INDEX media_v2.jobs_unfinished_upload_idx;
ALTER TABLE media_v2.jobs DROP CONSTRAINT jobs_status_check,
  DROP CONSTRAINT jobs_check3, DROP CONSTRAINT jobs_check1, DROP CONSTRAINT jobs_check2,
  ALTER status TYPE media_v2.job_status USING status::media_v2.job_status,
  ALTER stage TYPE media_v2.job_stage USING stage::media_v2.job_stage,
  ADD COLUMN has_answer_plan boolean NOT NULL DEFAULT false;
ALTER TABLE media_v2.jobs
  ADD CONSTRAINT running_token CHECK ((status = 'running') = (lease_token IS NOT NULL)),
  ADD CONSTRAINT running_expiry CHECK ((status = 'running') = (lease_expires_at IS NOT NULL));

ALTER TABLE media_v2.job_chunks DROP CONSTRAINT job_chunks_stage_check,
  ALTER stage TYPE media_v2.chunk_stage USING stage::media_v2.chunk_stage,
  ALTER output DROP NOT NULL,
  ADD COLUMN start_ms double precision,
  ADD COLUMN end_ms double precision,
  ADD COLUMN keep_start_ms double precision,
  ADD COLUMN keep_end_ms double precision;

-- Checkpoints are keyed by chunk index, so every saved plan must index chunks by position.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM media_v2.jobs AS jobs
    CROSS JOIN LATERAL (VALUES (jobs.plan), (jobs.preparation->'speechPlan')) AS plans(items)
    CROSS JOIN LATERAL jsonb_array_elements(plans.items) WITH ORDINALITY AS chunk(value, position)
    WHERE (chunk.value->>'index')::integer IS DISTINCT FROM (chunk.position - 1)::integer
  ) THEN
    RAISE EXCEPTION 'A saved chunk plan index does not match its position';
  END IF;
END $$;

INSERT INTO media_v2.job_chunks(job_id,stage,chunk_index,start_ms,end_ms,keep_start_ms,keep_end_ms)
SELECT jobs.id, plans.stage, (chunk->>'index')::integer,
  (chunk->>'startMs')::float8, (chunk->>'endMs')::float8,
  (chunk->>'keepStartMs')::float8, (chunk->>'keepEndMs')::float8
FROM media_v2.jobs AS jobs
CROSS JOIN LATERAL (VALUES ('answer'::media_v2.chunk_stage,jobs.plan),
  ('speech'::media_v2.chunk_stage,jobs.preparation->'speechPlan')) AS plans(stage,items)
CROSS JOIN LATERAL jsonb_array_elements(plans.items) AS chunk
ON CONFLICT (job_id,stage,chunk_index) DO UPDATE SET
  start_ms=excluded.start_ms,end_ms=excluded.end_ms,
  keep_start_ms=excluded.keep_start_ms,keep_end_ms=excluded.keep_end_ms;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM media_v2.job_chunks WHERE start_ms IS NULL) THEN
    RAISE EXCEPTION 'A saved chunk checkpoint has no matching plan entry';
  END IF;
END $$;

ALTER TABLE media_v2.job_chunks ALTER start_ms SET NOT NULL, ALTER end_ms SET NOT NULL,
  ADD CONSTRAINT valid_span CHECK (start_ms >= 0 AND end_ms < 'Infinity'::float8
    AND start_ms <= coalesce(keep_start_ms,start_ms)
    AND coalesce(keep_start_ms,start_ms) < coalesce(keep_end_ms,end_ms)
    AND coalesce(keep_end_ms,end_ms) <= end_ms);
UPDATE media_v2.jobs SET has_answer_plan = true WHERE plan IS NOT NULL;
ALTER TABLE media_v2.jobs DROP COLUMN plan,
  ADD CONSTRAINT plan_required CHECK (has_answer_plan OR total_chunks = 0);
