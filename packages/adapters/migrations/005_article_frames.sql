-- Frames of article results. The bytes are content-addressed files on the media volume; a row
-- records which owner and job a frame belongs to, so reads are owner-scoped and frames whose job
-- never produced a retained result can be removed.
CREATE TABLE media_v1.article_frames (
  owner_id text NOT NULL,
  id text NOT NULL CHECK (id ~ '^[0-9a-f]{64}$'),
  job_id uuid NOT NULL,
  bytes integer NOT NULL CHECK (bytes > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id, id, job_id)
);
CREATE INDEX article_frames_created_at_idx ON media_v1.article_frames (created_at);
