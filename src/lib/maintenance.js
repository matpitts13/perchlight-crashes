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
export async function expireRaw(env, cfg, now, { room = () => Infinity } = {}) {
  const days = Math.min(cfg.retentionDumpsDays, cfg.retentionEventsDays);
  const cutoff = new Date(now.getTime() - days * DAY_MS).toISOString();
  let deleted = 0;
  let freed = 0;
  for (let round = 0; round < 3 && room() >= 4; round++) {
    let excess = (await r2Total(env)) - cfg.r2CapBytes;
    // Both queries read only events that still have a raw body, oldest first
    // (the partial index events_raw), and stop at the limit or the cutoff.
    const { results: candidates } =
      excess > 0
        ? await env.DB.prepare("SELECT id, raw_key, raw_size, received_at FROM events WHERE raw_key IS NOT NULL ORDER BY received_at LIMIT ?1")
            .bind(RAW_BATCH)
            .all()
        : await env.DB.prepare(
            "SELECT id, raw_key, raw_size, received_at FROM events WHERE raw_key IS NOT NULL AND received_at < ?1 ORDER BY received_at LIMIT ?2",
          )
            .bind(cutoff, RAW_BATCH)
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
  const pick = "SELECT id FROM events WHERE received_at < ?1 AND raw_key IS NULL ORDER BY received_at LIMIT ?2";
  const seenBefore = new Date(now.getTime() - 2 * DAY_MS).toISOString();
  const [, del] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM attachments WHERE event_id IN (${pick})`).bind(before, limit),
    env.DB.prepare(`DELETE FROM events WHERE id IN (${pick})`).bind(before, limit),
    // Claimed event ids: SDKs resend within minutes, so 2 days is plenty.
    // Up to 10,000 an hour (240,000 a day): more than the 100,000 requests a day
    // Workers Free allows can claim. It reads only expired rows.
    env.DB.prepare("DELETE FROM seen_events WHERE id IN (SELECT id FROM seen_events WHERE created_at < ?1 ORDER BY created_at LIMIT 10000)").bind(seenBefore),
  ]);
  return { deleted: del.meta.changes ?? 0 };
}

/** Over D1_CAP_GB: delete the oldest events early, and say so (GET /api/status). */
export async function checkD1(env, cfg, now) {
  // Any statement's meta reports the database size; this one reads no rows.
  const probe = await env.DB.prepare("SELECT 1").run();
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
    `SELECT (SELECT COUNT(*) FROM issues WHERE first_seen >= ?1 AND first_seen < ?2) AS new_issues,
            (SELECT COUNT(*) FROM alerts WHERE created_at >= ?1 AND created_at < ?2 AND kind LIKE 'regression:%') AS regressions,
            (SELECT COUNT(*) FROM events WHERE state = 'pending') AS pending`,
  )
    .bind(yday, `${yday}T99`)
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

/** Workers Free allows 50 subrequests (D1 queries, R2 and email calls, fetches) per invocation. */
export const SUBREQUEST_BUDGET = 45;

/** env with every D1, R2, email and fetch call counted. */
function counted(env, fetchImpl) {
  const c = { n: 0 };
  const wrap = (s) => ({
    __inner: s,
    bind: (...a) => wrap(s.bind(...a)),
    run: () => (c.n++, s.run()),
    all: () => (c.n++, s.all()),
    first: (col) => (c.n++, col === undefined ? s.first() : s.first(col)),
  });
  const countAll = (obj) =>
    obj &&
    new Proxy(obj, {
      get(target, prop) {
        const v = target[prop];
        return typeof v === "function" ? (...a) => (c.n++, v.apply(target, a)) : v;
      },
    });
  const DB = { prepare: (sql) => wrap(env.DB.prepare(sql)), batch: (stmts) => (c.n++, env.DB.batch(stmts.map((s) => s.__inner ?? s))) };
  return { env: { ...env, DB, DUMPS: countAll(env.DUMPS), EMAIL: countAll(env.EMAIL) }, fetch: (...a) => (c.n++, fetchImpl(...a)), c };
}

export async function runMaintenance(env, { now = new Date(), fetchImpl = fetch, budget = SUBREQUEST_BUDGET } = {}) {
  const cfg = readConfig(env);
  const { env: e, fetch: f, c } = counted(env, fetchImpl);
  const room = () => budget - c.n;
  const out = {};
  // The summary goes before alert retries, so retries can't starve it.
  const steps = [
    ["raw", 12, () => expireRaw(e, cfg, now, { room: () => room() - 30 })],
    ["events", 1, () => expireEvents(e, cfg, now)],
    ["d1", 4, () => checkD1(e, cfg, now)],
    ["summary", 8, () => maybeSummary(e, cfg, now, f)],
    ["alerts", 3, () => processAlerts(e, cfg, { now, fetchImpl: f, room })],
  ];
  for (const [name, needs, fn] of steps) {
    if (room() < needs) {
      out[name] = { deferred: true };
      continue;
    }
    try {
      out[name] = await fn();
    } catch (err) {
      out[name] = { error: errText(err) };
      console.error(`maintenance ${name}: ${err instanceof Error ? err.stack : String(err)}`);
    }
  }
  out.subrequests = c.n;
  return out;
}