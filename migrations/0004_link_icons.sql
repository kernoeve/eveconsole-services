-- The icons of the sites that links go to. Each is kept once, whatever number of links show it, under
-- the hash of its bytes. png is base64.
CREATE TABLE link_icons (
  id         TEXT PRIMARY KEY,
  png        TEXT NOT NULL,
  created_at TEXT NOT NULL
);
ALTER TABLE content ADD COLUMN icon TEXT;
