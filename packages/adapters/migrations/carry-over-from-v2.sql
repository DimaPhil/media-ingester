-- One-time cutover step after the media_v3 migration: copy the configuration that would
-- otherwise need manual setup. Unexpired OAuth clients, consents, codes and tokens keep their
-- hashed keys; the processing defaults keep the providers chosen in Admin. Jobs, results,
-- evidence and upload tracking are not copied. media_v2 is only read, so it stays the rollback.
INSERT INTO media_v3.auth_entries (key, value, expires_at)
SELECT key, value, expires_at
FROM media_v2.auth_entries
WHERE expires_at > floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
ON CONFLICT (key) DO NOTHING;

INSERT INTO media_v3.processing_defaults (singleton, transcription, understanding, article)
SELECT singleton, transcription::text, understanding::text, article::text
FROM media_v2.processing_defaults
ON CONFLICT (singleton) DO NOTHING;
