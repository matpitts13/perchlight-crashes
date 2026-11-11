// End-to-end checks, free and local. Starts `wrangler dev` with a fresh local
// D1 and R2, then:
//   1. a real Electron app with only crashReporter.start({ submitURL }) crashes
//      its main process, then a renderer; the uploads must arrive as pending
//      native crashes with the right release, process type and fields, and the
//      app must record the server's report id;
//   2. a real @sentry/node sends errors (one large enough to be gzipped) and
//      transactions; errors are grouped, transactions counted and refused, and
//      the SDK must stop sending them after the first X-Sentry-Rate-Limits;
//   3. @sentry/electron with a DSN here: a native crash, sent on the next start
//      as an envelope with a minidump;
//   4. if minidump-stackwalk is installed (or PERCHLIGHT_STACKWALK points at
//      it), the CLI's `process` turns the Electron minidumps into stack traces.
//
//   cd e2e && npm install && npm run check
//
// Editors built on Electron (VS Code) set ELECTRON_RUN_AS_NODE; it's removed
// for the app's environment.

import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const wranglerJs = path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const cliJs = path.join(root, "cli", "perchlight-crashes.mjs");
const TOKEN = "e2e-admin-token-0123456789abcdef";
const work = await mkdtemp(path.join(os.tmpdir(), "perchlight-crashes-e2e-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function expect(label, ok, detail) {
  results.push({ label, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n      ${JSON.stringify(detail)?.slice(0, 1500)}`}`);
}
const note = (s) => console.log(`NOTE  ${s}`);

const port = await new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const base = `http://127.0.0.1:${port}`;
const persist = path.join(work, "state");
const mig = spawnSync(process.execPath, [wranglerJs, "d1", "migrations", "apply", "DB", "--local", "--persist-to", persist], { cwd: root, encoding: "utf8" });
if (mig.status !== 0) throw new Error(mig.stdout + mig.stderr);
const dev = spawn(
  process.execPath,
  [wranglerJs, "dev", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", persist, "--var", `ADMIN_TOKEN:${TOKEN}`, "--show-interactive-dev-session=false"],
  { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
);
let devLog = "";
dev.stdout.on("data", (d) => (devLog += d));
dev.stderr.on("data", (d) => (devLog += d));

/** wrangler dev's log without the polling noise. */
const interesting = () => devLog.split("\n").filter((l) => l.trim() && !/GET \/api\/(minidumps|issues|events|status|usage)/.test(l)).slice(-40).join("\n");

async function api(method, p, body) {
  const res = await fetch(`${base}/api/${p}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

async function waitFor(fn, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(1000);
  }
}

const { ELECTRON_RUN_AS_NODE: _ignored, ...inherited } = process.env;
async function runApp(mode, extraEnv, userData) {
  await mkdir(userData, { recursive: true });
  const r = spawnSync(electron, [here], {
    encoding: "utf8",
    env: { ...inherited, E2E_MODE: mode, E2E_USER_DATA: userData, ...extraEnv },
    timeout: 90_000,
  });
  const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("E2E_RESULT "));
  return { status: r.status, signal: r.signal, result: line ? JSON.parse(line.slice(11)) : null, stderr: r.stderr };
}

function cli(...args) {
  const extra = process.env.PERCHLIGHT_STACKWALK ? { PERCHLIGHT_STACKWALK: process.env.PERCHLIGHT_STACKWALK } : {};
  const r = spawnSync(process.execPath, [cliJs, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...extra, PERCHLIGHT_CRASHES_URL: base, PERCHLIGHT_CRASHES_TOKEN: TOKEN },
    timeout: 10 * 60_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

try {
  if (!(await waitFor(async () => (await fetch(`${base}/health`).catch(() => null))?.ok, 60000))) throw new Error(`wrangler dev didn't start:\n${devLog}`);

  // ── 1. Electron crashReporter ─────────────────────────────────────────────
  const project = await api("POST", "projects", { name: "E2E Electron" });
  const userData = path.join(work, "electron-user");
  const main = await runApp("crashpad-main", { SUBMIT_URL: project.electronUrl }, userData);
  note(`Electron main process exited with status ${main.status} signal ${main.signal}`);
  const pending = await waitFor(async () => {
    const r = await api("GET", "minidumps");
    return r.pending?.length ? r.pending : null;
  });
  expect("a main-process crash from crashReporter arrives as a pending minidump", Boolean(pending), interesting());
  if (pending) {
    const ev = (await api("GET", `events/${pending[0].id}`)).event;
    expect("release is the app's version (_version), process type 'browser', platform win32", ev.release === "1.0.0" && ev.process_type === "browser" && ev.os === "Windows", ev);
    const extra = ev.extra ?? {};
    expect("Electron's fields and extras were read (electron version, product, globalExtra, extra)", Boolean(extra.electron && extra.product && extra.extra?.channel === "e2e" && extra.extra?.main_only === "yes"), extra);
    expect("all text fields came before the minidump (fieldsIncomplete not set)", !extra.fieldsIncomplete, extra);
    expect("install id stored only as a hash", Boolean(ev.install_hash) && !JSON.stringify(ev).includes("e2e-install-1"), ev.install_hash);
    const att = (await api("GET", `events/${pending[0].id}`)).attachments[0];
    note(`Crashpad upload: ${att.size} bytes as received, Content-Encoding ${att.encoding || "none"}`);
    const status = await api("GET", "status");
    note(`gzip bodies under wrangler dev: ${status.gzipBodies}`);
    const reports = await runApp("reports", { SUBMIT_URL: project.electronUrl }, userData);
    const ids = (reports.result?.reports ?? []).map((r) => r.id);
    expect("the app recorded the server's response body as the report id", ids.includes(pending[0].id), { ids, server: pending[0].id });
  }

  const renderer = await runApp("crashpad-renderer", { SUBMIT_URL: project.electronUrl }, path.join(work, "electron-user-2"));
  note(`renderer: ${JSON.stringify(renderer.result)}`);
  const rendererEv = await waitFor(async () => {
    const r = await api("GET", "minidumps");
    return r.pending?.find((e) => e.process_type === "renderer") ?? null;
  });
  expect("a renderer crash arrives with process type 'renderer'", Boolean(rendererEv), (await api("GET", "minidumps")).pending);
  const issues = (await api("GET", "issues")).issues;
  expect("each process type is its own 'not processed yet' issue", issues.filter((i) => i.kind === "native-pending").length >= 2, issues);

  // ── 2. @sentry/node ───────────────────────────────────────────────────────
  const sp = await api("POST", "projects", { name: "E2E Sentry Node" });
  const node = spawnSync(process.execPath, [path.join(here, "sentry-node.mjs")], { encoding: "utf8", env: { ...process.env, SENTRY_DSN: sp.dsn }, timeout: 60_000 });
  const nodeOut = (node.stdout ?? "").split("\n").find((l) => l.startsWith("E2E_RESULT "));
  note(`@sentry/node: ${nodeOut ?? node.stderr}`);
  const sIssues = (await api("GET", `issues?project=${sp.project.id}`)).issues;
  const boom = sIssues.find((i) => i.title === "Error: e2e boom from @sentry/node");
  expect("@sentry/node's error is grouped with its release", Boolean(boom) && boom.last_release === "e2e-node@2.0.0", sIssues);
  expect("the large (gzip-compressed by the SDK) event arrived too", sIssues.some((i) => i.title.startsWith("RangeError: e2e large event")), sIssues);
  if (boom) {
    const shown = cli("show", String(boom.id));
    expect("`show` prints the stack trace with in-app frames", /at deep/.test(shown.out), shown.out);
  }
  const usage = await api("GET", "usage?days=1");
  const tx = usage.discarded.filter((d) => d.project_id === sp.project.id && (d.item_type === "transaction" || d.item_type === "span")).reduce((n, d) => n + d.count, 0);
  expect("transactions (sent as spans by this SDK) are counted and discarded; after the first X-Sentry-Rate-Limits the SDK stops sending them", tx === 1, usage.discarded);
  const status2 = await api("GET", "status");
  note(`gzip bodies after @sentry/node: ${status2.gzipBodies}`);

  // ── 3. @sentry/electron ───────────────────────────────────────────────────
  const se = await api("POST", "projects", { name: "E2E Sentry Electron" });
  const seData = path.join(work, "sentry-electron-user");
  const c1 = await runApp("sentry-crash", { SENTRY_DSN: se.dsn }, seData);
  note(`@sentry/electron crash run: status ${c1.status}`);
  const c2 = await runApp("sentry-send", { SENTRY_DSN: se.dsn }, seData);
  note(`@sentry/electron send run: ${JSON.stringify(c2.result)}`);
  const seEvent = await waitFor(async () => {
    const r = await api("GET", `minidumps?project=${se.project.id}`);
    return r.pending?.[0] ?? null;
  }, 30000);
  expect("@sentry/electron's native crash arrives as an envelope with a minidump attachment", Boolean(seEvent) && seEvent.attachments.some((a) => a.kind === "minidump" && a.container === "envelope"), seEvent ?? (await api("GET", `issues?project=${se.project.id}&status=all`)));
  if (seEvent) {
    const ev = (await api("GET", `events/${seEvent.id}`)).event;
    note(`@sentry/electron envelope: release ${ev.release}, encoding ${seEvent.attachments[0].encoding || "none"}, process ${ev.process_type}`);
    expect("its release comes from the SDK", ev.release === "e2e-electron@3.0.0", ev);
  }

  // ── 4. minidump-stackwalk (optional) ──────────────────────────────────────
  const probe = spawnSync(process.env.PERCHLIGHT_STACKWALK ?? "minidump-stackwalk", ["--version"], { encoding: "utf8" });
  if (probe.error) {
    note("minidump-stackwalk isn't installed: skipping the real `process` check (the test suite covers it with a fake).");
  } else {
    note(`minidump-stackwalk: ${(probe.stdout || probe.stderr).trim()}`);
    const run = cli("process", "--project", String(project.project.id));
    console.log(run.out.trim().split("\n").map((l) => `      ${l}`).join("\n"));
    expect("`process` turns the Electron minidumps into stack traces with a crashing module", run.code === 0 && /-> issue #\d+/.test(run.out) && !/couldn't process/.test(run.out), run.out);
    const after = (await api("GET", `issues?project=${project.project.id}`)).issues.filter((i) => i.kind === "native");
    note(`native issues after processing: ${after.map((i) => `${i.title} @ ${i.culprit}`).join(" | ")}`);
    const se2 = cli("process", "--project", String(se.project.id));
    console.log(se2.out.trim().split("\n").map((l) => `      ${l}`).join("\n"));
    expect("`process` handles @sentry/electron's envelope minidump too", se2.code === 0 && !/couldn't process/.test(se2.out), se2.out);
  }
} catch (err) {
  expect("no unexpected error", false, `${err instanceof Error ? err.stack : String(err)}\n${interesting()}`);
} finally {
  if (dev.pid) {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(dev.pid), "/T", "/F"]);
    else dev.kill("SIGTERM");
  }
  await sleep(500);
  await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
}

const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `\n${failed} of ${results.length} checks failed.` : `\nAll ${results.length} checks passed.`);
process.exitCode = failed ? 1 : 0;
