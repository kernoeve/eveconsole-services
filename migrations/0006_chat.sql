-- Chat: channels, direct messages, threads, and what people put to them.

-- One row. seq goes up with every change to any message, and a new message takes it as its id, so ids
-- only go up and "everything since" is one question. keep_days NULL is for ever. show_online NULL
-- means only on a server for members.
CREATE TABLE chat_state (
  one         INTEGER PRIMARY KEY CHECK (one = 1),
  seq         INTEGER NOT NULL DEFAULT 0,
  enabled     INTEGER NOT NULL DEFAULT 1,
  directs     INTEGER NOT NULL DEFAULT 1,
  show_online INTEGER,
  keep_days   INTEGER DEFAULT 365,
  rights      INTEGER NOT NULL DEFAULT 0   -- Goes up when what anybody may read changes.
);
INSERT INTO chat_state (one) VALUES (1);

-- ⚠️ A character that is sold goes to somebody else, who must not read what was written to the one before:
-- they are given no direct message up to this one.
ALTER TABLE characters ADD COLUMN chat_from INTEGER NOT NULL DEFAULT 0;

-- kind: channel, direct. A direct one is between two characters, low_id and high_id, and has no rules.
-- read_rule, post_rule: everyone, groups, admins. The lists are JSON, of group ids. mod_groups may
-- remove others' messages and mute them here. open_threads: whoever may read may answer in threads.
CREATE TABLE chat_channels (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  name         TEXT NOT NULL DEFAULT '',
  topic        TEXT NOT NULL DEFAULT '',
  position     INTEGER NOT NULL DEFAULT 0,
  read_rule    TEXT NOT NULL DEFAULT 'everyone',
  read_groups  TEXT NOT NULL DEFAULT '[]',
  post_rule    TEXT NOT NULL DEFAULT 'everyone',
  post_groups  TEXT NOT NULL DEFAULT '[]',
  mod_groups   TEXT NOT NULL DEFAULT '[]',
  open_threads INTEGER NOT NULL DEFAULT 0,
  slow_seconds INTEGER NOT NULL DEFAULT 0,
  low_id       INTEGER,
  high_id      INTEGER,
  created_at   TEXT NOT NULL,
  removed_at   TEXT
);
CREATE UNIQUE INDEX chat_channels_pair ON chat_channels (low_id, high_id) WHERE kind = 'direct';
CREATE INDEX chat_channels_high ON chat_channels (high_id) WHERE kind = 'direct';

-- thread_id is the message a reply is under. shown: in the channel itself, which a reply is only when
-- its author asked. client_id is the app's own, so one sent twice is kept once.
-- removed_by: author, moderator, admin, ban.
CREATE TABLE chat_messages (
  id            INTEGER PRIMARY KEY,
  channel_id    TEXT NOT NULL,
  thread_id     INTEGER,
  shown         INTEGER NOT NULL DEFAULT 1,
  author_id     INTEGER NOT NULL,
  client_id     TEXT NOT NULL,
  body          TEXT NOT NULL,
  mentions      TEXT NOT NULL DEFAULT '[]',
  everyone      INTEGER NOT NULL DEFAULT 0,
  changed       INTEGER NOT NULL,
  reply_count   INTEGER NOT NULL DEFAULT 0,
  last_reply_id INTEGER,
  last_reply_at TEXT,
  created_at    TEXT NOT NULL,
  edited_at     TEXT,
  removed_at    TEXT,
  removed_by    TEXT
);
CREATE INDEX chat_messages_channel ON chat_messages (channel_id, id);
CREATE INDEX chat_messages_thread ON chat_messages (thread_id, id) WHERE thread_id IS NOT NULL;
CREATE INDEX chat_messages_author ON chat_messages (author_id, created_at);
CREATE INDEX chat_messages_changed ON chat_messages (changed, id);
CREATE INDEX chat_messages_removed ON chat_messages (removed_at) WHERE removed_at IS NOT NULL;

-- The words an edit replaced, for a report made after it.
CREATE TABLE chat_versions (
  message_id  INTEGER NOT NULL,
  replaced_at TEXT NOT NULL,
  body        TEXT NOT NULL,
  PRIMARY KEY (message_id, replaced_at)
) WITHOUT ROWID;

-- ⚠️ Not the image service's pictures, which anyone with the address can open: these are given only to
-- somebody who may read the message they are in.
CREATE TABLE chat_images (
  id           TEXT PRIMARY KEY,
  character_id INTEGER NOT NULL,
  message_id   INTEGER,
  place        INTEGER NOT NULL DEFAULT 0,
  type         TEXT NOT NULL,
  size         INTEGER NOT NULL,
  width        INTEGER NOT NULL,
  height       INTEGER NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX chat_images_message ON chat_images (message_id);
CREATE INDEX chat_images_owner ON chat_images (character_id, created_at);

CREATE TABLE chat_reactions (
  message_id   INTEGER NOT NULL,
  character_id INTEGER NOT NULL,
  emoji        TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (message_id, character_id, emoji)
) WITHOUT ROWID;

CREATE TABLE chat_mentions (
  character_id INTEGER NOT NULL,
  channel_id   TEXT NOT NULL,
  message_id   INTEGER NOT NULL,
  PRIMARY KEY (character_id, channel_id, message_id)
) WITHOUT ROWID;
CREATE INDEX chat_mentions_message ON chat_mentions (message_id);

-- How far each person has read: a channel, and each thread they started, answered or were named in.
CREATE TABLE chat_reads (
  character_id INTEGER NOT NULL,
  channel_id   TEXT NOT NULL,
  read_id      INTEGER NOT NULL,
  PRIMARY KEY (character_id, channel_id)
) WITHOUT ROWID;
CREATE TABLE chat_follows (
  character_id INTEGER NOT NULL,
  thread_id    INTEGER NOT NULL,
  read_id      INTEGER NOT NULL,
  PRIMARY KEY (character_id, thread_id)
) WITHOUT ROWID;
CREATE INDEX chat_follows_thread ON chat_follows (thread_id);

-- Somebody who does not want direct messages from another.
CREATE TABLE chat_blocks (
  character_id INTEGER NOT NULL,
  blocked_id   INTEGER NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (character_id, blocked_id)
) WITHOUT ROWID;

-- channel_id '' is the whole server. until NULL is for good.
CREATE TABLE chat_mutes (
  character_id INTEGER NOT NULL,
  channel_id   TEXT NOT NULL,
  until        TEXT,
  reason       TEXT NOT NULL DEFAULT '',
  by_id        INTEGER,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (character_id, channel_id)
) WITHOUT ROWID;

-- ⚠️ seen is what the one who reported it was looking at: the message, its earlier words and the five
-- before it. It is the only way an admin is shown a direct message.
CREATE TABLE chat_reports (
  message_id  INTEGER NOT NULL,
  reporter_id INTEGER NOT NULL,
  reason      TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  seen        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'open',
  decided_at  TEXT,
  PRIMARY KEY (message_id, reporter_id)
) WITHOUT ROWID;
CREATE INDEX chat_reports_state ON chat_reports (state, created_at);
