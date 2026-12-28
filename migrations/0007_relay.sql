-- Phones reaching their EVE Console through this server. Which it is, by its key; who signed in for
-- it; and how much it has carried on the day it was last used. Never what.
CREATE TABLE relay_rooms (
  room         TEXT PRIMARY KEY,
  character_id INTEGER NOT NULL REFERENCES characters (character_id),
  day          TEXT NOT NULL,
  bytes        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX relay_rooms_by_character ON relay_rooms (character_id, day);
