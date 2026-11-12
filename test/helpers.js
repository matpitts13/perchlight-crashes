import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index.js";
import { runMaintenance } from "../src/lib/maintenance.js";
import { resetMemoryLimiter } from "../src/lib/limits.js";
import { resetRefusalCounters } from "../src/routes/ingest.js";

export const ORIGIN = "https://crashes.test";
export const TOKEN = "test-admin-token-123";
const enc = new TextEncoder();

/** A fake send_email binding that records messages (or fails). */
export function fakeEmail({ fail = false } = {}) {
  const sent = [];
  const box = {
    sent,
    fail,
    binding: {
      async send(message) {
        if (box.fail) throw new Error("E_RECIPIENT_NOT_ALLOWED");
        sent.push(message);
      },
    },
  };
  return box;
}

export let mail = fakeEmail();

/** Sends a request through the Worker and waits for its background work. */
export async function call(path, init = {}, envOverrides = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, init), { ...env, EMAIL: mail.binding, ...envOverrides }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function body(res) {
  const t = await res.text();
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

/** Admin API call with the test token. */
export async function api(method, path, payload, envOverrides = {}, token = TOKEN) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  let b;
  if (payload !== undefined) {
    b = JSON.stringify(payload);
    headers["Content-Type"] = "application/json";
  }
  const res = await call(`/api/${path}`, { method, headers, body: b }, envOverrides);
  return { status: res.status, data: await body(res), headers: res.headers };
}

export async function newProject(name = "Test App") {
  const r = await api("POST", "projects", { name });
  return { id: r.data.project.id, key: r.data.project.public_key, dsn: r.data.dsn, electronUrl: r.data.electronUrl, name };
}

export const bytesOf = (x) => (x instanceof Uint8Array ? x : enc.encode(typeof x === "string" ? x : JSON.stringify(x)));

async function through(bytes, stream) {
  const out = await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer();
  return new Uint8Array(out);
}
export const gzip = (b) => through(bytesOf(b), new CompressionStream("gzip"));
export const deflate = (b) => through(bytesOf(b), new CompressionStream("deflate"));

/** An envelope: items [{ type, payload, header?, noLength? }]. */
export function envelope(header, items) {
  const parts = [bytesOf(JSON.stringify(header)), enc.encode("\n")];
  for (const it of items) {
    const payload = bytesOf(it.payload);
    const h = { type: it.type, ...(it.noLength ? {} : { length: payload.length }), ...(it.header ?? {}) };
    parts.push(enc.encode(`${JSON.stringify(h)}\n`), payload, enc.encode("\n"));
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A multipart/form-data body: fields first, then files (as Crashpad writes it). */
export function multipart(fields, files = {}) {
  const boundary = "---------------------------crashpad-test-boundary";
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  for (const [k, v] of Object.entries(files)) {
    chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"; filename="${k}.dmp"\r\nContent-Type: application/octet-stream\r\n\r\n`));
    chunks.push(bytesOf(v));
    chunks.push(enc.encode("\r\n"));
  }
  chunks.push(enc.encode(`--${boundary}--\r\n`));
  const total = chunks.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of chunks) {
    out.set(p, at);
    at += p.length;
  }
  return { body: out, contentType: `multipart/form-data; boundary=${boundary}` };
}

/** A fake minidump: the MDMP signature and some bytes. */
export function fakeDump(size = 4096, seed = 7) {
  const b = new Uint8Array(size);
  b.set([0x4d, 0x44, 0x4d, 0x50]);
  let x = seed;
  for (let i = 4; i < size; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    b[i] = x >>> 24;
  }
  return b;
}

let seq = 0;
/** A Sentry error event, as an SDK would send it. */
export function sentryEvent({ type = "TypeError", value = "Cannot read properties of undefined (reading 'x')", release = "1.0.0", frames, ...rest } = {}) {
  return {
    event_id: crypto.randomUUID().replace(/-/g, ""),
    platform: "node",
    level: "error",
    release,
    environment: "production",
    timestamp: Date.now() / 1000,
    exception: {
      values: [
        {
          type,
          value,
          stacktrace: {
            frames: frames ?? [
              { filename: "node:internal/process/task_queues", function: "processTicksAndRejections", in_app: false },
              { filename: "app:///dist/main.js", function: "start", lineno: 10 + (seq++ % 3), in_app: true },
              { filename: "app:///dist/settings.js", function: "loadSettings", lineno: 42, in_app: true },
            ],
          },
        },
      ],
    },
    contexts: { os: { name: "Windows", version: "10.0.26200" }, device: { name: "MATS-LAPTOP", arch: "x64" } },
    user: { id: "install-abc", ip_address: "{{auto}}", username: "mat" },
    server_name: "MATS-LAPTOP",
    tags: { "event.process": "browser" },
    ...rest,
  };
}

export async function sendEnvelope(project, items, { header, query = true, headers = {}, encoding, envOverrides, rawBody } = {}) {
  let b = rawBody ?? envelope(header ?? { event_id: crypto.randomUUID().replace(/-/g, ""), sent_at: new Date().toISOString() }, items);
  const h = { "Content-Type": "application/x-sentry-envelope", ...headers };
  if (!rawBody && encoding === "gzip") b = await gzip(b);
  if (!rawBody && encoding === "deflate") b = await deflate(b);
  if (encoding) h["Content-Encoding"] = encoding;
  const q = query ? `?sentry_key=${project.key}&sentry_version=7` : "";
  const res = await call(`/api/${project.id}/envelope/${q}`, { method: "POST", headers: h, body: b }, envOverrides);
  return { status: res.status, data: await body(res), headers: res.headers };
}

export const sendEvent = (project, ev = sentryEvent(), opts) => sendEnvelope(project, [{ type: "event", payload: ev }], opts);

export async function sendCrashpad(project, fields = {}, { dump = fakeDump(), compress = false, envOverrides, key = project.key } = {}) {
  const f = {
    ver: "39.2.0",
    platform: "win32",
    process_type: "browser",
    guid: "6f1d7a5e-0000-4000-8000-000000000001",
    _version: "1.4.0",
    _productName: "TestApp",
    prod: "Electron",
    ...fields,
  };
  const mp = multipart(f, { upload_file_minidump: dump });
  const headers = { "Content-Type": mp.contentType };
  let b = mp.body;
  if (compress) {
    b = await gzip(b);
    headers["Content-Encoding"] = "gzip";
  }
  const res = await call(`/api/${project.id}/minidump/?sentry_key=${key}`, { method: "POST", headers, body: b }, envOverrides);
  return { status: res.status, data: await res.text(), headers: res.headers };
}

export async function sendReport(project, report, { envOverrides, headers = {} } = {}) {
  const res = await call(`/api/${project.id}/report/?sentry_key=${project.key}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(report),
  }, envOverrides);
  return { status: res.status, data: await body(res), headers: res.headers };
}

/** The hourly run, at a given time, with fake channels. */
export async function cron(at = new Date(), envOverrides = {}, fetchImpl) {
  return runMaintenance({ ...env, EMAIL: mail.binding, ...envOverrides }, { now: at instanceof Date ? at : new Date(at), fetchImpl });
}

export async function q(sql, ...args) {
  return (await env.DB.prepare(sql).bind(...args).all()).results;
}

export async function resetAll() {
  mail = fakeEmail();
  resetMemoryLimiter();
  resetRefusalCounters();
  await env.DB.batch(
    ["issues", "fingerprint_map", "issue_days", "project_releases", "events", "attachments", "alerts", "usage_days", "discarded_days", "budget_days", "state", "seen_events", "projects"].map(
      (t) => env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
  await env.UPDATES_DB.prepare("DELETE FROM releases").run();
  let cursor;
  do {
    const listed = await env.DUMPS.list({ cursor, limit: 1000 });
    if (listed.objects.length) await env.DUMPS.delete(listed.objects.map((o) => o.key));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

export { env };
