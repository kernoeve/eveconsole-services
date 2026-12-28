// A phone and its EVE Console meeting here: who is let in, that what is sent comes out as it went in,
// and what happens when either goes.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { API, b64b, bearer, call, CALLED, DESCRIBED, signedIn } from "./helpers";
import { purgeRooms, toSign } from "../src/relay";

type Heard = string | number[] | { closed: number };
interface Line { status: number; ws: WebSocket; heard: Heard[]; send: (d: string | Uint8Array) => void }

async function open(path: string, headers: Record<string, string>, settings: object = {}): Promise<Line> {
  const r = await app.request(`${API}${path}`, { headers: { Upgrade: "websocket", ...headers } }, { ...env, ...settings }) as Response & { webSocket?: WebSocket };
  const heard: Heard[] = [];
  if (!r.webSocket) return { status: r.status, heard, ws: null as unknown as WebSocket, send: () => {} };
  const ws = r.webSocket;
  ws.accept();
  ws.addEventListener("message", (e: MessageEvent) => void heard.push(typeof e.data === "string" ? e.data : [...new Uint8Array(e.data)]));
  ws.addEventListener("close", (e: CloseEvent) => void heard.push({ closed: e.code }));
  return { status: 101, ws, heard, send: (d) => ws.send(typeof d === "string" ? d : d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer) };
}

interface Pc { room: string; headers: (phones: string[], over?: { time?: number; host?: string }) => Promise<Record<string, string>> }
async function pc(): Promise<Pc> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const spki = await crypto.subtle.exportKey("spki", pair.publicKey) as ArrayBuffer;
  const room = b64b(await crypto.subtle.digest("SHA-256", spki));
  return {
    room,
    async headers(phones, { time = Math.floor(Date.now() / 1000), host = "api.test" } = {}) {
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(toSign(host, room, time)));
      return { "X-Relay-Key": b64b(spki), "X-Relay-Time": String(time), "X-Relay-Signature": b64b(signature), "X-Relay-Phones": phones.join(",") };
    },
  };
}
async function word(n: number): Promise<{ word: string; hash: string }> {
  const bytes = new Uint8Array(32).fill(n);
  return { word: b64b(bytes.buffer as ArrayBuffer), hash: b64b((await crypto.subtle.digest("SHA-256", bytes)).slice(0, 16)) };
}
const framed = (n: number, ...bytes: number[]) => { const f = new Uint8Array(4 + bytes.length); new DataView(f.buffer).setUint32(0, n); f.set(bytes, 4); return f; };
const opened = (line: Line) => line.heard.filter((h): h is string => typeof h === "string").map((h) => JSON.parse(h)).filter((h) => h.open !== undefined) as { open: number; who: string }[];

let mine: Record<string, string>, one: { word: string; hash: string }, two: { word: string; hash: string };
beforeAll(async () => {
  one = await word(1);
  two = await word(2);
});
// Somebody else each time: how many EVE Consoles one character may have in a day is a limit of its own.
let someone = 9200;
beforeEach(async () => { mine = bearer(await signedIn(someone++)); });

describe("an EVE Console waiting for its phones", () => {
  it("is let in only signed in, and with what its key has signed for here and now", async () => {
    const a = await pc(), b = await pc(), good = await a.headers([one.hash]);
    expect((await open("/v1/relay", good)).status).toBe(401);
    expect((await open("/v1/relay", mine)).status).toBe(400);
    expect((await open("/v1/relay", { ...mine, ...await a.headers([]), "X-Relay-Key": (await b.headers([]))["X-Relay-Key"] })).status).toBe(400);
    expect((await open("/v1/relay", { ...mine, ...await a.headers([], { host: "other.test" }) })).status).toBe(400);
    expect((await open("/v1/relay", { ...mine, ...await a.headers([], { time: Math.floor(Date.now() / 1000) - 900 }) })).status).toBe(400);
    expect((await open("/v1/relay", { ...mine, ...good, "X-Relay-Phones": "nonsense" })).status).toBe(400);
    expect((await open("/v1/relay", { ...mine, ...good })).status).toBe(101);
    expect((await call(`${API}/v1/relay`, { headers: mine })).status).toBe(400);
  });

  it("is not connected by a server that has it off, and the server says which it is", async () => {
    const a = await pc();
    expect((await open("/v1/relay", { ...mine, ...await a.headers([]) }, { PHONE_RELAY: "off" })).status).toBe(404);
    expect(await (await call(`${API}/v1/server`, {}, { PHONE_RELAY: "off" })).json()).toMatchObject({ relay: false });
    expect(await (await call(`${API}/v1/server`)).json()).toMatchObject({ relay: true });
  });

  it("gives way to another process of the same one", async () => {
    const a = await pc(), first = await open("/v1/relay", { ...mine, ...await a.headers([one.hash]) });
    const phone = await open(`/v1/relay/${a.room}`, bearer(one.word));
    const second = await open("/v1/relay", { ...mine, ...await a.headers([one.hash]) });
    await vi.waitFor(() => expect(first.heard.at(-1)).toEqual({ closed: 4002 }));
    await vi.waitFor(() => expect(phone.heard.at(-1)).toEqual({ closed: 4004 }));
    expect((await open(`/v1/relay/${a.room}`, bearer(one.word))).status).toBe(101);
    await vi.waitFor(() => expect(opened(second)).toHaveLength(1));
  });
});

describe("a phone", () => {
  it("is let in by the word its EVE Console gave it, and by nothing else", async () => {
    const a = await pc();
    expect((await call(`${API}/v1/relay/${a.room}`, { headers: { Upgrade: "websocket", ...bearer(one.word) } })).status).toBe(404);
    const host = await open("/v1/relay", { ...mine, ...await a.headers([one.hash]) });
    expect((await call(`${API}/v1/relay/${a.room}`, { headers: { Upgrade: "websocket", ...bearer(two.word) } })).status).toBe(403);
    expect((await call(`${API}/v1/relay/${a.room}`, { headers: { Upgrade: "websocket" } })).status).toBe(400);
    expect((await call(`${API}/v1/relay/short`, { headers: { Upgrade: "websocket", ...bearer(one.word) } })).status).toBe(400);
    expect(host.heard).toEqual([]);

    // Told of another meanwhile, and then of the first one no longer.
    host.send(JSON.stringify({ phones: [one.hash, two.hash] }));
    await vi.waitFor(async () => expect((await open(`/v1/relay/${a.room}`, bearer(two.word))).status).toBe(101));
    const phone = await open(`/v1/relay/${a.room}`, bearer(one.word));
    expect(phone.status).toBe(101);
    host.send(JSON.stringify({ phones: [two.hash] }));
    await vi.waitFor(() => expect(phone.heard.at(-1)).toEqual({ closed: 4004 }));
    expect((await open(`/v1/relay/${a.room}`, bearer(one.word))).status).toBe(403);
  });

  it("and the PC each hear what the other sent, byte for byte and in order", async () => {
    const a = await pc(), host = await open("/v1/relay", { ...mine, ...await a.headers([one.hash, two.hash]) });
    const p1 = await open(`/v1/relay/${a.room}`, bearer(one.word)), p2 = await open(`/v1/relay/${a.room}`, bearer(two.word));
    await vi.waitFor(() => expect(opened(host)).toHaveLength(2));
    const [n1, n2] = [one, two].map((w) => opened(host).find((o) => o.who === w.hash)!.open);

    for (let i = 0; i < 20; i++) { p1.send(new Uint8Array([0, 255, i])); p2.send(new Uint8Array([i])); }
    await vi.waitFor(() => expect(host.heard.filter(Array.isArray)).toHaveLength(40));
    expect(host.heard.filter((h) => Array.isArray(h) && h.length === 7)).toEqual([...Array(20).keys()].map((i) => [...framed(n1, 0, 255, i)]));

    for (let i = 0; i < 20; i++) host.send(framed(i % 2 ? n1 : n2, i, 9));
    await vi.waitFor(() => expect(p1.heard).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19].map((i) => [i, 9])));
    await vi.waitFor(() => expect(p2.heard).toHaveLength(10));
  });

  it("and the PC are told when the other hangs up", async () => {
    const a = await pc(), host = await open("/v1/relay", { ...mine, ...await a.headers([one.hash]) });
    const p1 = await open(`/v1/relay/${a.room}`, bearer(one.word)), p2 = await open(`/v1/relay/${a.room}`, bearer(one.word));
    await vi.waitFor(() => expect(opened(host)).toHaveLength(2));
    p1.ws.close(1000);
    await vi.waitFor(() => expect(host.heard.at(-1)).toBe(JSON.stringify({ closed: opened(host)[0].open })));
    host.send(JSON.stringify({ close: opened(host)[1].open }));
    await vi.waitFor(() => expect(p2.heard.at(-1)).toEqual({ closed: 4004 }));

    const p3 = await open(`/v1/relay/${a.room}`, bearer(one.word));
    host.ws.close(1000);
    await vi.waitFor(() => expect(p3.heard.at(-1)).toEqual({ closed: 4004 }));
    expect((await open(`/v1/relay/${a.room}`, bearer(one.word))).status).toBe(404);
  });

  it("cannot open connections without end, nor send more at once than there is room for", async () => {
    const a = await pc(), host = await open("/v1/relay", { ...mine, ...await a.headers([one.hash]) });
    const all: Line[] = [];
    for (let i = 0; i < 12; i++) all.push(await open(`/v1/relay/${a.room}`, bearer(one.word)));
    expect(all.map((p) => p.status)).toEqual(all.map(() => 101));
    expect((await open(`/v1/relay/${a.room}`, bearer(one.word))).status).toBe(429);
    all[0].send(new Uint8Array(70_000));
    await vi.waitFor(() => expect(all[0].heard.at(-1)).toEqual({ closed: 1009 }));
    await vi.waitFor(() => expect(host.heard.at(-1)).toBe(JSON.stringify({ closed: opened(host)[0].open })));
  });
});

describe("what a day may carry", () => {
  it("is counted for the character, and is the end of it when it is reached", async () => {
    const other = bearer(await signedIn(9102)), a = await pc(), b = await pc();
    const host = await open("/v1/relay", { ...other, ...await a.headers([one.hash]) });
    const phone = await open(`/v1/relay/${a.room}`, bearer(one.word));
    for (let i = 0; i < 4; i++) phone.send(new Uint8Array(60_000));
    await vi.waitFor(() => expect(host.heard.filter(Array.isArray)).toHaveLength(4));
    phone.send(new Uint8Array(61_000));
    await vi.waitFor(() => expect(host.heard.at(-1)).toEqual({ closed: 4005 }));
    await vi.waitFor(() => expect(phone.heard.at(-1)).toEqual({ closed: 4004 }));

    // Kept, for whichever process comes next and for another of the same character's.
    const row = await env.DB.prepare(`SELECT character_id, bytes FROM relay_rooms WHERE room = ?1`).bind(a.room).first<{ character_id: number; bytes: number }>();
    expect(row).toEqual({ character_id: 9102, bytes: 240_000 });
    await env.DB.prepare(`UPDATE relay_rooms SET bytes = 300000 WHERE room = ?1`).bind(a.room).run();
    expect((await open("/v1/relay", { ...other, ...await a.headers([one.hash]) })).status).toBe(429);
    expect((await open("/v1/relay", { ...other, ...await b.headers([one.hash]) })).status).toBe(429);

    await env.DB.prepare(`UPDATE relay_rooms SET day = '2020-01-01' WHERE room = ?1`).bind(a.room).run();
    expect((await open("/v1/relay", { ...other, ...await a.headers([one.hash]) })).status).toBe(101);
    await env.DB.prepare(`UPDATE relay_rooms SET day = '2020-01-01' WHERE room = ?1`).bind(a.room).run();
    await purgeRooms(env.DB);
    expect(await env.DB.prepare(`SELECT 1 FROM relay_rooms WHERE room = ?1`).bind(a.room).first()).toBeNull();
  });

  it("goes for a handful of EVE Consoles and not for any number", async () => {
    const other = bearer(await signedIn(9103));
    for (let i = 0; i < 5; i++) expect((await open("/v1/relay", { ...other, ...await (await pc()).headers([]) })).status).toBe(101);
    expect((await open("/v1/relay", { ...other, ...await (await pc()).headers([]) })).status).toBe(429);
  });

  it("ends within the hour for somebody signed out", async () => {
    const other = await signedIn(9104), a = await pc();
    const host = await open("/v1/relay", { ...bearer(other), ...await a.headers([one.hash]) });
    const phone = await open(`/v1/relay/${a.room}`, bearer(one.word));
    await call(`${API}/v1/auth/sign-out`, { method: "POST", headers: bearer(other) });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 3_700_000);
    try {
      phone.send(new Uint8Array([1]));
      await vi.waitFor(() => expect(host.heard.at(-1)).toEqual({ closed: 4003 }));
      await vi.waitFor(() => expect(phone.heard.at(-1)).toEqual({ closed: 4004 }));
    } finally { clock.mockRestore(); }
  });
});

afterAll(() => {
  const here = DESCRIBED.filter((d) => /\/v1\/relay/.test(d));
  expect(here.filter((d) => !CALLED.has(d)), "calls in openapi.yaml no test makes").toEqual([]);
});
