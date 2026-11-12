#!/usr/bin/env node
// perchlight-crashes command-line tool. Node 22+, no dependencies.
//
//   PERCHLIGHT_CRASHES_URL=https://crashes.example.com
//   PERCHLIGHT_CRASHES_TOKEN=<your ADMIN_TOKEN>
//   node cli/perchlight-crashes.mjs issues
//
// Run with no arguments for the full list of commands.

import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { boundaryOf, extractFile } from "../src/lib/multipart.js";
import { itemJson, parseEnvelope } from "../src/lib/envelope.js";

const ELECTRON_SYMBOLS = "https://symbols.electronjs.org";

const HELP = `perchlight-crashes: your crash and error reports.

Set PERCHLIGHT_CRASHES_URL (your server, e.g. https://crashes.example.com)
and PERCHLIGHT_CRASHES_TOKEN (its ADMIN_TOKEN) first. --url overrides the URL.

  project create <name>      A new project: prints its DSN and Electron submitURL
  project list               Projects, with their DSNs
  project set <id>           [--active on|off] [--sample-rate 0.5] [--name <name>]
                             [--rotate-key] (a new public key: the old one stops working)
  issues                     Unresolved issues, newest first
      --project <id>  --status unresolved|resolved|ignored|all  --limit <n>
  show <issue>               One issue: counts per release and its latest stack trace
  resolve <issue>            [--release <version>] (default: its latest release)
  ignore <issue>             No more alerts for it (it keeps counting)
  reopen <issue>
  merge <issue> <into>       Merge an issue into another; future reports follow
  process                    Turn pending minidumps into stack traces, on this machine
      --project <id>         only this project
      --symbols <dir>        Breakpad .sym files (repeatable)
      --symbols-url <url>    a symbol server, e.g. Mozilla's Tecken (repeatable)
      --electron-symbols     also use Electron's symbol server (${ELECTRON_SYMBOLS})
      --stackwalk <path>     minidump-stackwalk (default: on PATH; cargo install minidump-stackwalk)
      --limit <n>            at most this many (default 50)
      --retry-failed         first put reports that failed back in the queue
                             (those whose minidump is still stored)
  attachment <id>            Save an attachment (a minidump, a log)   [--out <file>]
  forget <install-id>        Delete everything stored for an install   [--project <id>]
  test-alert                 Send a test alert through every channel
  status                     Settings problems, bindings, today's budget
  usage                      Daily counts, including everything refused   [--days 7]
`;

const OPTIONS = {
  url: { type: "string" },
  project: { type: "string" },
  status: { type: "string" },
  limit: { type: "string" },
  release: { type: "string" },
  active: { type: "string" },
  "sample-rate": { type: "string" },
  name: { type: "string" },
  symbols: { type: "string", multiple: true, default: [] },
  "symbols-url": { type: "string", multiple: true, default: [] },
  "electron-symbols": { type: "boolean", default: false },
  "retry-failed": { type: "boolean", default: false },
  "rotate-key": { type: "boolean", default: false },
  stackwalk: { type: "string" },
  out: { type: "string" },
  days: { type: "string", default: "7" },
  help: { type: "boolean", short: "h", default: false },
};

class CliError extends Error {}

function config(values) {
  const url = (values.url ?? process.env.PERCHLIGHT_CRASHES_URL ?? "").replace(/\/+$/, "");
  const token = process.env.PERCHLIGHT_CRASHES_TOKEN ?? "";
  if (!/^https?:\/\//.test(url)) throw new CliError("Set PERCHLIGHT_CRASHES_URL (or --url) to your server, e.g. https://crashes.example.com");
  if (!token) throw new CliError("Set PERCHLIGHT_CRASHES_TOKEN to your server's ADMIN_TOKEN.");
  const { protocol, hostname } = new URL(url);
  if (protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname)) {
    throw new CliError("Use https:// for your server, so the admin token isn't sent unencrypted (http:// works only for localhost).");
  }
  return { url, token };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Calls the admin API. Retries network errors and 5xx a few times. */
async function request(cfg, method, apiPath, body, { binary = false, attempts = 4 } = {}) {
  const headers = { Authorization: `Bearer ${cfg.token}` };
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(`${cfg.url}/api/${apiPath}`, { method, headers, body: payload });
    } catch (err) {
      if (attempt >= attempts) throw new CliError(`Can't reach ${cfg.url}: ${err instanceof Error ? err.message : String(err)}`);
      await sleep(500 * 2 ** attempt);
      continue;
    }
    if (res.status >= 500 && res.status !== 502 && attempt < attempts) {
      await sleep(500 * 2 ** attempt);
      continue;
    }
    if (binary && res.ok) return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { ok: false, error: text.slice(0, 300) || `HTTP ${res.status}` };
    }
    return { status: res.status, data };
  }
}

function check({ status, data }, what) {
  if (status >= 200 && status < 300 && data.ok !== false) return data;
  const extra = Array.isArray(data.missing) && data.missing.length ? `\n  - ${data.missing.join("\n  - ")}` : "";
  throw new CliError(`${what}: ${data.error ?? `HTTP ${status}`}${extra}`);
}

function table(rows, columns) {
  if (!rows.length) return console.log("(none)");
  const widths = columns.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length)));
  console.log(columns.map((c, i) => c.padEnd(widths[i])).join("  "));
  for (const r of rows) console.log(columns.map((c, i) => String(r[c] ?? "").padEnd(widths[i])).join("  "));
}

const issueId = (s) => {
  const n = Number(String(s ?? "").replace(/^#/, ""));
  if (!Number.isSafeInteger(n) || n <= 0) throw new CliError("Which issue? Give its number (from `issues`).");
  return n;
};
const short = (s, n = 70) => (String(s ?? "").length > n ? `${String(s).slice(0, n - 1)}…` : String(s ?? ""));
const day = (iso) => String(iso ?? "").slice(0, 10);

function frameLine(f) {
  const where = f.module ?? f.filename ?? f.abs_path ?? "";
  const fn = f.function ?? f.module_offset ?? f.instruction_addr ?? "?";
  const line = f.lineno ? `:${f.lineno}` : "";
  const file = f.module && f.filename ? `, ${f.filename}` : "";
  return `    at ${fn}${where ? ` (${where}${file}${line})` : ""}${f.in_app === false ? "  [not in app]" : ""}`;
}
async function show(cfg, id) {
  const d = check(await request(cfg, "GET", `issues/${id}`), "Showing the issue");
  const i = d.issue;
  const flags = [i.status, i.regressed ? "regressed" : null].filter(Boolean).join(", ");
  console.log(`#${i.id} ${i.title}  (${flags})`);
  console.log(`  ${i.kind} · ${i.platform || "?"} · ${i.event_count} events · first ${day(i.first_seen)} (${i.first_release ?? "unknown"}) · last ${day(i.last_seen)} (${i.last_release ?? "unknown"})`);
  if (i.culprit) console.log(`  at ${i.culprit}`);
  if (i.status === "resolved") console.log(`  resolved in ${i.resolved_in_release ?? "unknown"}; seen ${i.seen_after_resolve} times since in that release or older`);
  if (d.note) console.log(`  note: ${d.note}`);
  console.log("\nPer release:");
  table(d.releases.map((r) => ({ release: r.release, events: r.count, days: `${r.first_day}..${r.last_day}`, updates: r.updates ?? "" })), ["release", "events", "days", "updates"]);
  const e = d.latestEvent;
  if (!e) return console.log("\n(no stored event: counts only)");
  console.log(`\nLatest event ${e.id} (${e.received_at}, ${e.release || "unknown release"}${e.os ? `, ${e.os}` : ""}${e.process_type ? `, ${e.process_type}` : ""}, ${e.state})`);
  const x = e.exception ?? {};
  console.log(`  ${x.type ?? "Error"}${x.value ? `: ${short(x.value, 300)}` : ""}`);
  for (const f of (x.frames ?? []).slice(0, 25)) console.log(frameLine(f));
  if (x.native?.modules?.length) {
    const missing = x.native.modules.filter((m) => m.missingSymbols).map((m) => m.filename);
    if (missing.length) console.log(`  modules without symbols: ${short(missing.join(", "), 200)}`);
  }
  if (e.state === "pending") console.log("\n  Not processed yet: run `perchlight-crashes process` for a stack trace.");
  const crumbs = e.extra?.breadcrumbs ?? [];
  if (crumbs.length) {
    console.log("\nLast breadcrumbs:");
    for (const c of crumbs.slice(-8)) console.log(`  ${c.category ?? c.type ?? ""} ${short(c.message ?? JSON.stringify(c.data ?? {}), 100)}`);
  }
  if (e.attachments?.length) {
    console.log("\nAttachments:");
    for (const a of e.attachments) console.log(`  ${a.id}  ${a.name}  ${a.kind}${a.deleted_at ? "  (deleted)" : ""}`);
  }
}

// ── process ─────────────────────────────────────────────────────────────────

/** A problem with one stored report: it's marked failed and the run goes on. */
class ItemError extends CliError {}

// A stored body is at most MAX_UPLOAD_MB compressed, but could inflate to
// anything (a gzip bomb): never inflate more than this.
const MAX_INFLATE = Number(process.env.PERCHLIGHT_MAX_INFLATE_BYTES) || 512 * 1024 * 1024;

function decode(bytes, encoding) {
  const b = Buffer.from(bytes);
  const opts = { maxOutputLength: MAX_INFLATE };
  try {
    if (encoding === "gzip") return new Uint8Array(gunzipSync(b, opts));
    if (encoding === "deflate" || encoding === "deflate-raw") {
      try {
        return new Uint8Array(inflateSync(b, opts));
      } catch (err) {
        if (err?.code === "ERR_BUFFER_TOO_LARGE") throw err;
        return new Uint8Array(inflateRawSync(b, opts));
      }
    }
  } catch (err) {
    if (err?.code === "ERR_BUFFER_TOO_LARGE") throw new ItemError(`the stored report inflates to more than ${MAX_INFLATE} bytes`);
    throw new ItemError(`the stored report couldn't be decompressed (${err instanceof Error ? err.message : String(err)})`);
  }
  return bytes;
}

/** Downloads an attachment and gets its bytes out of the raw body. */
async function fetchAttachment(cfg, att) {
  const r = await request(cfg, "GET", `attachments/${att.id}`, undefined, { binary: true });
  if (!r.bytes) {
    // Gone (deleted, expired, or no longer in R2): only this report fails.
    // Anything else (auth, 408, 429, 5xx) stops the run, so nothing is marked
    // failed because of a passing problem.
    if (r.status === 404 || r.status === 410) throw new ItemError(`attachment ${att.id}: ${r.data?.error ?? `HTTP ${r.status}`}`);
    check(r, `Downloading attachment ${att.id}`);
  }
  const container = r.headers.get("X-Container");
  const body = decode(r.bytes, r.headers.get("X-Encoding") ?? "");
  const out = { container, minidump: null, event: null };
  if (container === "multipart") {
    const boundary = boundaryOf(r.headers.get("X-Original-Content-Type"));
    if (!boundary) throw new ItemError(`attachment ${att.id}: no multipart boundary recorded`);
    out.minidump = extractFile(body, boundary, decodeURIComponent(r.headers.get("X-Part-Name") ?? "upload_file_minidump"));
  } else if (container === "envelope") {
    let env;
    try {
      env = parseEnvelope(body);
    } catch (err) {
      throw new ItemError(`the stored envelope can't be read (${err instanceof Error ? err.message : String(err)})`);
    }
    const index = r.headers.get("X-Item-Index");
    env.items.forEach((item, i) => {
      if (item.type === "event" && !out.event) out.event = itemJson(body, item);
      if (item.type !== "attachment") return;
      if (item.header.attachment_type === "event.minidump" && !out.minidump) out.minidump = body.subarray(item.start, item.end);
      if (index && index === String(i)) out.file = body.subarray(item.start, item.end);
    });
  } else {
    out.file = body;
  }
  return out;
}

function stackwalkCommand(values) {
  const exe = values.stackwalk ?? process.env.PERCHLIGHT_STACKWALK ?? "minidump-stackwalk";
  // A script (e.g. a test double) runs with this Node.
  return /\.(c|m)?js$/i.test(exe) ? { cmd: process.execPath, pre: [exe] } : { cmd: exe, pre: [] };
}

/** Runs minidump-stackwalk --json and maps its output to what the server takes. */
function runStackwalk(values, dumpPath) {
  const { cmd, pre } = stackwalkCommand(values);
  const args = [...pre, "--json"];
  for (const dir of values.symbols ?? []) args.push("--symbols-path", dir);
  const urls = [...(values["symbols-url"] ?? [])];
  if (values["electron-symbols"]) urls.push(ELECTRON_SYMBOLS);
  for (const u of urls) args.push("--symbols-url", u);
  args.push(dumpPath);
  const timeout = Number(process.env.PERCHLIGHT_STACKWALK_TIMEOUT_MS) || 10 * 60 * 1000;
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024, timeout });
  if (r.error && r.error.code === "ENOENT") {
    throw new CliError(`Can't run ${cmd}. Install it with: cargo install minidump-stackwalk (or pass --stackwalk <path>).`);
  }
  // Timed out or too much output: something about this minidump, so it fails
  // and the run goes on. Any other spawn error (not executable, permissions)
  // is a setup problem: stop, so every pending report isn't marked failed.
  if (r.error && (r.error.code === "ETIMEDOUT" || r.error.code === "ENOBUFS")) return { failed: `couldn't run minidump-stackwalk: ${r.error.code}` };
  if (r.error) throw new CliError(`Can't run ${cmd} (${r.error.code ?? r.error.message}). Check --stackwalk.`);
  let json;
  try {
    json = JSON.parse(r.stdout ?? "");
  } catch {
    const why = (r.stderr || r.stdout || `exit code ${r.status}`).trim().split(/\r?\n/).filter(Boolean).pop() ?? "no output";
    return { failed: short(why, 200) };
  }
  if (json.status && json.status !== "OK") return { failed: short(`minidump-stackwalk: ${json.status}`, 200) };
  const idx = json.crash_info?.crashing_thread;
  const thread = json.crashing_thread ?? (Number.isInteger(idx) ? json.threads?.[idx] : undefined);
  if (!thread || !Array.isArray(thread.frames) || !thread.frames.length) return { failed: "no crashing thread in the minidump" };
  return {
    minidump: {
      crashReason: json.crash_info?.type ?? null,
      crashAddress: json.crash_info?.address ?? null,
      crashingThread: Number.isInteger(idx) ? idx : null,
      os: [json.system_info?.os, json.system_info?.os_ver].filter(Boolean).join(" ") || null,
      cpu: json.system_info?.cpu_arch ?? null,
      frames: thread.frames.slice(0, 100).map((f) => ({
        module: f.module ?? null,
        function: f.function ?? null,
        module_offset: f.module_offset ?? null,
        offset: f.offset ?? null,
        file: f.file ?? null,
        line: Number.isInteger(f.line) ? f.line : null,
        trust: f.trust ?? null,
      })),
      modules: (json.modules ?? []).slice(0, 300).map((m) => ({
        filename: m.filename,
        codeId: m.code_id,
        debugId: m.debug_id,
        version: m.version,
        missingSymbols: Boolean(m.missing_symbols),
      })),
    },
  };
}

async function processPending(cfg, values) {
  const limit = Math.max(1, Math.min(200, Number.parseInt(values.limit ?? "50", 10) || 50));
  const q = new URLSearchParams({ limit: String(limit) });
  if (values.project) q.set("project", values.project);
  if (values["retry-failed"]) {
    const d = check(await request(cfg, "POST", "minidumps/retry", values.project ? { project: Number(values.project) } : {}), "Re-queuing failed reports");
    console.log(`${d.requeued} failed report(s) are pending again.`);
  }
  const { pending } = check(await request(cfg, "GET", `minidumps?${q}`), "Listing pending minidumps");
  if (!pending.length) return console.log("Nothing to process.");
  const work = await mkdtemp(path.join(os.tmpdir(), "perchlight-crashes-"));
  let done = 0;
  try {
    for (const ev of pending) {
      let body;
      try {
        let minidump = null;
        let event = null;
        // Every attachment of a report is inside the same raw body: download it once.
        const att = ev.attachments.find((a) => a.kind === "minidump") ?? ev.attachments[0];
        const got = await fetchAttachment(cfg, att);
        minidump = got.minidump;
        event = got.event;
        if (minidump) {
          const file = path.join(work, `${ev.id}.dmp`);
          await writeFile(file, minidump);
          body = runStackwalk(values, file);
          if (event) body.event = event;
          await rm(file, { force: true });
        } else if (event) {
          body = { event };
        } else {
          body = { failed: "no minidump or event found in the stored report" };
        }
      } catch (err) {
        // Missing tool, network or auth problems stop the run; anything wrong
        // with this one report marks it failed (visibly) and moves on.
        if (err instanceof CliError && !(err instanceof ItemError)) throw err;
        body = { failed: short(err instanceof Error ? err.message : String(err), 200) };
      }
      const r = await request(cfg, "POST", `events/${encodeURIComponent(ev.id)}/processed`, body);
      if (r.status === 409) {
        console.log(`${ev.id}: already processed elsewhere; skipped.`);
        continue;
      }
      const d = check(r, `Posting the result for ${ev.id}`);
      done++;
      console.log(`${ev.id}: ${d.title} -> issue #${d.issueId}${d.isNew ? " (new)" : ""}${body.failed ? `  [${body.failed}]` : ""}`);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  console.log(`Processed ${done} of ${pending.length}.`);
}

async function main() {
  const { values, positionals } = parseArgs({ options: OPTIONS, allowPositionals: true });
  const [command, ...args] = positionals;
  if (!command || values.help) {
    console.log(HELP);
    return;
  }
  const cfg = config(values);
  switch (command) {
    case "project": {
      const [sub, arg] = args;
      if (sub === "create") {
        if (!arg) throw new CliError("project create <name>");
        const d = check(await request(cfg, "POST", "projects", { name: arg }), "Creating the project");
        console.log(`Project ${d.project.id}: ${d.project.name}\n`);
        console.log(`  Sentry DSN:           ${d.dsn}`);
        console.log(`  Electron submitURL:   ${d.electronUrl}`);
        console.log(`  JSON reports:         ${d.reportUrl}\n`);
        return console.log("The key in these isn't a secret (it ships inside your app); it says which project a report is for.");
      }
      if (sub === "list") {
        const { projects } = check(await request(cfg, "GET", "projects"), "Listing projects");
        for (const p of projects) console.log(`${p.id}  ${p.name}${p.active ? "" : "  (switched off)"}\n    DSN ${p.dsn}\n    Electron ${p.electronUrl}`);
        return projects.length ? undefined : console.log("(none) Create one: project create <name>");
      }
      if (sub === "set") {
        const body = {};
        if (values.active !== undefined) body.active = ["on", "true", "yes"].includes(values.active);
        if (values["sample-rate"] !== undefined) body.sample_rate = Number(values["sample-rate"]);
        if (values.name !== undefined) body.name = values.name;
        if (values["rotate-key"]) body.rotate_key = true;
        const d = check(await request(cfg, "PATCH", `projects/${Number(arg)}`, body), "Changing the project");
        console.log(`${d.project.id} ${d.project.name}: ${d.project.active ? "on" : "off"}, sample rate ${d.project.sample_rate}`);
        if (values["rotate-key"]) console.log(`New key. Ship a release with:\n  Sentry DSN:          ${d.dsn}\n  Electron submitURL:  ${d.electronUrl}`);
        return;
      }
      throw new CliError("project create <name> | project list | project set <id>");
    }
    case "issues": {
      const q = new URLSearchParams();
      if (values.project) q.set("project", values.project);
      if (values.status) q.set("status", values.status);
      if (values.limit) q.set("limit", values.limit);
      const { issues } = check(await request(cfg, "GET", `issues?${q}`), "Listing issues");
      return table(
        issues.map((i) => ({
          "#": i.id,
          events: i.event_count,
          last: day(i.last_seen),
          release: i.last_release ?? "unknown",
          status: `${i.status}${i.regressed ? " (regressed)" : ""}`,
          title: short(i.title),
        })),
        ["#", "events", "last", "release", "status", "title"],
      );
    }
    case "show":
      return show(cfg, issueId(args[0]));
    case "resolve": {
      const d = check(await request(cfg, "POST", `issues/${issueId(args[0])}/resolve`, values.release ? { release: values.release } : {}), "Resolving");
      return console.log(`#${d.issue.id} resolved in ${d.issue.resolved_in_release ?? "an unknown release"}. A report from a newer release reopens it.`);
    }
    case "ignore": {
      const d = check(await request(cfg, "POST", `issues/${issueId(args[0])}/ignore`, {}), "Ignoring");
      return console.log(`#${d.issue.id} ignored: it keeps counting, without alerts.`);
    }
    case "reopen": {
      const d = check(await request(cfg, "POST", `issues/${issueId(args[0])}/reopen`, {}), "Reopening");
      return console.log(`#${d.issue.id} is unresolved again.`);
    }
    case "merge": {
      const d = check(await request(cfg, "POST", `issues/${issueId(args[0])}/merge`, { into: issueId(args[1]) }), "Merging");
      return console.log(`Merged #${args[0]} into #${d.issue.id} (${d.issue.event_count} events).`);
    }
    case "process":
      return processPending(cfg, values);
    case "attachment": {
      const id = Number(args[0]);
      if (!Number.isSafeInteger(id)) throw new CliError("attachment <id> (from `show`)");
      const got = await fetchAttachment(cfg, { id });
      const data = got.minidump ?? got.file;
      if (!data) throw new CliError("That attachment couldn't be found inside its stored report.");
      const out = values.out ?? `attachment-${id}${got.minidump ? ".dmp" : ".bin"}`;
      await writeFile(out, data);
      return console.log(`Saved ${data.length} bytes to ${out}`);
    }
    case "forget": {
      if (!args[0]) throw new CliError("forget <install-id>");
      let total = 0;
      for (;;) {
        const d = check(await request(cfg, "POST", "forget", { install_id: args[0], ...(values.project ? { project: Number(values.project) } : {}) }), "Forgetting");
        total += d.deleted;
        if (!d.more) break;
      }
      return console.log(`Deleted ${total} stored events (and their files) for that install. Counts per issue are kept; they hold no personal data.`);
    }
    case "test-alert": {
      const r = await request(cfg, "POST", "test-alert");
      for (const x of r.data.results ?? []) console.log(`${x.channel}: ${x.ok ? "sent" : `failed: ${x.error}`}`);
      for (const m of r.data.missing ?? []) console.log(`not set up: ${m}`);
      if (r.status !== 200) process.exitCode = 1;
      return;
    }
    case "status": {
      const d = check(await request(cfg, "GET", "status"), "Status");
      console.log(`Today (${d.today.day}): ${d.today.storedEvents} of ${d.today.dailyEvents} stored events, ${(d.today.r2Bytes / 1048576).toFixed(1)} of ${(d.today.dailyR2Bytes / 1048576).toFixed(0)} MB${d.today.budgetFull ? "  BUDGET FULL until 00:00 UTC" : ""}`);
      console.log(`R2: ${(d.r2.storedBytes / 1024 ** 3).toFixed(2)} of ${(d.r2.capBytes / 1024 ** 3).toFixed(1)} GB · pending minidumps: ${d.pendingMinidumps} · gzip uploads ${d.gzipBodies}`);
      console.log(`Bindings: ${Object.entries(d.bindings).map(([k, v]) => `${k} ${v ? "yes" : "no"}`).join(", ")}`);
      if (d.d1) console.log(`D1: ${d.d1}`);
      for (const p of d.problems) console.log(`problem: ${p}`);
      return;
    }
    case "usage": {
      const days = Math.max(1, Number.parseInt(values.days, 10) || 7);
      const d = check(await request(cfg, "GET", `usage?days=${days}`), "Usage");
      table(d.usage, ["day", "project_id", "accepted", "stored", "over_budget_est", "rate_limited_est", "rejected_key", "rejected_size", "refused_encoding", "unreadable", "discarded", "dumps_not_kept"]);
      if (d.discarded.length) {
        console.log("\nSentry item types not collected:");
        table(d.discarded, ["day", "project_id", "item_type", "count"]);
      }
      return;
    }
    default:
      throw new CliError(`Unknown command "${command}". Run with no arguments for help.`);
  }
}

main().catch((err) => {
  console.error(err instanceof CliError ? `Error: ${err.message}` : err);
  process.exitCode = 1;
});