-- The emojis people put to a comment or a shared document. Each person's own, each emoji once.
CREATE TABLE reactions (
  content_id   TEXT NOT NULL,
  character_id INTEGER NOT NULL,
  emoji        TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (content_id, character_id, emoji)
) WITHOUT ROWID;
CREATE INDEX reactions_character ON reactions (character_id);
