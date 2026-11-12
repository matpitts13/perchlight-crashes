// The public ingest routes. Anyone can send here (the key ships inside the
// app), so every refusal is cheap: the key is checked (one D1 read) before
// anything is inflated or parsed, and refusals (wrong key, too large, bad
// compression, over budget, rate limited) write to the counters only the
// first time per kind per day in each Worker instance, then 1 time in 100.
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
const ENVELOPE_INFLATE_MAX = 4 * 1024 * KB; // larger inflated envelopes are kept raw for the CLI
const HEADER_PEEK_MAX = 64 * KB;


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
  // Too big to inflate within the CPU limit: keep it as received for the CLI.
  const large = () => ({
    report: { kind: "native-pending", large: true, platform: "native", level: "fatal", frames: [], extra: { largeEnvelope: bytes.length } },
    raw: { bytes, contentType, encoding: enc, container: "envelope", attachments: [{ name: "envelope", kind: "raw", size: bytes.length, container: "envelope" }] },
    discarded: {},
    envelopeHeader: null,
  });
  if (enc && bytes.length > cfg.inlineDecompressMax) return large();
  let data = bytes;
  let partial = false;
  if (enc) {
    // Inflated once, up to 4 MB. If there's more (a minidump, usually), only
    // that start is read: it holds the header, the event and the attachments'
    // headers. The whole body is kept as received, and the CLI reads the rest.
    const out = await inflate(bytes, enc, { maxOut: ENVELOPE_INFLATE_MAX, truncate: true });
    data = out.bytes;
    partial = !out.complete;
  }
  let env;
  try {
    env = parseEnvelope(data, { partial });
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
      else discarded["event (more than one)"] = (discarded["event (more than one)"] ?? 0) + 1;
      return;
    }
    const isDump = item.header.attachment_type === "event.minidump";
    attachments.push({
      name: String(item.header.filename ?? `attachment-${i}`).slice(0, 200),
      kind: isDump ? "minidump" : /\.(log|txt)$/i.test(String(item.header.filename ?? "")) ? "log" : "other",
      size: Number.isSafeInteger(item.header.length) ? item.header.length : item.end - item.start,
      container: "envelope",
      itemIndex: i,
    });
  });
  const hasMinidump = attachments.some((a) => a.kind === "minidump");
  const raw = attachments.length ? { bytes, contentType, encoding: enc, container: "envelope", attachments } : null;
  if (partial && (!eventItem || eventItem.item.truncated) && !hasMinidump) return large();
  // Past the cut there may be more items (a minidump after a big log): kept
  // in R2 with the rest, marked for the CLI to read.
  const tail = partial ? [{ name: "envelope (rest not read yet)", kind: "raw", size: bytes.length, container: "envelope" }] : [];
  if (partial && eventItem?.item.truncated) {
    // The event itself is cut off: the CLI sends it back with the stack trace.
    return { report: { ...fromCrashpad({}, {}), extra: { largeEnvelope: bytes.length } }, raw: { bytes, contentType, encoding: enc, container: "envelope", attachments: [...attachments, ...tail] }, discarded, envelopeHeader: env.header };
  }
  if (!eventItem) {
    if (hasMinidump) return { report: fromCrashpad({}, {}), raw: { ...raw, attachments: [...attachments, ...tail] }, discarded, envelopeHeader: env.header };
    // Attachments with no event to belong to: counted, not kept.
    if (attachments.length) discarded["attachment (no event)"] = attachments.length;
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
  const report = fromSentryEvent(ev, { hasMinidump });
  if (partial && !hasMinidump) {
    // A complete event, but the envelope goes on past what was read: grouped
    // now, and pending until the CLI has looked at the rest.
    report.forcePending = true;
    report.extra = { ...report.extra, partialEnvelope: true };
    return { report, raw: { bytes, contentType, encoding: enc, container: "envelope", attachments: [...attachments, ...tail] }, discarded, envelopeHeader: env.header };
  }
  return { report, raw: partial ? { ...raw, attachments: [...attachments, ...tail] } : raw, discarded, envelopeHeader: env.header };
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

// Refusals that happen before (or because of) the key check are counted
// cheaply: the first of each kind per project per day in this Worker instance
// exactly, so a typo in a DSN still shows up, then 1 in REFUSAL_SAMPLE (100)
// with weight 100, so a flood costs about 1 D1 write per 100 requests.
const firstSeen = new Map();
const FIRST_SEEN_MAX = 2000;

/** Test hook. */
export function resetRefusalCounters() {
  firstSeen.clear();
}

/**
 * @param projectId the id in the URL (the counter row goes to it if it exists, else project 0)
 * @param knownId   the project's id once it's known to exist; until then every
 *                  URL shares one bucket, so junk sent to /api/1/, /api/2/, ...
 *                  gets one exact write per kind per day, not one per request
 */
async function countRefusal(env, day, projectId, column, knownId = 0) {
  const n = Math.max(1, Number(env.REFUSAL_SAMPLE ?? 100) || 100);
  const key = `${day}:${knownId ?? 0}:${column}`;
  if (!firstSeen.has(key)) {
    if (firstSeen.size >= FIRST_SEEN_MAX) firstSeen.delete(firstSeen.keys().next().value);
    firstSeen.set(key, true);
    return countOnly(env, day, projectId, column, 1);
  }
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

/** Only an envelope's first line (its header, which may carry the DSN), inflating at most 64 KB. */
async function envelopeHeaderOnly(bytes, label) {
  const enc = actualEncoding(label, bytes);
  const head = enc ? (await inflate(bytes, enc, { maxOut: HEADER_PEEK_MAX, until: (s) => s.includes("\n") })).bytes : bytes.subarray(0, HEADER_PEEK_MAX);
  const text = new TextDecoder().decode(head);
  const nl = text.indexOf("\n");
  try {
    const h = JSON.parse(nl >= 0 ? text.slice(0, nl) : text);
    return h && typeof h === "object" ? h : null;
  } catch {
    return null;
  }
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
    await countRefusal(env, day, projectId, "refused_encoding");
    return reply(415, { detail: `Content-Encoding ${label} isn't supported; use gzip or deflate.` });
  }

  let bytes;
  try {
    bytes = await readBody(request, endpoint === "report" ? JSON_REPORT_MAX : cfg.maxUploadBytes);
  } catch (err) {
    if (!(err instanceof BodyError)) throw err;
    await countRefusal(env, day, projectId, "rejected_size");
    return reply(err.status, { detail: err.message });
  }

  // The key is checked before anything is inflated or parsed. It's in a
  // header or the query string, or else in an envelope's first line.
  let peek = null;
  if (endpoint === "envelope" && !collectAuth(request, url, null).key) {
    try {
      peek = await envelopeHeaderOnly(bytes, label);
    } catch {
      peek = null;
    }
  }
  const auth = collectAuth(request, url, peek);
  if (auth.conflict || (auth.dsnProject !== undefined && auth.dsnProject !== projectId)) {
    await countRefusal(env, day, projectId, "rejected_key");
    return reply(403, { detail: "The keys (or project ids) in this request don't match." });
  }
  const project = await projectAndBudget(env, projectId, day);
  if (!project || !project.active || !auth.key || auth.key !== project.public_key) {
    await countRefusal(env, day, projectId, "rejected_key", project?.id);
    return reply(403, { detail: !auth.key ? "No key: add ?sentry_key=<public key> or an X-Sentry-Auth header." : "Wrong or switched-off key for this project." });
  }
  if (project.budget_full) {
    await countRefusal(env, day, projectId, "over_budget_est", project.id);
    const wait = secondsToMidnight(now);
    return reply(429, { detail: "Today's report budget is used up; try again after 00:00 UTC." }, { "Retry-After": String(wait), "X-Sentry-Rate-Limits": stopAllHeader(wait) });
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
      await countRefusal(env, day, projectId, "rejected_size", project.id);
      return reply(err.status, { detail: err.message });
    } else throw err;
  }
  // A key in the envelope header must also agree with the one we checked.
  if (parsed?.envelopeHeader) {
    const full = collectAuth(request, url, parsed.envelopeHeader);
    if (full.conflict || (full.dsnProject !== undefined && full.dsnProject !== projectId)) {
      await countRefusal(env, day, projectId, "rejected_key", project.id);
      return reply(403, { detail: "The keys (or project ids) in this request don't match." });
    }
  }

  if (!(await allowReport(env, cfg, projectId, parsed?.report?.installId, ip))) {
    await countRefusal(env, day, projectId, "rate_limited_est", project.id);
    return reply(429, { detail: "Too many reports from this install; try again in a minute." }, { "Retry-After": "60", "X-Sentry-Rate-Limits": stopAllHeader(60) });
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