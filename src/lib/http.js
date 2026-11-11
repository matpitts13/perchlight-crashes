export function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders },
  });
}

/** An admin API error: { ok: false, error }. */
export function fail(status, error, extraHeaders = {}) {
  return json({ ok: false, error }, status, extraHeaders);
}

export function text(body, status = 200, extraHeaders = {}) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders } });
}

/** Reads a JSON object body of at most maxBytes. Returns null if it isn't one. */
export async function readJson(request, maxBytes = 64 * 1024) {
  const len = Number(request.headers.get("Content-Length") ?? "0");
  if (len > maxBytes) return null;
  const body = await request.text();
  if (body.length > maxBytes) return null;
  try {
    const v = JSON.parse(body || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export const isoNow = (now = new Date()) => now.toISOString();
export const dayOf = (iso) => iso.slice(0, 10);

/** Seconds until the next 00:00 UTC (at least 1). */
export function secondsToMidnight(now = new Date()) {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

/** Splits a list into chunks, for D1's limit of 100 bound parameters a statement. */
export function chunks(list, size = 90) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export const errText = (err) => (err instanceof Error ? err.message : String(err));
