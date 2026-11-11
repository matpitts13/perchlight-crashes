// Grouping reports into issues. The fingerprint is a SHA-256 of the platform,
// the exception type and the top 5 in-app frames (module + function; no line
// numbers or addresses, so a rebuild doesn't split an issue). With no frames,
// the type plus the normalized message. A Sentry SDK fingerprint replaces it,
// with {{ default }} expanded to ours.

import { sha256Hex } from "./crypto.js";

/** Frames from these places aren't the app's own code. */
export const RUNTIME_PATTERNS = [
  "node_modules",
  "node:",
  "internal/",
  "electron/js2c",
  "electron.asar",
  "<anonymous>",
  "native ",
  "std::",
  "core::",
  "alloc::",
  "tokio::",
  "backtrace::",
  "rust_begin_unwind",
  "__rust",
  "sentry::",
  "sentry_",
  "UnityEngine.",
  "UnityEditor.",
  "System.",
  "Mono.",
  "Microsoft.",
  "Godot.",
];

const TOP = 5;

export function frameModule(f) {
  if (f.module) return String(f.module);
  const file = String(f.filename ?? f.abs_path ?? "")
    .replace(/[?#].*$/, "")
    .replace(/\\/g, "/");
  if (!file) return f.package ? String(f.package).replace(/\\/g, "/").split("/").pop() : "";
  return file.split("/").filter(Boolean).slice(-2).join("/");
}

export function frameFunction(f) {
  if (f.function) return String(f.function);
  if (f.module_offset) return String(f.module_offset);
  if (f.instruction_addr) return "";
  return "";
}

/** in_app as the SDK marked it, else: not in a known runtime path or a project rule. */
export function isInApp(f, rules = []) {
  for (const r of rules) {
    if (typeof r !== "string" || r.length < 2) continue;
    const forced = r.startsWith("+");
    const pat = forced ? r.slice(1) : r;
    const hay = `${f.module ?? ""} ${f.filename ?? ""} ${f.abs_path ?? ""} ${f.function ?? ""} ${f.package ?? ""}`;
    if (hay.includes(pat)) return forced;
  }
  if (typeof f.in_app === "boolean") return f.in_app;
  const hay = `${f.module ?? ""}|${f.filename ?? ""}|${f.abs_path ?? ""}|${f.function ?? ""}`;
  return !RUNTIME_PATTERNS.some((p) => hay.includes(p));
}

/** "timeout after 3012 ms" and "timeout after 2998 ms" become the same text. */
export function normalizeMessage(msg) {
  return String(msg ?? "")
    .slice(0, 2000)
    .replace(/"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/g, "<str>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/~\/\S*/g, "<path>")
    .replace(/(?:[A-Za-z]:)?(?:[\\/][^\\/\s:"'<>]+){2,}[\\/]?/g, "<path>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** The frames used for grouping: top 5 in-app, else top 5 of all. */
export function groupingFrames(frames, rules) {
  const inApp = frames.filter((f) => isInApp(f, rules));
  return (inApp.length ? inApp : frames).slice(0, TOP);
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function culpritOf(frames, rules) {
  const f = frames.find((x) => isInApp(x, rules)) ?? frames[0];
  if (!f) return "";
  const mod = frameModule(f);
  const fn = frameFunction(f);
  return clip(fn && mod ? `${fn} (${mod})` : fn || mod, 200);
}

/**
 * @param {{ kind: string, platform?: string, type?: string, message?: string, frames: object[],
 *   sdkFingerprint?: string[], release?: string, processType?: string, reason?: string }} n
 * @returns {Promise<{ fingerprint: string, title: string, culprit: string, kind: string }>}
 */
export async function groupOf(n, rules = []) {
  const platform = n.platform ?? "";
  if (n.kind === "native-pending") {
    const what = n.large ? "Large report" : "Native crash";
    const title = `${what}, not processed yet (${n.processType || "unknown process"}, ${n.release || "unknown release"})`;
    return { kind: n.kind, title, culprit: "", fingerprint: await sha256Hex(JSON.stringify(["native-pending", n.release ?? "", n.processType ?? "", platform, n.large ? 1 : 0])) };
  }
  if (n.kind === "native-failed") {
    const reason = normalizeMessage(n.reason ?? "unknown");
    return { kind: n.kind, title: clip(`Native crash, couldn't process (${reason})`, 200), culprit: "", fingerprint: await sha256Hex(JSON.stringify(["native-failed", reason])) };
  }
  if (n.kind === "unreadable") {
    return { kind: n.kind, title: `Unreadable reports (${n.reason})`, culprit: "", fingerprint: await sha256Hex(JSON.stringify(["unreadable", n.reason ?? ""])) };
  }
  const frames = n.frames ?? [];
  const used = groupingFrames(frames, n.kind === "native" ? [] : rules);
  const type = String(n.type ?? (n.kind === "native" ? "Native crash" : "Error")).slice(0, 200);
  const normalized = normalizeMessage(n.message);
  const defaultParts = used.length
    ? [n.kind, platform, type, ...used.map((f) => `${frameModule(f)}|${frameFunction(f)}`)]
    : [n.kind, platform, type, normalized];
  let parts = defaultParts;
  if (Array.isArray(n.sdkFingerprint) && n.sdkFingerprint.length) {
    parts = n.sdkFingerprint.slice(0, 20).flatMap((p) => (/^\{\{\s*default\s*\}\}$/.test(String(p)) ? defaultParts : [`sdk:${String(p).slice(0, 200)}`]));
  }
  const title = clip(normalized ? `${type}: ${normalized}` : type, 200);
  return { kind: n.kind, title, culprit: culpritOf(frames, n.kind === "native" ? [] : rules), fingerprint: await sha256Hex(JSON.stringify(parts)) };
}
