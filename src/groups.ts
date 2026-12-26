// The lists behind who may sign in and who may add to a folder. Admins only.

import { Hono } from "hono";
import { ADMINS, MEMBERS } from "./access";
import { requireAdmin } from "./auth";
import { renewAll } from "./chat-hub";
import { randomHex } from "./crypto";
import { nowIso } from "./db";
import type { AppEnv } from "./env";
import { fail, readJson } from "./http";
import { log } from "./log";
import { clean } from "./text";

const KINDS = ["character", "corporation", "alliance"] as const;
type Kind = typeof KINDS[number];
interface Member { kind: Kind; id: number }

const MAX_GROUPS = 50;
const MAX_MEMBERS = 500;
const ID = /^(admins|members|[0-9a-f]{32})$/;

export const groups = new Hono<AppEnv>();
groups.use("*", requireAdmin);

const shown = async (db: D1Database) => {
  const [all, members] = await db.batch<any>([
    db.prepare(`SELECT id, name FROM groups ORDER BY id NOT IN ('admins', 'members'), id = 'members', name COLLATE NOCASE`),
    db.prepare(`SELECT group_id, kind, id FROM group_members ORDER BY kind DESC, id`),
  ]);
  return all.results.map((g) => ({
    id: g.id as string, name: g.name as string, builtIn: g.id === ADMINS || g.id === MEMBERS,
    members: members.results.filter((m) => m.group_id === g.id).map((m) => ({ kind: m.kind as Kind, id: m.id as number })),
  }));
};

const one = async (db: D1Database, id: string) => (await shown(db)).find((g) => g.id === id) ?? null;

function membersOf(value: unknown, group: string): Member[] | string {
  if (!Array.isArray(value) || value.length > MAX_MEMBERS) return `Send members: at most ${MAX_MEMBERS}, each with its kind and id.`;
  const found = new Map<string, Member>();
  for (const v of value as (Member | null)[]) {
    if (!v || !KINDS.includes(v.kind) || !Number.isInteger(v.id) || v.id <= 0 || v.id > 9_999_999_999) return "Each member is a character, corporation or alliance, with its id.";
    // ⚠️ Whoever is let into a corporation would run the server.
    if (group === ADMINS && v.kind !== "character") return "Admins are named one by one.";
    found.set(`${v.kind}:${v.id}`, { kind: v.kind, id: v.id });
  }
  return [...found.values()];
}

const nameOf = (value: unknown): string => (typeof value === "string" ? clean(value).replace(/\s+/g, " ").slice(0, 60) : "");

const write = (db: D1Database, id: string, members: Member[]) => [
  db.prepare(`DELETE FROM group_members WHERE group_id = ?1`).bind(id),
  db.prepare(`INSERT INTO group_members (group_id, kind, id) SELECT ?1, value ->> 'kind', value ->> 'id' FROM json_each(?2)`).bind(id, JSON.stringify(members)),
];

groups.get("/", async (c) => c.json({ groups: await shown(c.env.DB) }));

groups.post("/", async (c) => {
  const sent = await readJson(c, 100_000);
  const name = nameOf(sent?.name);
  if (!name) return fail(c, 400, "bad_request", "Send name.");
  const members = membersOf(sent?.members ?? [], "");
  if (typeof members === "string") return fail(c, 400, "bad_request", members);
  const held = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM groups`).first<{ n: number }>();
  if ((held?.n ?? 0) >= MAX_GROUPS) return fail(c, 409, "too_many", `At most ${MAX_GROUPS} groups.`);

  const id = randomHex(16);
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO groups (id, name, created_at) VALUES (?1, ?2, ?3)`).bind(id, name, nowIso()),
    ...write(c.env.DB, id, members),
  ]);
  await log(c, "group", null, null, `${name}: made, ${members.length} members`);
  return c.json((await one(c.env.DB, id))!, 201);
});

groups.put("/:id", async (c) => {
  const id = c.req.param("id");
  const was = ID.test(id) ? await one(c.env.DB, id) : null;
  if (!was) return fail(c, 404, "not_found", "There is no such group.");
  const sent = await readJson(c, 100_000);
  const name = was.builtIn ? was.name : nameOf(sent?.name);
  if (!name) return fail(c, 400, "bad_request", "Send name.");
  const members = membersOf(sent?.members, id);
  if (typeof members === "string") return fail(c, 400, "bad_request", members);

  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE groups SET name = ?2 WHERE id = ?1`).bind(id, name),
    ...write(c.env.DB, id, members),
  ]);
  await log(c, "group", null, null, `${name}: ${was.members.length} members before, ${members.length} now`);
  await renewAll(c.env);
  return c.json((await one(c.env.DB, id))!);
});

groups.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const was = ID.test(id) ? await one(c.env.DB, id) : null;
  if (!was) return fail(c, 404, "not_found", "There is no such group.");
  if (was.builtIn) return fail(c, 409, "in_use", "This group is always there. Take its members off instead.");
  // Its id left behind in a folder would name nobody, which reads as a folder nobody can add to.
  const used = await c.env.DB.prepare(
    `SELECT name FROM folders WHERE add_rule = 'groups' AND EXISTS (SELECT 1 FROM json_each(add_groups) WHERE value = ?1)`,
  ).bind(id).first<{ name: string }>();
  if (used) return fail(c, 409, "in_use", `The folder ${used.name} names this group. Change the folder first.`);
  const channel = await c.env.DB.prepare(
    `SELECT name FROM chat_channels WHERE kind = 'channel' AND removed_at IS NULL AND EXISTS
       (SELECT 1 FROM (SELECT value FROM json_each(read_groups) UNION SELECT value FROM json_each(post_groups) UNION SELECT value FROM json_each(mod_groups)) WHERE value = ?1)`,
  ).bind(id).first<{ name: string }>();
  if (channel) return fail(c, 409, "in_use", `The channel ${channel.name} names this group. Change the channel first.`);

  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM group_members WHERE group_id = ?1`).bind(id),
    c.env.DB.prepare(`DELETE FROM groups WHERE id = ?1`).bind(id),
  ]);
  await log(c, "group", null, null, `${was.name}: deleted`);
  return c.json({ removed: 1 });
});
