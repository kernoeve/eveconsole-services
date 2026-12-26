// The small picture a link is listed with: the icon of the site it goes to.
//
// The app that adds the link reads it from the site and sends it here: this service never fetches
// anything from an address somebody typed.

import { bytesToHex } from "./crypto";
import { nowIso } from "./db";
import { inspectImage } from "./image-format";

const MAX_BYTES = 8_000;
const MAX_SIDE = 64;

/** The picture's bytes in base64, as they are kept, or null when it is not a small PNG. */
export function linkIcon(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_BYTES * 2) return null;
  let binary: string;
  try { binary = atob(value); } catch { return null; }
  if (binary.length > MAX_BYTES) return null;
  const info = inspectImage(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
  return info?.type === "image/png" && info.width <= MAX_SIDE && info.height <= MAX_SIDE ? btoa(binary) : null;
}

/** Gives a link its icon, or with null takes it away. */
export async function setLinkIcon(db: D1Database, contentId: string, png: string | null): Promise<void> {
  if (png === null) {
    await db.prepare(`UPDATE content SET icon = NULL WHERE id = ?1`).bind(contentId).run();
    return;
  }
  const id = bytesToHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(png))).slice(0, 32);
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO link_icons (id, png, created_at) VALUES (?1, ?2, ?3)`).bind(id, png, nowIso()),
    db.prepare(`UPDATE content SET icon = ?2 WHERE id = ?1`).bind(contentId, id),
  ]);
}

/** The pictures these pieces are shown with, each once, by id. */
export async function iconsOf(db: D1Database, rows: { icon: string | null }[]): Promise<Record<string, string>> {
  const ids = [...new Set(rows.flatMap((r) => r.icon ?? []))];
  if (ids.length === 0) return {};
  const found = await db.prepare(`SELECT id, png FROM link_icons WHERE id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(ids)).all<{ id: string; png: string }>();
  return Object.fromEntries(found.results.map((r) => [r.id, r.png]));
}

/** Deletes the pictures nothing shows any more. */
export const purgeIcons = (db: D1Database) =>
  db.prepare(`DELETE FROM link_icons WHERE NOT EXISTS (SELECT 1 FROM content WHERE content.icon = link_icons.id)`).run();
