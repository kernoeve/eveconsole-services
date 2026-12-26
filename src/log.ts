import type { Context } from "hono";
import { nowIso } from "./db";
import type { AppEnv } from "./env";

/** Writes down a decision, and which admin made it. No caller means the admin tool, by its token. */
export const log = (c: Context<AppEnv>, action: string, characterId: number | null, contentId: string | null, detail = "") =>
  c.env.DB.prepare(`INSERT INTO admin_log (at, action, character_id, content_id, detail, by_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
    .bind(nowIso(), action, characterId, contentId, detail, c.get("caller")?.characterId ?? null).run();
