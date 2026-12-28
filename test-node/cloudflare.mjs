// What the tests take from Cloudflare's test runtime, made of the container's parts instead.

import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { unstable_readConfig } from "wrangler";
import { Database } from "../node/sqlite.mjs";
import { Files } from "../node/files.mjs";
import { objectsOf } from "../node/hub.mjs";
import { ChatHub } from "../src/chat-hub";
import { RelayRoom } from "../src/relay";
import { SETTINGS } from "../test/settings";

const root = resolve(import.meta.dirname, "..");
export const MIGRATIONS = readdirSync(join(root, "migrations")).filter((f) => f.endsWith(".sql")).sort()
  .map((name) => ({ name, sql: readFileSync(join(root, "migrations", name), "utf8") }));

const DB = new Database(":memory:");
DB.migrate(MIGRATIONS);

export const env = {
  ...unstable_readConfig({ config: join(root, "wrangler.jsonc") }).vars, ...SETTINGS,
  DB, IMAGES: new Files(mkdtempSync(join(tmpdir(), "eveconsole-services-test-"))),
};
Object.assign(env, { HUB: objectsOf(ChatHub, env), RELAY: objectsOf(RelayRoom, env) });

export function createExecutionContext() {
  const work = [];
  return { work, waitUntil: (p) => work.push(p), passThroughOnException() {} };
}
export const createScheduledController = () => ({});
export const waitOnExecutionContext = (ctx) => Promise.all(ctx.work);
