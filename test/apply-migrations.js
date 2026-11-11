import { applyD1Migrations, env } from "cloudflare:test";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// perchlight-updates' releases table, for the optional UPDATES_DB link.
await env.UPDATES_DB.prepare(
  `CREATE TABLE IF NOT EXISTS releases (id INTEGER PRIMARY KEY, channel TEXT NOT NULL, version TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'draft', rollout INTEGER NOT NULL DEFAULT 100)`,
).run();
