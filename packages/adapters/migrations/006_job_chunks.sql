CREATE TABLE media_v1.job_chunks (
  job_id uuid NOT NULL REFERENCES media_v1.jobs(id) ON DELETE CASCADE,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  output_text text NOT NULL,
  detected_language text,
  segments jsonb NOT NULL CHECK (jsonb_typeof(segments) = 'array'),
  time_ranges jsonb NOT NULL CHECK (jsonb_typeof(time_ranges) = 'array'),
  provenance jsonb CHECK (jsonb_typeof(provenance) = 'object'),
  PRIMARY KEY (job_id, chunk_index)
);

INSERT INTO media_v1.job_chunks
SELECT id, chunk.key::integer, chunk.value->>'text', chunk.value->>'detectedLanguage',
       chunk.value->'segments', chunk.value->'timeRanges', chunk.value->'provenance'
FROM media_v1.jobs CROSS JOIN LATERAL jsonb_each(data->'chunks') AS chunk;

UPDATE media_v1.jobs SET data = data - 'chunks' - 'requestHash';
ALTER TABLE media_v1.jobs ADD CONSTRAINT job_document CHECK (
  (jsonb_typeof(data->'request') = 'object') IS TRUE AND NOT (data ? 'chunks')
);
ALTER TABLE media_v1.processed_media ADD CONSTRAINT result_document CHECK (
  (jsonb_typeof(data->'result') = 'object') IS TRUE
);
