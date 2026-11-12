// Recording one report: count it (always, exactly), store it (within the
// per-issue cap, sampling and the daily budget), and alert on a new issue or
// a regression.

import { groupOf } from "./group.js";
import { installHash, newEventId, randomHex } from "./crypto.js";
import { makeScrubber } from "./scrub.js";
import { isNewerThanResolved } from "./release.js";
import { issueAlertText, queueAlert } from "./alerts.js";
import { dayOf } from "./http.js";

const EXCEPTION_MAX = 64 * 1024;
const EXTRA_MAX = 16 * 1024;
const ALWAYS_STORE = 10; // events per issue per day stored before sampling applies

const jsonArray = (s) => {
  try {
    const v = JSON.parse(s ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** JSON of at most max bytes: frames are trimmed first, then the text is cut. */
export function limitJson(value, max, trim) {
  if (value === undefined) return null;
  let s = JSON.stringify(value);
  if (s.length <= max) return s;
  if (trim) {
    s = JSON.stringify(trim(value));
    if (s.length <= max) return s;
  }
  return JSON.stringify({ truncated: true, preview: s.slice(0, max - 100) });
}

/** The first read: the project, today's budget and the R2 total. One statement. */
export async function projectAndBudget(env, projectId, day) {
  return env.DB.prepare(
    `SELECT p.id, p.name, p.public_key, p.active, p.sample_rate, p.in_app_rules, p.scrub_patterns,
       (SELECT full FROM budget_days WHERE day = ?2) AS budget_full,
       (SELECT CAST(value AS INTEGER) FROM state WHERE key = 'r2_bytes') AS r2_total
     FROM projects p WHERE p.id = ?1`,
  )
    .bind(projectId, day)
    .first();
}

/** The statements of one store only act if its event row was the one inserted. */
const MINE = "EXISTS (SELECT 1 FROM events WHERE id = ?E AND change_token = ?T)";
/** The statements that count an SDK event only act if this request claimed its event_id. */
const CLAIMED = "EXISTS (SELECT 1 FROM seen_events WHERE id = ?E AND token = ?T)";

/**
 * Adds to today's counters for a project (project 0 if it doesn't exist).
 * With `guard` ({ eventId, token }), only if that event row was inserted by this request.
 */
export function usageStatement(env, day, projectId, column, by = 1, guard = null) {
  if (!/^[a-z_0-9]+$/.test(column)) throw new Error(`bad usage column ${column}`);
  const cond = guard ? (guard.claim ? CLAIMED : MINE).replace("?E", "?4").replace("?T", "?5") : "true";
  const stmt = env.DB.prepare(
    `INSERT INTO usage_days (day, project_id, ${column})
     SELECT ?1, CASE WHEN EXISTS (SELECT 1 FROM projects WHERE id = ?2) THEN ?2 ELSE 0 END, ?3 WHERE ${cond}
     ON CONFLICT (day, project_id) DO UPDATE SET ${column} = ${column} + excluded.${column}`,
  );
  return guard ? stmt.bind(day, projectId, by, guard.eventId, guard.token) : stmt.bind(day, projectId, by);
}

/** Scrubs a report in place of its strings: frames, message, extra. */
export function scrubReport(report, project) {
  const s = makeScrubber(jsonArray(project.scrub_patterns));
  s.learn({ m: report.message, f: report.frames, e: report.extra, t: report.type, n: report.native });
  return {
    ...report,
    type: report.type === undefined ? undefined : s.string(String(report.type)),
    message: report.message === undefined ? undefined : s.string(String(report.message)),
    frames: s.value(report.frames ?? []),
    extra: s.value(report.extra ?? {}),
    os: report.os === undefined ? undefined : s.string(report.os),
    sdkFingerprint: report.sdkFingerprint ? s.value(report.sdkFingerprint) : undefined,
    // minidump-stackwalk's module list can hold full paths (C:\Users\<name>\...).
    native: report.native ? s.value(report.native) : undefined,
    reason: report.reason === undefined ? undefined : s.string(String(report.reason)),
  };
}

/**
 * @param {object} a
 * @param {object} a.project  row from projectAndBudget
 * @param {object} a.report   from normalize.js (not yet scrubbed)
 * @param {object} a.cfg      readConfig()
 * @param {Date}   a.now
 * @param {{ bytes: Uint8Array, contentType: string, encoding: string, container: string,
 *           attachments: Array<{ name: string, kind: string, size: number, container: string, itemIndex?: number }> } | null} a.raw
 * @param {string} [a.ip]
 * @returns {Promise<{ eventId: string, issueId: number, stored: boolean, isNew: boolean, regression: boolean, kind: string }>}
 */
export async function recordReport(env, ctx, { project, report: unscrubbed, cfg, now = new Date(), raw = null, ip }) {
  const nowIso = now.toISOString();
  const day = dayOf(nowIso);
  const report = scrubReport(unscrubbed, project);
  const rules = jsonArray(project.in_app_rules);
  const release = report.release ?? "";

  // A minidump we can't keep can never be processed: say so in its own group.
  let rawKept = Boolean(raw);
  if (raw && report.kind === "native-pending") {
    if (!env.DUMPS) {
      report.kind = "native-failed";
      report.reason = "minidump not kept: no R2 bucket";
      rawKept = false;
    } else if ((project.r2_total ?? 0) + raw.bytes.length > cfg.r2CapBytes) {
      report.kind = "native-failed";
      report.reason = "minidump not kept: R2 storage cap";
      rawKept = false;
    }
  } else if (raw && (!env.DUMPS || (project.r2_total ?? 0) + raw.bytes.length > cfg.r2CapBytes)) {
    rawKept = false;
  }
  // A "raw" attachment is a large envelope, which nearly always carries a minidump.
  const carriesDump = (r) => r.attachments.some((a) => a.kind === "minidump" || (a.kind === "raw" && a.container === "envelope"));
  const dumpNotKept = Boolean(raw) && !rawKept && carriesDump(raw);

  const group = await groupOf(report, rules);
  const eventId = report.eventId ?? newEventId();
  const second = await env.DB.prepare(
    `SELECT (SELECT issue_id FROM fingerprint_map WHERE project_id = ?1 AND fingerprint = ?2) AS mapped,
            (SELECT first_seen FROM project_releases WHERE project_id = ?1 AND release = ?3) AS release_first_seen,
            (SELECT issue_id FROM events WHERE id = ?4) AS seen_issue`,
  )
    .bind(project.id, group.fingerprint, release, eventId)
    .first();
  // An SDK resending an event it already sent (same event_id): already counted.
  if (second?.seen_issue != null) {
    return { eventId, issueId: second.seen_issue, stored: false, duplicate: true, isNew: false, regression: false, kind: group.kind };
  }
  const mapped = second?.mapped ?? null;

  const relOrNull = release || null;
  const upsertSet = `
      last_seen = ?LS, event_count = event_count + 1,
      last_release = COALESCE(?LR, last_release),
      first_release = COALESCE(first_release, ?LR),
      day_count = CASE WHEN day = ?DAY THEN day_count + 1 ELSE 1 END,
      day = ?DAY,
      resolved_in_release = CASE WHEN status = 'resolved' AND resolved_in_release IS NULL THEN last_release ELSE resolved_in_release END,
      resolved_at = CASE WHEN status = 'resolved' AND resolved_at IS NULL THEN ?LS ELSE resolved_at END`;
  const returning = "RETURNING id, status, event_count, day_count, resolved_in_release, resolved_at, title, culprit, kind";
  const sub = (sql, ls, lr, d) => sql.replaceAll("?LS", ls).replaceAll("?LR", lr).replaceAll("?DAY", d);
  const issueArgs = [project.id, group.fingerprint, group.title, group.culprit, group.kind, report.level ?? "error", report.platform ?? "", nowIso, relOrNull, day];
  // An SDK-chosen event_id is claimed first, in the same batch; every counting
  // statement only acts if this request's claim won, so two copies of one
  // event arriving at once are counted once.
  const claim = report.eventId ? { eventId, token: randomHex(12), claim: true } : null;
  const cg = (e, t) => (claim ? ` AND ${CLAIMED.replace("?E", e).replace("?T", t)}` : "");
  const ca = claim ? [claim.eventId, claim.token] : [];
  const issueStmt = mapped
    ? env.DB.prepare(sub(`UPDATE issues SET ${upsertSet} WHERE id = ?4${cg("?5", "?6")} ${returning}`, "?1", "?2", "?3")).bind(nowIso, relOrNull, day, mapped, ...ca)
    : env.DB.prepare(
        sub(
          `INSERT INTO issues (project_id, fingerprint, title, culprit, kind, level, platform, first_seen, last_seen, first_release, last_release, event_count, day, day_count)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, ?9, 1, ?10, 1 WHERE true${cg("?11", "?12")}
         ON CONFLICT (project_id, fingerprint) DO UPDATE SET ${upsertSet}, level = excluded.level
         ${returning}`,
          "?8",
          "?9",
          "?10",
        ),
      ).bind(...issueArgs, ...ca);
  const stmts = [
    issueStmt,
    env.DB.prepare(
      `INSERT INTO issue_days (issue_id, day, release, count)
       SELECT COALESCE(?1, (SELECT id FROM issues WHERE project_id = ?2 AND fingerprint = ?3)), ?4, ?5, 1 WHERE true${cg("?6", "?7")}
       ON CONFLICT (issue_id, day, release) DO UPDATE SET count = count + 1`,
    ).bind(mapped, project.id, group.fingerprint, day, release, ...ca),
    usageStatement(env, day, project.id, report.kind === "unreadable" ? "unreadable" : "accepted", 1, claim),
  ];
  if (release && !second?.release_first_seen) {
    stmts.push(
      env.DB.prepare(`INSERT OR IGNORE INTO project_releases (project_id, release, first_seen) SELECT ?1, ?2, ?3 WHERE true${cg("?4", "?5")}`).bind(project.id, release, nowIso, ...ca),
    );
  }
  if (dumpNotKept) stmts.push(usageStatement(env, day, project.id, "dumps_not_kept", 1, claim));
  if (claim) stmts.unshift(env.DB.prepare("INSERT OR IGNORE INTO seen_events (id, token, created_at) VALUES (?1, ?2, ?3)").bind(claim.eventId, claim.token, nowIso));
  const results = await env.DB.batch(stmts);
  const issue = results[claim ? 1 : 0].results[0];
  // Another copy of this event got there first: it's counted already.
  if (!issue) return { eventId, issueId: null, stored: false, duplicate: true, isNew: false, regression: false, kind: group.kind };

  // Store the event? Counting above is exact; storing is capped and sampled.
  const sampleRate = Number(project.sample_rate) || 1;
  const stored =
    !project.budget_full &&
    issue.day_count <= cfg.eventsPerIssuePerDay &&
    (issue.day_count <= ALWAYS_STORE || sampleRate >= 1 || Math.random() < sampleRate);
  // Pending only if the CLI will have something to read: without the raw body
  // (no R2, or the R2 cap), a partly read envelope's event is stored as it is.
  if (report.forcePending && !rawKept) report.extra = { ...report.extra, partialEnvelope: "rest not kept" };
  let state = report.kind === "native-pending" || (report.forcePending && rawKept) ? "pending" : report.kind === "unreadable" ? "unreadable" : report.kind === "native-failed" ? "failed" : "ok";
  if (!stored && raw && rawKept && carriesDump(raw)) {
    // Counted on its issue, but over the per-issue cap, sampled out or over budget: the dump isn't kept.
    try {
      await usageStatement(env, day, project.id, "dumps_not_kept").run();
    } catch (err) {
      console.error(`usage dumps_not_kept: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (stored) {
    let rawKey = null;
    let rawSize = 0;
    const token = randomHex(12);
    const guard = { eventId, token };
    if (raw && rawKept) {
      // A unique key: a concurrent resend of the same event never overwrites the stored one.
      rawKey = `raw/${project.id}/${day}/${eventId}-${token.slice(0, 8)}`;
      rawSize = raw.bytes.length;
      await env.DUMPS.put(rawKey, raw.bytes, {
        httpMetadata: { contentType: raw.contentType || "application/octet-stream" },
        customMetadata: { encoding: raw.encoding ?? "", container: raw.container ?? "file" },
      });
    }
    const exception = limitJson(
      { type: report.type, value: report.message, frames: report.frames, mechanism: report.mechanism, native: report.native },
      EXCEPTION_MAX,
      (v) => ({ ...v, frames: (v.frames ?? []).slice(0, 50).map(({ context_line: _c, ...f }) => f), value: String(v.value ?? "").slice(0, 4000) }),
    );
    const extraObj = { ...report.extra };
    if (cfg.keepIp && ip) extraObj.ip = ip;
    const extra = limitJson(extraObj, EXTRA_MAX, (v) => ({ ...v, breadcrumbs: (v.breadcrumbs ?? []).slice(-10), extra: undefined, extraDropped: true }));
    const hash = report.installId ? await installHash(project.id, report.installId) : null;
    const writes = [
      env.DB.prepare(
        `INSERT OR IGNORE INTO events (id, issue_id, project_id, received_at, release, environment, platform, os, process_type, install_hash, title, exception, extra, raw_key, raw_size, state, error, change_token)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)`,
      ).bind(
        eventId, issue.id, project.id, nowIso, release, report.environment ?? null, report.platform ?? null, report.os ?? null,
        report.processType ?? null, hash, group.title, exception, extra, rawKey, rawSize, state, report.reason ?? null, token,
      ),
      env.DB.prepare(
        `INSERT INTO budget_days (day, stored, r2_bytes, full)
         SELECT ?1, 1, ?2, CASE WHEN 1 >= ?3 OR ?2 >= ?4 THEN 1 ELSE 0 END WHERE ${MINE.replace("?E", "?5").replace("?T", "?6")}
         ON CONFLICT (day) DO UPDATE SET stored = stored + 1, r2_bytes = r2_bytes + excluded.r2_bytes,
           full = CASE WHEN stored + 1 >= ?3 OR r2_bytes + excluded.r2_bytes >= ?4 THEN 1 ELSE full END`,
      ).bind(day, rawSize, cfg.dailyEvents, cfg.dailyR2Bytes, eventId, token),
      usageStatement(env, day, project.id, "stored", 1, guard),
    ];
    if (rawKey) {
      writes.push(usageStatement(env, day, project.id, "r2_bytes", rawSize, guard));
      writes.push(
        env.DB.prepare(
          `INSERT INTO state (key, value) SELECT 'r2_bytes', ?1 WHERE ${MINE.replace("?E", "?2").replace("?T", "?3")}
           ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + CAST(excluded.value AS INTEGER)`,
        ).bind(String(rawSize), eventId, token),
      );
      for (const a of raw.attachments) {
        writes.push(
          env.DB.prepare(
            `INSERT INTO attachments (event_id, name, kind, r2_key, size, container, content_type, encoding, item_index, created_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10 WHERE ${MINE.replace("?E", "?1").replace("?T", "?11")}`,
          ).bind(eventId, a.name, a.kind, rawKey, a.size, a.container, raw.contentType ?? "", raw.encoding ?? "", a.itemIndex ?? null, nowIso, token),
        );
      }
    }
    let inserted;
    try {
      inserted = (await env.DB.batch(writes))[0].meta.changes > 0;
    } catch (err) {
      // Don't leave an R2 object no row points at.
      if (rawKey) await env.DUMPS.delete(rawKey).catch(() => {});
      throw err;
    }
    if (!inserted && rawKey) await env.DUMPS.delete(rawKey).catch(() => {}); // a concurrent resend won
  }

  const out = { eventId, issueId: issue.id, stored, isNew: false, regression: false, kind: group.kind };
  Object.assign(
    out,
    await alertAfterCount(env, ctx, cfg, { project, issue, mapped, kind: group.kind, report, releaseFirstSeen: second?.release_first_seen ?? null, now }),
  );
  return out;
}

/**
 * After an event was counted on an issue: the new-issue alert, or the
 * regression check (and its alert). Ignored and merged issues never alert.
 * @returns {Promise<{ isNew: boolean, regression: boolean }>}
 */
export async function alertAfterCount(env, ctx, cfg, { project, issue, mapped, kind, report, releaseFirstSeen, now }) {
  const out = { isNew: false, regression: false };
  if (issue.status === "ignored" || issue.status === "merged") return out;
  const release = report.release ?? "";
  if (issue.event_count === 1 && !mapped) {
    const text = await issueAlertText(env, { project, issue: { ...issue, kind }, kind: "new", report });
    out.isNew = (await queueAlert(env, ctx, cfg, { issueId: issue.id, kind: "new", ...text, now })).queued;
  } else if (issue.status === "resolved") {
    const newer = isNewerThanResolved({
      release,
      releaseFirstSeen,
      resolvedInRelease: issue.resolved_in_release,
      resolvedAt: issue.resolved_at,
      now: now.toISOString(),
    });
    if (newer) {
      const reopened = await env.DB.prepare(
        "UPDATE issues SET status = 'unresolved', regressed = 1 WHERE id = ?1 AND status = 'resolved'",
      )
        .bind(issue.id)
        .run();
      if (reopened.meta.changes) {
        out.regression = true;
        const text = await issueAlertText(env, { project, issue: { ...issue, kind }, kind: "regression", report });
        await queueAlert(env, ctx, cfg, { issueId: issue.id, kind: `regression:${release}`, ...text, now });
      }
    } else {
      await env.DB.prepare("UPDATE issues SET seen_after_resolve = seen_after_resolve + 1 WHERE id = ?1 AND status = 'resolved'").bind(issue.id).run();
    }
  }
  return out;
}
