// Sentry's envelope format and authentication (develop.sentry.dev):
// a JSON header line, then items, each a JSON header line ({ type, length? })
// followed by its payload. The parser is tolerant: unknown item types and
// fields are ignored, never fatal.

const NL = 0x0a;
const dec = new TextDecoder();

export class EnvelopeError extends Error {}

function readLine(bytes, at) {
  let end = bytes.indexOf(NL, at);
  if (end < 0) end = bytes.length;
  return { line: dec.decode(bytes.subarray(at, end)), next: end + 1 };
}

/**
 * @param {Uint8Array} bytes
 * @returns {{ header: object, items: Array<{ header: object, type: string, start: number, end: number }> }}
 */
/** With { partial: true } the bytes may be only the start of an envelope: the last item may be cut off (truncated: true). */
export function parseEnvelope(bytes, { partial = false } = {}) {
  const first = readLine(bytes, 0);
  let header;
  try {
    header = JSON.parse(first.line || "{}");
  } catch {
    throw new EnvelopeError("the envelope header isn't JSON");
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) throw new EnvelopeError("the envelope header isn't a JSON object");
  const items = [];
  let at = first.next;
  while (at < bytes.length) {
    const h = readLine(bytes, at);
    if (!h.line.trim()) {
      at = h.next;
      continue;
    }
    let ih;
    try {
      ih = JSON.parse(h.line);
    } catch {
      throw new EnvelopeError(`item ${items.length + 1}'s header isn't JSON`);
    }
    if (!ih || typeof ih !== "object") throw new EnvelopeError(`item ${items.length + 1}'s header isn't a JSON object`);
    const start = h.next;
    let end;
    if (Number.isSafeInteger(ih.length) && ih.length >= 0) {
      end = start + ih.length;
      if (end > bytes.length) {
        if (!partial) throw new EnvelopeError(`item ${items.length + 1} is shorter than its length says`);
        items.push({ header: ih, type: String(ih.type ?? ""), start, end: bytes.length, truncated: true });
        break;
      }
      at = bytes[end] === NL ? end + 1 : end;
    } else {
      end = bytes.indexOf(NL, start);
      if (end < 0) end = bytes.length;
      at = end + 1;
    }
    items.push({ header: ih, type: String(ih.type ?? ""), start, end: Math.min(end, bytes.length) });
    if (items.length > 1000) throw new EnvelopeError("too many items");
  }
  return { header, items };
}

export function itemJson(bytes, item) {
  try {
    return JSON.parse(dec.decode(bytes.subarray(item.start, item.end)));
  } catch {
    return undefined;
  }
}

/**
 * Parses a DSN: {PROTOCOL}://{PUBLIC_KEY}[:{SECRET}]@{HOST}{PATH}/{PROJECT_ID}.
 * Returns { publicKey, projectId, host, pathPrefix } or null.
 */
export function parseDsn(dsn) {
  let u;
  try {
    u = new URL(String(dsn));
  } catch {
    return null;
  }
  const m = /^(.*)\/(\d+)\/?$/.exec(u.pathname);
  if (!u.username || !m) return null;
  return { publicKey: decodeURIComponent(u.username), projectId: Number(m[2]), host: u.host, pathPrefix: m[1] };
}

/** sentry_key from `X-Sentry-Auth: Sentry sentry_key=..., sentry_version=7` (or Authorization). */
export function keyFromAuthHeader(value) {
  if (!value) return null;
  const m = /(?:^|[\s,])sentry_key\s*=\s*([^,\s]+)/i.exec(value);
  return m ? m[1] : null;
}

/**
 * Every place a key can come from. If more than one is given they must match.
 * Returns { key, projectId? , conflict }.
 */
export function collectAuth(request, url, envelopeHeader) {
  const keys = [];
  const h = keyFromAuthHeader(request.headers.get("X-Sentry-Auth"));
  if (h) keys.push(h);
  const a = request.headers.get("Authorization");
  if (a && /^sentry\s/i.test(a)) {
    const k = keyFromAuthHeader(a);
    if (k) keys.push(k);
  }
  const q = url.searchParams.get("sentry_key");
  if (q) keys.push(q);
  let dsnProject;
  if (envelopeHeader?.dsn) {
    const d = parseDsn(envelopeHeader.dsn);
    if (d) {
      keys.push(d.publicKey);
      dsnProject = d.projectId;
    }
  }
  const unique = [...new Set(keys)];
  return { key: unique[0] ?? null, conflict: unique.length > 1, dsnProject };
}
