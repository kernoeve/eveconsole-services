// Pictures in chat. They are kept beside the image service's but never served by its address: only to
// somebody who may read the message a picture is in.

import { randomHex } from "./crypto";
import { dayOf, isoIn, nowIso } from "./db";
import type { ImageInfo } from "./image-format";

export const chatImageKey = (id: string): string => `c/${id}`;
export const CHAT_IMAGE_ID = /^[0-9a-f]{32}$/;

export interface ChatImage { id: string; type: string; size: number; width: number; height: number }

/** As the image service, a row before the bytes: what is left half way is cleared, not lost track of. */
export async function storeChatImage(
  db: D1Database, bucket: R2Bucket, characterId: number, bytes: Uint8Array, info: ImageInfo, most: { stored: number; perDay: number },
): Promise<ChatImage | "daily_limit" | "storage_limit"> {
  const id = randomHex(16), now = nowIso();
  const kept = await db.prepare(
    `INSERT INTO chat_images (id, character_id, type, size, width, height, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
     WHERE (SELECT COALESCE(SUM(size), 0) FROM chat_images WHERE character_id = ?2) + ?4 <= ?8
       AND (SELECT COUNT(*) FROM chat_images WHERE character_id = ?2 AND created_at >= ?9) < ?10`,
  ).bind(id, characterId, info.type, bytes.length, info.width, info.height, now, most.stored, dayOf(now), most.perDay).run();
  if (kept.meta.changes === 0) {
    const today = await db.prepare(`SELECT COUNT(*) AS n FROM chat_images WHERE character_id = ?1 AND created_at >= ?2`).bind(characterId, dayOf(now)).first<{ n: number }>();
    return today!.n >= most.perDay ? "daily_limit" : "storage_limit";
  }
  try {
    await bucket.put(chatImageKey(id), bytes, { httpMetadata: { contentType: info.type } });
  } catch (e) {
    await db.prepare(`DELETE FROM chat_images WHERE id = ?1`).bind(id).run();
    throw e;
  }
  return { id, type: info.type, size: bytes.length, width: info.width, height: info.height };
}

/** Whether these are this character's, and in no message yet. */
export async function looseImages(db: D1Database, characterId: number, ids: string[]): Promise<boolean> {
  if (ids.length === 0) return true;
  const found = await db.prepare(
    `SELECT COUNT(*) AS n FROM chat_images WHERE id IN (SELECT value FROM json_each(?1)) AND character_id = ?2 AND message_id IS NULL AND created_at > ?3`,
  ).bind(JSON.stringify(ids), characterId, isoIn(-80_000_000)).first<{ n: number }>();
  return found!.n === ids.length;
}

export async function serveChatImage(bucket: R2Bucket, id: string): Promise<Response | null> {
  const object = await bucket.get(chatImageKey(id));
  if (!object) return null;
  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
      "Content-Length": String(object.size),
      // ⚠️ Private: what is between here and the app must not keep it for others.
      "Cache-Control": "private, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
}
