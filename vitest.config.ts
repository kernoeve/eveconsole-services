import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { SETTINGS } from "./test/settings.ts";

export default defineConfig(async () => ({
  test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/setup.ts"] },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        compatibilityFlags: ["nodejs_compat"],
        bindings: { TEST_MIGRATIONS: await readD1Migrations("./migrations"), ...SETTINGS },
      },
    }),
  ],
}));
