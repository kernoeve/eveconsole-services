// The live end of chat: who is connected, and handing each of them what has just happened.
//
// Everything is kept by the calls in chat.ts. This holds nothing but connections, so losing it loses
// no message: an app that comes back asks for everything since the last it had. On Cloudflare it is
// one Durable Object, asleep between messages; in a container the same class runs in the server's own
// process (node/hub.mjs).
//
// ⚠️ A connection remembers which channels it may read from when it was made, and for an hour at most.
// After that it is ended instead of being given anything, and the app connects again. EVE's word on who
// is in which corporation is up to an hour old by then, so somebody who has left one may hear it for two.

import type { Bindings } from "./env";

/** Who a connection is, worked out before it gets here. */
export interface Listener {
  id: number;
  key: string;
  channels: string[];
  /** Whether people here are told who is connected. */
  shows: boolean;
  /** Told of what waits for an admin. */
  admin: boolean;
}
interface Kept extends Listener { at: number }

/** Who something is for: the readers of a channel, some characters, the admins, or everybody. */
export type For = { channel: string } | { characters: number[] } | "admins" | "all";

const RENEW_MS = 3_600_000;
const MOST_EACH = 10;

/** Connect again, now: what may be read here has changed, or has to be asked again. */
export const RENEW = 4001;
/** Do not come back with this key. */
export const ENDED = 4003;

type Order =
  | { do: "tell"; to: For; event: object }
  | { do: "renew"; character?: number }
  | { do: "end"; characters?: number[]; keys?: string[] }
  | { do: "online" };

/** The Durable Object. ⚠️ Its name and wrangler.jsonc's migration of it must stay as they are. */
export class ChatHub {
  constructor(protected readonly ctx: DurableObjectState) {
    // Answered without waking it.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") === "websocket") return this.connect(JSON.parse(request.headers.get("X-Listener")!) as Listener);
    const order = await request.json<Order>();
    switch (order.do) {
      case "tell": this.tell(order.to, order.event); break;
      case "renew": for (const ws of this.ctx.getWebSockets(order.character === undefined ? undefined : String(order.character))) this.close(ws, RENEW, "renew"); break;
      case "end":
        for (const ws of this.ctx.getWebSockets()) {
          const who = this.who(ws);
          if (who && (order.characters?.includes(who.id) || order.keys?.includes(who.key))) this.close(ws, ENDED, "ended");
        }
        break;
      case "online": return Response.json([...this.online()]);
    }
    return Response.json({});
  }

  private who(ws: WebSocket): Kept | null { return ws.deserializeAttachment() as Kept | null; }

  /** ⚠️ Forgotten before it is closed: until the other end answers, a closed one is still in the list. */
  private close(ws: WebSocket, code: number, why: string): void {
    const who = this.who(ws);
    ws.serializeAttachment(null);
    try { ws.close(code, why); } catch { /* Already gone, which is what was wanted. */ }
    if (who && code !== RENEW) this.left(who);
  }

  private online(): Set<number> {
    return new Set(this.ctx.getWebSockets().map((ws) => this.who(ws)?.id).filter((id) => id !== undefined));
  }

  private connect(who: Listener): Response {
    const already = this.ctx.getWebSockets(String(who.id)).filter((ws) => this.who(ws));
    for (const ws of already.sort((a, b) => this.who(a)!.at - this.who(b)!.at).slice(0, Math.max(0, already.length - MOST_EACH + 1))) this.close(ws, ENDED, "too many");

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [String(who.id)]);
    pair[1].serializeAttachment({ ...who, at: Date.now() } satisfies Kept);
    if (already.length === 0) this.presence(who, true);
    return this.answer(pair[0]);
  }

  /** Node cannot make a 101, so it has its own. */
  protected answer(client: WebSocket): Response { return new Response(null, { status: 101, webSocket: client }); }

  private tell(to: For, event: object): void {
    const text = JSON.stringify(event), old = Date.now() - RENEW_MS;
    const those = typeof to === "object" && "characters" in to ? to.characters.flatMap((id) => this.ctx.getWebSockets(String(id))) : this.ctx.getWebSockets();
    for (const ws of those) {
      const who = this.who(ws);
      if (!who || (to === "admins" && !who.admin) || (typeof to === "object" && "channel" in to && !who.channels.includes(to.channel))) continue;
      if (who.at < old) { this.close(ws, RENEW, "renew"); continue; }
      try { ws.send(text); } catch { this.close(ws, RENEW, "renew"); }
    }
  }

  private presence(who: Kept | Listener, online: boolean): void {
    if (who.shows) this.tell("all", { type: "presence", characterId: who.id, online });
  }

  /** The last of somebody's connections has gone. */
  private left(who: Kept): void {
    if (!this.ctx.getWebSockets(String(who.id)).some((ws) => this.who(ws))) this.presence(who, false);
  }

  webSocketClose(ws: WebSocket): void {
    const who = this.who(ws);
    ws.serializeAttachment(null);
    if (who) this.left(who);
  }
  webSocketError(ws: WebSocket): void { this.webSocketClose(ws); }
  /** Everything an app does is a call; it says nothing here. */
  webSocketMessage(): void {}
}

const stub = (env: Bindings) => env.HUB!.get(env.HUB!.idFromName("chat"));
const order = (env: Bindings, what: Order) => stub(env).fetch("https://hub/", { method: "POST", body: JSON.stringify(what) });

/** ⚠️ Never fails what it is about: the message is kept, and whoever misses this catches up. */
async function quietly(env: Bindings, what: Order): Promise<void> {
  if (!env.HUB) return;
  try { await order(env, what); } catch (e) { console.error("chat hub:", e); }
}

export const tell = (env: Bindings, to: For, event: object): Promise<void> => quietly(env, { do: "tell", to, event });
/** What somebody may read has changed, so everybody connects again. */
export async function renewAll(env: Bindings): Promise<void> {
  // ⚠️ Before the word goes out: whoever is connecting just now finds by this that they were let in by the old rules.
  await env.DB.prepare(`UPDATE chat_state SET rights = rights + 1`).run();
  await quietly(env, { do: "renew" });
}
export const renewCharacter = (env: Bindings, id: number): Promise<void> => quietly(env, { do: "renew", character: id });
/** Many messages have changed at once: everybody asks which, for themselves. */
export const tellChanged = (env: Bindings): Promise<void> => tell(env, "all", { type: "changed" });
export const endCharacter = (env: Bindings, id: number): Promise<void> => quietly(env, { do: "end", characters: [id] });
export const endKeys = async (env: Bindings, keys: string[]): Promise<void> => { if (keys.length > 0) await quietly(env, { do: "end", keys }); };

export async function onlineNow(env: Bindings): Promise<number[]> {
  try { return await (await order(env, { do: "online" })).json<number[]>(); } catch (e) { console.error("chat hub:", e); return []; }
}

export const connect = (env: Bindings, who: Listener): Promise<Response> =>
  stub(env).fetch("https://hub/", { headers: { Upgrade: "websocket", "X-Listener": JSON.stringify(who) } });
