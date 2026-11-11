import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(root, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // A stand-in for perchlight-updates' database (the optional link).
          d1Databases: ["UPDATES_DB"],
          bindings: {
            TEST_MIGRATIONS: migrations,
            ADMIN_TOKEN: "test-admin-token-123",
            ALERT_EMAIL_TO: "me@example.com",
            ALERT_EMAIL_FROM: "Crashes <crashes@example.com>",
            // Count every refusal exactly in tests (production: 1 in 100, weight 100).
            REFUSAL_SAMPLE: "1",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.js"],
      include: ["test/**/*.test.js"],
      exclude: ["test/node/**"],
    },
  };
});
