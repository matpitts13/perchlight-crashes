// Results posted by the CLI's `process` command: a pending event (a minidump,
// or a report too large to read inline) becomes a stack trace, and is moved
// from its "not processed yet" issue into the issue its frames group into.
// One guarded D1 batch: the first statement claims the event (state must
// still be pending) and stamps a random token; every other statement only
// acts if that token is there, so a second, concurrent post changes nothing.

import { groupOf } from "./group.js";
import { randomHex } from "./crypto.js";
import { fromSentryEvent } from "./normalize.js";
import { alertAfterCount, limitJson, scrubReport } from "./record.js";

const EXCEPTION_MAX = 64 * 1024;
const EXTRA_MAX = 16 * 1024;

const jsonArray = (s) => {
  try {
    const v = JSON.parse(s ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

const s = (v, n = 300) => (v === undefined || v === null || v === "" ? undefined : String(v).slice(0, n));

/** minidump-stackwalk's --json output, as the CLI forwards it, to frames. */
export function framesFromStackwalk(mini) {
  const frames = Array.isArray(mini?.frames) ? mini.frames : [];
  return frames.slice(0, 100).map((f) => ({
    module: s(f.module, 200),
    function: s(f.function, 300),
    module_offset: s(f.module_offset ?? f.moduleOffset, 40),
    instruction_addr: s(f.offset, 40),
    filename: s(f.file, 300),
    lineno: Number.isInteger(f.line) ? f.line : undefined,
    trust: s(f.trust, 20),
    in_app: true,
  }));
}

/**
 * @param {object} body { minidump?: object, event?: object, failed?: string }
 * @returns {Promise<{ status: number, error?: string, issueId?: number, isNew?: boolean, kind?: string }>}
 */
export async function applyProcessed(env, ctx, cfg, eventId, body, now = new Date()) {
  const ev = await env.DB.prepare(
    `SELECT e.id, e.issue_id, e.project_id, e.received_at, e.release, e.platform, e.os, e.process_type, e.state, e.extra,
            p.name, p.in_app_rules, p.scrub_patterns, p.public_key
     FROM events e JOIN projects p ON p.id = e.project_id WHERE e.id = ?1`,
  )
    .bind(eventId)
    .first();
  if (!ev) return { status: 404, error: "No such event (it may have expired)." };
  if (ev.state !== "pending") return { status: 409, error: `That event is ${ev.state}, not pending; someone may have processed it already.` };

  let report;
  let state;
  if (typeof body.failed === "string" && body.failed) {
    report = { kind: "native-failed", reason: body.failed.slice(0, 200), platform: ev.platform ?? "", level: "fatal", frames: [], extra: {} };
    state = "failed";
  } else if (body.minidump && typeof body.minidump === "object") {
    const base = body.event && typeof body.event === "object" ? fromSentryEvent(body.event, { hasMinidump: true }) : null;
    const m = body.minidump;
    const frames = framesFromStackwalk(m);
    const top = frames[0];
    report = {
      ...(base ?? {}),
      kind: "native",
      platform: base?.platform || ev.platform || "native",
      level: "fatal",
      release: base?.release ?? (ev.release || undefined),
      os: base?.os ?? ev.os ?? s(m.os, 200),
      processType: base?.processType ?? ev.process_type ?? undefined,
      type: s(m.crashReason, 200) ?? "Native crash",
      message: top ? `in ${top.module ?? "?"}${top.function ? `!${top.function}` : ""}` : s(m.crashAddress, 40),
      frames,
      native: {
        crashReason: s(m.crashReason, 200),
        crashAddress: s(m.crashAddress, 40),
        crashingThread: Number.isInteger(m.crashingThread) ? m.crashingThread : undefined,
        cpu: s(m.cpu, 40),
        modules: Array.isArray(m.modules) ? m.modules.slice(0, 300).map((x) => ({ filename: s(x.filename, 200), codeId: s(x.codeId, 80), debugId: s(x.debugId, 80), version: s(x.version, 60), missingSymbols: Boolean(x.missingSymbols) })) : undefined,
      },
      extra: { ...(base?.extra ?? {}), modulesWithoutSymbols: Array.isArray(m.modules) ? m.modules.filter((x) => x.missingSymbols).length : undefined },
    };
    state = "processed";
  } else if (body.event && typeof body.event === "object") {
    report = fromSentryEvent(body.event);
    state = "processed";
  } else {
    return { status: 400, error: "Send { minidump }, { event } or { failed: reason }." };
  }

  const project = { id: ev.project_id, name: ev.name, in_app_rules: ev.in_app_rules, scrub_patterns: ev.scrub_patterns };
  report = scrubReport(report, project);
  const group = await groupOf(report, jsonArray(ev.in_app_rules));
  const release = report.release ?? ev.release ?? "";
  const day = ev.received_at.slice(0, 10);
  const lookup = await env.DB.prepare(
    `SELECT (SELECT issue_id FROM fingerprint_map WHERE project_id = ?1 AND fingerprint = ?2) AS mapped,
            (SELECT first_seen FROM project_releases WHERE project_id = ?1 AND release = ?3) AS release_first_seen`,
  )
    .bind(ev.project_id, group.fingerprint, release)
    .first();
  const mapped = lookup?.mapped ?? null;
  const tok = randomHex(12);
  const claimed = "EXISTS (SELECT 1 FROM events WHERE id = ?E AND change_token = ?T)";
  const g = (sql) => sql.replaceAll("?E", "?1").replaceAll("?T", "?2");
  const exception = limitJson(
    { type: report.type, value: report.message, frames: report.frames, native: report.native },
    EXCEPTION_MAX,
    (v) => ({ ...v, frames: v.frames.slice(0, 50), native: v.native ? { ...v.native, modules: v.native.modules?.slice(0, 50) } : undefined }),
  );
  const extra = report.extra && Object.keys(report.extra).length ? limitJson(report.extra, EXTRA_MAX, (v) => ({ ...v, breadcrumbs: undefined })) : null;
  const relOrNull = release || null;
  const returning = "RETURNING id, status, event_count, resolved_in_release, resolved_at, title, culprit, kind";
  const setOnHit = `event_count = event_count + 1, last_seen = MAX(last_seen, ?5),
      last_release = COALESCE(?6, last_release), first_release = COALESCE(first_release, ?6),
      resolved_in_release = CASE WHEN status = 'resolved' AND resolved_in_release IS NULL THEN last_release ELSE resolved_in_release END,
      resolved_at = CASE WHEN status = 'resolved' AND resolved_at IS NULL THEN ?7 ELSE resolved_at END`;
  const issueSql = mapped
    ? `UPDATE issues SET ${setOnHit} WHERE id = ?3 AND ?4 = ?4 AND ${claimed} ${returning}`
    : `INSERT INTO issues (project_id, fingerprint, title, culprit, kind, level, platform, first_seen, last_seen, first_release, last_release, event_count)
       SELECT ?3, ?4, ?8, ?9, ?10, ?11, ?12, ?5, ?5, ?6, ?6, 1 WHERE ${claimed}
       ON CONFLICT (project_id, fingerprint) DO UPDATE SET ${setOnHit}
       ${returning}`;
  const issueArgs = mapped
    ? [eventId, tok, mapped, group.fingerprint, ev.received_at, relOrNull, now.toISOString()]
    : [eventId, tok, ev.project_id, group.fingerprint, ev.received_at, relOrNull, now.toISOString(), group.title, group.culprit, group.kind, report.level ?? "fatal", report.platform ?? ""];
  const newIssueId = mapped ? "?3" : "(SELECT id FROM issues WHERE project_id = ?3 AND fingerprint = ?4)";
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE events SET state = ?3, change_token = ?2, title = ?4, exception = ?5, extra = COALESCE(?6, extra), error = ?7,
         release = CASE WHEN release = '' THEN ?8 ELSE release END
       WHERE id = ?1 AND state = 'pending'`,
    ).bind(eventId, tok, state, group.title, exception, extra, report.reason ?? null, release),
    env.DB.prepare(g(issueSql)).bind(...issueArgs),
    env.DB.prepare(g(`UPDATE issues SET event_count = MAX(event_count - 1, 0) WHERE id = ?3 AND ${claimed}`)).bind(eventId, tok, ev.issue_id),
    env.DB.prepare(g(`UPDATE issue_days SET count = count - 1 WHERE issue_id = ?3 AND day = ?4 AND release = ?5 AND count > 0 AND ${claimed}`)).bind(
      eventId, tok, ev.issue_id, day, ev.release ?? "",
    ),
    env.DB.prepare(
      g(`INSERT INTO issue_days (issue_id, day, release, count) SELECT ${newIssueId}, ?5, ?6, 1 WHERE ${claimed} AND ?4 = ?4
         ON CONFLICT (issue_id, day, release) DO UPDATE SET count = count + 1`),
    ).bind(eventId, tok, mapped ?? ev.project_id, group.fingerprint, day, release),
    env.DB.prepare(g(`UPDATE events SET issue_id = ${newIssueId} WHERE id = ?1 AND change_token = ?2 AND ?4 = ?4`)).bind(eventId, tok, mapped ?? ev.project_id, group.fingerprint),
  ]);
  if (!results[0].meta.changes) return { status: 409, error: "That event was processed by someone else just now." };
  const issue = results[1].results[0];
  const r = await alertAfterCount(env, ctx, cfg, {
    project,
    issue,
    mapped,
    kind: group.kind,
    report: { ...report, release },
    releaseFirstSeen: lookup?.release_first_seen ?? null,
    now,
  });
  return { status: 200, issueId: issue.id, isNew: r.isNew, regression: r.regression, kind: group.kind, title: group.title };
}
