// The same tests again, on Node with the container's database and picture store in the place of
// Cloudflare's, and the container's own.

import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/**/*.test.ts", "test-node/**/*.test.mjs"], environment: "node", execArgv: ["--disable-warning=ExperimentalWarning"] },
  resolve: { alias: { "cloudflare:test": resolve(import.meta.dirname, "test-node/cloudflare.mjs") } },
});
