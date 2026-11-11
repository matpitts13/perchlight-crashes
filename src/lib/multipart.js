// multipart/form-data, as Crashpad (Electron's crashReporter) and Sentry's
// minidump endpoint send it. The Worker reads only the text fields at the
// start of the body (Crashpad writes them before the minidump) and never
// touches the file's bytes; the CLI uses extractFile() to get the minidump out.

export function boundaryOf(contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? "");
  return m ? m[1] ?? m[2] : null;
}

function dispositionOf(headers) {
  const line = /content-disposition:([^\r\n]*)/i.exec(headers)?.[1] ?? "";
  const name = /\bname="((?:[^"\\]|\\.)*)"/i.exec(line)?.[1] ?? /\bname=([^;\s]+)/i.exec(line)?.[1] ?? null;
  const filename = /\bfilename="((?:[^"\\]|\\.)*)"/i.exec(line)?.[1] ?? /\bfilename=([^;\s]+)/i.exec(line)?.[1];
  const type = /content-type:\s*([^\r\n]*)/i.exec(headers)?.[1]?.trim() ?? "";
  return { name, filename, type };
}

/**
 * Text fields from the start of a multipart body (a string). Stops at the
 * first file part. Returns { fields, files: [{ name, filename, type }],
 * reachedFile, complete } where complete means the closing boundary was seen.
 */
export function parseFields(textBody, boundary) {
  const delim = `--${boundary}`;
  const fields = {};
  const files = [];
  let at = textBody.indexOf(delim);
  if (at < 0) return { fields, files, reachedFile: false, complete: false, valid: false };
  for (;;) {
    at += delim.length;
    if (textBody.startsWith("--", at)) return { fields, files, reachedFile: files.length > 0, complete: true, valid: true };
    const headStart = textBody.indexOf("\r\n", at);
    if (headStart < 0) break;
    const headEnd = textBody.indexOf("\r\n\r\n", headStart);
    if (headEnd < 0) break;
    const disp = dispositionOf(textBody.slice(headStart, headEnd + 2));
    if (disp.filename !== undefined) {
      files.push({ name: disp.name, filename: disp.filename, type: disp.type });
      return { fields, files, reachedFile: true, complete: false, valid: true };
    }
    const next = textBody.indexOf(`\r\n${delim}`, headEnd + 4);
    if (next < 0) break; // the field runs past what we read
    if (disp.name !== null) fields[disp.name] = textBody.slice(headEnd + 4, next);
    at = next + 2;
  }
  return { fields, files, reachedFile: false, complete: false, valid: true };
}

function indexOfBytes(hay, needle, from = 0) {
  const first = needle[0];
  const last = hay.length - needle.length;
  for (let i = hay.indexOf(first, from); i !== -1 && i <= last; i = hay.indexOf(first, i + 1)) {
    let ok = true;
    for (let j = 1; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

/**
 * Every part of a whole multipart body (bytes): [{ name, filename, type, start, end }].
 * start/end are byte offsets of the part's content.
 */
export function listParts(bytes, boundary) {
  const enc = new TextEncoder();
  const delim = enc.encode(`--${boundary}`);
  const crlfDelim = enc.encode(`\r\n--${boundary}`);
  const headSep = enc.encode("\r\n\r\n");
  const dec = new TextDecoder();
  const parts = [];
  let at = indexOfBytes(bytes, delim, 0);
  while (at >= 0) {
    at += delim.length;
    if (bytes[at] === 0x2d && bytes[at + 1] === 0x2d) break;
    const headEnd = indexOfBytes(bytes, headSep, at);
    if (headEnd < 0) break;
    const disp = dispositionOf(dec.decode(bytes.subarray(at, headEnd + 2)));
    const start = headEnd + 4;
    const next = indexOfBytes(bytes, crlfDelim, start);
    const end = next < 0 ? bytes.length : next;
    parts.push({ name: disp.name, filename: disp.filename, type: disp.type, start, end });
    if (next < 0) break;
    at = next + 2;
  }
  return parts;
}

/** The bytes of one named part, or null. */
export function extractFile(bytes, boundary, name) {
  const part = listParts(bytes, boundary).find((p) => p.name === name);
  return part ? bytes.subarray(part.start, part.end) : null;
}

/**
 * Sentry's minidump endpoint fields: a `sentry` JSON field, or flattened
 * `sentry[release]`, `sentry[tags][key]` fields. Returns an object.
 */
export function sentryFields(fields) {
  let out = {};
  if (typeof fields.sentry === "string") {
    try {
      const v = JSON.parse(fields.sentry);
      if (v && typeof v === "object" && !Array.isArray(v)) out = v;
    } catch {
      // ignored: an unreadable sentry field is kept as plain extra data
    }
  }
  for (const [k, v] of Object.entries(fields)) {
    if (!k.startsWith("sentry[")) continue;
    const path = [...k.slice(6).matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]);
    if (!path.length || path.some((p) => p === "__proto__" || p === "constructor" || p === "prototype")) continue;
    let node = out;
    for (let i = 0; i < path.length - 1; i++) {
      if (!node[path[i]] || typeof node[path[i]] !== "object") node[path[i]] = {};
      node = node[path[i]];
    }
    node[path[path.length - 1]] = v;
  }
  return out;
}
