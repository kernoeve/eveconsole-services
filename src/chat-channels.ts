// Channels and direct messages: what there is, who may read and post in each, and the settings of
// chat as a whole.

import { openToAll, type Standing } from "./access";
import { randomHex } from "./crypto";
import { nowIso } from "./db";
import type { Bindings } from "./env";
import { clean } from "./text";

const RULES = ["everyone", "groups", "admins"] as const;
export type Rule = typeof RULES[number];

export const MAX_CHANNELS = 200;
export const MAX_SLOW = 3600;

export interface ChannelRow {
  id: string; kind: "channel" | "direct"; name: string; topic: string; position: number;
  read_rule: Rule; read_groups: string; post_rule: Rule; post_groups: string; mod_groups: string;
  open_threads: number; slow_seconds: number; low_id: number | null; high_id: number | null; created_at: string; removed_at: string | null;
}

export interface Settings { seq: number; rights: number; enabled: boolean; directs: boolean; showOnline: boolean | null; keepDays: number | null }

export async function settings(env: Bindings): Promise<Settings> {
  const r = (await env.DB.prepare(`SELECT seq, rights, enabled, directs, show_online, keep_days FROM chat_state`)
    .first<{ seq: number; rights: number; enabled: number; directs: number; show_online: number | null; keep_days: number | null }>())!;
  // Without its live end there is no chat: a server put up before it existed, updated without it.
  return { seq: r.seq, rights: r.rights, enabled: r.enabled === 1 && !!env.HUB, directs: r.directs === 1, showOnline: r.show_online === null ? null : r.show_online === 1, keepDays: r.keep_days };
}

/** ⚠️ Who is connected says who is playing. A server open to everyone does not tell unless it was set to. */
export const showsOnline = (env: Bindings, s: Settings): boolean => s.showOnline ?? !openToAll(env);

export const channel = (db: D1Database, id: string): Promise<ChannelRow | null> =>
  db.prepare(`SELECT * FROM chat_channels WHERE id = ?1 AND removed_at IS NULL`).bind(id).first<ChannelRow>();

export const channels = async (db: D1Database): Promise<ChannelRow[]> =>
  (await db.prepare(`SELECT * FROM chat_channels WHERE kind = 'channel' AND removed_at IS NULL ORDER BY position, name COLLATE NOCASE`).all<ChannelRow>()).results;

const inAny = (groups: string, who: Standing): boolean => (JSON.parse(groups) as string[]).some((g) => who.groups.has(g));
const allows = (rule: Rule, groups: string, who: Standing): boolean => who.admin || rule === "everyone" || (rule === "groups" && inAny(groups, who));

export const isDirect = (ch: ChannelRow): boolean => ch.kind === "direct";
/** The other one in a direct conversation. */
export const peerOf = (ch: ChannelRow, me: number): number => (ch.low_id === me ? ch.high_id! : ch.low_id!);

/** ⚠️ An admin has no way into somebody's direct messages. */
export const mayRead = (ch: ChannelRow, me: number, who: Standing): boolean =>
  isDirect(ch) ? ch.low_id === me || ch.high_id === me : allows(ch.read_rule, ch.read_groups, who) || inAny(ch.mod_groups, who);
export const mayModerate = (ch: ChannelRow, who: Standing): boolean => !isDirect(ch) && (who.admin || inAny(ch.mod_groups, who));
export const mayPost = (ch: ChannelRow, me: number, who: Standing): boolean =>
  mayRead(ch, me, who) && (isDirect(ch) || mayModerate(ch, who) || allows(ch.post_rule, ch.post_groups, who));

/** Who a channel's news goes to, as the live end is told it. ⚠️ Each once: both ends of a conversation with oneself are the same. */
export const hearers = (ch: ChannelRow) => (isDirect(ch) ? { characters: [...new Set([ch.low_id!, ch.high_id!])] } : { channel: ch.id });

/** A channel's own settings, as its admins change them. */
export const rulesOf = (ch: ChannelRow) => ({
  read: ch.read_rule, readGroups: JSON.parse(ch.read_groups) as string[],
  post: ch.post_rule, postGroups: JSON.parse(ch.post_groups) as string[], modGroups: JSON.parse(ch.mod_groups) as string[],
});

export interface ChannelParts {
  name: string; topic: string; position: number; read: Rule; readGroups: string[]; post: Rule; postGroups: string[]; modGroups: string[];
  openThreads: boolean; slowSeconds: number;
}

/** What was sent for a channel, over what it has now, or what is wrong with it. */
export function channelParts(sent: Record<string, unknown>, was: ChannelRow | null, groups: ReadonlySet<string>): ChannelParts | string {
  const now: ChannelParts = was
    ? { name: was.name, topic: was.topic, position: was.position, ...rulesOf(was), openThreads: was.open_threads === 1, slowSeconds: was.slow_seconds }
    : { name: "", topic: "", position: 0, read: "everyone", readGroups: [], post: "everyone", postGroups: [], modGroups: [], openThreads: false, slowSeconds: 0 };
  const line = (v: unknown, most: number) => (typeof v === "string" ? clean(v).replace(/\s+/g, " ").slice(0, most) : null);

  const next = { ...now, ...Object.fromEntries(Object.keys(now).filter((k) => sent[k] !== undefined).map((k) => [k, sent[k]])) } as ChannelParts;
  const name = line(next.name, 60), topic = line(next.topic, 300);
  if (!name) return "Send name.";
  if (topic === null) return "topic is text.";
  if (!RULES.includes(next.read) || !RULES.includes(next.post)) return `read and post are each one of ${RULES.join(", ")}.`;
  for (const list of [next.readGroups, next.postGroups, next.modGroups])
    if (!Array.isArray(list) || list.length > 50 || !list.every((g) => typeof g === "string" && groups.has(g))) return "Each list of groups holds ids of groups that are there.";
  if (typeof next.openThreads !== "boolean") return "openThreads is true or false.";
  if (!Number.isInteger(next.slowSeconds) || next.slowSeconds < 0 || next.slowSeconds > MAX_SLOW) return `slowSeconds is from 0 to ${MAX_SLOW}.`;
  if (!Number.isInteger(next.position) || Math.abs(next.position) > 1_000_000) return "position is a whole number.";
  return { ...next, name, topic };
}

export async function saveChannel(db: D1Database, id: string | null, p: ChannelParts): Promise<string> {
  const values = [p.name, p.topic, p.position, p.read, JSON.stringify(p.readGroups), p.post, JSON.stringify(p.postGroups), JSON.stringify(p.modGroups), p.openThreads ? 1 : 0, p.slowSeconds];
  if (id !== null) {
    await db.prepare(
      `UPDATE chat_channels SET name = ?2, topic = ?3, position = ?4, read_rule = ?5, read_groups = ?6, post_rule = ?7, post_groups = ?8, mod_groups = ?9,
         open_threads = ?10, slow_seconds = ?11 WHERE id = ?1`,
    ).bind(id, ...values).run();
    return id;
  }
  const made = randomHex(16);
  await db.prepare(
    `INSERT INTO chat_channels (id, kind, name, topic, position, read_rule, read_groups, post_rule, post_groups, mod_groups, open_threads, slow_seconds, created_at)
     VALUES (?1, 'channel', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
  ).bind(made, ...values, nowIso()).run();
  return made;
}

const pair = (a: number, b: number): [number, number] => [Math.min(a, b), Math.max(a, b)];

export const directBetween = (db: D1Database, a: number, b: number): Promise<ChannelRow | null> =>
  db.prepare(`SELECT * FROM chat_channels WHERE kind = 'direct' AND low_id = ?1 AND high_id = ?2`).bind(...pair(a, b)).first<ChannelRow>();

/** The conversation between two characters, made when there is none. */
export async function openDirect(db: D1Database, a: number, b: number): Promise<ChannelRow> {
  await db.prepare(`INSERT OR IGNORE INTO chat_channels (id, kind, low_id, high_id, created_at) VALUES (?1, 'direct', ?2, ?3, ?4)`)
    .bind(randomHex(16), ...pair(a, b), nowIso()).run();
  return (await directBetween(db, a, b))!;
}

/** Until when somebody may say nothing in a channel, or that they may. */
export async function mutedUntil(db: D1Database, characterId: number, channelId: string): Promise<{ until: string | null } | null> {
  return await db.prepare(
    `SELECT until FROM chat_mutes WHERE character_id = ?1 AND channel_id IN ('', ?2) AND (until IS NULL OR until > ?3) ORDER BY until IS NOT NULL, until DESC LIMIT 1`,
  ).bind(characterId, channelId, nowIso()).first<{ until: string | null }>();
}

export const hasBlocked = async (db: D1Database, who: number, whom: number): Promise<boolean> =>
  await db.prepare(`SELECT 1 FROM chat_blocks WHERE character_id = ?1 AND blocked_id = ?2`).bind(who, whom).first() !== null;
