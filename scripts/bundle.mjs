// Builds the Worker as `wrangler deploy` would, without deploying, and writes what a server of
// somebody's own is set up from:
//
//   dist/index.js        the module Cloudflare runs
//   dist/manifest.json   its version, its SHA-256, what it needs bound, and the migrations in order
//
// A release attaches both. Nothing here touches Cloudflare.

import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { unstable_readConfig } from "wrangler";

const root = resolve(import.meta.dirname, ".."), dist = resolve(root, "dist");
const read = (path) => readFileSync(resolve(root, path), "utf8");

const pkg = JSON.parse(read("package.json"));
const config = unstable_readConfig({ config: resolve(root, "wrangler.jsonc") });
if (config.vars.SERVICE_VERSION !== pkg.version) {
  console.error(`wrangler.jsonc says SERVICE_VERSION ${config.vars.SERVICE_VERSION} but package.json says ${pkg.version}; make them agree.`);
  process.exit(1);
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
execSync("npx wrangler deploy --dry-run --outdir dist", { cwd: root, stdio: "inherit" });

// The limits and the version are the same for every server. The rest of eveconsole.com's settings
// are its own, and ⚠️ SIGN_IN above all: a server set up from this is for members until it says not.
const OWN = ["API_HOST", "IMAGE_HOST", "EVE_CLIENT_ID", "SERVER_NAME", "SIGN_IN"];
const vars = Object.fromEntries(Object.entries(config.vars).filter(([name]) => !OWN.includes(name)));

const manifest = {
  name: pkg.name,
  version: pkg.version,
  protocol: Number(/export const PROTOCOL = (\d+)/.exec(read("src/env.ts"))[1]),
  script: "index.js",
  sha256: createHash("sha256").update(readFileSync(resolve(dist, "index.js"))).digest("hex"),
  compatibilityDate: config.compatibility_date,
  compatibilityFlags: config.compatibility_flags ?? [],
  crons: config.triggers.crons,
  bindings: { d1: "DB", r2: "IMAGES", durableObjects: config.durable_objects.bindings.map((b) => ({ name: b.name, className: b.class_name })), vars, ask: [...OWN, "ADMIN_CHARACTERS"], secrets: ["ADMIN_TOKEN"] },
  // What Cloudflare has to be told once about the classes, by tag.
  classes: config.migrations.map((m) => ({ tag: m.tag, newSqliteClasses: m.new_sqlite_classes ?? [] })),
  migrations: readdirSync(resolve(root, "migrations")).filter((f) => f.endsWith(".sql")).sort()
    .map((name) => ({ name, sql: read(`migrations/${name}`) })),
  builtAt: new Date().toISOString(),
};
writeFileSync(resolve(dist, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`dist/index.js  version ${pkg.version}  protocol ${manifest.protocol}  ${manifest.migrations.length} migrations  sha256 ${manifest.sha256.slice(0, 12)}…`);
