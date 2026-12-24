-- The link for viewers. It belongs to one talk and is removed when the talk ends.
ALTER TABLE talks ADD COLUMN view_token text UNIQUE;
ALTER TABLE talks ADD COLUMN opened_at timestamptz NOT NULL DEFAULT now();
-- Whether viewers must prove an email address first.
ALTER TABLE talks ADD COLUMN signed_in_only boolean NOT NULL DEFAULT false;
-- Empty while the title screen is showing.
ALTER TABLE talks ALTER COLUMN started_at DROP NOT NULL;
ALTER TABLE talks ALTER COLUMN started_at DROP DEFAULT;

-- Who asked. No name means the presenter. A name without an email address was typed and not checked.
ALTER TABLE questions ADD COLUMN asker_name text;
ALTER TABLE questions ADD COLUMN asker_email text;

-- People who proved an email address only to watch. This is not an account: it opens nothing else.
CREATE TABLE viewer_sessions (
  token_hash text PRIMARY KEY,
  email      text NOT NULL,
  name       text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
-- A code asked for on a viewer's page can't sign in to an account, or the other way round.
ALTER TABLE login_codes ADD COLUMN to_watch boolean NOT NULL DEFAULT false;
