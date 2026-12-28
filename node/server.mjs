// Runs the server without Cloudflare: the same module, given a SQLite file for a database and a
// folder for its pictures, and listening on a port of its own.
//
// ⚠️ It speaks plain http. EVE Console only talks to a server over https, so something in front of it
// has to have the certificate: docker/compose.yaml has Caddy do it.

import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { Database } from "./sqlite.mjs";
import { Files } from "./files.mjs";
import { listen, objectsOf } from "./hub.mjs";

const DAY = 86_400_000;

/** Something in the settings that has to be put right first. */
export class BadSettings extends Error {}

/** What the server's code is given, from the environment. The limits and the version come with the
 *  release, and any of the limits can be set too. */
export function settingsFrom(given, manifest) {
  const wrong = [];
  const need = (name, why) => {
    const value = (given[name] ?? "").trim();
    if (!value) wrong.push(`${name} is not set: ${why}`);
    return value;
  };

  const host = need("SERVER_HOST", "the address the server is reached at, such as guides.example.com").replace(/^https:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  if (host && !/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) wrong.push("SERVER_HOST is an address alone, such as guides.example.com, with no port or path");
  const client = need("EVE_CLIENT_ID", "the Client ID of an EVE application of its own, from developers.eveonline.com");
  if (client && !/^[0-9a-f]{32}$/i.test(client)) wrong.push("EVE_CLIENT_ID is 32 letters and digits");
  const name = need("SERVER_NAME", "what EVE Console lists the server as");
  // ⚠️ Without one nobody could sign in to a server for members, nor say who they are.
  const admins = need("ADMIN_CHARACTERS", "the id of the character that runs it; several have commas between");
  if (admins && !/^\d+(\s*,\s*\d+)*$/.test(admins)) wrong.push("ADMIN_CHARACTERS is character ids, which are numbers, not names");

  const limits = {};
  for (const [limit, usual] of Object.entries(manifest.bindings.vars)) {
    if (limit === "SERVICE_VERSION") continue;
    limits[limit] = (given[limit] ?? "").trim() || usual;
    if (!/^\d+$/.test(limits[limit])) wrong.push(`${limit} is a whole number`);
  }
  if (wrong.length > 0) throw new BadSettings(wrong.join("\n"));

  return {
    ...limits,
    SERVICE_VERSION: manifest.version,
    API_HOST: host, IMAGE_HOST: host, EVE_CLIENT_ID: client.toLowerCase(), SERVER_NAME: name, ADMIN_CHARACTERS: admins,
    SIGN_IN: (given.SIGN_IN ?? "").trim() || undefined,
    PHONE_RELAY: (given.PHONE_RELAY ?? "").trim().toLowerCase() || undefined,
    ADMIN_TOKEN: (given.ADMIN_TOKEN ?? "").trim() || undefined,
  };
}

/** Starts it. Answers with its port and how to stop it. */
export async function start({ worker, ChatHub, RelayRoom, manifest, settings, folder, port = 8080, say = console.log }) {
  mkdirSync(folder, { recursive: true });
  const db = new Database(join(folder, "server.db"));
  let applied;
  try {
    applied = db.migrate(manifest.migrations);
  } catch (e) {
    db.close();
    throw e;
  }
  if (applied.length > 0) say(`Tables brought up to date: ${applied.join(", ")}`);

  const env = { ...settings, DB: db, IMAGES: new Files(join(folder, "images")) };
  Object.assign(env, { HUB: objectsOf(ChatHub, env), RELAY: objectsOf(RelayRoom, env) });
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const listener = getRequestListener((request) => worker.fetch(request, env, ctx), { hostname: settings.API_HOST });
  const server = createServer((request, response) => {
    // It has one address, whatever a proxy in front calls it on the way here.
    request.headers.host = settings.API_HOST;
    return listener(request, response);
  });
  const hangUp = listen(server, (request) => {
    // Headers alone: one that becomes a connection carries nothing else.
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string") headers.set(name, value);
    return worker.fetch(new Request(new URL(request.url, `https://${settings.API_HOST}`), { headers }), env, ctx);
  });
  await new Promise((ready, failed) => server.once("error", failed).listen(port, ready));

  // What Cloudflare does by the clock: once on starting, and then every day.
  const daily = async () => {
    const work = [];
    await worker.scheduled({}, env, { waitUntil: (p) => work.push(p) });
    await Promise.all(work);
  };
  const clock = setInterval(() => daily().catch((e) => console.error("The daily clearing failed:", e)), DAY);
  await daily();

  return {
    port: server.address().port,
    async stop() {
      clearInterval(clock);
      hangUp();
      server.closeIdleConnections();
      await new Promise((done) => server.close(done));
      db.close();
    },
  };
}
