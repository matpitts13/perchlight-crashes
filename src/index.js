// perchlight-crashes: a self-hosted crash and error report collector for
// desktop apps and games, on Cloudflare Workers + D1 + R2.
import { handleIngest, matchIngest } from "./routes/ingest.js";
import { handleAdmin } from "./routes/admin.js";
import { runMaintenance } from "./lib/maintenance.js";
import { fail, text } from "./lib/http.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      const ingest = matchIngest(path);
      if (ingest) return await handleIngest(request, env, ctx, { ...ingest, url });
      if (path === "/health") return text("ok\n");
      const i = path.indexOf("/api/");
      if (i >= 0) return await handleAdmin(request, env, ctx, path.slice(i + 5));
      if (path === "/" || path === "") {
        return text("perchlight-crashes is running. Reports go to /api/<project>/...; manage it with the command-line tool.\n");
      }
      return text("Not found\n", 404);
    } catch (err) {
      // Never log query strings: they carry keys.
      console.error(`${request.method} ${path}: ${err instanceof Error ? err.stack : String(err)}`);
      return path.includes("/api/") ? fail(500, "Something went wrong on the server. Check the Worker's logs.") : text("Server error\n", 500);
    }
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      runMaintenance(env)
        .then((r) => console.log(`maintenance: ${JSON.stringify(r)}`))
        .catch((err) => console.error(`maintenance: ${err instanceof Error ? err.stack : String(err)}`)),
    );
  },
};
