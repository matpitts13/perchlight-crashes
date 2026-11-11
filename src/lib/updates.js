// Optional link to perchlight-updates: with an UPDATES_DB binding to its D1
// database (same account, read only), a release's channel, state and rollout.
// Without the binding, or if the query fails, nothing changes.

import { stripName } from "./release.js";

/** @returns {Promise<Array<{ channel: string, state: string, rollout: number }>>} */
export async function releaseInfo(env, release) {
  if (!env.UPDATES_DB || !release) return [];
  try {
    const { results } = await env.UPDATES_DB.prepare(
      "SELECT channel, state, rollout FROM releases WHERE version = ?1 ORDER BY id DESC LIMIT 5",
    )
      .bind(stripName(release))
      .all();
    return results;
  } catch (err) {
    console.warn(`UPDATES_DB: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** "beta, live, rollout 10%" for each channel the release is on. */
export function describeRelease(info) {
  return info.map((r) => `${r.channel}, ${r.state}${r.state === "live" && r.rollout < 100 ? `, rollout ${r.rollout}%` : ""}`).join("; ");
}
