CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE CHECK (email = lower(email)),
  name          text,
  google_sub    text UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

-- One row per code asked for, including for addresses that are not invited, so
-- that the limits (and so the replies) are the same for everybody.
CREATE TABLE login_codes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email        text NOT NULL,
  name         text,
  code_hash    text NOT NULL,
  browser_hash text NOT NULL UNIQUE,
  attempts     integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz
);
CREATE INDEX login_codes_email ON login_codes (email, created_at DESC);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE presentations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id     uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  folder       text NOT NULL UNIQUE,
  name         text NOT NULL,
  status       text NOT NULL CHECK (status IN ('preparing', 'ready', 'attention')),
  status_note  text,
  signature    text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL
);
CREATE INDEX presentations_owner ON presentations (owner_id, updated_at DESC);

CREATE TABLE slides (
  presentation_id uuid NOT NULL REFERENCES presentations ON DELETE CASCADE,
  n               integer NOT NULL CHECK (n > 0),
  title           text NOT NULL,
  seconds         real NOT NULL,
  peaks           jsonb,
  PRIMARY KEY (presentation_id, n)
);

CREATE TABLE documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  presentation_id uuid NOT NULL REFERENCES presentations ON DELETE CASCADE,
  filename        text NOT NULL,
  path            text NOT NULL,
  pages           integer,
  UNIQUE (presentation_id, path)
);

CREATE TABLE activity (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id         uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  presentation_id uuid REFERENCES presentations ON DELETE CASCADE,
  kind            text NOT NULL,
  message         text NOT NULL,
  at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activity_user ON activity (user_id, at DESC);
