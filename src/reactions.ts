// The emojis under a comment or a shared document: which, how many chose each, and who.

import { nowIso } from "./db";

/** The most one person can put to one piece, as in chat. */
export const MOST_REACTIONS = 20;
/** How many names a reaction is given with. Its count is of everybody. */
const MOST_NAMES = 20;

const MADE_OF_EMOJI = /^[\p{Extended_Pictographic}\p{Emoji_Component}]+$/u;
const HAS_ONE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u;
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

/** One emoji and nothing else. ⚠️ Everybody reads these, so a letter or a word is not one. */
export const isEmoji = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 32
  && MADE_OF_EMOJI.test(value) && HAS_ONE.test(value) && [...segmenter.segment(value)].length === 1;

export interface Reaction { emoji: string; count: number; who: string[]; mine: boolean }

/** The reactions to these pieces, most chosen first and equal ones as first chosen. Those of somebody banned are not shown. */
export async function reactionsTo(db: D1Database, ids: string[], reader: number): Promise<Map<string, Reaction[]>> {
  const by = new Map<string, Reaction[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) return by;
  const rows = await db.prepare(
    `SELECT r.content_id, r.emoji, r.character_id, c.name FROM reactions r JOIN characters c ON c.character_id = r.character_id
     WHERE r.content_id IN (SELECT value FROM json_each(?1)) AND c.banned_at IS NULL ORDER BY r.created_at, r.character_id`,
  ).bind(JSON.stringify(ids)).all<{ content_id: string; emoji: string; character_id: number; name: string }>();
  for (const r of rows.results) {
    const list = by.get(r.content_id)!;
    let found = list.find((x) => x.emoji === r.emoji);
    if (!found) list.push(found = { emoji: r.emoji, count: 0, who: [], mine: false });
    found.count++;
    if (found.who.length < MOST_NAMES) found.who.push(r.name);
    found.mine ||= r.character_id === reader;
  }
  for (const list of by.values()) list.sort((a, b) => b.count - a.count);
  return by;
}

export const hasReaction = async (db: D1Database, contentId: string, characterId: number, emoji: string): Promise<boolean> =>
  await db.prepare(`SELECT 1 FROM reactions WHERE content_id = ?1 AND character_id = ?2 AND emoji = ?3`).bind(contentId, characterId, emoji).first() !== null;

/** Puts one there. False when this character has as many there as it may. */
export async function addReaction(db: D1Database, contentId: string, characterId: number, emoji: string): Promise<boolean> {
  const added = await db.prepare(
    `INSERT OR IGNORE INTO reactions (content_id, character_id, emoji, created_at) SELECT ?1, ?2, ?3, ?4
     WHERE (SELECT COUNT(*) FROM reactions WHERE content_id = ?1 AND character_id = ?2) < ?5`,
  ).bind(contentId, characterId, emoji, nowIso(), MOST_REACTIONS).run();
  return added.meta.changes > 0;
}

export const removeReaction = (db: D1Database, contentId: string, characterId: number, emoji: string) =>
  db.prepare(`DELETE FROM reactions WHERE content_id = ?1 AND character_id = ?2 AND emoji = ?3`).bind(contentId, characterId, emoji).run();

export const removeReactionsOf = (db: D1Database, characterId: number) =>
  db.prepare(`DELETE FROM reactions WHERE character_id = ?1`).bind(characterId).run();
