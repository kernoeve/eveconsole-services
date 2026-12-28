// The live end of chat, and phones reaching their EVE Console, without Cloudflare: the few parts of a
// Durable Object that src/chat-hub.ts and src/relay.ts use, in the server's own process. The classes are
// the same ones.

import { WebSocketServer } from "ws";

/** One end of a connection: what is sent at one comes out at the other. */
class End {
  #heard = { message: [], close: [] };
  #kept = null;
  other;
  open = true;

  addEventListener(what, hear) { this.#heard[what]?.push(hear); }
  accept() {}
  send(data) {
    if (!this.open) throw new Error("This connection is closed.");
    this.other.hear("message", { data });
  }
  close(code = 1000, reason = "") {
    if (!this.open) return;
    this.open = this.other.open = false;
    this.other.hear("close", { code, reason });
  }
  hear(what, event) { for (const hear of this.#heard[what]) hear(event); }
  serializeAttachment(value) { this.#kept = structuredClone(value); }
  deserializeAttachment() { return this.#kept; }
}

globalThis.WebSocketPair ??= class {
  constructor() {
    this[0] = new End();
    this[1] = new End();
    this[0].other = this[1];
    this[1].other = this[0];
  }
};
globalThis.WebSocketRequestResponsePair ??= class { constructor(request, response) { Object.assign(this, { request, response }); } };

/** What the server's code is given as HUB or as RELAY: an object for each name it is asked for by. */
export function objectsOf(Class, env) {
  const known = new Map();
  return {
    idFromName: (name) => name,
    get: (name) => ({
      async fetch(url, init) {
        const one = known.get(name) ?? objectOf(Class, env);
        known.set(name, one);
        one.asked++;
        try { return await one.fetch(new Request(url, init)); }
        // ⚠️ Nobody connected and nobody being let in: anyone may ask for any name, and each would stay.
        finally { if (--one.asked === 0 && one.isEmpty()) known.delete(name); }
      },
    }),
  };
}

function objectOf(Class, env) {
  const all = new Map();   // The hub's end → its tags.
  let auto = null, hub;
  const ctx = {
    setWebSocketAutoResponse(pair) { auto = pair; },
    getWebSockets: (tag) => [...all].filter(([, tags]) => tag === undefined || tags.includes(tag)).map(([ws]) => ws),
    acceptWebSocket(ws, tags = []) {
      all.set(ws, tags);
      ws.addEventListener("message", ({ data }) => { if (data === auto?.request) ws.send(auto.response); else hub.webSocketMessage(ws, data); });
      // ⚠️ Off the list first, as it is there: whoever asks who is left must not count this one.
      ws.addEventListener("close", ({ code, reason }) => { all.delete(ws); hub.webSocketClose(ws, code, reason); });
    },
  };
  hub = new (class extends Class {
    // Node makes no 101 of its own. The one who asked finds the connection on the answer.
    answer(client) { return Object.assign(new Response(null), { webSocket: client }); }
    close(ws, code, why) { super.close(ws, code, why); all.delete(ws); }
  })(ctx, env);
  return { asked: 0, fetch: (request) => hub.fetch(request), isEmpty: () => all.size === 0 };
}

const BEAT = 30_000;

/** Takes the connections that ask to be one, once the server's code has said who they are. */
export function listen(server, answer, beat = BEAT) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65_536 });
  const refuse = async (socket, response) => {
    const body = Buffer.from(await response.arrayBuffer());
    const lines = [`HTTP/1.1 ${response.status} Refused`, "Connection: close", `Content-Type: ${response.headers.get("Content-Type") ?? "text/plain"}`, `Content-Length: ${body.length}`, "", ""];
    socket.end(Buffer.concat([Buffer.from(lines.join("\r\n")), body]));
  };

  server.on("upgrade", async (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    let response;
    try {
      response = await answer(request);
    } catch (e) {
      console.error(e);
      response = new Response("", { status: 500 });
    }
    const end = response.webSocket;
    if (!end) return refuse(socket, response);
    if (socket.destroyed) return end.close(1006, "gone");
    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.alive = true;
      end.addEventListener("message", ({ data }) => ws.send(data));
      end.addEventListener("close", ({ code, reason }) => ws.close(code, reason));
      ws.on("message", (data, binary) => { if (end.open) end.send(binary ? data.buffer.slice(data.byteOffset, data.byteOffset + data.length) : data.toString()); });
      ws.on("pong", () => (ws.alive = true));
      ws.on("close", (code) => end.close(code));
      ws.on("error", () => ws.terminate());
    });
  });

  // One whose computer went to sleep never says goodbye.
  const clock = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }, beat);
  return () => {
    clearInterval(clock);
    for (const ws of wss.clients) ws.terminate();
  };
}
