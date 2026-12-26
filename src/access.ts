// Who may use this server, and what they may do on it.
//
// A server is open to everyone who signs in, or to its members and nobody else. Members, admins and
// any other group are lists of characters, corporations and alliances. ⚠️ A corporation on a list
// means whoever is in it now: EVE's public list says who that is, and it is asked again every hour,
// so somebody who leaves loses access without anyone having to remember them.

import type { Context } from "hono";
import { isoIn, nowIso } from "./db";
import type { AppEnv, Bindings } from "./env";

export const MEMBERS = "members";
export const ADMINS = "admins";

const AFFILIATIONS = "https://esi.evetech.net/latest/characters/affiliation/";
const FRESH_MS = 3_600_000;
/** EVE is down for a while every day. What was true a day ago still counts then, and no longer. */
const STALE_MS = 86_400_000;

/** ⚠️ Anything but the exact word leaves the server closed: a setting left out must not open it. */
export const openToAll = (env: Bindings): boolean => env.SIGN_IN === "everyone";

export interface Standing { admin: boolean; member: boolean; groups: ReadonlySet<string> }

/** EVE could not say who a character flies for, and what is on file is too old to go by. */
export class AffiliationUnknown extends Error {}

interface Affiliation { corporation: number | null; alliance: number | null }

/** The characters the server's own settings make admins. They cannot be taken off, so nobody can
 *  lock the owner out from inside. */
const named = (env: Bindings, characterId: number): boolean =>
  (env.ADMIN_CHARACTERS ?? "").split(/[\s,]+/).includes(String(characterId));

async function askEve(characterId: number): Promise<Affiliation> {
  const r = await fetch(AFFILIATIONS, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "eveconsole-services" },
    body: JSON.stringify([characterId]),
  });
  if (!r.ok) throw new Error(`affiliation ${r.status}`);
  const [found] = await r.json<{ character_id: number; corporation_id: number; alliance_id?: number }[]>();
  if (found?.character_id !== characterId) throw new Error("affiliation: another character");
  return { corporation: found.corporation_id, alliance: found.alliance_id ?? null };
}

async function affiliation(db: D1Database, characterId: number): Promise<Affiliation> {
  const kept = await db.prepare(`SELECT corporation_id, alliance_id, affiliation_at FROM characters WHERE character_id = ?1`)
    .bind(characterId).first<{ corporation_id: number | null; alliance_id: number | null; affiliation_at: string | null }>();
  if (kept?.affiliation_at && kept.affiliation_at > isoIn(-FRESH_MS)) return { corporation: kept.corporation_id, alliance: kept.alliance_id };

  try {
    const now = await askEve(characterId);
    // Nothing is written for a character that is not on file: one who is refused leaves no trace.
    if (kept)
      await db.prepare(`UPDATE characters SET corporation_id = ?2, alliance_id = ?3, affiliation_at = ?4 WHERE character_id = ?1`)
        .bind(characterId, now.corporation, now.alliance, nowIso()).run();
    return now;
  } catch (e) {
    if (kept?.affiliation_at && kept.affiliation_at > isoIn(-STALE_MS)) return { corporation: kept.corporation_id, alliance: kept.alliance_id };
    throw new AffiliationUnknown(String(e));
  }
}

/** The groups a character is in. EVE is asked only when a list names a corporation or an alliance. */
export async function standing(env: Bindings, characterId: number): Promise<Standing> {
  const rows = await env.DB.prepare(
    `SELECT group_id FROM group_members WHERE kind = 'character' AND id = ?1
     UNION SELECT '' WHERE EXISTS (SELECT 1 FROM group_members WHERE kind <> 'character')`,
  ).bind(characterId).all<{ group_id: string }>();
  const groups = new Set(rows.results.map((r) => r.group_id));
  const admin = named(env, characterId) || groups.has(ADMINS);

  if (groups.delete("")) {
    try {
      const who = await affiliation(env.DB, characterId);
      const more = await env.DB.prepare(
        `SELECT group_id FROM group_members WHERE (kind = 'corporation' AND id = ?1) OR (kind = 'alliance' AND id = ?2)`,
      ).bind(who.corporation, who.alliance).all<{ group_id: string }>();
      for (const { group_id: id } of more.results) groups.add(id);
    } catch (e) {
      // ⚠️ An admin or a member by name needs no corporation to be let in, so EVE being away does
      // not keep them out. Anybody else is not guessed about.
      if (!(e instanceof AffiliationUnknown) || !(admin || groups.has(MEMBERS) || openToAll(env))) throw e;
    }
  }
  // ⚠️ A corporation can be a member, never an admin: whoever joined it would run the server.
  return { admin, member: admin || openToAll(env) || groups.has(MEMBERS), groups };
}

/** The caller's standing, worked out once a call at most. */
export async function standingOf(c: Context<AppEnv>): Promise<Standing> {
  let known = c.get("standing");
  if (!known) c.set("standing", known = await standing(c.env, c.get("caller").characterId));
  return known;
}
