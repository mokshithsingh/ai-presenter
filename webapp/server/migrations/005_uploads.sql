-- Every presentation made here has its own folder, data/users/<user id>/<presentation id>. `dir` says
-- where a presentation is, so the name of its folder in prepared/ is no longer needed.
ALTER TABLE presentations DROP COLUMN folder;
ALTER TABLE presentations ADD UNIQUE (dir);
ALTER TABLE presentations ALTER COLUMN signature SET DEFAULT '';
-- Preparations run one at a time, in this order.
ALTER TABLE presentations ADD COLUMN queued_at timestamptz;

-- 'uploading' is a new presentation whose files are still arriving. It isn't listed.
ALTER TABLE presentations DROP CONSTRAINT presentations_status_check;
ALTER TABLE presentations ADD CONSTRAINT presentations_status_check
  CHECK (status IN ('uploading', 'preparing', 'ready', 'attention'));

-- Whether Lectern answers from it: 'new' until the presentation is prepared again, 'empty' when
-- nothing in it could be read.
ALTER TABLE documents ADD COLUMN state text NOT NULL DEFAULT 'read' CHECK (state IN ('new', 'read', 'empty'));
