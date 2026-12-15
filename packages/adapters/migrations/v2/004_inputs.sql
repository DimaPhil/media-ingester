CREATE TYPE media_v2.request_kind AS ENUM ('transcription', 'understanding', 'article');
CREATE TYPE media_v2.request_source_kind AS ENUM (
  'http', 'youtube', 'instagram', 'x', 'yt_dlp', 'google_drive', 'telegram', 'upload', 'local_file'
);
CREATE TYPE media_v2.request_provider AS ENUM (
  'auto', 'openai', 'google-gemini', 'google-speech', 'codex', 'claude-code', 'local'
);
CREATE TYPE media_v2.request_mode AS ENUM ('overview', 'detailed');
CREATE TYPE media_v2.request_speech AS ENUM ('auto', 'local');
CREATE TYPE media_v2.inspection_basis AS ENUM ('media', 'source-metadata');

-- Planned media and the preparation's details share one set of columns, so they must agree.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM media_v2.jobs
    WHERE preparation IS NOT NULL AND (
      (planned_media IS NOT NULL AND preparation ? 'details'
        AND planned_media IS DISTINCT FROM preparation->'details')
      OR (preparation->>'fingerprint') IS DISTINCT FROM source_fingerprint
    )
  ) THEN
    RAISE EXCEPTION 'A job''s planned media or fingerprint disagrees with its preparation';
  END IF;
END $$;

-- Planned media marks a resumable plan, so its absence survives the merge as a flag.
ALTER TABLE media_v2.jobs ADD COLUMN has_planned_media boolean NOT NULL DEFAULT false;
UPDATE media_v2.jobs SET
  has_planned_media = planned_media IS NOT NULL,
  planned_media = coalesce(planned_media, preparation->'details');
ALTER TABLE media_v2.jobs RENAME COLUMN planned_media TO details;

DO $$
DECLARE
  target regclass;
BEGIN
  FOREACH target IN ARRAY ARRAY['media_v2.jobs'::regclass, 'media_v2.results'::regclass] LOOP
    EXECUTE format($sql$
      ALTER TABLE %1$s
        ADD COLUMN request_kind media_v2.request_kind,
        ADD COLUMN source_kind media_v2.request_source_kind,
        ADD COLUMN source_uri text,
        ADD COLUMN request_provider media_v2.request_provider,
        ADD COLUMN request_model text,
        ADD COLUMN request_prompt text,
        ADD COLUMN input_language text,
        ADD COLUMN target_language text,
        ADD COLUMN request_force boolean,
        ADD COLUMN request_mode media_v2.request_mode,
        ADD COLUMN request_speech media_v2.request_speech,
        ADD COLUMN resolved_source_kind media_v2.request_source_kind,
        ADD COLUMN resolved_source_uri text,
        ADD COLUMN file_name text,
        ADD COLUMN mime_type text,
        ADD COLUMN source_metadata jsonb CHECK (jsonb_typeof(source_metadata) = 'object'),
        ADD COLUMN size_bytes bigint CHECK (size_bytes >= 0),
        ADD COLUMN inspection_basis media_v2.inspection_basis,
        ADD COLUMN duration_ms double precision CHECK (duration_ms >= 0 AND duration_ms < 'Infinity'),
        ADD COLUMN has_audio boolean,
        ADD COLUMN has_video boolean;

      UPDATE %1$s SET
        request_kind = (request->>'kind')::media_v2.request_kind,
        source_kind = (request#>>'{source,kind}')::media_v2.request_source_kind,
        source_uri = request#>>'{source,uri}',
        request_provider = (request->>'provider')::media_v2.request_provider,
        request_model = request->>'model',
        request_prompt = request->>'prompt',
        input_language = request->>'inputLanguage',
        target_language = request->>'targetLanguage',
        request_force = (request->>'force')::boolean,
        request_mode = (request->>'mode')::media_v2.request_mode,
        request_speech = (request->>'speech')::media_v2.request_speech,
        resolved_source_kind = (details#>>'{source,source,kind}')::media_v2.request_source_kind,
        resolved_source_uri = details#>>'{source,source,uri}',
        file_name = details#>>'{source,fileName}',
        mime_type = details#>>'{source,mimeType}',
        source_metadata = details#>'{source,metadata}',
        size_bytes = (details->>'sizeBytes')::bigint,
        inspection_basis = (details#>>'{inspection,basis}')::media_v2.inspection_basis,
        duration_ms = (details#>>'{inspection,durationMs}')::double precision,
        has_audio = (details#>>'{inspection,hasAudio}')::boolean,
        has_video = (details#>>'{inspection,hasVideo}')::boolean;

      ALTER TABLE %1$s
        ALTER COLUMN request_kind SET NOT NULL,
        ALTER COLUMN source_kind SET NOT NULL,
        ALTER COLUMN source_uri SET NOT NULL,
        ALTER COLUMN request_provider SET NOT NULL,
        ADD CHECK (
          (resolved_source_kind, resolved_source_uri, file_name, mime_type, source_metadata,
           size_bytes, inspection_basis, duration_ms, has_audio, has_video) IS NULL OR
          (resolved_source_kind, resolved_source_uri, file_name, source_metadata,
           duration_ms, has_audio, has_video) IS NOT NULL
        ),
        DROP COLUMN request,
        DROP COLUMN details;
    $sql$, target);
  END LOOP;
END $$;

ALTER TABLE media_v2.jobs ADD CHECK (NOT has_planned_media OR resolved_source_kind IS NOT NULL);

CREATE INDEX jobs_unfinished_upload_idx ON media_v2.jobs (owner_id, lower(source_uri))
  WHERE status <> 'completed' AND source_kind = 'upload';
