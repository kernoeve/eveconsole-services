// The messages themselves: kept, listed, changed, taken down and in the end forgotten.
//
// ⚠️ seq is taken first in every batch that changes a message, and the changed message is stamped with
// it, so "everything since the last I had" misses nothing, whatever happened to it.

import { isoIn, nowIso } from "./db";
import type { ChannelRow } from "./chat-channels";
import { chatImageKey } from "./chat-images";

export type ChatRemovedBy = "author" | "moderator" | "admin" | "ban";

export interface MessageRow {
  id: number; channel_id: string; thread_id: number | null; shown: number; author_id: number; name: string; client_id: string; body: string;
  mentions: string; everyone: number; changed: number; reply_count: number; last_reply_id: number | null; last_reply_at: string | null;
  created_at: string; edited_at: string | null; removed_at: string | null; removed_by: ChatRemovedBy | null;
}

const SELECT = `SELECT m.*, c.name FROM chat_messages m JOIN characters c ON c.character_id = m.author_id`;
const NEXT = `UPDATE chat_state SET seq = seq + 1`;
const SEQ = `(SELECT seq FROM chat_state)`;

/** Somebody named in a message, as its text has them: <@id>. */
const MENTION = /<@(\d{1,15})>/g;
const EVERYONE = "<!everyone>";
const MOST_MENTIONS = 20;

/** Whom a message calls. ⚠️ Only who is here: each is rows written, and anybody can type numbers. */
export async function mentionsIn(db: D1Database, body: string, ch: ChannelRow): Promise<number[]> {
  const ids = [...new Set([...body.matchAll(MENTION)].map((m) => Number(m[1])))].slice(0, MOST_MENTIONS);
  if (ids.length === 0) return ids;
  if (ch.kind === "direct") return ids.filter((id) => id === ch.low_id || id === ch.high_id);
  const here = await db.prepare(`SELECT character_id AS id FROM characters WHERE character_id IN (SELECT value FROM json_each(?1)) AND name <> '' AND banned_at IS NULL`).bind(JSON.stringify(ids)).all<{ id: number }>();
  return ids.filter((id) => here.results.some((r) => r.id === id));
}
export const callsEveryone = (body: string): boolean => body.includes(EVERYONE);

export const message = (db: D1Database, id: number): Promise<MessageRow | null> => db.prepare(`${SELECT} WHERE m.id = ?1`).bind(id).first<MessageRow>();

/** Messages as the app is given them, live or listed: who reacted is by id, so one copy does for every reader. */
export async function shownMessages(db: D1Database, rows: MessageRow[]) {
  if (rows.length === 0) return [];
  const live = JSON.stringify(rows.filter((r) => !r.removed_at).map((r) => r.id));
  const named = JSON.stringify([...new Set(rows.flatMap((r) => (r.removed_at ? [] : JSON.parse(r.mentions) as number[])))]);
  const [images, reactions, names] = await db.batch<any>([
    db.prepare(`SELECT message_id, id, type, size, width, height FROM chat_images WHERE message_id IN (SELECT value FROM json_each(?1)) ORDER BY place`).bind(live),
    db.prepare(`SELECT r.message_id, r.emoji, r.character_id, c.name FROM chat_reactions r JOIN characters c ON c.character_id = r.character_id
                WHERE r.message_id IN (SELECT value FROM json_each(?1)) AND c.banned_at IS NULL ORDER BY r.created_at, r.character_id`).bind(live),
    db.prepare(`SELECT character_id AS id, name FROM characters WHERE character_id IN (SELECT value FROM json_each(?1))`).bind(named),
  ]);

  return rows.map((r) => {
    const gone = r.removed_at !== null;
    const chosen: { emoji: string; by: { id: number; name: string }[] }[] = [];
    for (const x of reactions.results.filter((x) => x.message_id === r.id)) {
      const found = chosen.find((c) => c.emoji === x.emoji);
      if (found) found.by.push({ id: x.character_id, name: x.name });
      else chosen.push({ emoji: x.emoji, by: [{ id: x.character_id, name: x.name }] });
    }
    return {
      id: r.id, channelId: r.channel_id, threadId: r.thread_id, shown: r.shown === 1, clientId: r.client_id,
      author: { id: r.author_id, name: r.name },
      // ⚠️ Nothing of what it said once it is gone.
      body: gone ? "" : r.body,
      images: images.results.filter((i) => i.message_id === r.id).map(({ message_id: _, ...i }) => i as { id: string; type: string; size: number; width: number; height: number }),
      mentions: gone ? [] : names.results.filter((n) => (JSON.parse(r.mentions) as number[]).includes(n.id)) as { id: number; name: string }[],
      everyone: !gone && r.everyone === 1,
      reactions: chosen.sort((a, b) => b.by.length - a.by.length),
      replies: r.reply_count, lastReplyId: r.last_reply_id, lastReplyAt: r.last_reply_at,
      createdAt: r.created_at, editedAt: gone ? null : r.edited_at, removedBy: r.removed_by, changed: r.changed,
    };
  });
}
export type Shown = Awaited<ReturnType<typeof shownMessages>>[number];

export interface NewMessage {
  channel: ChannelRow; author: number; key: string; clientId: string; body: string; images: string[]; threadId: number | null; shown: boolean; mentions: number[]; everyone: boolean;
}
export interface Pace { perMinute: number; perDay: number; slowSeconds: number }

/**
 * Keeps a message, unless it is already here or its author has said too much. The limits are in the
 * one statement that keeps it, so two at once cannot both slip past.
 */
export async function addMessage(db: D1Database, m: NewMessage, pace: Pace): Promise<MessageRow | "minute" | "day" | "slow" | "ended"> {
  const now = nowIso();
  // What follows from a message happens only if it was kept: then, and only then, it has the newest seq.
  const kept = `EXISTS (SELECT 1 FROM chat_messages WHERE id = ${SEQ})`;
  await db.batch([
    db.prepare(NEXT),
    db.prepare(
      `INSERT INTO chat_messages (id, channel_id, thread_id, shown, author_id, client_id, body, mentions, everyone, changed, created_at)
       SELECT ${SEQ}, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ${SEQ}, ?9
       WHERE NOT EXISTS (SELECT 1 FROM chat_messages WHERE author_id = ?4 AND created_at > ?10 AND client_id = ?5)
         AND (SELECT COUNT(*) FROM chat_messages WHERE author_id = ?4 AND created_at > ?11) < ?12
         AND (SELECT COUNT(*) FROM chat_messages WHERE author_id = ?4 AND created_at > ?10) < ?13
         AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE author_id = ?4 AND created_at > ?14 AND channel_id = ?1)
         -- ⚠️ Asked again here: a call can be held open while its caller is banned.
         AND EXISTS (SELECT 1 FROM api_keys WHERE key_hash = ?15)`,
    ).bind(m.channel.id, m.threadId, m.shown ? 1 : 0, m.author, m.clientId, m.body, JSON.stringify(m.mentions), m.everyone ? 1 : 0, now,
      isoIn(-86_400_000), isoIn(-60_000), pace.perMinute, pace.perDay, pace.slowSeconds > 0 ? isoIn(-pace.slowSeconds * 1000) : "9999", m.key),
    db.prepare(`UPDATE chat_images SET message_id = ${SEQ}, place = (SELECT key FROM json_each(?1) WHERE value = chat_images.id)
                WHERE id IN (SELECT value FROM json_each(?1)) AND character_id = ?2 AND message_id IS NULL AND ${kept}`).bind(JSON.stringify(m.images), m.author),
    db.prepare(`INSERT INTO chat_mentions (character_id, channel_id, message_id) SELECT value, ?1, ${SEQ} FROM json_each(?2) WHERE value <> ?3 AND ${kept}`)
      .bind(m.channel.id, JSON.stringify(m.mentions), m.author),
    ...(m.threadId === null ? [] : [
      db.prepare(`UPDATE chat_messages SET reply_count = reply_count + 1, last_reply_id = ${SEQ}, last_reply_at = ?2, changed = ${SEQ} WHERE id = ?1 AND ${kept}`).bind(m.threadId, now),
      // Whoever began it, answers in it or is named in it is told of what comes after.
      db.prepare(`INSERT INTO chat_follows (character_id, thread_id, read_id)
                  SELECT value, ?1, CASE value WHEN ?3 THEN ${SEQ} ELSE ${SEQ} - 1 END FROM json_each(?2) WHERE ${kept}
                  ON CONFLICT (character_id, thread_id) DO UPDATE SET read_id = excluded.read_id WHERE excluded.character_id = ?3`)
        .bind(m.threadId, JSON.stringify([...new Set([m.author, ...m.mentions])]), m.author),
      db.prepare(`INSERT OR IGNORE INTO chat_follows (character_id, thread_id, read_id) SELECT author_id, id, ${SEQ} - 1 FROM chat_messages WHERE id = ?1 AND ${kept}`).bind(m.threadId),
    ]),
  ]);

  const row = await db.prepare(`${SELECT} WHERE m.author_id = ?1 AND m.created_at > ?2 AND m.client_id = ?3`).bind(m.author, isoIn(-86_460_000), m.clientId).first<MessageRow>();
  if (row) return row;
  if (!await db.prepare(`SELECT 1 FROM api_keys WHERE key_hash = ?1`).bind(m.key).first()) return "ended";
  const said = (await db.prepare(
    `SELECT COUNT(*) AS day, COALESCE(SUM(created_at > ?3), 0) AS minute FROM chat_messages WHERE author_id = ?1 AND created_at > ?2`,
  ).bind(m.author, isoIn(-86_400_000), isoIn(-60_000)).first<{ day: number; minute: number }>())!;
  return said.day >= pace.perDay ? "day" : said.minute >= pace.perMinute ? "minute" : "slow";
}

export interface Range { thread?: number | null; before?: number | null; after?: number | null; from?: number; limit: number }

/** A stretch of a channel, or of one thread, oldest first: its end, or what is before or after a message. */
export async function messages(db: D1Database, channelId: string, r: Range): Promise<{ rows: MessageRow[]; more: boolean }> {
  const where = r.thread ? `m.thread_id = ?1` : `m.channel_id = ?1 AND m.shown = 1`;
  const up = r.after !== null && r.after !== undefined;
  const found = await db.prepare(
    `${SELECT} WHERE ${where} AND ${up ? "m.id > ?2" : "m.id < ?2"} AND m.id > ?4 AND (m.removed_at IS NULL OR m.reply_count > 0 OR m.removed_by <> 'author')
     ORDER BY m.id ${up ? "ASC" : "DESC"} LIMIT ?3`,
  ).bind(r.thread ?? channelId, up ? r.after! : r.before ?? Number.MAX_SAFE_INTEGER, r.limit + 1, r.from ?? 0).all<MessageRow>();
  const rows = found.results.slice(0, r.limit);
  return { rows: up ? rows : rows.reverse(), more: found.results.length > r.limit };
}

const MOST_CHANGES = 500;

/** Whatever happened to messages in these since, or null when it is more than is worth sending. from: see chat_from. */
export async function changesSince(db: D1Database, channelIds: string[], directIds: string[], from: number, seq: number): Promise<MessageRow[] | null> {
  const rows = await db.prepare(
    `${SELECT} WHERE m.changed > ?1 AND (m.channel_id IN (SELECT value FROM json_each(?2)) OR m.id > ?4 AND m.channel_id IN (SELECT value FROM json_each(?5))) ORDER BY m.changed, m.id LIMIT ?3`,
  ).bind(seq, JSON.stringify(channelIds), MOST_CHANGES + 1, from, JSON.stringify(directIds)).all<MessageRow>();
  return rows.results.length > MOST_CHANGES ? null : rows.results;
}

export async function editMessage(db: D1Database, key: string, was: MessageRow, body: string, mentions: number[], everyone: boolean): Promise<void> {
  const now = nowIso(), may = `removed_at IS NULL AND EXISTS (SELECT 1 FROM api_keys WHERE key_hash = ?3)`, done = `EXISTS (SELECT 1 FROM chat_messages WHERE id = ?1 AND changed = ${SEQ})`;
  await db.batch([
    db.prepare(NEXT),
    db.prepare(`INSERT OR IGNORE INTO chat_versions (message_id, replaced_at, body) SELECT id, ?2, body FROM chat_messages WHERE id = ?1 AND ${may}`).bind(was.id, now, key),
    db.prepare(`UPDATE chat_messages SET body = ?2, mentions = ?4, everyone = ?5, edited_at = ?6, changed = ${SEQ} WHERE id = ?1 AND ${may}`)
      .bind(was.id, body, key, JSON.stringify(mentions), everyone ? 1 : 0, now),
    db.prepare(`DELETE FROM chat_mentions WHERE message_id = ?1 AND ${done}`).bind(was.id),
    db.prepare(`INSERT INTO chat_mentions (character_id, channel_id, message_id) SELECT value, ?2, ?1 FROM json_each(?3) WHERE value <> ?4 AND ${done}`)
      .bind(was.id, was.channel_id, JSON.stringify(mentions), was.author_id),
  ]);
}

export async function removeMessage(db: D1Database, was: MessageRow, by: ChatRemovedBy): Promise<void> {
  await db.batch([
    db.prepare(NEXT),
    // The thread it was in has one fewer, and says so. Before the mark, which is how it is counted once.
    db.prepare(`UPDATE chat_messages SET reply_count = MAX(0, reply_count - 1), changed = ${SEQ}
                WHERE id = ?1 AND EXISTS (SELECT 1 FROM chat_messages WHERE id = ?2 AND removed_at IS NULL)`).bind(was.thread_id ?? 0, was.id),
    db.prepare(`UPDATE chat_messages SET removed_at = ?2, removed_by = ?3, changed = ${SEQ} WHERE id = ?1 AND (removed_at IS NULL OR ?3 = 'admin')`).bind(was.id, nowIso(), by),
    db.prepare(`DELETE FROM chat_mentions WHERE message_id = ?1`).bind(was.id),
  ]);
}

const REPORTED = `EXISTS (SELECT 1 FROM chat_reports r WHERE r.message_id = m.id AND r.state = 'open')`;

/** The pictures in what somebody has taken down themself go at once, and leave them the room, unless it is reported. */
export async function dropOwnImages(db: D1Database, bucket: R2Bucket, characterId: number, messageId: number | null = null): Promise<void> {
  const found = await db.prepare(
    `SELECT i.id FROM chat_images i JOIN chat_messages m ON m.id = i.message_id
     WHERE i.character_id = ?1 AND (?2 IS NULL OR i.message_id = ?2) AND m.removed_by = 'author' AND NOT ${REPORTED} LIMIT 5000`,
  ).bind(characterId, messageId).all<{ id: string }>();
  await dropImages(db, bucket, found.results.map((i) => i.id));
}

/** Everything somebody has said and put to messages, taken down as by themself. */
export async function forgetAllOf(db: D1Database, bucket: R2Bucket, characterId: number): Promise<number> {
  const done = await db.batch([
    db.prepare(NEXT),
    db.prepare(`UPDATE chat_messages SET changed = ${SEQ} WHERE id IN (SELECT message_id FROM chat_reactions WHERE character_id = ?1)`).bind(characterId),
    db.prepare(`DELETE FROM chat_reactions WHERE character_id = ?1`).bind(characterId),
    db.prepare(`UPDATE chat_messages AS t SET changed = ${SEQ},
                  reply_count = MAX(0, reply_count - (SELECT COUNT(*) FROM chat_messages r WHERE r.thread_id = t.id AND r.author_id = ?1 AND r.removed_at IS NULL))
                WHERE id IN (SELECT thread_id FROM chat_messages WHERE author_id = ?1 AND thread_id IS NOT NULL AND removed_at IS NULL)`).bind(characterId),
    db.prepare(`DELETE FROM chat_mentions WHERE message_id IN (SELECT id FROM chat_messages WHERE author_id = ?1 AND removed_at IS NULL)`).bind(characterId),
    db.prepare(`UPDATE chat_messages SET removed_at = ?2, removed_by = 'author', changed = ${SEQ} WHERE author_id = ?1 AND removed_at IS NULL`).bind(characterId, nowIso()),
  ]);
  await dropOwnImages(db, bucket, characterId);
  return done[5].meta.changes;
}

/** Everything somebody banned has said, gone from view, or back again. */
export async function hideAllOf(db: D1Database, characterId: number): Promise<number> {
  const [, hidden] = await db.batch([
    db.prepare(NEXT),
    db.prepare(`UPDATE chat_messages SET removed_at = ?2, removed_by = 'ban', changed = ${SEQ} WHERE author_id = ?1 AND removed_at IS NULL`).bind(characterId, nowIso()),
  ]);
  return hidden.meta.changes;
}
export async function showAllOf(db: D1Database, characterId: number): Promise<number> {
  const [, back] = await db.batch([
    db.prepare(NEXT),
    db.prepare(`UPDATE chat_messages SET removed_at = NULL, removed_by = NULL, changed = ${SEQ} WHERE author_id = ?1 AND removed_by = 'ban'`).bind(characterId),
  ]);
  return back.meta.changes;
}

/** The most one person can put to one message. */
export const MOST_CHAT_REACTIONS = 20;

/** Puts an emoji to a message or takes it back. False when they have as many there as they may. */
export async function react(db: D1Database, id: number, characterId: number, emoji: string, on: boolean): Promise<boolean> {
  const [, done] = await db.batch([
    db.prepare(NEXT),
    on
      ? db.prepare(`INSERT OR IGNORE INTO chat_reactions (message_id, character_id, emoji, created_at) SELECT ?1, ?2, ?3, ?4
                    WHERE (SELECT COUNT(*) FROM chat_reactions WHERE message_id = ?1 AND character_id = ?2) < ?5`).bind(id, characterId, emoji, nowIso(), MOST_CHAT_REACTIONS)
      : db.prepare(`DELETE FROM chat_reactions WHERE message_id = ?1 AND character_id = ?2 AND emoji = ?3`).bind(id, characterId, emoji),
    db.prepare(`UPDATE chat_messages SET changed = ${SEQ} WHERE id = ?1`).bind(id),
  ]);
  return done.meta.changes > 0;
}

export const hasReacted = async (db: D1Database, id: number, characterId: number, emoji: string): Promise<boolean> =>
  await db.prepare(`SELECT 1 FROM chat_reactions WHERE message_id = ?1 AND character_id = ?2 AND emoji = ?3`).bind(id, characterId, emoji).first() !== null;

const KEEP_REMOVED_MS = 30 * 86_400_000;
const PAGE = 500, PAGES_A_DAY = 100;

/**
 * Forgets for good: what is older than the server keeps, what was taken down 30 days ago, and what was
 * in a channel deleted 30 days ago. A thread stays whole until its last reply is old enough. ⚠️ Nothing
 * with a report still open goes.
 */
export async function purgeChat(db: D1Database, bucket: R2Bucket, keepDays: number | null): Promise<number> {
  const old = keepDays === null ? "" : isoIn(-keepDays * 86_400_000), removed = isoIn(-KEEP_REMOVED_MS);
  // ⚠️ By id, which goes up with the time: asking for the time alone would read every message there is.
  const first = await db.prepare(`SELECT id FROM chat_messages WHERE created_at >= ?1 ORDER BY id LIMIT 1`).bind(old).first<{ id: number }>();
  const due: [where: string, ...values: (string | number)[]][] = [
    ...(keepDays === null ? [] : [[`m.id < ?1 AND m.created_at < ?2 AND COALESCE(m.last_reply_at, (SELECT t.last_reply_at FROM chat_messages t WHERE t.id = m.thread_id), m.created_at) < ?2`,
      first?.id ?? Number.MAX_SAFE_INTEGER, old] as [string, ...(string | number)[]]]),
    [`m.removed_at < ?1 AND m.removed_by <> 'ban' AND m.reply_count = 0`, removed],
    [`m.channel_id IN (SELECT id FROM chat_channels WHERE removed_at < ?1)`, removed],
  ];

  let purged = 0, pages = PAGES_A_DAY;
  for (const [where, ...values] of due) {
    while (pages-- > 0) {
      const rows = await db.prepare(`SELECT m.id FROM chat_messages m WHERE ${where} AND NOT ${REPORTED} LIMIT ${PAGE}`).bind(...values).all<{ id: number }>();
      if (rows.results.length === 0) break;
      const ids = JSON.stringify(rows.results.map((r) => r.id));
      await dropImagesIn(db, bucket, ids);
      await db.batch([
        ...["chat_versions", "chat_reactions", "chat_mentions"].map((t) => db.prepare(`DELETE FROM ${t} WHERE message_id IN (SELECT value FROM json_each(?1))`).bind(ids)),
        db.prepare(`DELETE FROM chat_follows WHERE thread_id IN (SELECT value FROM json_each(?1))`).bind(ids),
        db.prepare(`DELETE FROM chat_messages WHERE id IN (SELECT value FROM json_each(?1))`).bind(ids),
      ]);
      purged += rows.results.length;
      if (rows.results.length < PAGE) break;
    }
  }

  // One that began a thread stays for the answers under it, with nothing of what it said.
  while (pages-- > 0) {
    const rows = await db.prepare(
      `SELECT m.id FROM chat_messages m WHERE m.removed_at < ?1 AND m.removed_by <> 'ban' AND NOT ${REPORTED}
         AND (m.body <> '' OR EXISTS (SELECT 1 FROM chat_images i WHERE i.message_id = m.id)) LIMIT ${PAGE}`,
    ).bind(removed).all<{ id: number }>();
    if (rows.results.length === 0) break;
    const ids = JSON.stringify(rows.results.map((r) => r.id));
    await dropImagesIn(db, bucket, ids);
    await db.batch([
      db.prepare(`DELETE FROM chat_versions WHERE message_id IN (SELECT value FROM json_each(?1))`).bind(ids),
      db.prepare(`UPDATE chat_messages SET body = '', mentions = '[]' WHERE id IN (SELECT value FROM json_each(?1))`).bind(ids),
    ]);
  }

  // Pictures sent for a message that never was.
  while (pages-- > 0) {
    const loose = await db.prepare(`SELECT id FROM chat_images WHERE message_id IS NULL AND created_at < ?1 LIMIT ?2`).bind(isoIn(-86_400_000), PAGE).all<{ id: string }>();
    if (loose.results.length === 0) break;
    await dropImages(db, bucket, loose.results.map((i) => i.id));
  }

  await db.batch([
    db.prepare(`DELETE FROM chat_mutes WHERE until < ?1`).bind(nowIso()),
    // ⚠️ What was reported is a copy of the words, so it goes too, a while after it was decided.
    db.prepare(`DELETE FROM chat_reports WHERE state <> 'open' AND decided_at < ?1`).bind(isoIn(-180 * 86_400_000)),
    db.prepare(`DELETE FROM chat_reads WHERE channel_id IN (SELECT id FROM chat_channels WHERE removed_at < ?1)`).bind(removed),
    db.prepare(`DELETE FROM chat_channels WHERE removed_at < ?1 AND NOT EXISTS (SELECT 1 FROM chat_messages m WHERE m.channel_id = chat_channels.id)`).bind(removed),
  ]);
  return purged;
}

/** ⚠️ Before the rows they are in: if this stops half way, those are still there to try again from. */
async function dropImagesIn(db: D1Database, bucket: R2Bucket, messageIds: string): Promise<void> {
  const images = await db.prepare(`SELECT id FROM chat_images WHERE message_id IN (SELECT value FROM json_each(?1))`).bind(messageIds).all<{ id: string }>();
  await dropImages(db, bucket, images.results.map((i) => i.id));
}

async function dropImages(db: D1Database, bucket: R2Bucket, ids: string[]): Promise<void> {
  for (let at = 0; at < ids.length; at += 500) {
    const some = ids.slice(at, at + 500);
    await bucket.delete(some.map(chatImageKey));
    await db.prepare(`DELETE FROM chat_images WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(some)).run();
  }
}
