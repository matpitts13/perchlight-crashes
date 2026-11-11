// The public ingest routes. Anyone can send here (the key ships inside the
// app), so every refusal is cheap: over budget or rate limited costs D1 reads
// only, plus 1 sampled counter write in 100.
//
//   POST /api/<project>/minidump/   Electron crashReporter (Crashpad), Sentry's minidump endpoint
//   POST /api/<project>/envelope/   Sentry SDKs
//   POST /api/<project>/store/      older Sentry SDKs
//   POST /api/<project>/report/     the simple JSON format

import { BodyError, actualEncoding, contentEncoding, inflate, readBody } from "../lib/body.js";
import { boundaryOf, parseFields, sentryFields } from "../lib/multipart.js";
import { EnvelopeError, collectAuth, itemJson, parseEnvelope } from "../lib/envelope.js";
import { fromCrashpad, fromJsonReport, fromSentryEvent } from "../lib/normalize.js";
import { ITEM_CATEGORY, KEPT_ITEMS, discardHeader, stopAllHeader } from "../lib/ratelimits.js";
import { allowReport, sampled } from "../lib/limits.js";
import { projectAndBudget, recordReport, usageStatement } from "../lib/record.js";
import { readConfig } from "../lib/config.js";
import { dayOf, secondsToMidnight } from "../lib/http.js";

const KB = 1024;
const JSON_REPORT_MAX = 256 * KB;
const EVENT_ITEM_MAX = 1024 * KB; // Sentry's own limit for one event item
const EVENT_INLINE_MAX = 256 * KB; // larger events are stored raw and processed by the CLI
const UNREADABLE_KEEP = 64 * KB;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Content-Encoding, X-Sentry-Auth, Authorization",
  "Access-Control-Expose-Headers": "X-Sentry-Rate-Limits, Retry-After",
  "Cache-Control": "no-store",
};

const INGEST = /^(?:\/.*)?\/api\/(\d{1,9})\/(envelope|store|minidump|report)\/?$/;

/** { projectId, endpoint } for an ingest path (any path prefix allowed), else null. */
export function matchIngest(pathname) {
  const m = INGEST.exec(pathname);
  return m ? { projectId: Number(m[1]), endpoint: m[2] } : null;
}

function reply(status, body, headers = {}) {
  const isText = typeof body === "string";
  return new Response(isText ? body : JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": isText ? "text/plain; charset=utf-8" : "application/json", ...headers },
  });
}

class Unreadable extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/** Waits for a minidump file part's headers to appear in the inflated text. */
function untilFilePart() {
  let from = 0;
  return (s) => {
    const start = Math.max(0, from - 400);
    const rel = s.slice(start).search(/content-disposition:[^\r\n]*filename=/i);
    if (rel < 0) {
      from = s.length;
      return false;
    }
    from = start + rel;
    return s.indexOf("\r\n\r\n", from) >= 0;
  };
}

async function parseMinidump(request, bytes, label, cfg) {
  const contentType = request.headers.get("Content-Type") ?? "";
  const boundary = boundaryOf(contentType);
  if (!/multipart\/form-data/i.test(contentType) || !boundary) throw new Unreadable("not multipart/form-data");
  const enc = actualEncoding(label, bytes);
  let prefix;
  if (enc) {
    prefix = (await inflate(bytes, enc, { maxOut: cfg.inlineDecompressMax, until: untilFilePart() })).bytes;
  } else {
    prefix = bytes.subarray(0, Math.min(bytes.length, cfg.inlineDecompressMax));
  }
  const parsed = parseFields(new TextDecoder().decode(prefix), boundary);
  if (!parsed.valid) throw new Unreadable("multipart boundary not found");
  const dump = parsed.files.find((f) => f.name === "upload_file_minidump") ?? parsed.files[0];
  if (!dump && parsed.complete) throw new Unreadable("no minidump in the upload");
  const report = fromCrashpad(parsed.fields, sentryFields(parsed.fields));
  if (!parsed.reachedFile) report.extra.fieldsIncomplete = true;
  return {
    report,
    raw: {
      bytes,
      contentType,
      encoding: enc,
      container: "multipart",
      attachments: [{ name: dump?.name ?? "upload_file_minidump", kind: "minidump", size: bytes.length, container: "multipart" }],
    },
    discarded: {},
  };
}

async function parseEnvelopeBody(request, bytes, label, cfg) {
  const enc = actualEncoding(label, bytes);
  const contentType = request.headers.get("Content-Type") ?? "application/x-sentry-envelope";
  if (enc && bytes.length > cfg.inlineDecompressMax) {
    // Too big to inflate within the CPU limit: keep it as received for the CLI.
    return {
      report: { kind: "native-pending", large: true, platform: "native", level: "fatal", frames: [], extra: { largeEnvelope: bytes.length } },
      raw: { bytes, contentType, encoding: enc, container: "envelope", attachments: [{ name: "envelope", kind: "raw", size: bytes.length, container: "envelope" }] },
      discarded: {},
      envelopeHeader: null,
    };
  }
  const data = enc ? (await inflate(bytes, enc, { maxOut: 64 * 1024 * 1024 })).bytes : bytes;
  let env;
  try {
    env = parseEnvelope(data);
  } catch (err) {
    if (err instanceof EnvelopeError) throw new Unreadable(`bad envelope: ${err.message}`);
    throw err;
  }
  const discarded = {};
  let eventItem = null;
  const attachments = [];
  env.items.forEach((item, i) => {
    if (!KEPT_ITEMS.has(item.type)) {
      const t = item.type.slice(0, 40) || "unknown";
      discarded[t] = (discarded[t] ?? 0) + 1;
      return;
    }
    if (item.type === "event") {
      if (!eventItem) eventItem = { item, index: i };
      return;
    }
    const isDump = item.header.attachment_type === "event.minidump";
    attachments.push({
      name: String(item.header.filename ?? `attachment-${i}`).slice(0, 200),
      kind: isDump ? "minidump" : /\.(log|txt)$/i.test(String(item.header.filename ?? "")) ? "log" : "other",
      size: item.end - item.start,
      container: "envelope",
      itemIndex: i,
    });
  });
  const hasMinidump = attachments.some((a) => a.kind === "minidump");
  const raw = attachments.length ? { bytes, contentType, encoding: enc, container: "envelope", attachments } : null;
  if (!eventItem) {
    if (hasMinidump) return { report: fromCrashpad({}, {}), raw, discarded, envelopeHeader: env.header };
    return { report: null, raw: null, discarded, envelopeHeader: env.header };
  }
  const size = eventItem.item.end - eventItem.item.start;
  if (size > EVENT_ITEM_MAX) throw new BodyError(413, "event-too-large", "Event items are limited to 1 MiB.");
  if (size > EVENT_INLINE_MAX) {
    return {
      report: { kind: "native-pending", large: true, platform: "", level: "error", frames: [], extra: { largeEvent: size } },
      raw: { bytes, contentType, encoding: enc, container: "envelope", attachments: [...attachments, { name: "event", kind: "raw", size, container: "envelope", itemIndex: eventItem.index }] },
      discarded,
      envelopeHeader: env.header,
    };
  }
  const ev = itemJson(data, eventItem.item);
  if (!ev || typeof ev !== "object") throw new Unreadable("the event item isn't JSON");
  return { report: fromSentryEvent(ev, { hasMinidump }), raw, discarded, envelopeHeader: env.header };
}

async function parseJsonBody(bytes, label, max) {
  const enc = actualEncoding(label, bytes);
  const data = enc ? (await inflate(bytes, enc, { maxOut: max })).bytes : bytes;
  if (data.length > max) throw new BodyError(413, "too-large", `This endpoint takes at most ${max} bytes.`);
  try {
    const v = JSON.parse(new TextDecoder().decode(data));
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    // falls through
  }
  throw new Unreadable("the body isn't a JSON object");
}

async function countOnly(env, day, projectId, column, by = 1) {
  try {
    await usageStatement(env, day, projectId, column, by).run();
  } catch (err) {
    console.error(`usage ${column}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Counts a refusal: exactly, or 1 in n with weight n. */
async function countSampled(env, day, projectId, column) {
  const n = Math.max(1, Number(env.REFUSAL_SAMPLE ?? 100) || 100);
  if (n === 1 || sampled(n)) await countOnly(env, day, projectId, column, n);
}

/** Records what the gzip label meant on arrival, for GET /api/status. No write when unchanged. */
function noteGzip(env, ctx, bytes, label) {
  if (label !== "gzip" || !bytes.length) return;
  const value = bytes[0] === 0x1f && bytes[1] === 0x8b ? "arrive compressed" : "arrive already decompressed";
  const p = env.DB.prepare(
    "INSERT INTO state (key, value) VALUES ('gzip_bodies', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE value != excluded.value",
  )
    .bind(value)
    .run()
    .catch(() => {});
  ctx.waitUntil(p);
}

export async function handleIngest(request, env, ctx, { projectId, endpoint, url }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "POST") return reply(405, { detail: "Use POST." }, { Allow: "POST, OPTIONS" });
  const cfg = readConfig(env);
  const now = new Date();
  const day = dayOf(now.toISOString());
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  const isCrashpad = endpoint === "minidump";
  const label = contentEncoding(request);
  if (label && label !== "gzip" && label !== "deflate") {
    await countOnly(env, day, projectId, "refused_encoding");
    return reply(415, { detail: `Content-Encoding ${label} isn't supported; use gzip or deflate.` });
  }

  let bytes;
  try {
    bytes = await readBody(request, endpoint === "report" ? JSON_REPORT_MAX : cfg.maxUploadBytes);
  } catch (err) {
    if (!(err instanceof BodyError)) throw err;
    await countOnly(env, day, projectId, "rejected_size");
    return reply(err.status, { detail: err.message });
  }
  noteGzip(env, ctx, bytes, label);

  let parsed;
  let unreadable = null;
  try {
    if (isCrashpad) parsed = await parseMinidump(request, bytes, label, cfg);
    else if (endpoint === "envelope") parsed = await parseEnvelopeBody(request, bytes, label, cfg);
    else {
      const body = await parseJsonBody(bytes, label, endpoint === "report" ? JSON_REPORT_MAX : EVENT_ITEM_MAX);
      parsed = { report: endpoint === "report" ? fromJsonReport(body) : fromSentryEvent(body), raw: null, discarded: {} };
    }
  } catch (err) {
    if (err instanceof Unreadable) unreadable = err.reason;
    else if (err instanceof BodyError && err.status === 400) unreadable = err.message.slice(0, 120);
    else if (err instanceof BodyError) {
      await countOnly(env, day, projectId, "rejected_size");
      return reply(err.status, { detail: err.message });
    } else throw err;
  }

  // Which project, and is the key right? Every source given must agree.
  const auth = collectAuth(request, url, parsed?.envelopeHeader);
  if (auth.conflict || (auth.dsnProject !== undefined && auth.dsnProject !== projectId)) {
    await countOnly(env, day, projectId, "rejected_key");
    return reply(403, { detail: "The keys (or project ids) in this request don't match." });
  }

  if (!(await allowReport(env, cfg, projectId, parsed?.report?.installId, ip))) {
    await countSampled(env, day, projectId, "rate_limited_est");
    return reply(429, { detail: "Too many reports from this install; try again in a minute." }, { "Retry-After": "60", "X-Sentry-Rate-Limits": stopAllHeader(60) });
  }

  const project = await projectAndBudget(env, projectId, day);
  if (!project || !project.active || !auth.key || auth.key !== project.public_key) {
    await countOnly(env, day, projectId, "rejected_key");
    return reply(403, { detail: !auth.key ? "No key: add ?sentry_key=<public key> or an X-Sentry-Auth header." : "Wrong or switched-off key for this project." });
  }
  if (project.budget_full) {
    await countSampled(env, day, projectId, "over_budget_est");
    const wait = secondsToMidnight(now);
    return reply(429, { detail: "Today's report budget is used up; try again after 00:00 UTC." }, { "Retry-After": String(wait), "X-Sentry-Rate-Limits": stopAllHeader(wait) });
  }

  if (unreadable) {
    const report = { kind: "unreadable", reason: unreadable, platform: "", level: "error", frames: [], extra: { endpoint, contentType: request.headers.get("Content-Type"), size: bytes.length } };
    const keep = bytes.subarray(0, UNREADABLE_KEEP);
    const raw = env.DUMPS ? { bytes: keep, contentType: "application/octet-stream", encoding: "", container: "file", attachments: [{ name: "raw-body", kind: "raw", size: keep.length, container: "file" }] } : null;
    const r = await recordReport(env, ctx, { project, report, cfg, now, raw, ip });
    return reply(400, { detail: `Unreadable report (${unreadable}); it's kept and counted.`, id: r.eventId });
  }

  // Sentry item types we don't collect: counted, then discarded.
  const types = Object.entries(parsed.discarded ?? {});
  if (types.length) {
    const total = types.reduce((n, [, c]) => n + c, 0);
    await env.DB.batch([
      ...types.slice(0, 20).map(([t, c]) =>
        env.DB.prepare(
          `INSERT INTO discarded_days (day, project_id, item_type, count) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (day, project_id, item_type) DO UPDATE SET count = count + excluded.count`,
        ).bind(day, project.id, t, c),
      ),
      usageStatement(env, day, project.id, "discarded", total),
    ]);
  }
  const sentryHeaders = endpoint === "envelope" ? { "X-Sentry-Rate-Limits": discardHeader() } : {};
  if (!parsed.report) return reply(200, {}, sentryHeaders);

  if (isCrashpad && !env.DUMPS) {
    await countOnly(env, day, project.id, "dumps_not_kept");
    return reply(507, "No R2 bucket is bound, so minidumps can't be kept (events-only mode).");
  }

  const r = await recordReport(env, ctx, { project, report: parsed.report, cfg, now, raw: parsed.raw, ip });
  // Crashpad records the response body as the report's id.
  if (isCrashpad) return reply(200, r.eventId);
  return reply(200, { id: r.eventId }, sentryHeaders);
}
