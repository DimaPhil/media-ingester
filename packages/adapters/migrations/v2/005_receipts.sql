CREATE TYPE media_v2.receipt_provider AS ENUM ('codex', 'local', 'openai', 'google-speech', 'google-gemini', 'youtube');
CREATE TYPE media_v2.receipt_track AS ENUM ('manual', 'automatic');
CREATE TYPE media_v2.receipt_format AS ENUM ('json3', 'vtt');
CREATE TYPE media_v2.caption_reason AS ENUM ('missing', 'language', 'invalid', 'limit', 'timeout', 'unavailable', 'duration');
CREATE TYPE media_v2.receipt_strategy AS ENUM ('scenes', 'periodic');

CREATE TABLE media_v2.result_receipts (
  result_id uuid PRIMARY KEY REFERENCES media_v2.results(id) ON DELETE CASCADE,
  provider media_v2.receipt_provider,
  protocol text CHECK (protocol = 'realtime-v3'),
  engine text CHECK (engine <> ''),
  model text CHECK (model <> ''),
  track_kind media_v2.receipt_track,
  language text CHECK (length(language) BETWEEN 2 AND 35),
  format media_v2.receipt_format,
  sha256 text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  parser_version text CHECK (parser_version <> ''),
  fallback_reason media_v2.caption_reason,
  mode media_v2.request_mode,
  reused boolean,
  strategy media_v2.receipt_strategy,
  visual_count double precision CHECK (visual_count BETWEEN 0 AND 9007199254740991 AND visual_count = trunc(visual_count)),
  visual_version text CHECK (visual_version <> ''),
  frame_interval_ms double precision CHECK (frame_interval_ms > 0 AND frame_interval_ms < 'Infinity'),
  has_evidence_digests boolean NOT NULL,
  CHECK ((protocol IS NOT NULL) = (provider IS NOT DISTINCT FROM 'codex')),
  CHECK ((engine IS NOT NULL) = (provider IS NOT DISTINCT FROM 'local')),
  CHECK ((model IS NOT NULL) = coalesce(provider NOT IN ('youtube', 'codex'), false)),
  CHECK (num_nonnulls(track_kind, language, format, sha256, parser_version) = CASE WHEN provider = 'youtube' THEN 5 ELSE 0 END),
  CHECK (num_nonnulls(strategy, visual_count, visual_version) IN (0, 3)),
  CHECK (frame_interval_ms IS NULL OR strategy IS NOT DISTINCT FROM 'periodic')
);

CREATE TABLE media_v2.receipt_digests (
  result_id uuid NOT NULL REFERENCES media_v2.result_receipts(result_id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (result_id, ordinal)
);

INSERT INTO media_v2.result_receipts (
  result_id, provider, protocol, engine, model, track_kind, language, format, sha256,
  parser_version, fallback_reason, mode, reused, strategy, visual_count, visual_version,
  frame_interval_ms, has_evidence_digests
)
SELECT id, (speech->>'provider')::media_v2.receipt_provider, speech->>'protocol',
       speech->>'engine', speech->>'model', (speech->>'trackKind')::media_v2.receipt_track,
       speech->>'language', (speech->>'format')::media_v2.receipt_format, speech->>'sha256',
       speech->>'parserVersion', (provenance->>'fallbackReason')::media_v2.caption_reason,
       (provenance->>'mode')::media_v2.request_mode, (provenance->>'reused')::boolean,
       (visuals->>'strategy')::media_v2.receipt_strategy, (visuals->>'count')::double precision,
       visuals->>'version', (provenance->>'frameIntervalMs')::double precision,
       provenance ? 'evidenceDigests'
FROM (
  SELECT id, provenance, provenance->'transcription' AS speech, provenance->'visuals' AS visuals
  FROM media_v2.results WHERE provenance IS NOT NULL
) AS receipts;

INSERT INTO media_v2.receipt_digests (result_id, ordinal, digest)
SELECT id, position - 1, digest
FROM media_v2.results
CROSS JOIN LATERAL jsonb_array_elements_text(provenance->'evidenceDigests') WITH ORDINALITY AS item(digest, position);

-- The slot-keyed evidence digests were written but never read; every completed result's receipt
-- already lists the same pinned digests in slot order (receipt_digests).
ALTER TABLE media_v2.results DROP COLUMN provenance, DROP COLUMN evidence_digests;
