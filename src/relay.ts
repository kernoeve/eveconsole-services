// A phone reaching the EVE Console it is paired with when it is not at home: both connect to here, and
// what one sends comes out at the other.
//
// ⚠️ What passes is the same TLS connection the two have at home, to the key the phone was shown on the
// PC's screen. This server has no part in it: it cannot read it, change it, or stand in for either end.
// It sees which EVE Console it is, who signed in for it, when, and how many bytes.
//
// An EVE Console is known by the hash of that key, and proves it holds it. A phone brings a word the PC
// gave it at home; only the words' hashes are told to this server, so a stranger does not even get to
// knock at the PC.
//
// On the wire. Between here and a phone every binary message is a piece of its connection, passed on as
// it is. On the PC's side each has the number of the phone's connection in front, four bytes, and a few
// short texts say what happens to them:
//   to the PC    {"open":7,"who":"…"}   {"closed":7}
//   from the PC  {"close":7}            {"phones":["…"]}

import { Hono } from "hono";
import { AffiliationUnknown, openToAll, standing } from "./access";
import { requireKey } from "./auth";
import { base64urlDecode } from "./crypto";
import { dayOf, nowIso } from "./db";
import type { AppEnv, Bindings } from "./env";
import { fail, secondsToNextUtcDay } from "./http";

const ROOM = /^[A-Za-z0-9_-]{43}$/;
const PHONE = /^[A-Za-z0-9_-]{22}$/;
/** What the PC may tell of has to fit in what a connection remembers. */
const MOST_PHONES = 40;
const MOST_CONNECTIONS = 12;
const MOST_ROOMS = 5;
const MOST_MESSAGE = 65_536;
const FRESH_SECONDS = 300;
const ASK_AGAIN_MS = 3_600_000;
const WRITE_EVERY = 1_048_576;
const DAY_BYTES = 209_715_200;

/** Another process of the same EVE Console answers now. */
export const REPLACED = 4002;
/** Signed out, banned, or no longer a member. */
export const NOT_ALLOWED = 4003;
/** The day's bytes are used up. */
export const USED_UP = 4005;
/** The other end is gone. */
export const GONE = 4004;

interface Host { role: "host"; room: string; id: number; key: string; phones: string[]; cap: number; day: string; used: number; unwritten: number; asked: number }
interface Phone { role: "phone"; n: number; who: string }

/** The Durable Object, one for each EVE Console. ⚠️ Its name and wrangler.jsonc's migration of it must stay as they are. */
export class RelayRoom {
  constructor(protected readonly ctx: DurableObjectState, protected readonly env: Bindings) {
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const asked = JSON.parse(request.headers.get("X-Relay")!) as Host | { role: "phone"; who: string };
    return asked.role === "host" ? this.host(asked) : this.phone(asked.who);
  }

  /** Node cannot make a 101, so it has its own. */
  protected answer(client: WebSocket): Response { return new Response(null, { status: 101, webSocket: client }); }

  private kept(ws: WebSocket): Host | Phone | null { return ws.deserializeAttachment() as Host | Phone | null; }

  /** ⚠️ Forgotten before it is closed: until the other end answers, a closed one is still in the list. */
  protected close(ws: WebSocket, code: number, why: string): void {
    ws.serializeAttachment(null);
    try { ws.close(code, why); } catch { /* Already gone, which is what was wanted. */ }
  }

  private hosting(): [WebSocket, Host] | null {
    for (const ws of this.ctx.getWebSockets("host")) {
      const kept = this.kept(ws);
      if (kept?.role === "host") return [ws, kept];
    }
    return null;
  }
  private phones(): [WebSocket, Phone][] {
    return this.ctx.getWebSockets("phone").map((ws) => [ws, this.kept(ws)] as [WebSocket, Phone | null]).filter((p): p is [WebSocket, Phone] => p[1]?.role === "phone");
  }

  private async host(who: Host): Promise<Response> {
    const before = this.hosting();
    if (before) {
      await this.write(...before);
      // ⚠️ A connection is with one process: what it was in the middle of, the next one knows nothing of.
      this.empty();
      this.close(before[0], REPLACED, "replaced");
      if (before[1].day === who.day) who.used = Math.max(who.used, before[1].used);
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], ["host"]);
    pair[1].serializeAttachment({ ...who, asked: Date.now() });
    return this.answer(pair[0]);
  }

  private phone(who: string): Response {
    const host = this.hosting();
    if (!host) return Response.json({ error: "not_there", message: "That EVE Console is not connected." }, { status: 404 });
    if (!host[1].phones.includes(who)) return Response.json({ error: "not_known", message: "That EVE Console does not know this phone." }, { status: 403 });
    const now = this.phones();
    if (now.length >= MOST_CONNECTIONS) return Response.json({ error: "too_many", message: "Too many connections at once." }, { status: 429 });

    let n: number;
    do n = crypto.getRandomValues(new Uint32Array(1))[0]; while (now.some(([, p]) => p.n === n));
    try { host[0].send(JSON.stringify({ open: n, who })); } catch { return Response.json({ error: "not_there", message: "That EVE Console is not connected." }, { status: 404 }); }

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], ["phone", `n${n}`]);
    pair[1].serializeAttachment({ role: "phone", n, who } satisfies Phone);
    return this.answer(pair[0]);
  }

  private empty(): void { for (const [ws] of this.phones()) this.close(ws, GONE, "gone"); }

  private at(n: number): WebSocket | undefined { return this.ctx.getWebSockets(`n${n}`).find((ws) => this.kept(ws)); }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const who = this.kept(ws);
    if (!who) return;
    if (typeof message === "string") { if (who.role === "host") this.told(ws, who, message); return; }
    if (message.byteLength > MOST_MESSAGE) { this.close(ws, 1009, "too big"); if (who.role === "phone") this.gone(who); return; }

    // ⚠️ Passed on before anything is waited for, or a later piece could overtake this one.
    const host = who.role === "host" ? [ws, who] as [WebSocket, Host] : this.hosting();
    if (!host) { this.close(ws, GONE, "gone"); return; }
    if (host[1].used + message.byteLength > host[1].cap && host[1].day === dayOf(nowIso())) { this.empty(); await this.write(...host); this.close(host[0], USED_UP, "used up"); return; }

    if (who.role === "host") {
      if (message.byteLength < 5) return;
      const to = new DataView(message).getUint32(0), phone = this.at(to);
      if (phone) try { phone.send(message.slice(4)); } catch { this.close(phone, GONE, "gone"); this.say(ws, { closed: to }); }
    } else {
      const passed = new Uint8Array(message.byteLength + 4);
      new DataView(passed.buffer).setUint32(0, who.n);
      passed.set(new Uint8Array(message), 4);
      try { host[0].send(passed); } catch { this.close(ws, GONE, "gone"); return; }
    }
    await this.count(host[0], host[1], message.byteLength);
  }

  private say(host: WebSocket, what: object): void { try { host.send(JSON.stringify(what)); } catch { /* Its own end is on the way. */ } }

  private told(ws: WebSocket, host: Host, text: string): void {
    let said: { close?: unknown; phones?: unknown };
    try { said = JSON.parse(text); } catch { return; }
    if (typeof said?.close === "number") { const phone = this.at(said.close); if (phone) this.close(phone, GONE, "gone"); }
    if (areWords(said?.phones)) {
      ws.serializeAttachment({ ...host, phones: said.phones });
      for (const [phone, p] of this.phones()) if (!said.phones.includes(p.who)) { this.close(phone, GONE, "gone"); this.say(ws, { closed: p.n }); }
    }
  }

  /** ⚠️ On the connection and not in here: asleep between messages, this forgets. */
  private async count(ws: WebSocket, host: Host, bytes: number): Promise<void> {
    const day = dayOf(nowIso());
    if (host.day !== day) Object.assign(host, { day, used: 0, unwritten: 0 });
    host.used += bytes;
    host.unwritten += bytes;
    const write = host.unwritten >= WRITE_EVERY, ask = Date.now() - host.asked > ASK_AGAIN_MS;
    const carried = host.unwritten;
    if (write) host.unwritten = 0;
    if (ask) host.asked = Date.now();
    ws.serializeAttachment(host);
    if (write) await this.put(host, carried);
    // A connection may stay for weeks, and a ban or a sign-out must not have to wait for its end.
    if (ask && !await this.stillAllowed(host)) { this.empty(); this.close(ws, NOT_ALLOWED, "not allowed"); }
  }

  private async stillAllowed(host: Host): Promise<boolean> {
    const row = await this.env.DB.prepare(
      `SELECT c.banned_at, c.banned_until FROM api_keys k JOIN characters c ON c.character_id = k.character_id WHERE k.key_hash = ?1`,
    ).bind(host.key).first<{ banned_at: string | null; banned_until: string | null }>();
    if (row === null || (row.banned_at !== null && (row.banned_until === null || row.banned_until > nowIso()))) return false;
    try { return openToAll(this.env) || (await standing(this.env, host.id)).member; }
    catch (e) { if (e instanceof AffiliationUnknown) return true; throw e; }   // EVE cannot say: asked again within the hour.
  }

  private async write(ws: WebSocket, host: Host): Promise<void> {
    if (host.unwritten === 0) return;
    const carried = host.unwritten;
    host.unwritten = 0;
    if (this.kept(ws)) ws.serializeAttachment(host);
    await this.put(host, carried);
  }

  private async put(host: Host, bytes: number): Promise<void> {
    try { await this.env.DB.prepare(`UPDATE relay_rooms SET bytes = CASE day WHEN ?2 THEN bytes ELSE 0 END + ?3, day = ?2 WHERE room = ?1`).bind(host.room, host.day, bytes).run(); }
    catch (e) { console.error("relay:", e); }
  }

  private gone(phone: Phone): void { const host = this.hosting(); if (host) this.say(host[0], { closed: phone.n }); }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const who = this.kept(ws);
    ws.serializeAttachment(null);
    if (who?.role === "phone") this.gone(who);
    else if (who) { this.empty(); await this.write(ws, who); }
  }
  webSocketError(ws: WebSocket): Promise<void> { return this.webSocketClose(ws); }
}

const areWords = (v: unknown): v is string[] => Array.isArray(v) && v.length <= MOST_PHONES && v.every((w) => typeof w === "string" && PHONE.test(w));

const stub = (env: Bindings, room: string) => env.RELAY!.get(env.RELAY!.idFromName(room));
const enter = (env: Bindings, room: string, as: object): Promise<Response> =>
  stub(env, room).fetch("https://relay/", { headers: { Upgrade: "websocket", "X-Relay": JSON.stringify(as) } });

const base64url = (bytes: ArrayBuffer): string => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** What an EVE Console signs to show that a room is its own: for this server only, and only now. */
export const toSign = (host: string, room: string, time: number): string => `eveconsole-relay\n${host}\n${room}\n${time}`;

export const relayOn = (env: Bindings): boolean => env.RELAY !== undefined && env.PHONE_RELAY !== "off";

export const relay = new Hono<AppEnv>();

relay.use("*", async (c, next) => {
  if (!relayOn(c.env)) return fail(c, 404, "relay_off", "This server does not connect phones.");
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") return fail(c, 400, "bad_request", "This is a WebSocket.");
  return next();
});

/** An EVE Console, waiting for its phones. */
relay.get("/", requireKey, async (c) => {
  const caller = c.get("caller"), now = nowIso(), day = dayOf(now);
  const time = Number(c.req.header("X-Relay-Time")), phones = (c.req.header("X-Relay-Phones") ?? "").split(",").filter((p) => p !== "");
  let room = "", good = false;
  try {
    const key = base64urlDecode(c.req.header("X-Relay-Key") ?? "");
    room = base64url(await crypto.subtle.digest("SHA-256", key));
    good = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, await crypto.subtle.importKey("spki", key, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]),
      base64urlDecode(c.req.header("X-Relay-Signature") ?? ""), new TextEncoder().encode(toSign(c.env.API_HOST, room, time)));
  } catch { /* Not a key, or not a signature. */ }
  if (!good || !areWords(phones)) return fail(c, 400, "bad_request", "Send the key, and what was signed with it.");
  if (!Number.isInteger(time) || Math.abs(Date.parse(now) / 1000 - time) > FRESH_SECONDS) return fail(c, 400, "wrong_clock", "The clock of that computer is wrong.");

  const others = await c.env.DB.prepare(`SELECT COUNT(*) AS rooms, COALESCE(SUM(bytes), 0) AS bytes FROM relay_rooms WHERE character_id = ?1 AND day = ?2 AND room <> ?3`)
    .bind(caller.characterId, day, room).first<{ rooms: number; bytes: number }>();
  const own = await c.env.DB.prepare(`SELECT bytes FROM relay_rooms WHERE room = ?1 AND day = ?2`).bind(room, day).first<{ bytes: number }>();
  if (others!.rooms >= MOST_ROOMS) return fail(c, 429, "too_many", "Too many EVE Consoles for one character today.");
  const cap = Number(c.env.MAX_RELAY_BYTES_PER_DAY ?? DAY_BYTES) - others!.bytes;
  if ((own?.bytes ?? 0) >= cap) { c.header("Retry-After", String(secondsToNextUtcDay())); return fail(c, 429, "daily_limit", "As much as can go through this server in a day has."); }

  await c.env.DB.prepare(`INSERT INTO relay_rooms (room, character_id, day) VALUES (?1, ?2, ?3)
    ON CONFLICT (room) DO UPDATE SET character_id = ?2, bytes = CASE day WHEN ?3 THEN bytes ELSE 0 END, day = ?3 WHERE character_id <> ?2 OR day <> ?3`).bind(room, caller.characterId, day).run();
  return enter(c.env, room, { role: "host", room, id: caller.characterId, key: caller.keyHash, phones, cap, day, used: own?.bytes ?? 0, unwritten: 0, asked: 0 } satisfies Host);
});

/** A phone. Nobody signs in here: the word its EVE Console gave it is what lets it in. */
relay.get("/:room", async (c) => {
  const word = (c.req.header("Authorization") ?? "").replace(/^Bearer /, "").trim(), room = c.req.param("room");
  if (!ROOM.test(room) || !ROOM.test(word)) return fail(c, 400, "bad_request", "Send which EVE Console, and the word it gave.");
  const hash = await crypto.subtle.digest("SHA-256", base64urlDecode(word));
  return enter(c.env, room, { role: "phone", who: base64url(hash.slice(0, 16)) });
});

/** Rooms nobody has come to for a month. */
export async function purgeRooms(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM relay_rooms WHERE day < ?1`).bind(dayOf(new Date(Date.now() - 31 * 86_400_000).toISOString())).run();
}
