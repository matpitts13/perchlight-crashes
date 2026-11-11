// Release order, for regressions. Releases are compared as semver after
// removing a `name@` prefix (Sentry's "myapp@1.2.3" style). Releases that
// aren't semver are ordered by when they were first seen.

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function stripName(release) {
  const s = String(release ?? "").trim();
  const at = s.lastIndexOf("@");
  return at >= 0 ? s.slice(at + 1) : s;
}

export function parseSemver(release) {
  const m = SEMVER.exec(stripName(release));
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split(".") : [] };
}

/** -1, 0 or 1; null if either isn't semver. */
export function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (const k of ["major", "minor", "patch"]) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/**
 * Is `release` newer than the release an issue was resolved in?
 * @param {{ release: string, releaseFirstSeen: string|null, resolvedInRelease: string|null, resolvedAt: string|null, now: string }} a
 */
export function isNewerThanResolved({ release, releaseFirstSeen, resolvedInRelease, resolvedAt, now }) {
  if (!release) return false; // unknown releases never reopen an issue
  if (resolvedInRelease) {
    const c = compareSemver(release, resolvedInRelease);
    if (c !== null) return c > 0;
    if (stripName(release) === stripName(resolvedInRelease)) return false;
  }
  // Not semver: a release first seen after the resolve counts as newer.
  const first = releaseFirstSeen ?? now;
  return Boolean(resolvedAt) && first > resolvedAt;
}
