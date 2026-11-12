// Alerts: one per issue per kind (new, regression:<release>), at most
// ALERTS_PER_HOUR an hour, the rest in one digest on the next hourly run.
//
// Claim-then-send: the alert row's UNIQUE (issue_id, kind) key lets only one
// report queue it. Sending first claims the row (queued/retry -> sending, with
// a random claim id), so two senders can't both send it. If every channel
// fails, the claim is released (back to retry) and the hourly cron tries
// again, up to 3 times in all.

import { deliver } from "./channels.js";
import { randomHex } from "./crypto.js";
import { errText } from "./http.js";
import { describeRelease, releaseInfo } from "./updates.js";
import { stripName } from "./release.js";

const STALE_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 3;

const hourStart = (now) => `${now.toISOString().slice(0, 13)}:00:00.000Z`;

/**
 * Sends one queued alert if this hour's allowance has room (or ignoreCap).
 * @returns {Promise<"sent"|"capped"|"taken"|"retry"|"failed">}
 */
export async function trySend(env, cfg, id, { now = new Date(), fetchImpl = fetch, ignoreCap = false } = {}) {
  if (!ignoreCap) {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM alerts WHERE state IN ('sent', 'sending') AND sent_at >= ?1 AND kind NOT LIKE 'summary:%'",
    )
      .bind(hourStart(now))
      .first();
    if ((row?.n ?? 0) >= cfg.alertsPerHour) return "capped";
  }
  const claim = randomHex(8);
  const nowIso = now.toISOString();
  const stale = new Date(now.getTime() - STALE_MS).toISOString();
  const claimed = await env.DB.prepare(
    `UPDATE alerts SET state = 'sending', claim = ?1, sent_at = ?2, attempts = attempts + 1
     WHERE id = ?3 AND (state IN ('queued', 'retry') OR (state = 'sending' AND sent_at < ?4))`,
  )
    .bind(claim, nowIso, id, stale)
    .run();
  if (!claimed.meta.changes) return "taken";
  const alert = await env.DB.prepare("SELECT subject, message, attempts, kind FROM alerts WHERE id = ?1").bind(id).first();

  if (!cfg.email && !cfg.webhook) {
    await env.DB.prepare("UPDATE alerts SET state = 'failed', error = ?1, claim = NULL WHERE id = ?2 AND claim = ?3")
      .bind("No alert channel is set up: set ALERT_EMAIL_TO and ALERT_EMAIL_FROM, or WEBHOOK_URL.", id, claim)
      .run();
    return "failed";
  }
  let results;
  try {
    results = await deliver(env, cfg, { subject: alert.subject, text: alert.message, urgent: alert.kind.startsWith("regression") }, fetchImpl);
  } catch (err) {
    results = [{ channel: "all", ok: false, error: errText(err) }];
  }
  const ok = results.some((r) => r.ok);
  const channels = results.filter((r) => r.ok).map((r) => r.channel).join(", ");
  const errors = results.filter((r) => !r.ok).map((r) => `${r.channel}: ${r.error}`).join("; ") || null;
  if (ok) {
    await env.DB.prepare("UPDATE alerts SET state = 'sent', channels = ?1, error = ?2, claim = NULL WHERE id = ?3 AND claim = ?4")
      .bind(channels, errors, id, claim)
      .run();
    return "sent";
  }
  // Release the claim: the cron tries again (failed after MAX_ATTEMPTS).
  await env.DB.prepare(
    `UPDATE alerts SET state = CASE WHEN attempts >= ?1 THEN 'failed' ELSE 'retry' END, error = ?2, claim = NULL, sent_at = NULL
     WHERE id = ?3 AND claim = ?4`,
  )
    .bind(MAX_ATTEMPTS, errors, id, claim)
    .run();
  console.error(`alert ${id} not delivered: ${errors}`);
  return alert.attempts >= MAX_ATTEMPTS ? "failed" : "retry";
}

/**
 * Queues an alert once per (issue, kind), then tries to send it (in the
 * background when ctx is given).
 * @returns {Promise<{ queued: boolean, id?: number, sending?: Promise<string> }>}
 */
export async function queueAlert(env, ctx, cfg, { issueId, kind, subject, message, now = new Date(), fetchImpl, ignoreCap = false }) {
  const res = await env.DB.prepare(
    "INSERT OR IGNORE INTO alerts (issue_id, kind, subject, message, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
  )
    .bind(issueId, kind, subject.slice(0, 300), message.slice(0, 20000), now.toISOString())
    .run();
  if (!res.meta.changes) return { queued: false };
  const id = res.meta.last_row_id;
  const sending = trySend(env, cfg, id, { now, fetchImpl, ignoreCap }).catch((err) => {
    console.error(`alert ${id}: ${errText(err)}`);
    return "retry";
  });
  if (ctx) ctx.waitUntil(sending);
  else await sending;
  return { queued: true, id, sending };
}

const releaseLabel = (r) => r || "unknown";

/** The subject and text of a new-issue or regression alert. */
export async function issueAlertText(env, { project, issue, kind, report }) {
  const what = issue.kind === "error" ? "error" : issue.kind === "unreadable" ? "problem" : "crash";
  const release = report.release ?? "";
  const info = describeRelease(await releaseInfo(env, release));
  const lines = [];
  let subject;
  if (kind === "new") {
    subject = `New ${what} in ${project.name}: ${issue.title}`;
    lines.push(`A new ${what} in ${project.name}, first seen in ${releaseLabel(release)}${info ? ` (${info})` : ""}.`);
  } else {
    subject = `Regression in ${project.name}: ${issue.title}`;
    lines.push(
      `An issue resolved in ${releaseLabel(issue.resolved_in_release)} is back in ${releaseLabel(release)}${info ? ` (${info})` : ""}. It has been reopened.`,
    );
  }
  lines.push("", issue.title);
  if (issue.culprit) lines.push(`at ${issue.culprit}`);
  const where = [report.platform, report.os, report.processType && `process: ${report.processType}`].filter(Boolean).join(", ");
  if (where) lines.push(where);
  if (issue.kind === "native-pending") {
    lines.push("", "Its minidump is stored. For a stack trace, run: perchlight-crashes process");
  }
  if (info && /live/.test(info) && release) {
    lines.push("", `To stop this release reaching more users: perchlight-updates pull ${stripName(release)} --channel <channel>`);
  }
  lines.push("", `Details: perchlight-crashes show ${issue.id}`, "", "Each issue alerts once (and once per regression).");
  return { subject, message: lines.join("\n") };
}

/** A send costs at most this many subrequests: 4 D1 queries plus email and webhook. */
export const SEND_COST = 6;

/**
 * The hourly run: retries, then queued alerts (over last hour's allowance)
 * as one digest. room() says how many subrequests this run may still make
 * (the Free plan allows 50 per invocation); what doesn't fit waits for the
 * next run, and out.deferred says how much.
 */
export async function processAlerts(env, cfg, { now = new Date(), fetchImpl = fetch, room = () => Infinity } = {}) {
  const out = { retried: 0, digest: 0, sent: 0, deferred: 0 };
  const stale = new Date(now.getTime() - STALE_MS).toISOString();
  const { results: retry } = await env.DB.prepare(
    "SELECT id FROM alerts WHERE state = 'retry' OR (state = 'sending' AND sent_at < ?1) ORDER BY id LIMIT 20",
  )
    .bind(stale)
    .all();
  // Keep enough for the digest (about 6 queries plus a send).
  const DIGEST_RESERVE = 6 + SEND_COST;
  for (const r of retry) {
    if (room() < SEND_COST + DIGEST_RESERVE) {
      out.deferred++;
      continue;
    }
    out.retried++;
    if ((await trySend(env, cfg, r.id, { now, fetchImpl })) === "sent") out.sent++;
  }
  if (room() < DIGEST_RESERVE) return out;

  const [{ results: queued }, { results: total }] = await env.DB.batch([
    env.DB.prepare("SELECT id, subject FROM alerts WHERE state = 'queued' AND created_at < ?1 ORDER BY id LIMIT 90").bind(now.toISOString()),
    env.DB.prepare("SELECT COUNT(*) AS n FROM alerts WHERE state = 'queued'"),
  ]);
  if (queued.length === 1) {
    if ((await trySend(env, cfg, queued[0].id, { now, fetchImpl })) === "sent") out.sent++;
  } else if (queued.length > 1) {
    const left = Math.max(0, (total[0]?.n ?? 0) - queued.length);
    const shown = queued.slice(0, 20).map((q) => `- ${q.subject}`);
    const more = queued.length > 20 ? [`- and ${queued.length - 20} more`] : [];
    const message = [
      `${queued.length} alerts were held back because more than ${cfg.alertsPerHour} came in an hour:`,
      "",
      ...shown,
      ...more,
      ...(left ? ["", `${left} more are still queued for the next digest.`] : []),
      "",
      "List them all: perchlight-crashes issues",
    ].join("\n");
    // The digest row first (its kind is unique to this moment), then mark the
    // alerts it carries, then send. If the digest row can't be made, nothing
    // is marked, and the next run tries again.
    const ins = await env.DB.prepare(
      "INSERT OR IGNORE INTO alerts (issue_id, kind, subject, message, created_at) VALUES (0, ?1, ?2, ?3, ?4)",
    )
      .bind(`digest:${now.toISOString()}`, `${queued.length} new crash and error alerts`, message.slice(0, 20000), now.toISOString())
      .run();
    if (!ins.meta.changes) return out;
    const ids = queued.map((q) => q.id);
    await env.DB.prepare(`UPDATE alerts SET state = 'digested', sent_at = ?1 WHERE state = 'queued' AND id IN (${ids.map((_, j) => `?${j + 2}`).join(", ")})`)
      .bind(now.toISOString(), ...ids)
      .run();
    out.digest = queued.length;
    if ((await trySend(env, cfg, ins.meta.last_row_id, { now, fetchImpl, ignoreCap: true })) === "sent") out.sent++;
  }
  return out;
}