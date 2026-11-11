// The hourly run: retention (minidumps and raw bodies, then events), the R2
// and D1 storage caps, alert retries and digests, and the daily summary.
// Work is done in small batches, so each run stays inside the free plan's
// CPU limit; whatever is left is done on the next run.

import { readConfig } from "./config.js";
import { processAlerts, queueAlert } from "./alerts.js";
import { chunks, errText } from "./http.js";

const DAY_MS = 86400 * 1000;
const RAW_BATCH = 100;
const EVENT_BATCH = 500;

const placeholders = (list, from = 1) => list.map((_, i) => `?${i + from}`).join(", ");

async function r2Total(env) {
  const row = await env.DB.prepare("SELECT CAST(value AS INTEGER) AS v FROM state WHERE key = 'r2_bytes'").first();
  return row?.v ?? 0;
}

/** Deletes raw bodies (minidumps) from R2: expired ones, and the oldest while over R2_CAP_GB. */
export async function expireRaw(env, cfg, now) {
  const days = Math.min(cfg.retentionDumpsDays, cfg.retentionEventsDays);
  const cutoff = new Date(now.getTime() - days * DAY_MS).toISOString();
  let deleted = 0;
  let freed = 0;
  for (let round = 0; round < 3; round++) {
    let excess = (await r2Total(env)) - cfg.r2CapBytes;
    const { results: candidates } = await env.DB.prepare(
      `SELECT id, raw_key, raw_size, received_at FROM events WHERE raw_key IS NOT NULL AND (received_at < ?1 OR ?2 = 1)
       ORDER BY received_at LIMIT ?3`,
    )
      .bind(cutoff, excess > 0 ? 1 : 0, RAW_BATCH)
      .all();
    // Expired ones, plus the oldest others only until we're back under the cap.
    const results = [];
    for (const r of candidates) {
      if (r.received_at < cutoff) results.push(r);
      else if (excess > 0) results.push(r);
      else continue;
      excess -= r.raw_size ?? 0;
    }
    if (!results.length) break;
    const keys = [...new Set(results.map((r) => r.raw_key))];
    if (env.DUMPS) await env.DUMPS.delete(keys);
    const bytes = results.reduce((n, r) => n + (r.raw_size ?? 0), 0);
    const stmts = [];
    for (const part of chunks(results.map((r) => r.id), 90)) {
      const ph = placeholders(part, 2);
      stmts.push(
        env.DB.prepare(
          `UPDATE events SET raw_key = NULL, raw_size = 0,
             error = CASE WHEN state = 'pending' THEN 'minidump deleted (retention or storage cap) before it was processed' ELSE error END,
             state = CASE WHEN state = 'pending' THEN 'failed' ELSE state END
           WHERE id IN (${ph}) AND ?1 = ?1`,
        ).bind(now.toISOString(), ...part),
        env.DB.prepare(`UPDATE attachments SET deleted_at = ?1 WHERE event_id IN (${ph})`).bind(now.toISOString(), ...part),
      );
    }
    stmts.push(
      env.DB.prepare("UPDATE state SET value = CAST(MAX(CAST(value AS INTEGER) - CAST(?1 AS INTEGER), 0) AS TEXT) WHERE key = 'r2_bytes'").bind(bytes),
    );
    await env.DB.batch(stmts);
    deleted += results.length;
    freed += bytes;
    if (candidates.length < RAW_BATCH) break;
  }
  return { deleted, freed };
}

/** Deletes events past RETENTION_EVENTS_DAYS (their raw bodies go first, above). */
export async function expireEvents(env, cfg, now, { cutoff, limit = EVENT_BATCH } = {}) {
  const before = cutoff ?? new Date(now.getTime() - cfg.retentionEventsDays * DAY_MS).toISOString();
  const pick = "SELECT id FROM events WHERE received_at < ?1 AND raw_key IS NULL ORDER BY received_at, id LIMIT ?2";
  const [, del] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM attachments WHERE event_id IN (${pick})`).bind(before, limit),
    env.DB.prepare(`DELETE FROM events WHERE id IN (${pick})`).bind(before, limit),
  ]);
  return { deleted: del.meta.changes ?? 0 };
}

/** Over D1_CAP_GB: delete the oldest events early, and say so (GET /api/status). */
export async function checkD1(env, cfg, now) {
  const probe = await env.DB.prepare("SELECT COUNT(*) AS n FROM events").run();
  const size = probe.meta?.size_after;
  if (typeof size !== "number") return { size: null };
  if (size <= cfg.d1CapBytes) {
    await env.DB.prepare("DELETE FROM state WHERE key = 'd1_note'").run();
    return { size, over: false };
  }
  const oldest = await env.DB.prepare("SELECT received_at FROM events WHERE raw_key IS NULL ORDER BY received_at LIMIT 1 OFFSET ?1")
    .bind(EVENT_BATCH - 1)
    .first();
  const res = await expireEvents(env, cfg, now, { cutoff: oldest?.received_at ?? now.toISOString() });
  const note = `D1 is ${(size / 1024 ** 3).toFixed(2)} GB, over D1_CAP_GB (${(cfg.d1CapBytes / 1024 ** 3).toFixed(2)} GB): the oldest events are being deleted before RETENTION_EVENTS_DAYS. Lower DAILY_EVENTS or retention.`;
  await env.DB.prepare("INSERT INTO state (key, value) VALUES ('d1_note', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(note).run();
  return { size, over: true, deleted: res.deleted };
}

/** At SUMMARY_HOUR, with DAILY_SUMMARY on: yesterday's counts, once. */
export async function maybeSummary(env, cfg, now, fetchImpl) {
  if (!cfg.dailySummary || now.getUTCHours() !== cfg.summaryHour) return null;
  const yday = new Date(now.getTime() - DAY_MS).toISOString().slice(0, 10);
  const u = await env.DB.prepare(
    `SELECT COALESCE(SUM(accepted), 0) AS accepted, COALESCE(SUM(stored), 0) AS stored, COALESCE(SUM(over_budget_est), 0) AS over_budget,
            COALESCE(SUM(rate_limited_est), 0) AS rate_limited, COALESCE(SUM(rejected_key), 0) AS rejected_key,
            COALESCE(SUM(rejected_size), 0) AS rejected_size, COALESCE(SUM(refused_encoding), 0) AS refused_encoding,
            COALESCE(SUM(unreadable), 0) AS unreadable, COALESCE(SUM(discarded), 0) AS discarded, COALESCE(SUM(dumps_not_kept), 0) AS dumps_not_kept
     FROM usage_days WHERE day = ?1`,
  )
    .bind(yday)
    .first();
  const issues = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM issues WHERE substr(first_seen, 1, 10) = ?1) AS new_issues,
            (SELECT COUNT(*) FROM alerts WHERE kind LIKE 'regression:%' AND substr(created_at, 1, 10) = ?1) AS regressions,
            (SELECT COUNT(*) FROM events WHERE state = 'pending') AS pending`,
  )
    .bind(yday)
    .first();
  const lines = [
    `Yesterday (${yday}, UTC):`,
    `- ${u.accepted} reports received, ${u.stored} stored`,
    `- ${issues.new_issues} new issues, ${issues.regressions} regressions`,
    `- ${issues.pending} minidumps waiting for: perchlight-crashes process`,
    "",
    "Not kept (each is counted, never silently dropped):",
    `- over the daily budget: about ${u.over_budget}`,
    `- rate limited: about ${u.rate_limited}`,
    `- wrong or switched-off keys: ${u.rejected_key}`,
    `- too large: ${u.rejected_size}; unsupported compression: ${u.refused_encoding}`,
    `- unreadable (kept in an "Unreadable reports" issue): ${u.unreadable}`,
    `- Sentry item types not collected (sessions, transactions, ...): ${u.discarded}`,
    `- minidumps not kept (storage cap or no R2): ${u.dumps_not_kept}`,
  ];
  return queueAlert(env, null, cfg, {
    issueId: 0,
    kind: `summary:${yday}`,
    subject: `Crash summary for ${yday}: ${issues.new_issues} new, ${u.accepted} reports`,
    message: lines.join("\n"),
    now,
    fetchImpl,
    ignoreCap: true,
  });
}

export async function runMaintenance(env, { now = new Date(), fetchImpl = fetch } = {}) {
  const cfg = readConfig(env);
  const out = {};
  const steps = [
    ["raw", () => expireRaw(env, cfg, now)],
    ["events", () => expireEvents(env, cfg, now)],
    ["d1", () => checkD1(env, cfg, now)],
    ["alerts", () => processAlerts(env, cfg, { now, fetchImpl })],
    ["summary", () => maybeSummary(env, cfg, now, fetchImpl)],
  ];
  for (const [name, fn] of steps) {
    try {
      out[name] = await fn();
    } catch (err) {
      out[name] = { error: errText(err) };
      console.error(`maintenance ${name}: ${err instanceof Error ? err.stack : String(err)}`);
    }
  }
  return out;
}
