-- A person's own voice, made from a recording. A new recording is a draft (making, review or failed)
-- until its owner accepts it. The voice before it stays, as 'earlier', while a presentation speaks with it.
CREATE TABLE voices (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  status     text NOT NULL DEFAULT 'making' CHECK (status IN ('making', 'review', 'failed', 'ready', 'earlier')),
  note       text,
  passage    jsonb NOT NULL,  -- what the person was asked to read: { text, words }
  recording  bytea NOT NULL,  -- WAV
  sample     bytea,           -- FLAC
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX voices_ready ON voices (user_id) WHERE status = 'ready';
CREATE UNIQUE INDEX voices_draft ON voices (user_id) WHERE status IN ('making', 'review', 'failed');
CREATE INDEX voices_user ON voices (user_id);

-- The voice a presentation speaks with, or none for the one it was prepared with. While its narration is
-- being recorded in another voice, that one is voice_wanted.
ALTER TABLE presentations ADD COLUMN voice_id uuid REFERENCES voices ON DELETE SET NULL;
ALTER TABLE presentations ADD COLUMN voice_wanted uuid REFERENCES voices ON DELETE SET NULL;
ALTER TABLE presentations ADD COLUMN voice_queued_at timestamptz;
ALTER TABLE presentations ADD COLUMN voice_note text;

-- Narration in a person's own voice. The files that prepare.py made are never changed.
CREATE TABLE narrations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  presentation_id uuid NOT NULL REFERENCES presentations ON DELETE CASCADE,
  voice_id        uuid NOT NULL REFERENCES voices ON DELETE CASCADE,
  n               integer NOT NULL,
  seconds         real NOT NULL,
  captions        jsonb NOT NULL,
  peaks           jsonb,
  audio           bytea NOT NULL,  -- FLAC
  UNIQUE (presentation_id, voice_id, n)
);
CREATE INDEX narrations_voice ON narrations (voice_id);
-- Already compressed. Stored as it is, so that a part of it can be read by itself.
ALTER TABLE narrations ALTER COLUMN audio SET STORAGE EXTERNAL;

-- The slides as people hear them now.
CREATE VIEW heard_slides AS
  SELECT s.presentation_id, s.n, s.title, t.id AS narration_id,
    CASE WHEN t.id IS NULL THEN s.seconds ELSE t.seconds END AS seconds,
    CASE WHEN t.id IS NULL THEN s.captions ELSE t.captions END AS captions,
    CASE WHEN t.id IS NULL THEN s.peaks ELSE t.peaks END AS peaks
  FROM slides s JOIN presentations p ON p.id = s.presentation_id
  LEFT JOIN narrations t ON t.presentation_id = s.presentation_id AND t.voice_id = p.voice_id AND t.n = s.n;
