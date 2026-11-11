// Turning each ingest format into one shape ("a report"):
// { kind, platform, level, release, environment, os, processType, installId,
//   type, message, frames (crashing frame first), sdkFingerprint, mechanism, extra, eventId }

import { parseStack } from "./stack.js";

const str = (v, n = 500) => (v === undefined || v === null || v === "" ? undefined : String(v).slice(0, n));
const LEVELS = new Set(["fatal", "error", "warning", "info", "debug"]);

function cleanFrame(f) {
  if (!f || typeof f !== "object") return null;
  const out = {};
  for (const k of ["function", "module", "filename", "abs_path", "package", "lineno", "colno", "in_app", "instruction_addr", "module_offset", "context_line"]) {
    if (f[k] !== undefined && f[k] !== null) out[k] = typeof f[k] === "string" ? f[k].slice(0, 500) : f[k];
  }
  return out;
}

/** Sentry frames are oldest first; reports keep the crashing frame first. */
const sentryFrames = (st) => (Array.isArray(st?.frames) ? st.frames.slice(-200).reverse().map(cleanFrame).filter(Boolean) : []);

function messageOf(ev) {
  if (typeof ev.message === "string") return ev.message;
  if (ev.message && typeof ev.message === "object") return ev.message.formatted ?? ev.message.message;
  if (ev.logentry && typeof ev.logentry === "object") return ev.logentry.formatted ?? ev.logentry.message;
  return undefined;
}

const KEEP_CONTEXTS = ["os", "app", "device", "runtime", "browser", "electron", "chrome", "node", "gpu", "culture", "unity", "godot", "rust"];

/**
 * A Sentry event (store endpoint, or an envelope's event item).
 * @param {object} ev
 * @param {{ hasMinidump?: boolean }} opts
 */
export function fromSentryEvent(ev, { hasMinidump = false } = {}) {
  const values = Array.isArray(ev.exception?.values) ? ev.exception.values : Array.isArray(ev.exception) ? ev.exception : [];
  const main = values[values.length - 1];
  let frames = sentryFrames(main?.stacktrace);
  if (!frames.length) {
    const threads = Array.isArray(ev.threads?.values) ? ev.threads.values : [];
    const crashed = threads.find((t) => t?.crashed) ?? threads.find((t) => t?.current);
    frames = sentryFrames(crashed?.stacktrace);
  }
  const contexts = ev.contexts && typeof ev.contexts === "object" ? ev.contexts : {};
  const tags = Array.isArray(ev.tags) ? Object.fromEntries(ev.tags.filter((t) => Array.isArray(t)).map(([k, v]) => [k, v])) : ev.tags ?? {};
  const os = contexts.os ? [contexts.os.name, contexts.os.version].filter(Boolean).join(" ") : undefined;
  const user = ev.user && typeof ev.user === "object" ? ev.user : {};
  const ctx = {};
  for (const k of KEEP_CONTEXTS) if (contexts[k] && typeof contexts[k] === "object") ctx[k] = contexts[k];
  // Never stored: IP addresses, user names, emails, the machine's name.
  if (ctx.device) {
    const { name: _n, ...rest } = ctx.device;
    ctx.device = rest;
  }
  const crumbs = Array.isArray(ev.breadcrumbs?.values) ? ev.breadcrumbs.values : Array.isArray(ev.breadcrumbs) ? ev.breadcrumbs : [];
  // The install id is stored only as a hash (install_hash).
  const { install_id: _t, ...keptTags } = tags && typeof tags === "object" ? tags : {};
  const { install_id: _e, ...keptExtra } = ev.extra && typeof ev.extra === "object" ? ev.extra : {};
  const extra = {
    tags: keptTags,
    extra: ev.extra ? keptExtra : undefined,
    contexts: ctx,
    breadcrumbs: crumbs.slice(-30),
    sdk: ev.sdk ? { name: ev.sdk.name, version: ev.sdk.version } : undefined,
    request: ev.request ? { url: ev.request.url, method: ev.request.method } : undefined,
    exceptions: values.length > 1 ? values.slice(0, -1).map((v) => ({ type: v?.type, value: v?.value })) : undefined,
  };
  const level = LEVELS.has(ev.level) ? ev.level : hasMinidump ? "fatal" : "error";
  return {
    kind: hasMinidump ? "native-pending" : "error",
    platform: str(ev.platform, 40) ?? "",
    level,
    release: str(ev.release, 200),
    environment: str(ev.environment, 100),
    os: str(os, 200),
    processType: str(tags["event.process"] ?? contexts.electron?.process ?? tags.process_type, 60),
    installId: str(user.id ?? tags.install_id ?? ev.extra?.install_id, 200),
    type: str(main?.type, 200) ?? (main ? "Error" : undefined),
    message: str(main?.value ?? messageOf(ev), 8000),
    mechanism: main?.mechanism ? { type: main.mechanism.type, handled: main.mechanism.handled } : undefined,
    frames,
    sdkFingerprint: Array.isArray(ev.fingerprint) ? ev.fingerprint : undefined,
    extra,
    eventId: typeof ev.event_id === "string" && /^[0-9a-f]{32}$/i.test(ev.event_id.replace(/-/g, "")) ? ev.event_id.replace(/-/g, "").toLowerCase() : undefined,
  };
}

/** The simple JSON format (POST /api/<project>/report/). */
export function fromJsonReport(body) {
  let frames = [];
  let type = str(body.type, 200);
  let message = str(body.message, 8000);
  let format = null;
  if (typeof body.stack === "string") {
    const parsed = parseStack(body.stack);
    frames = parsed.frames;
    format = parsed.format;
    type ??= parsed.type;
    message ??= parsed.message;
  } else if (Array.isArray(body.stack)) {
    // A list of frames, crashing frame first: { function, module | file, line, in_app }
    frames = body.stack.slice(0, 200).map((f) =>
      cleanFrame(typeof f === "string" ? { function: f } : { ...f, filename: f?.filename ?? f?.file, lineno: f?.lineno ?? f?.line }),
    ).filter(Boolean);
  }
  return {
    kind: "error",
    platform: str(body.platform, 40) ?? "",
    level: LEVELS.has(body.level) ? body.level : "error",
    release: str(body.release, 200),
    environment: str(body.environment, 100),
    os: str(body.os, 200),
    processType: str(body.process_type, 60),
    installId: str(body.install_id, 200),
    type: type ?? "Error",
    message,
    frames,
    extra: {
      extra: body.extra && typeof body.extra === "object" ? body.extra : undefined,
      stack: typeof body.stack === "string" && !frames.length ? body.stack.slice(0, 8000) : undefined,
      stackFormat: format ?? undefined,
    },
  };
}

/** Electron's crashReporter (Crashpad) fields, plus Sentry's sentry[...] fields. */
export function fromCrashpad(fields, sentry = {}) {
  const known = new Set(["ver", "platform", "process_type", "guid", "_version", "_productName", "prod", "_companyName", "sentry"]);
  const extras = {};
  for (const [k, v] of Object.entries(fields)) if (!known.has(k) && !k.startsWith("sentry[") && k !== "install_id") extras[k] = v;
  const os = { win32: "Windows", darwin: "macOS", linux: "Linux" }[fields.platform] ?? fields.platform;
  return {
    kind: "native-pending",
    platform: "native",
    level: "fatal",
    release: str(sentry.release ?? fields._version, 200),
    environment: str(sentry.environment, 100),
    os: str(os, 200),
    processType: str(fields.process_type, 60),
    installId: str(fields.install_id ?? sentry.user?.id ?? fields.guid, 200),
    type: "Native crash",
    message: undefined,
    frames: [],
    extra: {
      product: fields._productName,
      company: fields._companyName,
      electron: fields.ver,
      prod: fields.prod,
      extra: extras,
      tags: sentry.tags,
      sentry: Object.keys(sentry).length ? { release: sentry.release, environment: sentry.environment, dist: sentry.dist } : undefined,
    },
  };
}
