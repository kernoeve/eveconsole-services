import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import worker, { app } from "../src/index";
import { ADMIN, affiliations, API, bearer, call, CALLED, claimsFor, DESCRIBED, jwt, signedIn } from "./helpers";
import { inPace } from "../src/pace";

const MEMBERS_ONLY = { SIGN_IN: undefined };
type Who = string | typeof ADMIN;
const ask = (who: Who, method: string, path: string, body?: unknown, settings = {}) =>
  call(`${API}/v1/${path}`, { method, headers: typeof who === "string" ? bearer(who) : who, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, settings);
const chat = (who: Who, method: string, path: string, body?: unknown, settings = {}) => ask(who, method, `chat${path && `/${path}`}`, body, settings);
const refusal = async (r: Promise<Response>) => { const a = await r; return [a.status, (await a.json<any>()).error]; };
const good = async (r: Promise<Response>) => { const a = await r; expect(a.status, await a.clone().text()).toBeLessThan(300); return a.json<any>(); };

const channel = (over: object = {}) => good(chat(ADMIN, "POST", "channels", { name: "general", ...over }));
let sent = 0;
const say = (who: string, ch: { id: string }, body: string, over: object = {}) => chat(who, "POST", `channels/${ch.id}/messages`, { clientId: `client-${++sent}`, body, ...over });
const said = (who: string, ch: { id: string }, body: string, over: object = {}) => good(say(who, ch, body, over));
const read = async (who: string, ch: { id: string }, query = "") => (await good(chat(who, "GET", `channels/${ch.id}/messages${query}`)));
const state = (who: string) => good(chat(who, "GET", ""));
const direct = (who: string, id: number) => good(chat(who, "POST", "directs", { characterId: id }));

/** A live connection, and what has come over it. */
async function live(key: string, settings = {}) {
  const r = await app.request(`${API}/v1/chat/socket`, { headers: { ...bearer(key), Upgrade: "websocket" } }, { ...env, ...settings }) as Response & { webSocket?: WebSocket };
  CALLED.add("GET /v1/chat/socket");
  if (!r.webSocket) return { status: r.status, heard: [] as any[], closed: null as number | null, ws: null as unknown as WebSocket };
  const it = { status: 101, heard: [] as any[], closed: null as number | null, ws: r.webSocket };
  it.ws.accept();
  it.ws.addEventListener("message", (e) => { it.heard.push(e.data === "pong" ? "pong" : JSON.parse(String(e.data))); });
  it.ws.addEventListener("close", (e) => { it.closed = e.code; });
  return it;
}
const until = (what: () => boolean) => vi.waitFor(() => { if (!what()) throw new Error("not yet"); }, { timeout: 2000, interval: 5 });

const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const upload = (key: string, bytes: Uint8Array = PNG) => call(`${API}/v1/chat/images`, { method: "POST", headers: bearer(key), body: bytes });

const TABLES = ["channels", "messages", "versions", "images", "reactions", "mentions", "reads", "follows", "blocks", "mutes", "reports"];
beforeEach(async () => {
  await env.DB.batch([...TABLES.map((t) => `chat_${t}`), "group_members", "post_days"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.prepare(`DELETE FROM groups WHERE id NOT IN ('admins', 'members')`).run();
  await env.DB.prepare(`UPDATE chat_state SET enabled = 1, directs = 1, show_online = NULL, keep_days = 365`).run();
  affiliations.clear();
});

describe("channels", () => {
  it("are made by admins, and anybody else is told no", async () => {
    const key = await signedIn(41001);
    expect(await refusal(chat(key, "POST", "channels", { name: "mine" }))).toEqual([403, "not_admin"]);
    const made = await channel({ topic: " About \n things " });
    expect(made).toMatchObject({ name: "general", topic: "About things", mayPost: true, rules: { read: "everyone", post: "everyone" } });
    for (const bad of [{ name: "" }, { name: "x", read: "some" }, { name: "x", readGroups: ["f".repeat(32)] }, { name: "x", slowSeconds: -1 }, { name: "x", openThreads: 1 }, { name: "x", position: 0.5 }, { name: "x", topic: 3 }])
      expect(await refusal(chat(ADMIN, "POST", "channels", bad))).toEqual([400, "bad_request"]);
    expect((await good(chat(ADMIN, "PUT", `channels/${made.id}`, { name: "talk" })))).toMatchObject({ name: "talk", topic: "About things" });
    const mine = (await state(key)).channels;
    expect(mine).toMatchObject([{ id: made.id, name: "talk", rules: null, unread: 0 }]);
    await good(chat(ADMIN, "DELETE", `channels/${made.id}`));
    expect((await state(key)).channels).toEqual([]);
    expect(await refusal(chat(key, "GET", `channels/${made.id}/messages`))).toEqual([404, "not_found"]);
    expect(await refusal(chat(ADMIN, "PUT", `channels/${made.id}`, { name: "x" }))).toEqual([404, "not_found"]);
  });

  it("are not there for whoever may not read them, in any call", async () => {
    const group = await good(ask(ADMIN, "POST", "groups", { name: "Pilots", members: [{ kind: "corporation", id: 98000001 }] }));
    affiliations.set(41010, [98000001]).set(41011, [98000002]);
    const inside = await signedIn(41010), outside = await signedIn(41011);
    const ch = await channel({ read: "groups", readGroups: [group.id] });
    const m = await said(inside, ch, "secret");
    expect((await state(outside)).channels).toEqual([]);
    for (const [method, path, body] of [
      ["GET", `channels/${ch.id}/messages`], ["POST", `channels/${ch.id}/messages`, { clientId: "abcdefgh", body: "x" }], ["PUT", `channels/${ch.id}/read`, { messageId: 1 }],
      ["POST", `channels/${ch.id}/typing`, {}], ["PUT", `messages/${m.id}/reactions`, { emoji: "👍", on: true }], ["PUT", `messages/${m.id}`, { body: "x" }],
      ["DELETE", `messages/${m.id}`], ["POST", `messages/${m.id}/report`, { reason: "spam" }], ["PUT", `messages/${m.id}/read`, { messageId: 1 }],
    ] as const) expect(await refusal(chat(outside, method, path, body)), `${method} ${path}`).toEqual([404, "not_found"]);
    expect((await good(chat(outside, "GET", "changes?since=0"))).messages).toEqual([]);
    expect(await refusal(ask(ADMIN, "DELETE", `groups/${group.id}`))).toEqual([409, "in_use"]);

    await chat(ADMIN, "PUT", `channels/${ch.id}`, { read: "everyone", readGroups: [] });
    await good(ask(ADMIN, "DELETE", `groups/${group.id}`));
    expect((await read(outside, ch)).messages).toHaveLength(1);
  });

  it("can be for reading, with answers in threads or without", async () => {
    const ch = await channel({ post: "admins" }), key = await signedIn(41020);
    await ask(ADMIN, "PUT", "groups/admins", { members: [{ kind: "character", id: 41021 }] });
    const boss = await signedIn(41021), root = await said(boss, ch, "News");
    expect(await refusal(say(key, ch, "hi"))).toEqual([403, "read_only"]);
    expect(await refusal(say(key, ch, "hi", { threadId: root.id }))).toEqual([403, "read_only"]);
    await chat(ADMIN, "PUT", `channels/${ch.id}`, { openThreads: true });
    await said(key, ch, "a question", { threadId: root.id });
    expect(await refusal(say(key, ch, "hi", { threadId: root.id, alsoInChannel: true }))).toEqual([403, "read_only"]);
  });
});

describe("messages", () => {
  it("are kept once, in order, a page at a time", async () => {
    const ch = await channel(), key = await signedIn(41030);
    const first = await said(key, ch, " hello\u202e ", { clientId: "same-one" });
    expect(first).toMatchObject({ body: "hello", author: { id: 41030, name: "Pilot 41030" }, threadId: null, shown: true, replies: 0, removedBy: null });
    const again = await say(key, ch, "hello", { clientId: "same-one" });
    expect([again.status, (await again.json<any>()).id]).toEqual([200, first.id]);
    for (const n of [2, 3, 4]) await said(key, ch, `${n}`);
    const end = await read(key, ch, "?limit=2");
    expect([end.messages.map((m: any) => m.body), end.more]).toEqual([["3", "4"], true]);
    const before = await read(key, ch, `?limit=5&before=${end.messages[0].id}`);
    expect([before.messages.map((m: any) => m.body), before.more]).toEqual([["hello", "2"], false]);
    expect((await read(key, ch, `?after=${end.messages[0].id}`)).messages.map((m: any) => m.body)).toEqual(["4"]);
    expect(await refusal(chat(key, "GET", `channels/${ch.id}/messages?before=x`))).toEqual([400, "bad_request"]);
  });

  it("are refused when wrong", async () => {
    const ch = await channel(), key = await signedIn(41031);
    expect(await refusal(say(key, ch, "  "))).toEqual([400, "empty"]);
    expect(await refusal(say(key, ch, "x".repeat(201)))).toEqual([400, "too_long"]);
    expect(await refusal(say(key, ch, "x", { clientId: "short" }))).toEqual([400, "bad_request"]);
    expect(await refusal(say(key, ch, "x", { images: ["nope"] }))).toEqual([400, "bad_image"]);
    expect(await refusal(say(key, ch, "x", { images: ["a".repeat(32)] }))).toEqual([400, "bad_image"]);
    expect(await refusal(say(key, ch, "x", { threadId: 999999 }))).toEqual([404, "not_found"]);
  });

  it("are changed and deleted by their author, and what they said goes", async () => {
    const ch = await channel(), key = await signedIn(41040), other = await signedIn(41041);
    const m = await said(key, ch, "teh");
    expect(await refusal(chat(other, "PUT", `messages/${m.id}`, { body: "x" }))).toEqual([404, "not_found"]);
    expect(await refusal(chat(other, "DELETE", `messages/${m.id}`))).toEqual([403, "not_moderator"]);
    const now = await good(chat(key, "PUT", `messages/${m.id}`, { body: "the" }));
    expect(now.body).toBe("the");
    expect(now.editedAt).not.toBeNull();
    expect(now.changed).toBeGreaterThan(m.changed);
    await good(chat(key, "DELETE", `messages/${m.id}`));
    expect((await read(key, ch)).messages).toEqual([]);
    expect(await refusal(chat(key, "PUT", `messages/${m.id}`, { body: "x" }))).toEqual([404, "not_found"]);
    const since = await good(chat(other, "GET", `changes?since=${m.changed}`));
    expect(since.messages).toMatchObject([{ id: m.id, body: "", removedBy: "author" }]);
    expect(since.seq).toBe(since.messages[0].changed);
    expect(await refusal(chat(key, "GET", "changes?since=x"))).toEqual([400, "bad_request"]);
  });

  it("have reactions, each person's own", async () => {
    const ch = await channel(), key = await signedIn(41050), other = await signedIn(41051), m = await said(key, ch, "x");
    await good(chat(key, "PUT", `messages/${m.id}/reactions`, { emoji: "👍", on: true }));
    await good(chat(other, "PUT", `messages/${m.id}/reactions`, { emoji: "🎉", on: true }));
    const now = await good(chat(other, "PUT", `messages/${m.id}/reactions`, { emoji: "👍", on: true }));
    expect(now.reactions).toEqual([{ emoji: "👍", by: [{ id: 41050, name: "Pilot 41050" }, { id: 41051, name: "Pilot 41051" }] }, { emoji: "🎉", by: [{ id: 41051, name: "Pilot 41051" }] }]);
    expect((await good(chat(other, "PUT", `messages/${m.id}/reactions`, { emoji: "🎉", on: false }))).reactions).toHaveLength(1);
    expect(await refusal(chat(other, "PUT", `messages/${m.id}/reactions`, { emoji: "no", on: true }))).toEqual([400, "bad_reaction"]);
  });

  it("come no faster than the limits, and slower where a channel says", async () => {
    const ch = await channel({ slowSeconds: 30 }), key = await signedIn(41060), fast = await channel({ name: "fast" });
    await said(key, ch, "1");
    const slow = await say(key, ch, "2");
    expect([slow.status, slow.headers.get("Retry-After")]).toEqual([429, "30"]);
    for (let n = 1; n < 15; n++) await said(key, fast, `${n}`);
    expect(await refusal(say(key, fast, "one more"))).toEqual([429, "too_fast"]);
    await env.DB.prepare(`UPDATE chat_messages SET created_at = ?1`).bind(new Date(Date.now() - 120_000).toISOString()).run();
    for (let n = 0; n < 5; n++) await said(key, fast, `${n}`);
    expect(await refusal(say(key, fast, "one more"))).toEqual([429, "daily_limit"]);
  });
});

describe("threads", () => {
  it("hang under a message, and tell who is in them", async () => {
    const ch = await channel(), ann = await signedIn(41070), bob = await signedIn(41071), cat = await signedIn(41072);
    for (const k of [ann, bob, cat]) await state(k);
    const root = await said(ann, ch, "Question"), reply = await said(bob, ch, "Answer for <@41072>", { threadId: root.id });
    expect((await read(ann, ch)).messages).toMatchObject([{ id: root.id, replies: 1, lastReplyId: reply.id }]);
    await said(bob, ch, "Seen by all", { threadId: root.id, alsoInChannel: true });
    expect((await read(ann, ch)).messages.map((m: any) => m.body)).toEqual(["Question", "Seen by all"]);
    const thread = await read(ann, ch, `?thread=${root.id}`);
    expect([thread.root.id, thread.messages.length]).toEqual([root.id, 2]);
    expect(await refusal(say(ann, ch, "deeper", { threadId: reply.id }))).toEqual([404, "not_found"]);
    expect(await refusal(chat(ann, "GET", `channels/${(await channel({ name: "b" })).id}/messages?thread=${root.id}`))).toEqual([404, "not_found"]);

    expect((await good(chat(ann, "GET", "threads"))).threads).toMatchObject([{ unread: 2, root: { id: root.id } }]);
    expect((await good(chat(bob, "GET", "threads"))).threads).toMatchObject([{ unread: 0 }]);
    expect((await good(chat(cat, "GET", "threads"))).threads).toMatchObject([{ unread: 2 }]);
    expect((await state(cat)).threads).toBe(1);
    await good(chat(cat, "PUT", `messages/${root.id}/read`, { messageId: reply.id }));
    expect((await good(chat(cat, "GET", "threads"))).threads).toMatchObject([{ unread: 1, readId: reply.id }]);

    // The first message gone, its thread is still there to read.
    await good(chat(ann, "DELETE", `messages/${root.id}`));
    expect((await read(bob, ch)).messages[0]).toMatchObject({ id: root.id, body: "", removedBy: "author", replies: 2 });
    await good(chat(bob, "DELETE", `messages/${reply.id}`));
    expect((await read(bob, ch)).messages[0].replies).toBe(1);
  });
});

describe("unread", () => {
  it("counts from when somebody first came, and what names them apart", async () => {
    const ch = await channel(), ann = await signedIn(41080), bob = await signedIn(41081);
    await said(ann, ch, "old");
    expect((await state(bob)).channels[0]).toMatchObject({ unread: 0, mentions: 0 });
    await said(ann, ch, "new");
    const naming = await said(ann, ch, "hey <@41081> and <@999>");
    expect(naming.mentions).toEqual([{ id: 41081, name: "Pilot 41081" }]);
    expect((await state(bob)).channels[0]).toMatchObject({ unread: 2, mentions: 1, lastId: naming.id });
    expect((await state(ann)).channels[0]).toMatchObject({ unread: 0 });
    await good(chat(bob, "PUT", `channels/${ch.id}/read`, { messageId: naming.id }));
    await good(chat(bob, "PUT", `channels/${ch.id}/read`, { messageId: 1 }));
    expect((await state(bob)).channels[0]).toMatchObject({ unread: 0, readId: naming.id });
    expect(await refusal(chat(bob, "PUT", `channels/${ch.id}/read`, {}))).toEqual([400, "bad_request"]);
  });

  it("everyone is called only by who moderates", async () => {
    const group = await good(ask(ADMIN, "POST", "groups", { name: "Mods", members: [{ kind: "character", id: 41083 }] }));
    const ch = await channel({ modGroups: [group.id] }), ann = await signedIn(41082), mod = await signedIn(41083);
    await state(ann); await state(mod);
    expect((await said(ann, ch, "<!everyone>")).everyone).toBe(false);
    expect((await said(mod, ch, "<!everyone>")).everyone).toBe(true);
    expect((await state(ann)).channels[0].mentions).toBe(1);
  });
});

describe("direct messages", () => {
  it("are between two, and nobody else, an admin included", async () => {
    const ann = await signedIn(41090), bob = await signedIn(41091);
    await ask(ADMIN, "PUT", "groups/admins", { members: [{ kind: "character", id: 41092 }] });
    const boss = await signedIn(41092);
    const d = await direct(ann, 41091);
    expect(d).toMatchObject({ with: { id: 41091, name: "Pilot 41091" }, blocked: false });
    expect((await direct(bob, 41090)).id).toBe(d.id);
    expect((await state(bob)).directs).toEqual([]);   // Nothing said yet.
    const m = await said(ann, d, "psst");
    expect((await state(bob)).directs).toMatchObject([{ id: d.id, unread: 1, with: { id: 41090 }, lastBody: expect.stringMatching(/./) as unknown }]);
    expect((await state(boss)).directs).toEqual([]);
    expect(await refusal(chat(boss, "GET", `channels/${d.id}/messages`))).toEqual([404, "not_found"]);
    expect(await refusal(chat(boss, "DELETE", `messages/${m.id}`))).toEqual([404, "not_found"]);
    expect(await refusal(chat(ADMIN, "PUT", `channels/${d.id}`, { name: "x" }))).toEqual([404, "not_found"]);
    expect(await refusal(chat(bob, "DELETE", `messages/${m.id}`))).toEqual([403, "not_moderator"]);
    expect(await refusal(chat(ann, "POST", "directs", { characterId: 5 }))).toEqual([404, "not_found"]);
  });

  it("can be with oneself, for notes: heard once, and never unread", async () => {
    const ann = await signedIn(41095), d = await direct(ann, 41095), ear = await live(ann);
    expect(d).toMatchObject({ with: { id: 41095 }, blocked: false });
    expect((await direct(ann, 41095)).id).toBe(d.id);
    const m = await said(ann, d, "buy fuel, <@41095>");
    await until(() => ear.heard.some((e) => e.type === "messages"));
    await good(chat(ann, "PUT", `messages/${m.id}`, { body: "buy more fuel" }));
    await until(() => ear.heard.filter((e) => e.type === "messages").length >= 2);
    expect(ear.heard.filter((e) => e.type === "messages")).toHaveLength(2);
    expect((await state(ann)).directs).toMatchObject([{ id: d.id, unread: 0, mentions: 0, lastBody: "buy more fuel" }]);
    expect((await read(ann, d)).messages).toHaveLength(1);
    ear.ws.close();
  });

  it("stop when either has blocked the other, or they are off", async () => {
    const ann = await signedIn(41093), bob = await signedIn(41094), d = await direct(ann, 41094);
    await good(chat(bob, "PUT", "blocks/41093", { on: true }));
    expect((await good(chat(bob, "GET", "blocks"))).blocked).toEqual([{ id: 41093, name: "Pilot 41093" }]);
    expect(await refusal(say(ann, d, "hi"))).toEqual([403, "blocked"]);
    expect(await refusal(say(bob, d, "hi"))).toEqual([403, "you_blocked"]);
    await good(chat(bob, "PUT", "blocks/41093", { on: false }));
    await said(ann, d, "hi");
    expect(await refusal(chat(bob, "PUT", "blocks/41094", { on: true }))).toEqual([404, "not_found"]);
    expect(await refusal(chat(bob, "PUT", "blocks/41093", {}))).toEqual([400, "bad_request"]);
    await good(chat(ADMIN, "PUT", "settings", { directs: false }));
    expect(await refusal(say(ann, d, "hi"))).toEqual([403, "directs_off"]);
    expect(await refusal(chat(ann, "POST", "directs", { characterId: 41094 }))).toEqual([403, "directs_off"]);
  });

  it("find people by the whole name on an open server, and by a part on one for members", async () => {
    const ch = await channel(), ann = await signedIn(41095);
    await signedIn(410951);
    const names = async (q: string, settings = {}) => (await good(chat(ann, "GET", `people?q=${encodeURIComponent(q)}`, undefined, settings))).people.map((p: any) => p.id);
    expect(await names("pilot 4109")).toEqual([]);
    expect(await names("pilot 410951")).toEqual([410951]);
    await said(ann, ch, "x");
    expect(await names("pilot 4109")).toEqual([41095]);
    await ask(ADMIN, "PUT", "groups/members", { members: [{ kind: "character", id: 41095 }] });
    expect(await names("pilot 41095", MEMBERS_ONLY)).toEqual([41095, 410951]);
  });
});

describe("pictures", () => {
  it("are for whoever may read the message, and nobody by address", async () => {
    const ann = await signedIn(41100), bob = await signedIn(41101), cat = await signedIn(41102), d = await direct(ann, 41101);
    const made = await good(upload(ann));
    expect(made).toMatchObject({ type: "image/png", width: 1, height: 1 });
    const get = (key: string) => call(`${API}/v1/chat/images/${made.id}`, { headers: bearer(key) });
    expect([(await get(ann)).status, (await get(bob)).status]).toEqual([200, 404]);
    const m = await said(ann, d, "", { images: [made.id] });
    expect(m.images).toEqual([made]);
    const shown = await get(bob);
    expect([shown.status, shown.headers.get("Content-Type"), shown.headers.get("Cache-Control")]).toEqual([200, "image/png", "private, max-age=86400"]);
    expect(new Uint8Array(await shown.arrayBuffer())).toEqual(PNG);
    expect((await get(cat)).status).toBe(404);
    expect((await app.request(`https://img.test/${made.id}.png`, {}, env)).status).toBe(404);
    expect(await refusal(say(ann, d, "", { images: [made.id] }))).toEqual([400, "bad_image"]);   // Once only.
    expect(await refusal(say(cat, await channel(), "", { images: [made.id] }))).toEqual([400, "bad_image"]);
    await good(chat(ann, "DELETE", `messages/${m.id}`));
    expect((await get(bob)).status).toBe(404);
  });

  it("have limits", async () => {
    const key = await signedIn(41103);
    expect((await upload(key, new Uint8Array(5000))).status).toBe(413);
    expect((await upload(key, new Uint8Array(10))).status).toBe(415);
    for (let n = 0; n < 4; n++) await good(upload(key));
    expect(await refusal(upload(key))).toEqual([429, "daily_limit"]);
    await env.DB.prepare(`UPDATE chat_images SET size = 990, created_at = '2026-01-01T00:00:00.000Z' WHERE id = (SELECT MIN(id) FROM chat_images)`).run();
    expect(await refusal(upload(key))).toEqual([409, "storage_limit"]);
  });
});

describe("the live connection", () => {
  it("hears what the calls did, where its reader may read", async () => {
    const group = await good(ask(ADMIN, "POST", "groups", { name: "In", members: [{ kind: "character", id: 41111 }] }));
    const ch = await channel(), closed = await channel({ name: "closed", read: "groups", readGroups: [group.id] });
    const ann = await signedIn(41110), bob = await signedIn(41111);
    const a = await live(ann), b = await live(bob);
    a.ws.send("ping");
    await until(() => a.heard.includes("pong"));
    await said(bob, closed, "inside");
    const m = await said(bob, ch, "outside");
    await until(() => a.heard.some((e) => e.messages?.[0].id === m.id) && b.heard.filter((e) => e.type === "messages").length === 2);
    expect(a.heard.filter((e) => e.type === "messages")).toHaveLength(1);
    expect(a.heard.at(-1).messages[0]).toEqual(m);
    await said(ann, ch, "under it", { threadId: m.id });
    await until(() => b.heard.at(-1).messages?.length === 2);
    expect(b.heard.at(-1).messages[1]).toMatchObject({ id: m.id, replies: 1 });

    await good(chat(bob, "POST", `channels/${ch.id}/typing`, { threadId: m.id }));
    await until(() => a.heard.at(-1).type === "typing");
    expect(a.heard.at(-1)).toEqual({ type: "typing", channelId: ch.id, threadId: m.id, character: { id: 41111, name: "Pilot 41111" } });
    await good(chat(ann, "PUT", `channels/${ch.id}/read`, { messageId: m.id }));
    await until(() => a.heard.at(-1).type === "read");
    expect(b.heard.some((e) => e.type === "read")).toBe(false);

    // A direct message, to the two of them.
    const d = await direct(ann, 41111), c = await live(await signedIn(41112)), quiet = c.heard.length;
    await said(ann, d, "psst");
    await until(() => b.heard.at(-1).messages?.[0].body === "psst");
    expect(c.heard).toHaveLength(quiet);
  });

  it("is made again when what may be read changes, and ended with the key or a ban", async () => {
    const ch = await channel(), key = await signedIn(41120), other = await signedIn(41121);
    const one = await live(key);
    await good(chat(ADMIN, "PUT", `channels/${ch.id}`, { read: "admins" }));
    await until(() => one.closed === 4001);
    const two = await live(key), three = await live(other);
    await call(`${API}/v1/auth/sign-out`, { method: "POST", headers: bearer(key) });
    await until(() => two.closed === 4003);
    expect(three.closed).toBeNull();
    await call(`${API}/v1/admin/characters/41121/ban`, { method: "POST", headers: ADMIN, body: JSON.stringify({ reason: "x", until: null }) });
    await until(() => three.closed === 4003);
    expect((await live(other)).status).toBe(401);
    expect(await refusal(chat(await signedIn(41122), "GET", "socket"))).toEqual([400, "bad_request"]);
  });

  it("says who is connected only where that is told", async () => {
    const ann = await signedIn(41130), bob = await signedIn(41131);
    await ask(ADMIN, "PUT", "groups/members", { members: [{ kind: "character", id: 41130 }, { kind: "character", id: 41131 }] });
    expect((await state(ann)).online).toBeNull();
    const a = await live(ann, MEMBERS_ONLY), b = await live(bob, MEMBERS_ONLY);
    await until(() => a.heard.some((e) => e.type === "presence" && e.characterId === 41131 && e.online));
    expect((await good(chat(ann, "GET", "", undefined, MEMBERS_ONLY))).online).toEqual(expect.arrayContaining([41130, 41131]));
    b.ws.close(1000, "bye");
    await until(() => a.heard.some((e) => e.type === "presence" && e.characterId === 41131 && !e.online));
    await good(chat(ADMIN, "PUT", "settings", { showOnline: false }));
    expect((await good(chat(ann, "GET", "", undefined, MEMBERS_ONLY))).online).toBeNull();
  });
});

describe("moderating", () => {
  it("a channel's moderators remove and mute there, and nowhere else", async () => {
    const group = await good(ask(ADMIN, "POST", "groups", { name: "Mods", members: [{ kind: "character", id: 41141 }] }));
    const here = await channel({ modGroups: [group.id] }), there = await channel({ name: "there" });
    const ann = await signedIn(41140), mod = await signedIn(41141), m = await said(ann, here, "rude"), n = await said(ann, there, "rude");
    await good(chat(mod, "DELETE", `messages/${m.id}`));
    expect((await read(ann, here)).messages).toMatchObject([{ body: "", removedBy: "moderator" }]);
    expect(await refusal(chat(mod, "DELETE", `messages/${n.id}`))).toEqual([403, "not_moderator"]);
    const mute = (who: string, channelId: string | null, minutes: unknown) => chat(who, "PUT", "mutes", { characterId: 41140, channelId, minutes, reason: "calm down" });
    expect(await refusal(mute(mod, there.id, 5))).toEqual([403, "not_moderator"]);
    expect(await refusal(mute(mod, null, 5))).toEqual([403, "not_moderator"]);
    expect(await refusal(mute(mod, here.id, -1))).toEqual([400, "bad_request"]);
    expect(await refusal(mute(mod, "x", 5))).toEqual([404, "not_found"]);
    expect((await good(mute(mod, here.id, 5))).mutes).toMatchObject([{ character: { id: 41140 }, channelId: here.id, reason: "calm down" }]);
    expect(await refusal(say(ann, here, "x"))).toEqual([403, "muted"]);
    await said(ann, there, "x");
    expect((await good(chat(ann, "GET", "mutes"))).mutes).toEqual([]);
    expect((await good(mute(mod, here.id, 0))).mutes).toEqual([]);
    await said(ann, here, "sorry");
  });

  it("the admins are told how many reported messages wait, and nobody else is", async () => {
    const boss = await signedIn(41160), ann = await signedIn(41161), bob = await signedIn(41162), ch = await channel();
    await env.DB.prepare(`INSERT INTO group_members (group_id, kind, id) VALUES ('admins', 'character', 41160)`).run();
    const one = await said(bob, ch, "one"), two = await said(bob, ch, "two");
    const a = await live(boss), b = await live(ann), waits = () => a.heard.filter((e) => e.type === "reports").map((e) => e.reports);
    await good(chat(ann, "POST", `messages/${one.id}/report`, { reason: "spam" }));
    await good(chat(boss, "POST", `messages/${one.id}/report`, { reason: "spam" }));
    await good(chat(ann, "POST", `messages/${two.id}/report`, { reason: "abuse" }));
    await until(() => waits().length === 3);
    expect(waits()).toEqual([1, 1, 2]);
    expect([(await state(boss)).reports, (await state(ann)).reports]).toEqual([2, 0]);
    expect(await good(ask(ADMIN, "GET", "admin/stats"))).toMatchObject({ openChatReports: 2 });

    // With the admin site's token, which is no character.
    await good(chat(ADMIN, "POST", `reports/${one.id}`, { takeDown: false }));
    await until(() => waits().length === 4);
    expect(waits().at(-1)).toBe(1);
    expect(b.heard.some((e) => e.type === "reports")).toBe(false);
  });

  it("a report brings the message and the five before it to the admins, and no more", async () => {
    const ann = await signedIn(41150), bob = await signedIn(41151), d = await direct(ann, 41151);
    for (let n = 1; n <= 7; n++) await said(ann, d, `line ${n}`);
    const picture = await good(upload(bob)), bad = await said(bob, d, "vile", { images: [picture.id] });
    await good(chat(bob, "PUT", `messages/${bad.id}`, { body: "nice" }));
    expect(await refusal(chat(bob, "POST", `messages/${bad.id}/report`, { reason: "abuse" }))).toEqual([400, "own_content"]);
    expect(await refusal(chat(ann, "POST", `messages/${bad.id}/report`, { reason: "bored" }))).toEqual([400, "bad_request"]);
    await good(chat(ann, "POST", `messages/${bad.id}/report`, { reason: "abuse", note: "look" }));
    expect(await refusal(chat(ann, "GET", "reports"))).toEqual([403, "not_admin"]);
    const [report] = (await good(chat(ADMIN, "GET", "reports"))).reports;
    expect(report).toMatchObject({ messageId: bad.id, removed: false, seen: { direct: true, message: { body: "nice" }, earlier: [{ body: "vile" }] }, reports: [{ reporter: { id: 41150 }, note: "look" }] });
    expect(report.seen.before.map((m: any) => m.body)).toEqual(["line 3", "line 4", "line 5", "line 6", "line 7"]);
    const image = (id: string) => call(`${API}/v1/chat/reports/${bad.id}/images/${id}`, { headers: ADMIN });
    expect([(await image(picture.id)).status, (await image("a".repeat(32))).status]).toEqual([200, 404]);

    expect(await refusal(chat(ADMIN, "POST", `reports/${bad.id}`, {}))).toEqual([400, "bad_request"]);
    await good(chat(ADMIN, "POST", `reports/${bad.id}`, { takeDown: true }));
    expect((await read(ann, d)).messages.at(-1)).toMatchObject({ body: "", removedBy: "admin" });
    expect((await good(chat(ADMIN, "GET", "reports"))).reports).toEqual([]);
    expect(await refusal(chat(ADMIN, "POST", `reports/${bad.id}`, { takeDown: true }))).toEqual([404, "not_found"]);
    expect((await image(picture.id)).status).toBe(404);
  });

  it("a ban takes everything said out of sight, and lifting it brings it back", async () => {
    const ch = await channel(), ann = await signedIn(41160), bob = await signedIn(41161);
    await said(bob, ch, "hello");
    await call(`${API}/v1/admin/characters/41161/ban`, { method: "POST", headers: ADMIN, body: JSON.stringify({ reason: "x", until: null }) });
    expect((await read(ann, ch)).messages).toMatchObject([{ body: "", removedBy: "ban" }]);
    await call(`${API}/v1/admin/characters/41161/unban`, { method: "POST", headers: ADMIN });
    expect((await read(ann, ch)).messages).toMatchObject([{ body: "hello", removedBy: null }]);
  });
});

describe("the settings", () => {
  it("turn it all off, and there is none without its live end", async () => {
    const ch = await channel(), key = await signedIn(41170);
    expect(await refusal(chat(key, "PUT", "settings", { enabled: false }))).toEqual([403, "not_admin"]);
    for (const bad of [{ enabled: 1 }, { keepDays: 0 }, { keepDays: 1.5 }, { showOnline: "yes" }]) expect(await refusal(chat(ADMIN, "PUT", "settings", bad))).toEqual([400, "bad_request"]);
    expect((await state(key)).settings).toEqual({ enabled: true, directs: true, showOnline: false, keepDays: 365 });
    expect(await good(chat(ADMIN, "PUT", "settings", { enabled: false, keepDays: null }))).toMatchObject({ enabled: false, keepDays: null });
    expect(await state(key)).toMatchObject({ settings: { enabled: false }, channels: [], directs: [] });
    expect(await refusal(say(key, ch, "x"))).toEqual([403, "chat_off"]);
    await good(chat(ADMIN, "PUT", "settings", { enabled: true }));
    expect((await good(chat(key, "GET", "", undefined, { HUB: undefined }))).settings.enabled).toBe(false);
  });

  it("messages go when they are old enough, threads whole, and never one with a report waiting", async () => {
    const ch = await channel(), ann = await signedIn(41180), bob = await signedIn(41181);
    const picture = await good(upload(ann));
    const old = await said(ann, ch, "old", { images: [picture.id] }), reported = await said(ann, ch, "reported"), root = await said(ann, ch, "root");
    const early = await said(bob, ch, "early", { threadId: root.id }), late = await said(bob, ch, "late", { threadId: root.id }), fresh = await said(ann, ch, "fresh");
    const loose = await good(upload(ann));
    await good(chat(bob, "POST", `messages/${reported.id}/report`, { reason: "spam" }));
    const back = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    await env.DB.batch([
      env.DB.prepare(`UPDATE chat_messages SET created_at = ?1 WHERE id IN (?2, ?3, ?4, ?5)`).bind(back(40), old.id, reported.id, root.id, early.id),
      env.DB.prepare(`UPDATE chat_images SET created_at = ?1`).bind(back(2)),
    ]);
    const daily = async () => {
      const ctx = createExecutionContext();
      await worker.scheduled(createScheduledController(), env, ctx);
      await waitOnExecutionContext(ctx);
      return (await env.DB.prepare(`SELECT id FROM chat_messages ORDER BY id`).all<{ id: number }>()).results.map((r) => r.id);
    };
    await good(chat(ADMIN, "PUT", "settings", { keepDays: null }));
    expect(await daily()).toHaveLength(6);
    expect(await env.IMAGES.head(`c/${loose.id}`)).toBeNull();
    await good(chat(ADMIN, "PUT", "settings", { keepDays: 30 }));
    expect(await daily()).toEqual([reported.id, root.id, early.id, late.id, fresh.id]);
    expect(await env.IMAGES.head(`c/${picture.id}`)).toBeNull();
    await good(chat(ADMIN, "POST", `reports/${reported.id}`, { takeDown: false }));
    expect(await daily()).toEqual([root.id, early.id, late.id, fresh.id]);
    await env.DB.prepare(`UPDATE chat_channels SET removed_at = ?1`).bind(back(31)).run();
    expect(await daily()).toEqual([]);
    expect(await env.DB.prepare(`SELECT 1 FROM chat_channels`).first()).toBeNull();
  });
});

describe("somebody who means harm", () => {
  const ban = (id: number) => call(`${API}/v1/admin/characters/${id}/ban`, { method: "POST", headers: ADMIN, body: JSON.stringify({ reason: "x", until: null }) });
  const bought = async (id: number) => (await (await call(`${API}/v1/auth/eve`, { method: "POST", body: JSON.stringify({ accessToken: await jwt(claimsFor(id, { owner: `another-${id}` })) }) })).json<{ key: string }>()).key;
  const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
  const events = (it: { heard: any[] }) => it.heard.filter((e) => e.type === "messages").length;

  it("who sold a character hears no more of it, and who bought it is given nothing from before", async () => {
    const seller = await signedIn(41201), friend = await signedIn(41202), d = await direct(friend, 41201), ch = await channel();
    const picture = await good(upload(friend)), secret = await said(friend, d, "secret", { images: [picture.id] });
    await said(friend, d, "more", { threadId: secret.id });
    await said(friend, ch, "open to all");
    const theirs = await live(seller);
    const buyer = await bought(41201);
    await until(() => theirs.closed === 4003);
    const here = await live(buyer);

    expect(await state(buyer)).toMatchObject({ directs: [], threads: 0 });
    expect((await read(buyer, d)).messages).toEqual([]);
    expect(await refusal(chat(buyer, "GET", `channels/${d.id}/messages?thread=${secret.id}`))).toEqual([404, "not_found"]);
    expect((await good(chat(buyer, "GET", "changes?since=0"))).messages.map((m: any) => m.body)).toEqual(["open to all"]);
    expect((await call(`${API}/v1/chat/images/${picture.id}`, { headers: bearer(buyer) })).status).toBe(404);
    expect(await refusal(chat(buyer, "PUT", `messages/${secret.id}/reactions`, { emoji: "👍", on: true }))).toEqual([404, "not_found"]);
    expect(await refusal(say(buyer, d, "x", { threadId: secret.id }))).toEqual([404, "not_found"]);
    await good(chat(friend, "PUT", `messages/${secret.id}`, { body: "secret, still" }));

    const fresh = await said(friend, d, "new owner?");
    await until(() => events(here) > 0);
    expect(here.heard.filter((e) => e.type === "messages").flatMap((e) => e.messages.map((m: any) => m.body))).toEqual(["new owner?"]);
    expect((await read(buyer, d)).messages.map((m: any) => m.id)).toEqual([fresh.id]);
    expect((await state(buyer)).directs).toMatchObject([{ lastBody: "new owner?", unread: 1 }]);
    await good(chat(buyer, "POST", `messages/${fresh.id}/report`, { reason: "abuse" }));
    expect((await good(chat(ADMIN, "GET", "reports"))).reports[0].seen.before).toEqual([]);
    expect((await read(friend, d)).messages).toHaveLength(2);
    // The same owner again changes nothing.
    expect((await read(await bought(41201), d)).messages).toHaveLength(1);
  });

  it("names only who is here, and so many a day", async () => {
    const ann = await signedIn(41205), ch = await channel();
    await signedIn(41206);
    const m = await said(ann, ch, `${Array.from({ length: 18 }, (_, n) => `<@${900000 + n}>`).join("")} hello`);
    expect([m.mentions, await count("chat_mentions")]).toEqual([[], 0]);
    expect((await said(ann, ch, "<@41206> hello")).mentions).toHaveLength(1);
    const d = await direct(ann, 41206);
    expect((await said(ann, d, "<@41205><@41206>")).mentions).toHaveLength(2);
    await env.DB.prepare(`UPDATE post_days SET count = 500 WHERE what = 'chat-named'`).run();
    expect(await refusal(say(ann, ch, "<@41206> again"))).toEqual([429, "daily_limit"]);
    expect(await refusal(chat(ann, "PUT", `messages/${m.id}`, { body: "<@41206> again" }))).toEqual([429, "daily_limit"]);
  });

  it("makes no noise by doing nothing, or where they may not write", async () => {
    const ann = await signedIn(41210), bob = await signedIn(41211), ch = await channel(), quiet = await channel({ name: "quiet", post: "admins" });
    const m = await said(ann, ch, "same"), b = await live(bob);
    await good(chat(ann, "PUT", `messages/${m.id}/reactions`, { emoji: "👍", on: false }));
    await good(chat(ann, "PUT", `messages/${m.id}`, { body: "same" }));
    await good(chat(ann, "POST", `channels/${quiet.id}/typing`, {}));
    await good(chat(ann, "PUT", `messages/${m.id}/reactions`, { emoji: "👍", on: true }));
    await until(() => events(b) === 1);
    expect(b.heard.filter((e) => e.type === "typing" || e.type === "messages")).toHaveLength(1);
  });

  it("does the small things only so often", async () => {
    const at = Date.now();
    expect(Array.from({ length: 4 }, () => inPace(1, "test", 3, at))).toEqual([true, true, true, false]);
    expect([inPace(2, "test", 3, at), inPace(1, "test", 3, at + 60_000)]).toEqual([true, true]);
    const ann = await signedIn(41212), bob = await signedIn(41213), ch = await channel(), m = await said(bob, ch, "x"), put = (path: string, body: object) => refusal(chat(ann, "PUT", path, body));
    await env.DB.batch(["chat-read", "chat-block", "chat-reaction"].map((what) => env.DB.prepare(`INSERT INTO post_days (character_id, day, what, count) VALUES (41212, ?1, ?2, 3000)`).bind(new Date().toISOString().slice(0, 10), what)));
    expect(await put(`channels/${ch.id}/read`, { messageId: m.id })).toEqual([429, "daily_limit"]);
    expect(await put(`messages/${m.id}/read`, { messageId: m.id })).toEqual([429, "daily_limit"]);
    expect(await put(`messages/${m.id}/reactions`, { emoji: "👍", on: true })).toEqual([429, "daily_limit"]);
    expect(await put("blocks/41213", { on: true })).toEqual([429, "daily_limit"]);
  });

  it("cannot finish after a ban what they began before it", async () => {
    const key = await signedIn(41220), ch = await channel(), m = await said(key, ch, "before");
    const slowly = async (method: string, path: string, body: object, meanwhile: () => Promise<unknown>) => {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(), w = writable.getWriter();
      const answer = app.request(`${API}/v1/chat/${path}`, { method, headers: bearer(key), body: readable, duplex: "half" } as RequestInit, env);
      const text = new TextEncoder().encode(JSON.stringify(body));
      await w.write(text.slice(0, 5));
      await meanwhile();
      await w.write(text.slice(5));
      await w.close();
      return answer;
    };
    expect((await slowly("POST", `channels/${ch.id}/messages`, { clientId: "held-open", body: "x" }, () => ask(ADMIN, "PUT", `chat/channels/${ch.id}`, { post: "admins" }))).status).toBe(403);
    await ask(ADMIN, "PUT", `chat/channels/${ch.id}`, { post: "everyone" });
    expect((await slowly("POST", `channels/${ch.id}/messages`, { clientId: "held-open", body: "after" }, () => ban(41220))).status).toBe(401);
    expect((await env.DB.prepare(`SELECT body FROM chat_messages`).all()).results).toEqual([{ body: "before" }]);
    expect(m.id).toBeGreaterThan(0);
  });

  it("does not go on changing what they said where they may no longer write", async () => {
    const ann = await signedIn(41225), ch = await channel(), m = await said(ann, ch, "one");
    await good(chat(ADMIN, "PUT", `channels/${ch.id}`, { post: "admins", openThreads: true }));
    expect(await refusal(chat(ann, "PUT", `messages/${m.id}`, { body: "two" }))).toEqual([403, "read_only"]);
    const reply = await said(ann, ch, "in the thread", { threadId: m.id });
    expect((await good(chat(ann, "PUT", `messages/${reply.id}`, { body: "in it" }))).body).toBe("in it");
  });

  it("does not lift what stops them, as a moderator", async () => {
    const group = await good(ask(ADMIN, "POST", "groups", { name: "Mods", members: [{ kind: "character", id: 41230 }] }));
    const ch = await channel({ modGroups: [group.id] }), mod = await signedIn(41230), set = (who: Who, minutes: number) => chat(who, "PUT", "mutes", { characterId: 41230, channelId: ch.id, minutes });
    const admin = await signedIn(41231);
    await ask(ADMIN, "PUT", "groups/admins", { members: [{ kind: "character", id: 41231 }] });
    await good(set(admin, 60));
    expect(await refusal(set(mod, 0))).toEqual([403, "not_moderator"]);
    expect(await refusal(say(mod, ch, "x"))).toEqual([403, "muted"]);
    await good(set(admin, 0));
    await said(mod, ch, "x");
  });
});

describe("what goes", () => {
  const tells = (it: { heard: any[] }) => it.heard.filter((e) => e.type === "changed").length;

  it("a ban, and the end of one, is told to everybody connected", async () => {
    const ann = await signedIn(41240), bob = await signedIn(41241), ch = await channel(), m = await said(bob, ch, "hello"), a = await live(ann), { seq } = await state(ann);
    const as = (what: string) => call(`${API}/v1/admin/characters/41241/${what}`, { method: "POST", headers: ADMIN, body: JSON.stringify({ reason: "x", until: null }) });
    await as("ban");
    await until(() => tells(a) === 1);
    expect((await good(chat(ann, "GET", `changes?since=${seq}`))).messages).toMatchObject([{ id: m.id, removedBy: "ban" }]);
    await as("unban");
    await until(() => tells(a) === 2);
  });

  it("everything of mine is chat too: what was said, its pictures and what was put to others", async () => {
    const ann = await signedIn(41245), bob = await signedIn(41246), ch = await channel(), b = await live(bob);
    const picture = await good(upload(ann)), held = await good(upload(ann));
    const root = await said(bob, ch, "root"), mine = await said(ann, ch, "mine", { images: [picture.id] }), reported = await said(ann, ch, "bad", { images: [held.id] });
    await said(ann, ch, "a reply", { threadId: root.id });
    await said(bob, ch, "another", { threadId: root.id });
    await good(chat(ann, "PUT", `messages/${root.id}/reactions`, { emoji: "👍", on: true }));
    await good(chat(bob, "POST", `messages/${reported.id}/report`, { reason: "abuse" }));
    expect(await good(ask(ann, "DELETE", "content/mine"))).toEqual({ removed: 3 });
    await until(() => tells(b) === 1);
    expect((await read(bob, ch)).messages).toMatchObject([{ id: root.id, replies: 1, reactions: [] }]);
    expect(await env.IMAGES.head(`c/${picture.id}`)).toBeNull();
    expect(await env.IMAGES.head(`c/${held.id}`)).not.toBeNull();
    expect(await good(ask(ann, "DELETE", "content/mine"))).toEqual({ removed: 0 });
    expect(mine.id).toBeGreaterThan(0);
  });

  it("deleting a message gives its pictures' room back", async () => {
    const ann = await signedIn(41250), ch = await channel(), picture = await good(upload(ann)), m = await said(ann, ch, "", { images: [picture.id] });
    await good(chat(ann, "DELETE", `messages/${m.id}`));
    expect(await env.DB.prepare(`SELECT 1 FROM chat_images`).first()).toBeNull();
    expect(await env.IMAGES.head(`c/${picture.id}`)).toBeNull();
  });

  it("what began a thread keeps nothing of what it said after 30 days, and the answers stay", async () => {
    const ann = await signedIn(41255), bob = await signedIn(41256), ch = await channel(), root = await said(ann, ch, "regret"), reply = await said(bob, ch, "answer", { threadId: root.id });
    await good(chat(ann, "PUT", `messages/${root.id}`, { body: "regret it" }));
    await good(chat(ann, "DELETE", `messages/${root.id}`));
    await env.DB.prepare(`UPDATE chat_messages SET removed_at = '2020-01-01T00:00:00.000Z' WHERE id = ?1`).bind(root.id).run();
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);
    expect((await env.DB.prepare(`SELECT id, body FROM chat_messages ORDER BY id`).all()).results).toEqual([{ id: root.id, body: "" }, { id: reply.id, body: "answer" }]);
    expect(await env.DB.prepare(`SELECT 1 FROM chat_versions`).first()).toBeNull();
  });
});

afterAll(() => {
  const here = DESCRIBED.filter((d) => /\/v1\/chat/.test(d));
  expect(here.filter((d) => !CALLED.has(d)), "calls in openapi.yaml no test makes").toEqual([]);
});
