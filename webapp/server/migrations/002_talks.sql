-- Where a presentation's files are, below the project folder. New ones will go to
-- data/users/<user id>/<presentation id>.
ALTER TABLE presentations ADD COLUMN dir text;
UPDATE presentations SET dir = 'prepared/' || folder;
ALTER TABLE presentations ALTER COLUMN dir SET NOT NULL;

ALTER TABLE slides ADD COLUMN captions jsonb NOT NULL DEFAULT '[]';
-- Makes the next scan read every deck again, which fills in the captions.
UPDATE presentations SET signature = '' WHERE signature <> 'gone';

CREATE TABLE talks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  presentation_id uuid NOT NULL REFERENCES presentations ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  started_at      timestamptz NOT NULL DEFAULT now(),
  ended_at        timestamptz
);
CREATE INDEX talks_user ON talks (user_id, started_at DESC);

CREATE TABLE questions (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  talk_id       uuid NOT NULL REFERENCES talks ON DELETE CASCADE,
  question      text NOT NULL,
  opener        text,
  answer        text NOT NULL,
  from_slide    integer NOT NULL,
  slide         integer NOT NULL,
  note          text,
  first_seconds real,
  timings       jsonb NOT NULL,
  asked_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX questions_talk ON questions (talk_id, id);
