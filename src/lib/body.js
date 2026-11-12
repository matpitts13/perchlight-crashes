// Reading request bodies within a size cap, and decompressing them with the
// built-in DecompressionStream (gzip and deflate only; br and zstd aren't
// available in Workers, so they're refused).

export class BodyError extends Error {
  /** @param {number} status @param {string} reason a short code, counted */
  constructor(status, reason, message) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

/** The request's Content-Encoding: "" | gzip | deflate, or the refused name. */
export function contentEncoding(request) {
  const raw = (request.headers.get("Content-Encoding") ?? "").trim().toLowerCase();
  if (!raw || raw === "identity") return "";
  if (raw === "gzip" || raw === "x-gzip") return "gzip";
  if (raw === "deflate") return "deflate";
  return raw;
}

/** Reads the whole body, refusing anything over maxBytes (also while streaming). */
export async function readBody(request, maxBytes) {
  const len = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(len) && len > maxBytes) throw new BodyError(413, "too-large", `Reports are limited to ${maxBytes} bytes.`);
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new BodyError(413, "too-large", `Reports are limited to ${maxBytes} bytes.`);
    }
    parts.push(value);
  }
  return concat(parts, total);
}

export function concat(parts, total = parts.reduce((n, p) => n + p.byteLength, 0)) {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

export const looksGzip = (b) => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b;
export const looksZlib = (b) => b.length >= 2 && (b[0] & 0x0f) === 8 && ((b[0] << 8) | b[1]) % 31 === 0;

/**
 * Which decompression the bytes actually need. A body labelled gzip that
 * doesn't start with gzip's magic bytes was already decompressed on the way
 * in, so it's read as it is. Returns "gzip" | "deflate" | "deflate-raw" | "".
 */
export function actualEncoding(label, bytes) {
  if (label === "gzip") return looksGzip(bytes) ? "gzip" : "";
  if (label === "deflate") {
    if (looksZlib(bytes)) return "deflate";
    // Some clients send raw deflate under this name. If it starts like plain
    // text (JSON or an envelope), it was already decompressed.
    return bytes.length && (bytes[0] === 0x7b || bytes[0] === 0x2d) ? "" : "deflate-raw";
  }
  return "";
}

/**
 * Decompresses. With `until`, stops as soon as until(textSoFar) is true (only
 * the start of the body is inflated) and returns { bytes, complete: false }.
 * Refuses output over maxOut.
 */
/** With truncate, output past maxOut isn't an error: the first maxOut bytes come back with complete: false. */
export async function inflate(bytes, format, { maxOut = 64 * 1024 * 1024, until, truncate = false } = {}) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  const reader = stream.getReader();
  const parts = [];
  let total = 0;
  const dec = until ? new TextDecoder() : null;
  let seen = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      total += value.byteLength;
      if (until) {
        seen += dec.decode(value, { stream: true });
        if (until(seen) || total >= maxOut) {
          await reader.cancel().catch(() => {});
          return { bytes: concat(parts, total), complete: false };
        }
      } else if (total > maxOut) {
        await reader.cancel().catch(() => {});
        if (truncate) return { bytes: concat(parts, total).subarray(0, maxOut), complete: false };
        throw new BodyError(413, "too-large-inflated", `The body inflates to more than ${maxOut} bytes.`);
      }
    }
  } catch (err) {
    if (err instanceof BodyError) throw err;
    throw new BodyError(400, `bad-${format}`, `The body isn't valid ${format}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { bytes: concat(parts, total), complete: true };
}
