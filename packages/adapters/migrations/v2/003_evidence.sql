ALTER TABLE media_v2.evidence
  ADD COLUMN version integer,
  ADD COLUMN transcript jsonb CHECK (jsonb_typeof(transcript) = 'object');

UPDATE media_v2.evidence
SET version = (manifest->>'version')::integer,
    transcript = nullif(manifest->'transcript', 'null'::jsonb);

ALTER TABLE media_v2.evidence
  ALTER COLUMN version SET NOT NULL,
  ADD CONSTRAINT transcript_kind CHECK ((kind = 'transcript') = (transcript IS NOT NULL));

-- Each manifest blob becomes one ordered link. Repeated blobs share an artifact, so links are
-- keyed by position rather than artifact. A blob takes the artifact its publisher would have
-- created (role and rendition), then the lowest ID, so the mapping is deterministic.
CREATE TEMP TABLE ordered_evidence_links ON COMMIT DROP AS
SELECT evidence.owner_id, evidence.media_id, evidence.id AS evidence_id, match.artifact_id,
       (blob.position - 1)::integer AS ordinal,
       blob.value->>'id' AS frame_id, (blob.value->>'atMs')::double precision AS at_ms
FROM media_v2.evidence AS evidence
CROSS JOIN LATERAL jsonb_array_elements(evidence.manifest->'blobs') WITH ORDINALITY AS blob(value, position)
LEFT JOIN LATERAL (
  SELECT link.artifact_id
  FROM media_v2.evidence_artifacts AS link
  JOIN media_v2.artifacts AS artifact ON artifact.id = link.artifact_id
  WHERE link.evidence_id = evidence.id
    AND artifact.blob_ref = blob.value->>'ref'
    AND artifact.sha256 = blob.value->>'sha256'
    AND artifact.size_bytes = (blob.value->>'sizeBytes')::bigint
  ORDER BY
    (artifact.role::text = CASE WHEN evidence.kind::text = 'transcript' THEN 'captions' ELSE 'preview' END) DESC,
    (artifact.rendition = evidence.kind::text || ':' || artifact.blob_ref) DESC,
    artifact.id
  LIMIT 1
) AS match ON true;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM ordered_evidence_links WHERE artifact_id IS NULL) THEN
    RAISE EXCEPTION 'An evidence manifest blob has no matching artifact link';
  END IF;
  IF EXISTS (
    SELECT 1 FROM media_v2.evidence_artifacts AS link
    WHERE NOT EXISTS (
      SELECT 1 FROM ordered_evidence_links AS ordered
      WHERE ordered.evidence_id = link.evidence_id AND ordered.artifact_id = link.artifact_id
    )
  ) THEN
    RAISE EXCEPTION 'An evidence artifact link is absent from its manifest';
  END IF;
END $$;

DELETE FROM media_v2.evidence_artifacts;
ALTER TABLE media_v2.evidence_artifacts
  DROP CONSTRAINT evidence_artifacts_pkey,
  ADD COLUMN ordinal integer NOT NULL CHECK (ordinal >= 0),
  ADD COLUMN frame_id text,
  ADD COLUMN at_ms double precision CHECK (at_ms >= 0 AND at_ms < 'Infinity'),
  ADD PRIMARY KEY (evidence_id, ordinal),
  ADD CHECK ((frame_id IS NULL) = (at_ms IS NULL));

INSERT INTO media_v2.evidence_artifacts (owner_id, media_id, evidence_id, artifact_id, ordinal, frame_id, at_ms)
SELECT owner_id, media_id, evidence_id, artifact_id, ordinal, frame_id, at_ms
FROM ordered_evidence_links;

ALTER TABLE media_v2.evidence DROP COLUMN manifest;
ALTER TABLE media_v2.media DROP COLUMN metadata;
ALTER TABLE media_v2.artifacts DROP COLUMN inspection;
