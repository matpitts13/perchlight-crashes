// The CLI's `process` round trip, for real: the Worker runs under `wrangler
// dev` (local D1 and R2), a Crashpad-style gzip upload goes in over HTTP, and
// the CLI runs as a separate process with a fake minidump-stackwalk.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOKEN = "cli-test-admin-token-0123456789";
const wranglerJs = path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const persist = mkdtempSync(path.join(os.tmpdir(), "perchlight-crashes-cli-"));
let dev;
let base;

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

before(async () => {
  const mig = spawnSync(process.execPath, [wranglerJs, "d1", "migrations", "apply", "DB", "--local", "--persist-to", persist], { cwd: root, encoding: "utf8", input: "y\n" });
  assert.equal(mig.status, 0, `${mig.stdout}${mig.stderr}`);
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  dev = spawn(
    process.execPath,
    [wranglerJs, "dev", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", persist, "--var", `ADMIN_TOKEN:${TOKEN}`, "--var", "REFUSAL_SAMPLE:1", "--var", "ALERT_EMAIL_TO:", "--show-interactive-dev-session=false"],
    { cwd: root, stdio: "ignore", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
  );
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev didn't start");
});

after(() => {
  if (dev?.pid) {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(dev.pid), "/T", "/F"]);
    else dev.kill("SIGTERM");
  }
  try {
    rmSync(persist, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch {
    // workerd may still hold its files for a moment on Windows; it's a temp folder
  }
});
function cli(...args) {
  const extraEnv = typeof args[args.length - 1] === "object" ? args.pop() : {};
  const r = spawnSync(process.execPath, [path.join(root, "cli", "perchlight-crashes.mjs"), ...args], {
    encoding: "utf8",
    env: { ...process.env, PERCHLIGHT_CRASHES_URL: base, PERCHLIGHT_CRASHES_TOKEN: TOKEN, ...extraEnv },
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function crashpadUpload(dump, version) {
  const boundary = "----crashpad-cli-test";
  const fields = { ver: "39.2.0", platform: "win32", process_type: "browser", _version: version, _productName: "CliApp", prod: "Electron", guid: `g-${version}` };
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="upload_file_minidump"; filename="dump"\r\nContent-Type: application/octet-stream\r\n\r\n`));
  parts.push(dump, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: gzipSync(Buffer.concat(parts)), contentType: `multipart/form-data; boundary=${boundary}` };
}

test("project create, a gzip Crashpad upload, process with a fake stackwalk, show", async () => {
  const created = cli("project", "create", "CliApp");
  assert.equal(created.code, 0, created.out);
  const electronUrl = /Electron submitURL:\s+(\S+)/.exec(created.out)[1];
  assert.match(electronUrl, /\/api\/1\/minidump\/\?sentry_key=[0-9a-f]{32}$/);

  const good = Buffer.concat([Buffer.from("MDMP"), Buffer.alloc(5000, 7)]);
  const corrupt = Buffer.alloc(3000, 1);
  const ids = [];
  for (const [dump, version] of [[good, "1.0.0"], [corrupt, "1.0.1"]]) {
    const up = crashpadUpload(dump, version);
    const res = await fetch(electronUrl, { method: "POST", headers: { "Content-Type": up.contentType, "Content-Encoding": "gzip" }, body: up.body });
    assert.equal(res.status, 200);
    ids.push(await res.text());
  }

  const before = cli("issues");
  assert.match(before.out, /Native crash, not processed yet \(browser, 1\.0\.0\)/);

  const fake = path.join(root, "test", "node", "fake-stackwalk.mjs");
  const run = cli("process", "--stackwalk", fake, "--symbols", path.join(root, "test"));
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, new RegExp(`${ids[0]}: EXCEPTION_ACCESS_VIOLATION_WRITE: in my_addon.node!Renderer::draw -> issue #(\\d+) \\(new\\)`));
  assert.match(run.out, new RegExp(`${ids[1]}: Native crash, couldn't process \\(Error: HeaderMismatch: the file isn't a minidump\\) -> issue #\\d+ \\(new\\)`));
  assert.match(run.out, /Processed 2 of 2/);

  const issueId = /issue #(\d+) \(new\)/.exec(run.out)[1];
  const shown = cli("show", issueId);
  assert.equal(shown.code, 0, shown.out);
  assert.match(shown.out, /at Renderer::draw \(my_addon\.node\)/);
  assert.match(shown.out, /at 0x55aa \(electron\.exe\)/);
  assert.match(shown.out, /modules without symbols: electron\.exe/);

  // Nothing left; a second run changes nothing.
  assert.match(cli("process", "--stackwalk", fake).out, /Nothing to process/);

  // The raw upload is still there: save the minidump out of it.
  const ev = await (await fetch(`${base}/api/events/${ids[0]}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const att = ev.attachments[0].id;
  const out = path.join(root, "test", "node", "out.dmp");
  const saved = cli("attachment", String(att), "--out", out);
  assert.match(saved.out, /Saved 5004 bytes/);
  assert.deepEqual(readFileSync(out), good);
  rmSync(out, { force: true });
});

test("a missing minidump-stackwalk is reported, and nothing is marked failed", async () => {
  const res = await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const { projects } = await res.json();
  const p = projects[0];
  const up = crashpadUpload(Buffer.concat([Buffer.from("MDMP"), Buffer.alloc(100)]), "2.0.0");
  await fetch(p.electronUrl, { method: "POST", headers: { "Content-Type": up.contentType, "Content-Encoding": "gzip" }, body: up.body });
  const r = cli("process", "--stackwalk", path.join(root, "no-such-stackwalk.exe"));
  assert.equal(r.code, 1);
  assert.match(r.out, /cargo install minidump-stackwalk/);
  const list = await (await fetch(`${base}/api/minidumps`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.equal(list.pending.length, 1);
});

async function upload(electronUrl, body, contentType) {
  const res = await fetch(electronUrl, { method: "POST", headers: { "Content-Type": contentType, "Content-Encoding": "gzip" }, body });
  assert.equal(res.status, 200);
  return res.text();
}

test("one bad report never stops a run: corrupt gzip, a gzip bomb and a hung stackwalk each fail on their own", async () => {
  const { projects } = await (await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const url = projects[0].electronUrl;
  const fake = path.join(root, "test", "node", "fake-stackwalk.mjs");
  // Corrupt: a good start (so the Worker reads its fields) but a cut-off end.
  const good = crashpadUpload(Buffer.concat([Buffer.from("MDMP"), Buffer.alloc(200_000, 3)]), "3.0.0");
  const corruptId = await upload(url, good.body.subarray(0, good.body.length - 40), good.contentType);
  // A bomb: 3 MB of minidump that the CLI is told to refuse past 1 MB.
  const bomb = crashpadUpload(Buffer.concat([Buffer.from("MDMP"), Buffer.alloc(3_000_000)]), "3.0.1");
  const bombId = await upload(url, bomb.body, bomb.contentType);
  const okId = await upload(url, crashpadUpload(Buffer.concat([Buffer.from("MDMP"), Buffer.alloc(100, 1)]), "3.0.2").body, good.contentType.replace(/boundary=.*/, "boundary=----crashpad-cli-test"));
  const run = cli("process", "--stackwalk", fake, { PERCHLIGHT_MAX_INFLATE_BYTES: String(1024 * 1024) });
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, new RegExp(`${corruptId}: Native crash, couldn't process \\(the stored report couldn't be decompressed`));
  assert.match(run.out, new RegExp(`${bombId}: Native crash, couldn't process \\(the stored report inflates to more than <n> bytes\\)`));
  assert.match(run.out, new RegExp(`${okId}: EXCEPTION_ACCESS_VIOLATION_WRITE`));

  // A stackwalk that hangs: timed out, marked failed, the run carries on.
  const hungId = await upload(url, crashpadUpload(Buffer.concat([Buffer.from("MDMP"), Buffer.alloc(100, 2)]), "3.0.3").body, good.contentType);
  const hung = cli("process", "--stackwalk", fake, { FAKE_STACKWALK_SLEEP_MS: "5000", PERCHLIGHT_STACKWALK_TIMEOUT_MS: "500" });
  assert.equal(hung.code, 0, hung.out);
  assert.match(hung.out, new RegExp(`${hungId}: Native crash, couldn't process \\(couldn't run minidump-stackwalk: ETIMEDOUT\\)`));
});
test("a misconfigured --stackwalk stops the run without failing anything; --retry-failed re-queues failures", async () => {
  const { projects } = await (await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const up = crashpadUpload(Buffer.concat([Buffer.from("MDMP"), Buffer.alloc(100, 4)]), "4.0.0");
  const id = await upload(projects[0].electronUrl, up.body, up.contentType);
  const bad = cli("process", "--stackwalk", path.join(root, "README.md")); // not a program
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /Check --stackwalk/);
  const pending = await (await fetch(`${base}/api/minidumps`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.ok(pending.pending.some((e) => e.id === id), "still pending");

  const fake = path.join(root, "test", "node", "fake-stackwalk.mjs");
  const run = cli("process", "--retry-failed", "--stackwalk", fake);
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /failed report\(s\) are pending again/);
  assert.match(run.out, new RegExp(`${id}: EXCEPTION_ACCESS_VIOLATION_WRITE`));
});