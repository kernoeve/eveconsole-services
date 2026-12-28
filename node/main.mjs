// What the container runs: the module that is put on Cloudflare too, with what came with it.

import { readFileSync } from "node:fs";
import worker, { ChatHub, RelayRoom } from "../dist/index.js";
import { BadSettings, settingsFrom, start } from "./server.mjs";

const manifest = JSON.parse(readFileSync(new URL("../dist/manifest.json", import.meta.url), "utf8"));

try {
  const settings = settingsFrom(process.env, manifest);
  const running = await start({ worker, ChatHub, RelayRoom, manifest, settings, folder: process.env.DATA ?? "/data", port: Number(process.env.PORT ?? 8080) });
  console.log(`${settings.SERVER_NAME}: version ${manifest.version}, for https://${settings.API_HOST}, on port ${running.port}`);
  if (settings.SIGN_IN === "everyone") console.log("SIGN_IN is everyone: any EVE character may sign in.");

  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, () => running.stop().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); }));
} catch (e) {
  // Something to set right is said as it is; anything else with where it happened.
  console.error(e instanceof BadSettings ? e.message : e);
  process.exit(1);
}
