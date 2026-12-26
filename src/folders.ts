// The tree articles are browsed in. Admins make the folders and say who may add to each: everyone,
// some groups, or only admins. A folder that says nothing goes by the one above it, and the root is
// for admins, always.

import { Hono } from "hono";
import { standingOf, type Standing } from "./access";
import { requireAdmin, requireReader } from "./auth";
import { randomHex } from "./crypto";
import { nowIso } from "./db";
import type { AppEnv } from "./env";
import { fail, readJson } from "./http";
import { log } from "./log";
import { clean } from "./text";

const RULES = ["everyone", "groups", "admins"] as const;
type Rule = typeof RULES[number];

const MAX_FOLDERS = 500;
const MAX_DEPTH = 8;
const ID = /^[0-9a-f]{32}$/;

interface FolderRow {
  id: string; parent_id: string | null; name: string; position: number;
  add_rule: Rule | null; add_groups: string; shared_edit: number | null; created_at: string; updated_at: string;
}

/** What applies in a folder once the ones above it have been asked. */
interface Rules { add: Rule; groups: string[]; sharedEdit: boolean }
const ROOT: Rules = { add: "admins", groups: [], sharedEdit: false };

export class Tree {
  private readonly byId: Map<string, FolderRow>;
  constructor(readonly rows: FolderRow[]) { this.byId = new Map(rows.map((r) => [r.id, r])); }

  static async read(db: D1Database): Promise<Tree> {
    return new Tree((await db.prepare(`SELECT * FROM folders ORDER BY position, name COLLATE NOCASE`).all<FolderRow>()).results);
  }

  get(id: string): FolderRow | undefined { return this.byId.get(id); }

  /** From a folder up to the top. Ends even if the rows were ever to go round in a circle. */
  up(id: string | null): FolderRow[] {
    const path: FolderRow[] = [];
    for (let at = id === null ? undefined : this.byId.get(id); at && path.length <= this.rows.length; at = at.parent_id === null ? undefined : this.byId.get(at.parent_id)) path.push(at);
    return path;
  }

  /** How many levels are under a folder, itself included. */
  height(id: string): number { return Math.max(...this.rows.map((r) => this.up(r.id).findIndex((p) => p.id === id))) + 1; }

  rules(id: string | null): Rules {
    const path = this.up(id);
    const says = path.find((f) => f.add_rule !== null), edits = path.find((f) => f.shared_edit !== null);
    return {
      add: says?.add_rule ?? ROOT.add,
      groups: says?.add_rule === "groups" ? JSON.parse(says.add_groups) as string[] : [],
      sharedEdit: edits ? edits.shared_edit === 1 : ROOT.sharedEdit,
    };
  }

  mayAdd(id: string | null, who: Standing): boolean {
    if (who.admin) return true;
    if (id === null || !this.byId.has(id)) return false;
    const { add, groups } = this.rules(id);
    return add === "everyone" || (add === "groups" && groups.some((g) => who.groups.has(g)));
  }

  /** Whether somebody other than its author may change what is in a folder. */
  mayEdit(id: string | null, who: Standing): boolean {
    return id !== null && this.byId.has(id) && this.rules(id).sharedEdit && this.mayAdd(id, who);
  }
}

export const folders = new Hono<AppEnv>();
folders.use("*", requireReader);

async function shown(db: D1Database, who: Standing) {
  const [tree, counts, names] = await Promise.all([
    Tree.read(db),
    db.prepare(`SELECT folder_id AS id, COUNT(*) AS n FROM content WHERE folder_id IS NOT NULL AND removed_at IS NULL GROUP BY folder_id`).all<{ id: string; n: number }>(),
    db.prepare(`SELECT id, name FROM groups`).all<{ id: string; name: string }>(),
  ]);
  const held = new Map(counts.results.map((r) => [r.id, r.n])), called = new Map(names.results.map((g) => [g.id, g.name]));
  return tree.rows.map((f) => {
    const rules = tree.rules(f.id);
    return {
      id: f.id, parentId: f.parent_id, name: f.name, position: f.position, documents: held.get(f.id) ?? 0,
      // What the folder itself says, null where it goes by the one above: what an admin edits.
      own: { add: f.add_rule, groups: JSON.parse(f.add_groups) as string[], sharedEdit: f.shared_edit === null ? null : f.shared_edit === 1 },
      // What that comes to: what everyone else is shown.
      add: rules.add, groups: rules.groups.flatMap((id) => called.has(id) ? [{ id, name: called.get(id)! }] : []), sharedEdit: rules.sharedEdit,
      mayAdd: tree.mayAdd(f.id, who),
    };
  });
}

folders.get("/", async (c) => {
  const who = await standingOf(c);
  return c.json({ folders: await shown(c.env.DB, who), mayManage: who.admin });
});

interface Settings { parentId: string | null; name: string; position: number; add: Rule | null; groups: string[]; sharedEdit: boolean | null }

/** What was sent, over what the folder is now, or why it will not do. */
async function settings(db: D1Database, tree: Tree, sent: Record<string, unknown> | null, was: FolderRow | null): Promise<Settings | string> {
  if (!sent) return "Send the folder.";
  const given = <T>(key: string, kept: T): unknown => (sent[key] === undefined ? kept : sent[key]);

  const typed = given("name", was?.name);
  const name = typeof typed === "string" ? clean(typed).replace(/\s+/g, " ") : "";
  if (name.length === 0 || name.length > 80) return "A folder needs a name, of up to 80 characters.";

  const parentId = given("parentId", was?.parent_id ?? null);
  if (parentId !== null && (typeof parentId !== "string" || !tree.get(parentId))) return "There is no such folder to put it in.";
  const path = tree.up(parentId);
  if (was && path.some((p) => p.id === was.id)) return "A folder cannot go inside itself.";
  if (path.length + (was ? tree.height(was.id) : 1) > MAX_DEPTH) return `Folders can go ${MAX_DEPTH} deep.`;

  const position = given("position", was?.position ?? tree.rows.filter((r) => r.parent_id === parentId).length);
  if (!Number.isInteger(position) || Math.abs(position as number) > 1_000_000) return "position is a whole number.";

  const add = given("add", was?.add_rule ?? null);
  if (add !== null && !(RULES as readonly unknown[]).includes(add)) return `add is ${RULES.join(", ")}, or null to go by the folder above.`;
  const asked = add === "groups" ? given("groups", was ? JSON.parse(was.add_groups) : []) : [];
  if (!Array.isArray(asked) || asked.length > 20 || !asked.every((g) => typeof g === "string")) return "groups is a list of group ids.";
  const groups = [...new Set(asked as string[])];
  if (add === "groups") {
    if (groups.length === 0) return "Say which groups may add here.";
    const known = await db.prepare(`SELECT COUNT(*) AS n FROM groups WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(groups)).first<{ n: number }>();
    if (known?.n !== groups.length) return "One of those groups is not there.";
  }

  const sharedEdit = given("sharedEdit", was?.shared_edit == null ? null : was.shared_edit === 1);
  if (sharedEdit !== null && typeof sharedEdit !== "boolean") return "sharedEdit is true, false, or null to go by the folder above.";
  return { parentId: parentId as string | null, name, position: position as number, add: add as Rule | null, groups, sharedEdit };
}

const bit = (v: boolean | null): number | null => (v === null ? null : v ? 1 : 0);

folders.post("/", requireAdmin, async (c) => {
  const tree = await Tree.read(c.env.DB);
  if (tree.rows.length >= MAX_FOLDERS) return fail(c, 409, "too_many", `At most ${MAX_FOLDERS} folders.`);
  const set = await settings(c.env.DB, tree, await readJson(c, 20_000), null);
  if (typeof set === "string") return fail(c, 400, "bad_request", set);

  const id = randomHex(16);
  await c.env.DB.prepare(
    `INSERT INTO folders (id, parent_id, name, position, add_rule, add_groups, shared_edit, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)`,
  ).bind(id, set.parentId, set.name, set.position, set.add, JSON.stringify(set.groups), bit(set.sharedEdit), nowIso()).run();
  await log(c, "folder", null, null, `${set.name}: made`);
  return c.json((await shown(c.env.DB, await standingOf(c))).find((f) => f.id === id)!, 201);
});

folders.put("/:id", requireAdmin, async (c) => {
  const tree = await Tree.read(c.env.DB);
  const was = tree.get(c.req.param("id") ?? "");
  if (!was) return fail(c, 404, "not_found", "There is no such folder.");
  const set = await settings(c.env.DB, tree, await readJson(c, 20_000), was);
  if (typeof set === "string") return fail(c, 400, "bad_request", set);

  await c.env.DB.prepare(
    `UPDATE folders SET parent_id = ?2, name = ?3, position = ?4, add_rule = ?5, add_groups = ?6, shared_edit = ?7, updated_at = ?8 WHERE id = ?1`,
  ).bind(was.id, set.parentId, set.name, set.position, set.add, JSON.stringify(set.groups), bit(set.sharedEdit), nowIso()).run();
  if (set.name !== was.name || set.add !== was.add_rule || set.parentId !== was.parent_id)
    await log(c, "folder", null, null, `${was.name}: now ${set.name}, ${set.add ?? "as above"}`);
  return c.json((await shown(c.env.DB, await standingOf(c))).find((f) => f.id === was.id)!);
});

folders.delete("/:id", requireAdmin, async (c) => {
  const id = c.req.param("id") ?? "";
  if (!ID.test(id)) return fail(c, 404, "not_found", "There is no such folder.");
  // ⚠️ Only an empty one, checked in the same statement: nobody's article goes with a folder, or is
  // left in one that is not there. A removed article counts for nothing, and is taken out of it.
  const gone = await c.env.DB.prepare(
    `DELETE FROM folders WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM folders f WHERE f.parent_id = ?1)
       AND NOT EXISTS (SELECT 1 FROM content t WHERE t.folder_id = ?1 AND t.removed_at IS NULL) RETURNING name`,
  ).bind(id).first<{ name: string }>();
  if (!gone) {
    const there = await c.env.DB.prepare(`SELECT 1 FROM folders WHERE id = ?1`).bind(id).first();
    return there ? fail(c, 409, "not_empty", "Only an empty folder can be deleted. Move what is in it first.") : fail(c, 404, "not_found", "There is no such folder.");
  }
  await c.env.DB.prepare(`UPDATE content SET folder_id = NULL WHERE folder_id = ?1`).bind(id).run();
  await log(c, "folder", null, null, `${gone.name}: deleted`);
  return c.json({ removed: 1 });
});
