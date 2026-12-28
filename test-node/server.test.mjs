// The container's server itself: its settings, and a real one listening, stopped and started again
// on the same folder.

import { mkdtempSync, readdirSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { WebSocket } from "ws";
import { MIGRATIONS } from "./cloudflare.mjs";
import { BadSettings, settingsFrom, start } from "../node/server.mjs";
import { Database } from "../node/sqlite.mjs";
import { Files } from "../node/files.mjs";
import worker, { ChatHub, RelayRoom } from "../src/index";
import { claimsFor, jwt } from "../test/helpers";

const CLIENT = "0123456789abcdef0123456789abcdef";
const manifest = { version: "9.9.9", bindings: { vars: {
  SERVICE_VERSION: "9.9.9", MAX_IMAGE_BYTES: "5242880", MAX_STORED_BYTES: "104857600", MAX_UPLOADS_PER_DAY: "50", MAX_EXPIRES_IN_DAYS: "365", PRESENCE_SECONDS: "600",
} }, migrations: MIGRATIONS };
const given = { SERVER_HOST: "guides.test", SERVER_NAME: "Harness Guides", EVE_CLIENT_ID: CLIENT, ADMIN_CHARACTERS: "7001" };

describe("the settings", () => {
  const why = (over) => {
    try { settingsFrom({ ...given, ...over }, manifest); } catch (e) { return e instanceof BadSettings ? e.message : `threw ${e}`; }
    return "";
  };

  it("says everything that is missing at once", () => {
    const said = why({ SERVER_HOST: "", SERVER_NAME: " ", EVE_CLIENT_ID: undefined, ADMIN_CHARACTERS: "" });
    for (const name of ["SERVER_HOST", "SERVER_NAME", "EVE_CLIENT_ID", "ADMIN_CHARACTERS"]) expect(said).toContain(`${name} is not set`);
  });
  it("refuses what cannot be right", () => {
    expect(why({ SERVER_HOST: "guides.test:8080" })).toContain("no port");
    expect(why({ SERVER_HOST: "guides.test/x" })).toContain("no port or path");
    expect(why({ EVE_CLIENT_ID: "mine" })).toContain("32 letters");
    expect(why({ ADMIN_CHARACTERS: "Harness Pilot" })).toContain("not names");
    expect(why({ MAX_UPLOADS_PER_DAY: "lots" })).toContain("whole number");
  });
  it("is for members only unless it says otherwise, and the version is the release's", () => {
    const set = settingsFrom({ ...given, SERVER_HOST: "https://Guides.Test/", SERVICE_VERSION: "1.0.0", MAX_UPLOADS_PER_DAY: "7" }, manifest);
    expect(set).toMatchObject({ API_HOST: "guides.test", IMAGE_HOST: "guides.test", SERVICE_VERSION: "9.9.9", MAX_UPLOADS_PER_DAY: "7", MAX_IMAGE_BYTES: "5242880" });
    expect(set.SIGN_IN).toBeUndefined();
  });
});

describe("the database", () => {
  it("does all of a batch or none of it", async () => {
    const db = new Database(":memory:");
    db.migrate([{ name: "1.sql", sql: "CREATE TABLE t (n INTEGER PRIMARY KEY)" }]);
    await db.prepare("INSERT INTO t VALUES (?1)").bind(1).run();
    await expect(db.batch([db.prepare("INSERT INTO t VALUES (?1)").bind(2), db.prepare("INSERT INTO t VALUES (?1)").bind(1)])).rejects.toThrow();
    expect((await db.prepare("SELECT n FROM t").all()).results).toEqual([{ n: 1 }]);
    expect(() => db.prepare("SELECT ?1").bind(undefined)).toThrow(TypeError);
  });
  it("runs each change once, a half-run one not at all, and refuses a newer server's", () => {
    const db = new Database(":memory:");
    const first = { name: "1.sql", sql: "CREATE TABLE t (n INTEGER)" }, bad = { name: "2.sql", sql: "CREATE TABLE u (n INTEGER); NOT SQL;" };
    expect(db.migrate([first])).toEqual(["1.sql"]);
    expect(() => db.migrate([first, bad])).toThrow();
    expect(db.migrate([first, { ...bad, sql: "CREATE TABLE u (n INTEGER)" }])).toEqual(["2.sql"]);
    expect(() => db.migrate([first])).toThrow(/newer server \(2\.sql\)/);
  });
});

it("a picture's name can be nothing but one", async () => {
  const files = new Files(mkdtempSync(join(tmpdir(), "ecs-files-")));
  for (const key of ["i/../../server.db", "server.db", `i/${"a".repeat(32)}.json`]) await expect(files.get(key)).rejects.toThrow("Not the name");
});

describe("running", () => {
  const folder = mkdtempSync(join(tmpdir(), "ecs-server-"));
  const said = [];
  let running;
  const up = async () => (running = await start({ worker, ChatHub, RelayRoom, manifest, settings: settingsFrom(given, manifest), folder, port: 0, say: (s) => said.push(s) }));
  afterAll(() => running?.stop());

  // Over a real connection. The tests' fetch is EVE's stand-in, so this goes around it.
  const ask = (path, { method = "GET", headers = {}, body, host } = {}) => new Promise((done, failed) => {
    const sent = request({ port: running.port, path, method, headers: { ...headers, ...(host ? { Host: host } : {}) } }, (r) => {
      const parts = [];
      r.on("data", (p) => parts.push(p)).on("end", () => { const bytes = Buffer.concat(parts); done({ status: r.statusCode, headers: r.headers, bytes, json: () => JSON.parse(bytes.toString()) }); });
    }).on("error", failed);
    if (body) sent.write(body);   // With no length: as an app may send it.
    sent.end();
  });
  // The smallest real PNG.
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

  it("answers, takes a sign-in and a picture, and has them again after a restart", async () => {
    await up();
    expect(said).toEqual([`Tables brought up to date: ${MIGRATIONS.map((m) => m.name).join(", ")}`]);
    expect((await ask("/v1/server")).json()).toEqual({ name: "Harness Guides", version: "9.9.9", protocol: 1, eveClientId: CLIENT, open: false, relay: true });

    const signIn = async (id) => ask("/v1/auth/eve", { method: "POST", body: JSON.stringify({ accessToken: await jwt(claimsFor(id, { aud: [CLIENT, "EVE Online"] })) }) });
    expect((await signIn(7002)).json().error).toBe("not_member");
    const { key } = (await signIn(7001)).json();
    const mine = { Authorization: `Bearer ${key}` };
    expect((await ask("/v1/me", { headers: mine })).json()).toMatchObject({ admin: true, character: { id: 7001 } });

    const sent = await ask("/v1/images", { method: "POST", headers: mine, body: PNG });
    expect(sent.status).toBe(201);
    const { url } = sent.json();
    expect(url).toMatch(/^https:\/\/guides\.test\/[0-9a-f]{32}\.png$/);
    const path = new URL(url).pathname;

    await running.stop();
    await up();
    expect(said).toHaveLength(1);
    expect((await ask("/v1/me", { headers: mine })).status).toBe(200);
    // Whatever a proxy in front calls it.
    for (const host of ["guides.test", "server:8080"]) {
      const shown = await ask(path, { host });
      expect(shown.status).toBe(200);
      expect(shown.bytes.equals(PNG)).toBe(true);
      expect(shown.headers).toMatchObject({ "content-type": "image/png", "x-content-type-options": "nosniff", "content-length": String(PNG.length) });
    }
    expect((await ask(path, { method: "HEAD" })).status).toBe(200);
    expect((await ask("/../server.db")).status).toBe(404);

    const gone = await ask("/v1/images/delete", { method: "POST", headers: mine, body: JSON.stringify({ ids: [path.slice(1, 33)] }) });
    expect(gone.json().deleted).toHaveLength(1);
    expect((await ask(path)).status).toBe(404);
    expect(readdirSync(join(folder, "images"))).toEqual([]);
  });

  it("carries chat over a live connection, and hangs up when it stops", async () => {
    const { key } = (await ask("/v1/auth/eve", { method: "POST", body: JSON.stringify({ accessToken: await jwt(claimsFor(7001, { aud: [CLIENT, "EVE Online"] })) }) })).json();
    const mine = { Authorization: `Bearer ${key}` }, heard = [];
    const open = (headers) => new Promise((done) => {
      const ws = new WebSocket(`ws://127.0.0.1:${running.port}/v1/chat/socket`, { headers });
      ws.on("message", (m) => heard.push(m.toString())).on("close", (code) => heard.push(code)).on("error", () => {});
      ws.on("open", () => done(ws)).on("unexpected-response", (_, r) => done(r.statusCode));
    });
    expect(await open({ Authorization: "Bearer nobody" })).toBe(401);

    const channel = (await ask("/v1/chat/channels", { method: "POST", headers: mine, body: JSON.stringify({ name: "talk" }) })).json();
    const ws = await open(mine);
    ws.send("ping");
    await vi.waitFor(() => expect(heard).toEqual(["pong"]));
    const sent = await ask(`/v1/chat/channels/${channel.id}/messages`, { method: "POST", headers: mine, body: JSON.stringify({ clientId: "over-the-wire", body: "o7 ☺" }) });
    expect(sent.status).toBe(201);
    await vi.waitFor(() => expect(JSON.parse(heard.at(-1))).toEqual({ type: "messages", messages: [sent.json()] }));
    await ask(`/v1/chat/channels/${channel.id}`, { method: "DELETE", headers: mine });
    await vi.waitFor(() => expect(heard.at(-1)).toBe(4001));

    await open(mine);
    await running.stop();
    await vi.waitFor(() => expect(heard.at(-1)).toBe(1006));
    await up();
  });

  it("passes bytes between a phone and its EVE Console, over real connections", async () => {
    const { key } = (await ask("/v1/auth/eve", { method: "POST", body: JSON.stringify({ accessToken: await jwt(claimsFor(7001, { aud: [CLIENT, "EVE Online"] })) }) })).json();
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" }), spki = pair.publicKey.export({ type: "spki", format: "der" });
    const room = createHash("sha256").update(spki).digest("base64url"), word = Buffer.alloc(32, 7), time = Math.floor(Date.now() / 1000);
    const headers = {
      Authorization: `Bearer ${key}`, "X-Relay-Key": spki.toString("base64url"), "X-Relay-Time": String(time),
      "X-Relay-Signature": sign("sha256", Buffer.from(`eveconsole-relay\nguides.test\n${room}\n${time}`), { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url"),
      "X-Relay-Phones": createHash("sha256").update(word).digest().subarray(0, 16).toString("base64url"),
    };
    const open = (path, headers) => new Promise((done) => {
      const heard = [], ws = new WebSocket(`ws://127.0.0.1:${running.port}${path}`, { headers });
      ws.on("message", (m, binary) => heard.push(binary ? m : m.toString())).on("close", (code) => heard.push(code)).on("error", () => {});
      ws.on("open", () => done({ ws, heard })).on("unexpected-response", (_, r) => done({ status: r.statusCode }));
    });
    const theirs = { Authorization: `Bearer ${word.toString("base64url")}` };
    expect((await open(`/v1/relay/${room}`, theirs)).status).toBe(404);
    const pc = await open("/v1/relay", headers);
    expect(pc.status).toBeUndefined();
    const phone = await open(`/v1/relay/${room}`, theirs);
    await vi.waitFor(() => expect(pc.heard).toHaveLength(1));
    const number = Buffer.alloc(4), sent = Buffer.from(Array.from({ length: 40_000 }, (_, i) => i % 256));
    number.writeUInt32BE(JSON.parse(pc.heard[0]).open);
    phone.ws.send(sent);
    await vi.waitFor(() => expect(pc.heard).toHaveLength(2));
    expect(pc.heard[1].equals(Buffer.concat([number, sent]))).toBe(true);
    pc.ws.send(pc.heard[1]);
    await vi.waitFor(() => expect(phone.heard).toHaveLength(1));
    expect(phone.heard[0].equals(sent)).toBe(true);
    pc.ws.close();
    await vi.waitFor(() => expect(phone.heard.at(-1)).toBe(4004));
  });

  it("stops reading a sign-in far too long to be one", async () => {
    expect((await ask("/v1/auth/eve", { method: "POST", body: JSON.stringify({ accessToken: "x".repeat(40_000) }) })).status).toBe(400);
  });
});
