CREATE TABLE media_v1.processing_defaults (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  transcription text NOT NULL CHECK (transcription IN ('local', 'codex', 'openai', 'google-gemini', 'google-speech')),
  understanding text NOT NULL CHECK (understanding IN ('codex', 'claude-code', 'google-gemini')),
  article text NOT NULL CHECK (article IN ('claude-code', 'codex'))
);
