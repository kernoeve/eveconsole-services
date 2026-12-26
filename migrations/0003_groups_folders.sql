-- Who may sign in and who runs the server, folders for articles, and articles on other sites.

-- Named lists of characters, corporations and alliances. Two are always there: members may sign in
-- to a server that is not open to everyone, and admins run it.
CREATE TABLE groups (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
INSERT INTO groups (id, name, created_at) VALUES ('admins', 'Admins', '2026-12-25T00:00:00.000Z'), ('members', 'Members', '2026-12-25T00:00:00.000Z');

-- kind: character, corporation, alliance.
CREATE TABLE group_members (
  group_id TEXT NOT NULL,
  kind     TEXT NOT NULL,
  id       INTEGER NOT NULL,
  PRIMARY KEY (kind, id, group_id)
) WITHOUT ROWID;

-- Who a character flies for, from EVE's public list, and when it was last asked for.
ALTER TABLE characters ADD COLUMN corporation_id INTEGER;
ALTER TABLE characters ADD COLUMN alliance_id    INTEGER;
ALTER TABLE characters ADD COLUMN affiliation_at TEXT;

-- The tree articles are put in. No parent means directly under the root, which is not a row: only
-- admins may add there, and that cannot be changed.
-- add_rule: everyone, admins, groups, or NULL for whatever the folder above says. add_groups is a
-- JSON list of group ids. shared_edit: whoever may add here may also change what is here.
CREATE TABLE folders (
  id          TEXT PRIMARY KEY,
  parent_id   TEXT,
  name        TEXT NOT NULL,
  position    INTEGER NOT NULL DEFAULT 0,
  add_rule    TEXT,
  add_groups  TEXT NOT NULL DEFAULT '[]',
  shared_edit INTEGER,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- url is where an article on another site is. In a folder is what makes something browsable.
ALTER TABLE content ADD COLUMN folder_id TEXT;
ALTER TABLE content ADD COLUMN url       TEXT;
ALTER TABLE content ADD COLUMN edited_by INTEGER;
CREATE INDEX content_folder ON content (folder_id, created_at, id) WHERE folder_id IS NOT NULL;
ALTER TABLE content_versions ADD COLUMN url       TEXT;
ALTER TABLE content_versions ADD COLUMN edited_by INTEGER;

-- Who decided, now that a server can have more than one admin. NULL is the admin tool.
ALTER TABLE admin_log ADD COLUMN by_id INTEGER;
