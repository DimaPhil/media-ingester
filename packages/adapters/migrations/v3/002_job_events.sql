-- A bounded timeline per job: what happened to it, in order. The repository appends an event in
-- the same transaction as the job write it describes and keeps the latest 200 (MAX_JOB_EVENTS).
-- Rows go with their job when retention deletes it.
CREATE TYPE media_v3.job_event_type AS ENUM (
  'created',
  'started',
  'reclaimed',
  'stage',
  'progress',
  'retried',
  'canceled',
  'completed',
  'cached',
  'failed'
);

CREATE TABLE media_v3.job_events (
  job_id uuid NOT NULL REFERENCES media_v3.jobs (id) ON DELETE CASCADE,
  -- Position in the job's timeline, from 1; trimming leaves gaps at the start.
  seq integer NOT NULL CHECK (seq > 0),
  at timestamptz NOT NULL,
  attempt integer NOT NULL CHECK (attempt >= 0),
  type media_v3.job_event_type NOT NULL,
  stage text,
  detail text CHECK (char_length(detail) <= 200),
  PRIMARY KEY (job_id, seq)
);
