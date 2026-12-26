// Chat: channels, direct messages and threads. README.md, "Chat", says how an app uses these.
//
// Everything is a call; the live connection only tells of what the calls did.

import { Hono, type Context } from "hono";
import { standingOf, type Standing } from "./access";
import { requireAdmin, requireKey } from "./auth";
import {
  channel, channelParts, channels, directBetween, hasBlocked, hearers, isDirect, MAX_CHANNELS, mayModerate, mayPost, mayRead, mutedUntil, openDirect,
  peerOf, rulesOf, saveChannel, settings, showsOnline, type ChannelRow, type Settings,
} from "./chat-channels";
import { connect, endKeys, onlineNow, renewAll, renewCharacter, tell, type For } from "./chat-hub";
import { CHAT_IMAGE_ID, looseImages, serveChatImage, storeChatImage } from "./chat-images";
import {
  addMessage, callsEveryone, changesSince, dropOwnImages, editMessage, hasReacted, mentionsIn, message, messages, MOST_CHAT_REACTIONS, react, removeMessage,
  shownMessages, type MessageRow, type Shown,
} from "./chat-messages";
import { countToday, isoIn, nowIso } from "./db";
import { limits, type AppEnv, type Bindings } from "./env";
import { fail, pageSize, readCapped, readJson, secondsToNextUtcDay } from "./http";
import { inspectImage } from "./image-format";
import { log } from "./log";
import { inPace } from "./pace";
import { isEmoji } from "./reactions";
import { REPORT_REASONS, waitingReports, type ReportReason } from "./reports";
import { clean } from "./text";

export const chat = new Hono<AppEnv>();

const CHANNEL_ID = /^[0-9a-f]{32}$/;
const CLIENT_ID = /^[\w-]{8,64}$/;
const MAX_IMAGES = 10;
const MAX_KEEP_DAYS = 36_500;
const DIRECTS_PER_DAY = 50, EDITS_PER_DAY = 500, REACTIONS_PER_DAY = 500, READS_PER_DAY = 3000, BLOCKS_PER_DAY = 100, NAMED_PER_DAY = 500;
const TOP_UNREAD = 100;

const chatLimits = (env: Bindings) => ({
  maxLength: Number(env.MAX_CHAT_LENGTH ?? 4000), maxImages: MAX_IMAGES, maxImageBytes: Number(env.MAX_IMAGE_BYTES),
  perMinute: Number(env.MAX_CHAT_PER_MINUTE ?? 30), perDay: Number(env.MAX_CHAT_PER_DAY ?? 2000), maxReactions: MOST_CHAT_REACTIONS,
});

const me = (c: Context<AppEnv>): number => c.get("caller").characterId;
const notFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", "That is not there, or is not yours to see.");
const overDay = (c: Context<AppEnv>, message: string) => { c.header("Retry-After", String(secondsToNextUtcDay())); return fail(c, 429, "daily_limit", message); };
const messageId = (raw: string | undefined): number | null => (/^[1-9]\d{0,14}$/.test(raw ?? "") ? Number(raw) : null);

const tooFast = (c: Context<AppEnv>, message = "That is a lot at once. Wait a minute.") => { c.header("Retry-After", "60"); return fail(c, 429, "too_fast", message); };
/** ⚠️ Whoever had this character before was somebody else: what was written to them is not there. */
const before = (c: Context<AppEnv>, ch: ChannelRow, id: number): boolean => isDirect(ch) && id <= c.get("caller").chatFrom;

/** ⚠️ Before every call but an admin's: with chat off, nothing in it can be read or done. */
const chatOn = async (c: Context<AppEnv>, next: () => Promise<void>) =>
  (await settings(c.env)).enabled ? next() : fail(c, 403, "chat_off", "This server has no chat.");

/** A channel the caller may read. Any other reads as not there. */
async function readable(c: Context<AppEnv>, id = c.req.param("id") ?? ""): Promise<ChannelRow | null> {
  const ch = CHANNEL_ID.test(id) ? await channel(c.env.DB, id) : null;
  return ch && mayRead(ch, me(c), await standingOf(c)) ? ch : null;
}

/** A message the caller may read, with its channel. */
async function reading(c: Context<AppEnv>, alsoRemoved = false): Promise<[MessageRow, ChannelRow] | null> {
  const id = messageId(c.req.param("id"));
  const row = id ? await message(c.env.DB, id) : null;
  if (!row || (row.removed_at && !alsoRemoved)) return null;
  const ch = await readable(c, row.channel_id);
  return ch && !before(c, ch, row.id) ? [row, ch] : null;
}

/** Tells a channel's readers how some messages are now, and answers with the first. */
async function told(c: Context<AppEnv>, ch: ChannelRow, ...ids: (number | null)[]): Promise<Shown> {
  const rows = await Promise.all(ids.filter((id) => id !== null).map((id) => message(c.env.DB, id)));
  const shown = await shownMessages(c.env.DB, rows.filter((r) => r !== null));
  let to: For = hearers(ch);
  if (typeof to === "object" && "characters" in to) {
    const theirs = await c.env.DB.prepare(`SELECT character_id AS id FROM characters WHERE character_id IN (SELECT value FROM json_each(?1)) AND chat_from < ?2`).bind(JSON.stringify(to.characters), Math.min(...shown.map((m) => m.id))).all<{ id: number }>();
    to = { characters: theirs.results.map((r) => r.id) };
  }
  await tell(c.env, to, { type: "messages", messages: shown });
  return shown[0];
}
const asItIs = async (c: Context<AppEnv>, id: number): Promise<Shown> => (await shownMessages(c.env.DB, [(await message(c.env.DB, id))!]))[0];

/** Whether somebody may write here, a reply that shows only in its thread apart. */
const mayWrite = (c: Context<AppEnv>, ch: ChannelRow, who: Standing, shown: boolean): boolean => mayPost(ch, me(c), who) || (ch.open_threads === 1 && !shown);
const readOnly = (c: Context<AppEnv>) => fail(c, 403, "read_only", "You may read this channel but not post in it.");

/** Why the caller may not say anything in a channel just now. */
async function silenced(c: Context<AppEnv>, ch: ChannelRow): Promise<Response | null> {
  if (isDirect(ch)) {
    if (!(await settings(c.env)).directs) return fail(c, 403, "directs_off", "Direct messages are off on this server.");
    if (await hasBlocked(c.env.DB, peerOf(ch, me(c)), me(c))) return fail(c, 403, "blocked", "This character takes no messages from you.");
    if (await hasBlocked(c.env.DB, me(c), peerOf(ch, me(c)))) return fail(c, 403, "you_blocked", "You have blocked this character.");
  }
  const muted = await mutedUntil(c.env.DB, me(c), ch.id);
  return muted ? fail(c, 403, "muted", muted.until ? `You may not post here until ${muted.until}.` : "You may not post here.") : null;
}

function bodyOf(c: Context<AppEnv>, value: unknown, needed: boolean): string | Response {
  const most = chatLimits(c.env).maxLength;
  if (typeof value !== "string") return fail(c, 400, "bad_request", "Send the message as body.");
  const body = clean(value);
  if (needed && !body) return fail(c, 400, "empty", "There is nothing in it.");
  return body.length > most ? fail(c, 400, "too_long", `A message can be at most ${most} characters.`) : body;
}

// ── The whole of it ──────────────────────────────────────────────────────────

/** How many are unread and how many of those name the reader: for each channel, up to a hundred. */
async function unread(db: D1Database, reader: number, ids: string[]) {
  const rows = await db.prepare(
    `SELECT j.value AS id, COALESCE(r.read_id, 0) AS read_id,
       COALESCE((SELECT MAX(m.id) FROM chat_messages m WHERE m.channel_id = j.value AND m.shown = 1), 0) AS last_id,
       (SELECT m.created_at FROM chat_messages m WHERE m.channel_id = j.value AND m.shown = 1 ORDER BY m.id DESC LIMIT 1) AS last_at,
       (SELECT COUNT(*) FROM (SELECT 1 FROM chat_messages m WHERE m.channel_id = j.value AND m.id > COALESCE(r.read_id, 0)
          AND m.shown = 1 AND m.removed_at IS NULL AND m.author_id <> ?1 LIMIT ${TOP_UNREAD})) AS unread,
       (SELECT COUNT(*) FROM (SELECT 1 FROM chat_messages m WHERE m.channel_id = j.value AND m.id > COALESCE(r.read_id, 0)
          AND m.shown = 1 AND m.removed_at IS NULL AND m.author_id <> ?1
          AND (m.everyone = 1 OR EXISTS (SELECT 1 FROM chat_mentions x WHERE x.character_id = ?1 AND x.channel_id = m.channel_id AND x.message_id = m.id)) LIMIT ${TOP_UNREAD})) AS mentions
     FROM json_each(?2) j LEFT JOIN chat_reads r ON r.character_id = ?1 AND r.channel_id = j.value`,
  ).bind(reader, JSON.stringify(ids)).all<{ id: string; read_id: number; last_id: number; last_at: string | null; unread: number; mentions: number }>();
  return new Map(rows.results.map((r) => [r.id, { readId: r.read_id, lastId: r.last_id, lastAt: r.last_at, unread: r.unread, mentions: r.mentions }]));
}

type Counts = NonNullable<ReturnType<Awaited<ReturnType<typeof unread>>["get"]>>;

const shownChannel = (ch: ChannelRow, reader: number, who: Standing, counts: Counts) => ({
  id: ch.id, name: ch.name, topic: ch.topic, position: ch.position, openThreads: ch.open_threads === 1, slowSeconds: ch.slow_seconds,
  mayPost: mayPost(ch, reader, who), mayModerate: mayModerate(ch, who), ...counts,
  // What it is set to is for whoever sets it.
  rules: who.admin ? rulesOf(ch) : null,
});

interface DirectRow extends ChannelRow { peer: number; name_of: string; blocked: number; last_body: string | null }
const DIRECTS = `SELECT h.*, p.character_id AS peer, p.name AS name_of,
    EXISTS (SELECT 1 FROM chat_blocks b WHERE b.character_id = ?1 AND b.blocked_id = p.character_id) AS blocked,
    (SELECT substr(m.body, 1, 200) FROM chat_messages m WHERE m.channel_id = h.id AND m.shown = 1 AND m.removed_at IS NULL
       AND m.id > (SELECT chat_from FROM characters WHERE character_id = ?1) ORDER BY m.id DESC LIMIT 1) AS last_body
  FROM chat_channels h JOIN characters p ON p.character_id = CASE h.low_id WHEN ?1 THEN h.high_id ELSE h.low_id END
  WHERE h.kind = 'direct' AND (h.low_id = ?1 OR h.high_id = ?1)`;
const shownDirect = (d: DirectRow, counts: Counts) => ({ id: d.id, with: { id: d.peer, name: d.name_of }, blocked: d.blocked === 1, lastBody: d.last_body ?? "", ...counts });

const shownSettings = (env: Bindings, s: Settings) => ({ enabled: s.enabled, directs: s.directs, showOnline: showsOnline(env, s), keepDays: s.keepDays });

/** What the caller may read: every channel's id, and every direct conversation they are in. */
async function within(c: Context<AppEnv>): Promise<{ open: ChannelRow[]; directs: DirectRow[] }> {
  const [all, directs, who] = await Promise.all([
    channels(c.env.DB), c.env.DB.prepare(DIRECTS).bind(me(c)).all<DirectRow>(), standingOf(c),
  ]);
  return { open: all.filter((ch) => mayRead(ch, me(c), who)), directs: directs.results };
}

/** Everything an app needs to draw its list, and where to go on from. */
chat.get("/", requireKey, async (c) => {
  const s = await settings(c.env), who = await standingOf(c), reader = me(c);
  const common = { seq: s.seq, settings: shownSettings(c.env, s), limits: chatLimits(c.env), admin: who.admin, reports: who.admin ? await waitingReports(c.env.DB) : 0 };
  if (!s.enabled) return c.json({ ...common, channels: [], directs: [], online: null, threads: 0 });

  const { open, directs } = await within(c);
  // ⚠️ A channel seen for the first time starts out read, or a newcomer would have all of its past to catch up on.
  await c.env.DB.prepare(
    `INSERT INTO chat_reads (character_id, channel_id, read_id) SELECT ?1, value, ?3 FROM json_each(?2)
     WHERE NOT EXISTS (SELECT 1 FROM chat_reads WHERE character_id = ?1 AND channel_id = value)`,
  ).bind(reader, JSON.stringify(open.map((ch) => ch.id)), s.seq).run();

  const [counts, online, threads] = await Promise.all([
    unread(c.env.DB, reader, [...open, ...directs].map((x) => x.id)),
    showsOnline(c.env, s) ? onlineNow(c.env) : null,
    followed(c.env.DB, reader, [...open, ...directs].map((x) => x.id)),
  ]);
  return c.json({
    ...common,
    channels: open.map((ch) => shownChannel(ch, reader, who, counts.get(ch.id)!)),
    // One nobody has written in yet is not a conversation.
    directs: directs.filter((d) => counts.get(d.id)!.lastId > c.get("caller").chatFrom).map((d) => shownDirect(d, counts.get(d.id)!)),
    online,
    threads: threads.filter((t) => t.unread > 0).length,
  });
});

chat.get("/socket", requireKey, chatOn, async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") return fail(c, 400, "bad_request", "This is a WebSocket.");
  const caller = c.get("caller"), was = await settings(c.env);
  const { open } = await within(c);
  const answer = await connect(c.env, { id: caller.characterId, key: caller.keyHash, channels: open.map((ch) => ch.id), shows: showsOnline(c.env, was), admin: (await standingOf(c)).admin });
  // ⚠️ A ban, or a change of who may read what, can fall between asking and connecting, and then the
  // word of it found nobody here.
  if (!await c.env.DB.prepare(`SELECT 1 FROM api_keys WHERE key_hash = ?1`).bind(caller.keyHash).first()) await endKeys(c.env, [caller.keyHash]);
  else if ((await settings(c.env)).rights !== was.rights) await renewCharacter(c.env, caller.characterId);
  return answer;
});

/** Everything that happened to messages since, for an app that was away. */
chat.get("/changes", requireKey, chatOn, async (c) => {
  const since = Number(c.req.query("since"));
  if (!Number.isInteger(since) || since < 0) return fail(c, 400, "bad_request", "Send since: the seq you had.");
  const { seq } = await settings(c.env);
  const { open, directs } = await within(c);
  const rows = await changesSince(c.env.DB, open.map((x) => x.id), directs.map((x) => x.id), c.get("caller").chatFrom, since);
  return c.json({ seq, tooMany: rows === null, messages: await shownMessages(c.env.DB, rows ?? []) });
});

// ── Settings and channels, by admins ─────────────────────────────────────────

chat.put("/settings", requireAdmin, async (c) => {
  const sent = await readJson(c, 10_000), now = await settings(c.env);
  const want = { enabled: now.enabled, directs: now.directs, showOnline: now.showOnline, keepDays: now.keepDays, ...sent } as Settings;
  const flag = (v: unknown) => typeof v === "boolean";
  if (!sent || !flag(want.enabled) || !flag(want.directs) || !(want.showOnline === null || flag(want.showOnline))
    || !(want.keepDays === null || (Number.isInteger(want.keepDays) && want.keepDays >= 1 && want.keepDays <= MAX_KEEP_DAYS)))
    return fail(c, 400, "bad_request", "Send enabled, directs, showOnline, and keepDays: a number of days, or null for ever.");
  await c.env.DB.prepare(`UPDATE chat_state SET enabled = ?1, directs = ?2, show_online = ?3, keep_days = ?4`)
    .bind(want.enabled ? 1 : 0, want.directs ? 1 : 0, want.showOnline === null ? null : want.showOnline ? 1 : 0, want.keepDays).run();
  await log(c, "chat-settings", null, null, `on: ${want.enabled}, direct messages: ${want.directs}, shows who is online: ${want.showOnline ?? "as usual"}, kept: ${want.keepDays ?? "for ever"}`);
  await renewAll(c.env);
  return c.json(shownSettings(c.env, await settings(c.env)));
});

const groupIds = async (db: D1Database) => new Set((await db.prepare(`SELECT id FROM groups`).all<{ id: string }>()).results.map((g) => g.id));

/** A channel as an admin is answered with it, who may be the admin tool and so nobody in particular. */
async function forAdmin(c: Context<AppEnv>, id: string) {
  const ch = (await channel(c.env.DB, id))!, reader = c.get("caller")?.characterId ?? 0;
  return shownChannel(ch, reader, await standingOf(c), (await unread(c.env.DB, reader, [id])).get(id)!);
}

chat.post("/channels", requireAdmin, async (c) => {
  const parts = channelParts(await readJson(c, 100_000) ?? {}, null, await groupIds(c.env.DB));
  if (typeof parts === "string") return fail(c, 400, "bad_request", parts);
  if ((await channels(c.env.DB)).length >= MAX_CHANNELS) return fail(c, 409, "too_many", `At most ${MAX_CHANNELS} channels.`);
  const id = await saveChannel(c.env.DB, null, parts);
  await log(c, "channel", null, id, `${parts.name}: made`);
  await renewAll(c.env);
  return c.json(await forAdmin(c, id), 201);
});

const itsChannel = async (c: Context<AppEnv>) => {
  const id = c.req.param("id") ?? "", ch = CHANNEL_ID.test(id) ? await channel(c.env.DB, id) : null;
  return ch && !isDirect(ch) ? ch : null;
};

chat.put("/channels/:id", requireAdmin, async (c) => {
  const was = await itsChannel(c);
  if (!was) return notFound(c);
  const parts = channelParts(await readJson(c, 100_000) ?? {}, was, await groupIds(c.env.DB));
  if (typeof parts === "string") return fail(c, 400, "bad_request", parts);
  await saveChannel(c.env.DB, was.id, parts);
  await log(c, "channel", null, was.id, `${parts.name}: read by ${parts.read}, posted in by ${parts.post}`);
  await renewAll(c.env);
  return c.json(await forAdmin(c, was.id));
});

chat.delete("/channels/:id", requireAdmin, async (c) => {
  const was = await itsChannel(c);
  if (!was) return notFound(c);
  await c.env.DB.prepare(`UPDATE chat_channels SET removed_at = ?2 WHERE id = ?1`).bind(was.id, nowIso()).run();
  await log(c, "channel", null, was.id, `${was.name}: deleted`);
  await renewAll(c.env);
  return c.json({ removed: 1 });
});

// ── Messages ─────────────────────────────────────────────────────────────────

chat.get("/channels/:id/messages", requireKey, chatOn, async (c) => {
  const ch = await readable(c);
  if (!ch) return notFound(c);
  const asked = (name: string) => { const v = c.req.query(name); return v === undefined ? null : /^\d{1,15}$/.test(v) ? Number(v) : NaN; };
  const thread = asked("thread"), until = asked("before"), after = asked("after");
  if ([thread, until, after].some(Number.isNaN)) return fail(c, 400, "bad_request", "thread, before and after are each a message's id.");
  const root = thread === null ? null : await message(c.env.DB, thread);
  if (thread !== null && (root?.channel_id !== ch.id || before(c, ch, thread))) return notFound(c);
  const page = await messages(c.env.DB, ch.id, { thread, before: until, after, from: isDirect(ch) ? c.get("caller").chatFrom : 0, limit: pageSize(c.req.query("limit"), 50, 100) });
  const shown = await shownMessages(c.env.DB, [...(root ? [root] : []), ...page.rows]);
  return c.json({ root: root ? shown[0] : null, messages: root ? shown.slice(1) : shown, more: page.more });
});

chat.post("/channels/:id/messages", requireKey, chatOn, async (c) => {
  // ⚠️ First: it can be sent as slowly as somebody likes, and what they may do is asked after it.
  const sent = await readJson(c, 200_000);
  const ch = await readable(c), who = await standingOf(c);
  if (!ch) return notFound(c);
  if (typeof sent?.clientId !== "string" || !CLIENT_ID.test(sent.clientId)) return fail(c, 400, "bad_request", "Send clientId: 8 to 64 letters and digits of your own, a new one for each message.");
  const images = sent.images ?? [];
  if (!Array.isArray(images) || images.length > MAX_IMAGES || !images.every((i) => typeof i === "string" && CHAT_IMAGE_ID.test(i)) || new Set(images).size !== images.length)
    return fail(c, 400, "bad_image", `images is at most ${MAX_IMAGES} ids of pictures you uploaded.`);
  const body = bodyOf(c, sent.body ?? "", images.length === 0);
  if (typeof body !== "string") return body;

  let root: MessageRow | null = null;
  if (sent.threadId !== undefined && sent.threadId !== null) {
    root = typeof sent.threadId === "number" && Number.isSafeInteger(sent.threadId) ? await message(c.env.DB, sent.threadId) : null;
    // ⚠️ A thread is one level: an answer to an answer goes under the message that began it.
    if (!root || root.channel_id !== ch.id || root.thread_id !== null || root.removed_at || before(c, ch, root.id)) return notFound(c);
  }
  const shown = root === null || sent.alsoInChannel === true;
  if (!mayWrite(c, ch, who, shown)) return readOnly(c);
  const refused = await silenced(c, ch);
  if (refused) return refused;

  // One sent again because the answer was lost has its pictures already.
  const again = await c.env.DB.prepare(`SELECT id FROM chat_messages WHERE author_id = ?1 AND created_at > ?2 AND client_id = ?3`).bind(me(c), isoIn(-86_400_000), sent.clientId).first<{ id: number }>();
  if (again) return c.json(await asItIs(c, again.id));
  if (!await looseImages(c.env.DB, me(c), images as string[])) return fail(c, 400, "bad_image", "One of those pictures is not there any more. Upload it again.");

  const cap = chatLimits(c.env), moderates = mayModerate(ch, who), mentions = await mentionsIn(c.env.DB, body, ch);
  if (mentions.length > 0 && !await countToday(c.env.DB, me(c), "chat-named", NAMED_PER_DAY, mentions.length)) return overDay(c, `At most ${NAMED_PER_DAY} people named a day.`);
  const row = await addMessage(c.env.DB, {
    channel: ch, author: me(c), key: c.get("caller").keyHash, clientId: sent.clientId, body, images: images as string[], threadId: root?.id ?? null, shown,
    mentions, everyone: moderates && callsEveryone(body),
  }, { perMinute: cap.perMinute, perDay: cap.perDay, slowSeconds: moderates ? 0 : ch.slow_seconds });
  if (row === "ended") return fail(c, 401, "not_signed_in", "This key is not valid. Sign in again.");
  if (row === "day") return overDay(c, `At most ${cap.perDay} messages a day.`);
  if (typeof row === "string") {
    c.header("Retry-After", String(row === "slow" ? ch.slow_seconds : 60));
    return row === "slow" ? fail(c, 429, "slow_mode", `One message every ${ch.slow_seconds} seconds here.`) : fail(c, 429, "too_fast", `At most ${cap.perMinute} messages a minute.`);
  }
  return c.json(await told(c, ch, row.id, root?.id ?? null), 201);
});

chat.put("/messages/:id", requireKey, chatOn, async (c) => {
  const text = (await readJson(c, 200_000))?.body;
  const found = await reading(c);
  if (!found || found[0].author_id !== me(c)) return notFound(c);
  const [row, ch] = found;
  const pictures = await c.env.DB.prepare(`SELECT 1 FROM chat_images WHERE message_id = ?1 LIMIT 1`).bind(row.id).first();
  const body = bodyOf(c, text, pictures === null), who = await standingOf(c);
  if (typeof body !== "string") return body;
  if (!mayWrite(c, ch, who, row.shown === 1)) return readOnly(c);
  const refused = await silenced(c, ch);
  if (refused) return refused;
  // ⚠️ Nothing changed is nothing told: everybody who reads the channel would hear of it.
  if (body === row.body) return c.json(await asItIs(c, row.id));
  if (!inPace(me(c), "edit", 30)) return tooFast(c);
  if (!await countToday(c.env.DB, me(c), "chat-edit", EDITS_PER_DAY)) return overDay(c, `At most ${EDITS_PER_DAY} edits a day.`);
  const mentions = await mentionsIn(c.env.DB, body, ch);
  if (mentions.length > 0 && !await countToday(c.env.DB, me(c), "chat-named", NAMED_PER_DAY, mentions.length)) return overDay(c, `At most ${NAMED_PER_DAY} people named a day.`);
  await editMessage(c.env.DB, c.get("caller").keyHash, row, body, mentions, mayModerate(ch, who) && callsEveryone(body));
  return c.json(await told(c, ch, row.id));
});

chat.delete("/messages/:id", requireKey, chatOn, async (c) => {
  const found = await reading(c);
  if (!found) return notFound(c);
  const [row, ch] = found, own = row.author_id === me(c);
  if (!own && !mayModerate(ch, await standingOf(c))) return fail(c, 403, "not_moderator", "Only a moderator of this channel can do that.");
  await removeMessage(c.env.DB, row, own ? "author" : "moderator");
  if (own) await dropOwnImages(c.env.DB, c.env.IMAGES, me(c), row.id);
  else await log(c, "chat-remove", row.author_id, String(row.id), ch.name);
  await told(c, ch, row.id, row.thread_id);
  return c.json({ removed: 1 });
});

chat.put("/messages/:id/reactions", requireKey, chatOn, async (c) => {
  const found = await reading(c);
  if (!found) return notFound(c);
  const [row, ch] = found, sent = await readJson(c, 1000);
  if (!isEmoji(sent?.emoji) || typeof sent.on !== "boolean") return fail(c, 400, "bad_reaction", "Send emoji, which is one emoji, and on.");
  if (await hasReacted(c.env.DB, row.id, me(c), sent.emoji) === sent.on) return c.json(await asItIs(c, row.id));
  if (sent.on) {
    const refused = await silenced(c, ch);
    if (refused) return refused;
  }
  if (!inPace(me(c), "reaction", 60)) return tooFast(c);
  if (!await countToday(c.env.DB, me(c), "chat-reaction", REACTIONS_PER_DAY)) return overDay(c, `At most ${REACTIONS_PER_DAY} reactions a day.`);
  if (!await react(c.env.DB, row.id, me(c), sent.emoji, sent.on) && sent.on) return fail(c, 400, "too_many_reactions", `At most ${MOST_CHAT_REACTIONS} reactions to one message.`);
  return c.json(await told(c, ch, row.id));
});

// ── What has been read, and who is writing ───────────────────────────────────

/** Why no more can be marked read just now. ⚠️ Each is a row written, which D1 meters. */
async function readTooOften(c: Context<AppEnv>): Promise<Response | null> {
  if (!inPace(me(c), "read", 120)) return tooFast(c);
  return await countToday(c.env.DB, me(c), "chat-read", READS_PER_DAY) ? null : overDay(c, `Marked read at most ${READS_PER_DAY} times a day.`);
}

chat.put("/channels/:id/read", requireKey, chatOn, async (c) => {
  const ch = await readable(c), at = (await readJson(c, 1000))?.messageId;
  if (!ch) return notFound(c);
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) return fail(c, 400, "bad_request", "Send messageId: the last one read.");
  const refused = await readTooOften(c);
  if (refused) return refused;
  // ⚠️ Forwards only: two of somebody's apps at once must not undo each other.
  const moved = await c.env.DB.prepare(
    `INSERT INTO chat_reads (character_id, channel_id, read_id) VALUES (?1, ?2, MIN(?3, (SELECT seq FROM chat_state)))
     ON CONFLICT (character_id, channel_id) DO UPDATE SET read_id = excluded.read_id WHERE excluded.read_id > read_id`,
  ).bind(me(c), ch.id, at).run();
  if (moved.meta.changes > 0) await tell(c.env, { characters: [me(c)] }, { type: "read", channelId: ch.id, threadId: null, readId: at });
  return c.json({ readId: at });
});

/** How far a thread has been read, by its first message. Reading one does not begin to follow it. */
chat.put("/messages/:id/read", requireKey, chatOn, async (c) => {
  const found = await reading(c, true), at = (await readJson(c, 1000))?.messageId;
  if (!found) return notFound(c);
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) return fail(c, 400, "bad_request", "Send messageId: the last one read.");
  const refused = await readTooOften(c);
  if (refused) return refused;
  const moved = await c.env.DB.prepare(`UPDATE chat_follows SET read_id = ?3 WHERE character_id = ?1 AND thread_id = ?2 AND read_id < ?3`).bind(me(c), found[0].id, at).run();
  if (moved.meta.changes > 0) await tell(c.env, { characters: [me(c)] }, { type: "read", channelId: found[1].id, threadId: found[0].id, readId: at });
  return c.json({ readId: at });
});

async function followed(db: D1Database, reader: number, channelIds: string[]) {
  return (await db.prepare(
    `SELECT f.thread_id AS id, f.read_id AS readId,
       (SELECT COUNT(*) FROM (SELECT 1 FROM chat_messages m WHERE m.thread_id = f.thread_id AND m.id > f.read_id AND m.removed_at IS NULL AND m.author_id <> ?1 LIMIT ${TOP_UNREAD})) AS unread
     FROM chat_follows f JOIN chat_messages t ON t.id = f.thread_id
     WHERE f.character_id = ?1 AND t.reply_count > 0 AND t.channel_id IN (SELECT value FROM json_each(?2)) ORDER BY t.last_reply_id DESC LIMIT 50`,
  ).bind(reader, JSON.stringify(channelIds)).all<{ id: number; readId: number; unread: number }>()).results;
}

/** The threads the caller is in, the one last answered first. */
chat.get("/threads", requireKey, chatOn, async (c) => {
  const { open, directs } = await within(c);
  const mine = await followed(c.env.DB, me(c), [...open, ...directs].map((x) => x.id));
  const roots = await shownMessages(c.env.DB, (await Promise.all(mine.map((t) => message(c.env.DB, t.id)))).filter((r) => r !== null));
  return c.json({ threads: mine.map((t) => ({ readId: t.readId, unread: t.unread, root: roots.find((r) => r.id === t.id)! })) });
});

chat.post("/channels/:id/typing", requireKey, chatOn, async (c) => {
  const ch = await readable(c);
  if (!ch) return notFound(c);
  const thread = (await readJson(c, 1000))?.threadId;
  const caller = c.get("caller");
  // Not to somebody who has blocked them, and said as if it were. The same when they may not write here, or say it too often.
  if (inPace(me(c), "typing", 30) && mayWrite(c, ch, await standingOf(c), typeof thread !== "number") && !await silenced(c, ch))
    await tell(c.env, hearers(ch), { type: "typing", channelId: ch.id, threadId: typeof thread === "number" ? thread : null, character: { id: caller.characterId, name: caller.characterName } });
  return c.json({ told: true });
});

// ── People and direct messages ───────────────────────────────────────────────

/** ⚠️ On a server open to everyone, only who has spoken in a channel the caller reads, or a whole name:
 *  the start of one must not list who uses it. */
chat.get("/people", requireKey, chatOn, async (c) => {
  const q = clean(c.req.query("q") ?? "").slice(0, 60);
  const { open } = await within(c);
  const known = (await settingsOpen(c)) ? `(c.name = ?1 COLLATE NOCASE OR EXISTS (SELECT 1 FROM chat_messages m WHERE m.author_id = c.character_id AND m.removed_at IS NULL AND m.channel_id IN (SELECT value FROM json_each(?2))))` : `?2 = ?2`;
  const rows = await c.env.DB.prepare(
    `SELECT c.character_id AS id, c.name FROM characters c WHERE c.name <> '' AND c.banned_at IS NULL AND instr(lower(c.name), lower(?1)) > 0 AND ${known}
     ORDER BY instr(lower(c.name), lower(?1)), c.name COLLATE NOCASE LIMIT 20`,
  ).bind(q, JSON.stringify(open.map((ch) => ch.id))).all<{ id: number; name: string }>();
  return c.json({ people: rows.results });
});
const settingsOpen = async (c: Context<AppEnv>) => c.env.SIGN_IN === "everyone" && !(await standingOf(c)).admin;

const characterOf = async (c: Context<AppEnv>, value: unknown): Promise<{ id: number; name: string } | null> =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? c.env.DB.prepare(`SELECT character_id AS id, name FROM characters WHERE character_id = ?1 AND name <> ''`).bind(value).first<{ id: number; name: string }>() : null;

chat.post("/directs", requireKey, chatOn, async (c) => {
  const other = await characterOf(c, (await readJson(c, 1000))?.characterId);
  if (!(await settings(c.env)).directs) return fail(c, 403, "directs_off", "Direct messages are off on this server.");
  // With oneself too: a place for notes.
  if (!other) return fail(c, 404, "not_found", "That character has never signed in here.");
  if (!await directBetween(c.env.DB, me(c), other.id) && !await countToday(c.env.DB, me(c), "direct", DIRECTS_PER_DAY))
    return overDay(c, `At most ${DIRECTS_PER_DAY} new conversations a day.`);
  const { id } = await openDirect(c.env.DB, me(c), other.id);
  const row = (await c.env.DB.prepare(`${DIRECTS} AND h.id = ?2`).bind(me(c), id).first<DirectRow>())!;
  return c.json(shownDirect(row, (await unread(c.env.DB, me(c), [id])).get(id)!));
});

chat.get("/blocks", requireKey, chatOn, async (c) => {
  const rows = await c.env.DB.prepare(`SELECT c.character_id AS id, c.name FROM chat_blocks b JOIN characters c ON c.character_id = b.blocked_id WHERE b.character_id = ?1 ORDER BY c.name COLLATE NOCASE`)
    .bind(me(c)).all<{ id: number; name: string }>();
  return c.json({ blocked: rows.results });
});

chat.put("/blocks/:id", requireKey, chatOn, async (c) => {
  const other = await characterOf(c, messageId(c.req.param("id")));
  const on = (await readJson(c, 1000))?.on;
  if (!other || other.id === me(c)) return notFound(c);
  if (typeof on !== "boolean") return fail(c, 400, "bad_request", "Send on.");
  if (!await countToday(c.env.DB, me(c), "chat-block", BLOCKS_PER_DAY)) return overDay(c, `At most ${BLOCKS_PER_DAY} changes a day.`);
  await (on
    ? c.env.DB.prepare(`INSERT OR IGNORE INTO chat_blocks (character_id, blocked_id, created_at) VALUES (?1, ?2, ?3)`).bind(me(c), other.id, nowIso())
    : c.env.DB.prepare(`DELETE FROM chat_blocks WHERE character_id = ?1 AND blocked_id = ?2`).bind(me(c), other.id)).run();
  return c.json({ blocked: on });
});

// ── Pictures ─────────────────────────────────────────────────────────────────

chat.post("/images", requireKey, chatOn, async (c) => {
  const cap = limits(c.env);
  const bytes = await readCapped(c.req.raw, cap.maxImageBytes);
  if (bytes === "too_large") return fail(c, 413, "image_too_large", `An image can be at most ${cap.maxImageBytes} bytes.`, { maxImageBytes: cap.maxImageBytes });
  const info = inspectImage(bytes);
  if (!info) return fail(c, 415, "not_an_image", "Only PNG and JPEG images can be uploaded.");
  const perDay = Number(c.env.MAX_CHAT_IMAGES_PER_DAY ?? 100);
  const kept = await storeChatImage(c.env.DB, c.env.IMAGES, me(c), bytes, info, { stored: Number(c.env.MAX_CHAT_STORED_BYTES ?? 104_857_600), perDay });
  if (kept === "daily_limit") return overDay(c, `At most ${perDay} pictures a day.`);
  if (kept === "storage_limit") return fail(c, 409, "storage_limit", "Your pictures in chat take up all the room each person has. Delete some messages with pictures first.");
  return c.json(kept, 201);
});

const itsReader = async (c: Context<AppEnv>, channelId: string, id: number): Promise<boolean> => { const ch = await readable(c, channelId); return ch !== null && !before(c, ch, id); };

chat.get("/images/:id", requireKey, chatOn, async (c) => {
  const id = c.req.param("id");
  const row = CHAT_IMAGE_ID.test(id)
    ? await c.env.DB.prepare(`SELECT i.character_id, i.message_id, m.channel_id, m.removed_at FROM chat_images i LEFT JOIN chat_messages m ON m.id = i.message_id WHERE i.id = ?1`)
      .bind(id).first<{ character_id: number; message_id: number | null; channel_id: string | null; removed_at: string | null }>() : null;
  if (!row) return notFound(c);
  const may = row.message_id === null ? row.character_id === me(c) : row.channel_id !== null && !row.removed_at && await itsReader(c, row.channel_id, row.message_id);
  return (may ? await serveChatImage(c.env.IMAGES, id) : null) ?? notFound(c);
});

// ── Moderating ───────────────────────────────────────────────────────────────

/** Stops somebody posting: in one channel, by its moderators, or on the whole server, by an admin. */
chat.put("/mutes", requireKey, chatOn, async (c) => {
  const sent = await readJson(c, 10_000), who = await standingOf(c);
  const other = await characterOf(c, sent?.characterId);
  if (!sent || !other) return notFound(c);
  const ch = typeof sent.channelId === "string" ? await readable(c, sent.channelId) : null;
  if (sent.channelId !== null && !ch) return notFound(c);
  if (ch ? !mayModerate(ch, who) : !who.admin) return fail(c, 403, "not_moderator", "Only a moderator of this channel can do that.");
  // Whoever stopped them meant it.
  if (other.id === me(c) && !who.admin) return fail(c, 403, "not_moderator", "Another moderator has to decide that.");
  const minutes = sent.minutes;
  if (minutes !== null && !(typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 0 && minutes <= 525_600))
    return fail(c, 400, "bad_request", "Send minutes: up to a year, null for good, or 0 to let them post again.");
  const reason = typeof sent.reason === "string" ? clean(sent.reason).slice(0, 500) : "", at = ch?.id ?? "";
  await (minutes === 0
    ? c.env.DB.prepare(`DELETE FROM chat_mutes WHERE character_id = ?1 AND channel_id = ?2`).bind(other.id, at)
    : c.env.DB.prepare(`INSERT INTO chat_mutes (character_id, channel_id, until, reason, by_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
        ON CONFLICT (character_id, channel_id) DO UPDATE SET until = ?3, reason = ?4, by_id = ?5, created_at = ?6`)
      .bind(other.id, at, minutes === null ? null : isoIn(minutes * 60_000), reason, me(c), nowIso())).run();
  await log(c, minutes === 0 ? "chat-unmute" : "chat-mute", other.id, at || null, `${ch?.name ?? "everywhere"}${minutes ? `, ${minutes} minutes` : ""}${reason ? `: ${reason}` : ""}`);
  return c.json(await mutes(c));
});
chat.get("/mutes", requireKey, chatOn, async (c) => c.json(await mutes(c)));

/** Who may not post, where the caller moderates. */
async function mutes(c: Context<AppEnv>) {
  const who = await standingOf(c), all = await channels(c.env.DB);
  const rows = await c.env.DB.prepare(
    `SELECT u.character_id AS id, c.name, u.channel_id, u.until, u.reason FROM chat_mutes u JOIN characters c ON c.character_id = u.character_id
     WHERE u.until IS NULL OR u.until > ?1 ORDER BY c.name COLLATE NOCASE`,
  ).bind(nowIso()).all<{ id: number; name: string; channel_id: string; until: string | null; reason: string }>();
  return {
    mutes: rows.results.filter((r) => (r.channel_id === "" ? who.admin : all.some((ch) => ch.id === r.channel_id && mayModerate(ch, who))))
      .map((r) => ({ character: { id: r.id, name: r.name }, channelId: r.channel_id || null, until: r.until, reason: r.reason })),
  };
}

/** What a report shows: the message, what it said before, and the five before it in the same place. */
async function seenBy(c: Context<AppEnv>, row: MessageRow, ch: ChannelRow) {
  const before = (await messages(c.env.DB, ch.id, { thread: row.thread_id, before: row.id, from: isDirect(ch) ? c.get("caller").chatFrom : 0, limit: 5 })).rows;
  const shown = await shownMessages(c.env.DB, [...before, row]);
  const versions = await c.env.DB.prepare(`SELECT body, replaced_at AS replacedAt FROM chat_versions WHERE message_id = ?1 ORDER BY replaced_at`).bind(row.id).all<{ body: string; replacedAt: string }>();
  const line = (m: Shown) => ({ id: m.id, author: m.author, body: m.body, images: m.images, createdAt: m.createdAt });
  return { direct: isDirect(ch), channel: ch.name, message: line(shown[shown.length - 1]), earlier: versions.results, before: shown.slice(0, -1).map(line) };
}
type Seen = Awaited<ReturnType<typeof seenBy>>;

/** Says to the admins connected how many reported messages wait for a decision. */
const tellWaiting = async (c: Context<AppEnv>): Promise<void> => tell(c.env, "admins", { type: "reports", reports: await waitingReports(c.env.DB) });

chat.post("/messages/:id/report", requireKey, chatOn, async (c) => {
  const found = await reading(c);
  if (!found) return notFound(c);
  const [row, ch] = found, sent = await readJson(c, 10_000);
  if (row.author_id === me(c)) return fail(c, 400, "own_content", "This is yours: you can delete it.");
  if (typeof sent?.reason !== "string" || !(REPORT_REASONS as readonly string[]).includes(sent.reason))
    return fail(c, 400, "bad_request", `Send reason as one of ${REPORT_REASONS.join(", ")}.`);
  const most = limits(c.env).maxReportsPerDay;
  if (!await countToday(c.env.DB, me(c), "report", most)) return overDay(c, `At most ${most} reports a day.`);
  await c.env.DB.prepare(
    `INSERT INTO chat_reports (message_id, reporter_id, reason, note, seen, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT (message_id, reporter_id) DO UPDATE SET reason = ?3, note = ?4, seen = ?5, created_at = ?6, state = 'open', decided_at = NULL
     WHERE ?7 > created_at`,   // Again only if it has been changed since.
  ).bind(row.id, me(c), sent.reason as ReportReason, typeof sent.note === "string" ? clean(sent.note).slice(0, 1000) : "",
    JSON.stringify(await seenBy(c, row, ch)), nowIso(), row.edited_at ?? "").run();
  await tellWaiting(c);
  return c.json({ reported: true });
});

/** What waits for a decision, the longest wait first. */
chat.get("/reports", requireAdmin, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT r.message_id, r.reporter_id, c.name, r.reason, r.note, r.seen, r.created_at FROM chat_reports r JOIN characters c ON c.character_id = r.reporter_id
     WHERE r.state = 'open' ORDER BY r.created_at LIMIT 200`,
  ).all<{ message_id: number; reporter_id: number; name: string; reason: string; note: string; seen: string; created_at: string }>();
  const by = new Map<number, { messageId: number; seen: Seen; removed: boolean; reports: object[] }>();
  for (const r of rows.results) {
    // As the latest of them saw it.
    const about = by.get(r.message_id) ?? { messageId: r.message_id, seen: JSON.parse(r.seen) as Seen, removed: false, reports: [] };
    about.seen = JSON.parse(r.seen) as Seen;
    about.reports.push({ reporter: { id: r.reporter_id, name: r.name }, reason: r.reason, note: r.note, createdAt: r.created_at });
    by.set(r.message_id, about);
  }
  const gone = await c.env.DB.prepare(`SELECT id FROM chat_messages WHERE removed_at IS NOT NULL AND id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify([...by.keys()])).all<{ id: number }>();
  for (const { id } of gone.results) by.get(id)!.removed = true;
  return c.json({ reports: [...by.values()] });
});

/** Decides what was reported: takes the message down, or leaves it. */
chat.post("/reports/:id", requireAdmin, async (c) => {
  const id = messageId(c.req.param("id")), takeDown = (await readJson(c, 1000))?.takeDown;
  if (typeof takeDown !== "boolean") return fail(c, 400, "bad_request", "Send takeDown.");
  const closed = await c.env.DB.prepare(`UPDATE chat_reports SET state = ?2, decided_at = ?3 WHERE message_id = ?1 AND state = 'open'`).bind(id ?? 0, takeDown ? "upheld" : "dismissed", nowIso()).run();
  if (closed.meta.changes === 0) return notFound(c);
  const row = await message(c.env.DB, id!);
  if (takeDown && row) {
    await removeMessage(c.env.DB, row, "admin");
    const ch = await channel(c.env.DB, row.channel_id);
    if (ch) await told(c, ch, row.id, row.thread_id);
  }
  await log(c, takeDown ? "chat-take-down" : "chat-dismiss", row?.author_id ?? null, String(id), `${closed.meta.changes} reports`);
  await tellWaiting(c);
  return c.json({ decided: closed.meta.changes });
});

/** A picture in something reported, for whoever decides. ⚠️ Only those: this is no way into the rest. */
chat.get("/reports/:id/images/:image", requireAdmin, async (c) => {
  const image = c.req.param("image");
  const rows = await c.env.DB.prepare(`SELECT seen FROM chat_reports WHERE message_id = ?1 AND state = 'open'`).bind(messageId(c.req.param("id")) ?? 0).all<{ seen: string }>();
  const there = rows.results.some((r) => { const s = JSON.parse(r.seen) as Seen; return [s.message, ...s.before].some((m) => m.images.some((i) => i.id === image)); });
  return (there && CHAT_IMAGE_ID.test(image) ? await serveChatImage(c.env.IMAGES, image) : null) ?? notFound(c);
});
