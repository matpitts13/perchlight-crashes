const enc = new TextEncoder();

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(s) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

/** Constant-time comparison of two strings (hashes both first, so lengths
 *  don't leak either). */
export async function safeEqual(a, b) {
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  return crypto.subtle.timingSafeEqual(x, y);
}

/** n random bytes as lowercase hex. */
export function randomHex(bytes = 16) {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** A new event / report id: 32 hex characters, the shape Sentry uses. */
export const newEventId = () => crypto.randomUUID().replace(/-/g, "");

/** The stored form of an install id: never the id itself. */
export async function installHash(projectId, installId) {
  return (await sha256Hex(`${projectId}:${installId}`)).slice(0, 32);
}
