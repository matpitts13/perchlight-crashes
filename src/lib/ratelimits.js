// Sentry's rate-limit protocol: X-Sentry-Rate-Limits is a comma-separated list
// of retry_after:categories:scope[:reason], categories separated by ";" (empty
// means every category). SDKs must honor it on a 200 as well as on a 429.

/** Envelope item types that are parsed; everything else is counted and discarded. */
export const KEPT_ITEMS = new Set(["event", "attachment"]);

/** Envelope item type -> Sentry data category (as the SDKs map them). */
export const ITEM_CATEGORY = {
  transaction: "transaction",
  session: "session",
  sessions: "session",
  client_report: "internal",
  profile: "profile",
  profile_chunk: "profile_chunk",
  replay_event: "replay",
  replay_recording: "replay",
  replay_video: "replay",
  check_in: "monitor",
  span: "span",
  otel_span: "span",
  log: "log_item",
  feedback: "feedback",
  statsd: "metric_bucket",
  metric_meta: "metric_bucket",
};

/** Categories told to stop for 24 hours. Never error, default or attachment. */
export const DISCARDED_CATEGORIES = ["transaction", "session", "profile", "profile_chunk", "replay", "monitor", "span", "log_item", "feedback", "metric_bucket"];

export const DAY_SECONDS = 86400;

/**
 * @param {Array<{ seconds: number, categories?: string[], scope?: string, reason?: string }>} groups
 */
export function formatRateLimits(groups) {
  return groups
    .map((g) => {
      const parts = [String(Math.max(1, Math.ceil(g.seconds))), (g.categories ?? []).join(";"), g.scope ?? "organization"];
      if (g.reason) parts.push(g.reason);
      return parts.join(":");
    })
    .join(", ");
}

/** The header sent with every envelope response: stop the discarded categories for a day. */
export const discardHeader = () => formatRateLimits([{ seconds: DAY_SECONDS, categories: DISCARDED_CATEGORIES, reason: "not_collected" }]);

/** Over budget (or rate limited): everything, until `seconds` from now. */
export const stopAllHeader = (seconds) => formatRateLimits([{ seconds, categories: [], reason: "quota_exceeded" }]);
