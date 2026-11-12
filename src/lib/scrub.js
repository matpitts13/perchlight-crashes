// Scrubbing, before anything is written to D1: home-directory paths become
// "~/" (which also removes the user name in them), that user name is removed
// wherever else it appears, and values under secret-looking keys are masked.
// Raw bodies and minidumps in R2 can't be scrubbed (see README).

const HOME = [
  // C:\Users\name\ , C:/Users/name/ , C:\\Users\\name\\ (escaped), file:///C:/Users/name/
  /\b[A-Za-z]:(?:\\\\|\\|\/)(?:Users|Documents and Settings)(?:\\\\|\\|\/)([^\\/\s"'<>|:*?]+)(?:\\\\|\\|\/)/gi,
  /\/(?:Users|home)\/([^/\s"'<>]+)\//g,
];
const HOME_END = [
  // A path that ends at the user's folder: C:\Users\name, /home/name
  /\b[A-Za-z]:(?:\\\\|\\|\/)(?:Users|Documents and Settings)(?:\\\\|\\|\/)([^\\/\s"'<>|:*?]+)(?=$|[\s"'<>])/gi,
  /\/(?:Users|home)\/([^/\s"'<>]+)(?=$|[\s"'<>])/g,
];
const NOT_NAMES = new Set(["public", "default", "shared", "all users", "~", "runner", "user", "admin"]);

export const SECRET_KEY = /pass(word|wd)?|secret|token|authori[sz]ation|cookie|api[_-]?key|private[_-]?key|credential|session[_-]?id|^auth$|^dsn$/i;
const SECRET_KEY_EXCEPTIONS = /^(tokens?_?count|max_tokens)$/i;

/** At most this many user names are learned per report, so the name pattern stays small. */
export const MAX_NAMES = 10;

const addTo = (names, n) => {
  if (names.size < MAX_NAMES && n && n.length >= 2 && n.length <= 64 && !NOT_NAMES.has(n.toLowerCase())) names.add(n);
};

/** Collects user names found in home paths, so they can be removed elsewhere. */
function namesIn(s, names) {
  if (names.size >= MAX_NAMES) return;
  for (const re of [...HOME, ...HOME_END]) {
    re.lastIndex = 0;
    for (const m of s.matchAll(re)) {
      addTo(names, m[1]);
      if (names.size >= MAX_NAMES) return;
    }
  }
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function makeScrubber(extraPatterns = []) {
  const names = new Set();
  const extras = [];
  for (const p of extraPatterns) {
    try {
      extras.push(new RegExp(p, "gi"));
    } catch {
      // a bad per-project pattern is ignored (GET /api/projects shows them)
    }
  }
  let nameRe = null;

  const str = (s) => {
    let out = s;
    for (const re of HOME) out = out.replace(re, "~/");
    for (const re of HOME_END) out = out.replace(re, "~");
    if (nameRe) out = out.replace(nameRe, "<user>");
    for (const re of extras) out = out.replace(re, "[Filtered]");
    return out;
  };

  const walk = (v, depth = 0) => {
    if (typeof v === "string") return str(v);
    if (depth > 20 || v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_KEY.test(k) && !SECRET_KEY_EXCEPTIONS.test(k) && x !== null && typeof x !== "object") out[str(k)] = "[Filtered]";
      else out[str(k)] = walk(x, depth + 1);
    }
    return out;
  };

  return {
    /** Learn user names from every string first, then scrub. */
    learn(v, depth = 0) {
      if (typeof v === "string") namesIn(v, names);
      else if (v && typeof v === "object" && depth <= 20) for (const [k, x] of Object.entries(v)) {
        namesIn(k, names);
        this.learn(x, depth + 1);
      }
      if (depth === 0 && names.size) {
        nameRe = new RegExp(`(?<![A-Za-z0-9])(?:${[...names].map(escapeRe).join("|")})(?![A-Za-z0-9])`, "g");
      }
    },
    addName(n) {
      addTo(names, String(n ?? ""));
      nameRe = names.size ? new RegExp(`(?<![A-Za-z0-9])(?:${[...names].map(escapeRe).join("|")})(?![A-Za-z0-9])`, "g") : null;
    },
    string: str,
    value: walk,
  };
}

/** Scrubs one value in one go. */
export function scrub(v, extraPatterns = []) {
  const s = makeScrubber(extraPatterns);
  s.learn(v);
  return s.value(v);
}
