// Per-install (or per-IP) rate limiting. With a LIMITER binding (Cloudflare's
// Rate Limiting binding), that; without one, a small in-memory limit per
// Worker isolate, which catches a crash loop from one install hitting the same
// location but isn't global. The daily budget is the real backstop.

import { sha256Hex } from "./crypto.js";

const WINDOW_MS = 60_000;
export const MAX_KEYS = 5000;
const windows = new Map();

/** Test hook: forget the in-memory windows. */
export function resetMemoryLimiter() {
  windows.clear();
}

/** Exported for tests. Map order is insertion order, so the first key is the oldest window. */
export function memoryLimit(key, limit, now) {
  const w = windows.get(key);
  if (!w || now - w.start >= WINDOW_MS) {
    windows.delete(key);
    // Full: forget the oldest windows, never the whole map (that would let a
    // limited install straight back in).
    while (windows.size >= MAX_KEYS) windows.delete(windows.keys().next().value);
    windows.set(key, { start: now, count: 1 });
    return true;
  }
  w.count++;
  return w.count <= limit;
}

/**
 * @returns {Promise<boolean>} true if the report may go on.
 */
export async function allowReport(env, cfg, projectId, installId, ip, now = Date.now()) {
  const key = await sha256Hex(`${projectId}:${installId ? `i:${installId}` : `ip:${ip ?? ""}`}`);
  if (env.LIMITER && typeof env.LIMITER.limit === "function") {
    try {
      const { success } = await env.LIMITER.limit({ key });
      return success;
    } catch (err) {
      console.error(`LIMITER: ${err instanceof Error ? err.message : String(err)}; using the in-memory limit`);
    }
  }
  return memoryLimit(key, cfg.ratePerMinute, now);
}

/** 1 in `n`: whether to write this refusal to the counters (with weight n). */
export const sampled = (n = 100) => Math.random() < 1 / n;
