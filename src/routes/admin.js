// The admin API: /api/<name>/..., behind Authorization: Bearer <ADMIN_TOKEN>.
// (Ingest paths start with a numeric project id, so they never land here.)

import { randomHex, safeEqual, installHash } from "../lib/crypto.js";
import { chunks, fail, json, readJson, isoNow } from "../lib/http.js";
import { readConfig } from "../lib/config.js";
import { deliver } from "../lib/channels.js";
import { applyProcessed } from "../lib/process.js";
import { releaseInfo, describeRelease } from "../lib/updates.js";

const parse = (s) => {
  if (s === null || s === undefined) return null;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

async function authorised(request, env) {
  const m = /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "");
  return Boolean(m) && (await safeEqual(m[1], env.ADMIN_TOKEN));
}

/** The URL prefix the Worker is served under ("" at a domain's root). */
function baseUrl(request) {
  const u = new URL(request.url);
  const i = u.pathname.indexOf("/api/");
  return `${u.origin}${i > 0 ? u.pathname.slice(0, i) : ""}`;
}

function intParam(url, name, dflt, max) {
  const n = Number.parseInt(url.searchParams.get(name) ?? "", 10);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : dflt;
}

function projectUrls(request, p) {
  const base = baseUrl(request);
  const u = new URL(base);
  return {
    dsn: `${u.protocol}//${p.public_key}@${u.host}${u.pathname.replace(/\/$/, "")}/${p.id}`,
    electronUrl: `${base}/api/${p.id}/minidump/?sentry_key=${p.public_key}`,
    reportUrl: `${base}/api/${p.id}/report/?sentry_key=${p.public_key}`,
  };
}

// ── Status and usage ────────────────────────────────────────────────────────

async function status(_request, env) {
  const cfg = readConfig(env);
  const day = isoNow().slice(0, 10);
  const [budget, st, pending] = await env.DB.batch([
    env.DB.prepare("SELECT stored, r2_bytes, full FROM budget_days WHERE day = ?1").bind(day),
    env.DB.prepare("SELECT key, value FROM state"),
    env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE state = 'pending'"),
  ]);
  const state = Object.fromEntries(st.results.map((r) => [r.key, r.value]));
  const b = budget.results[0] ?? { stored: 0, r2_bytes: 0, full: 0 };
  return json({
    ok: true,
    problems: cfg.problems,
    bindings: { r2: Boolean(env.DUMPS), email: Boolean(env.EMAIL), limiter: Boolean(env.LIMITER), updatesDb: Boolean(env.UPDATES_DB) },
    today: {
      day,
      storedEvents: b.stored,
      dailyEvents: cfg.dailyEvents,
      r2Bytes: b.r2_bytes,
      dailyR2Bytes: cfg.dailyR2Bytes,
      budgetFull: Boolean(b.full),
    },
    r2: { storedBytes: Number(state.r2_bytes ?? 0), capBytes: cfg.r2CapBytes },
    pendingMinidumps: pending.results[0].n,
    gzipBodies: state.gzip_bodies ?? "no gzip upload seen yet",
    d1: state.d1_note ?? null,
  });
}

async function usage(request, env) {
  const url = new URL(request.url);
  const days = intParam(url, "days", 30, 400);
  const from = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
  const [u, d, b] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM usage_days WHERE day >= ?1 ORDER BY day DESC, project_id").bind(from),
    env.DB.prepare("SELECT * FROM discarded_days WHERE day >= ?1 ORDER BY day DESC, project_id, item_type").bind(from),
    env.DB.prepare("SELECT * FROM budget_days WHERE day >= ?1 ORDER BY day DESC").bind(from),
  ]);
  return json({ ok: true, from, usage: u.results, discarded: d.results, budget: b.results });
}

// ── Projects ────────────────────────────────────────────────────────────────

async function listProjects(request, env) {
  const { results } = await env.DB.prepare("SELECT * FROM projects ORDER BY id").all();
  return json({ ok: true, projects: results.map((p) => ({ ...p, ...projectUrls(request, p) })) });
}

async function createProject(request, env) {
  const body = await readJson(request);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 100) return fail(400, "Send { name } (1-100 characters).");
  const key = randomHex(16);
  const row = await env.DB.prepare("INSERT INTO projects (name, public_key, created_at) VALUES (?1, ?2, ?3) RETURNING *")
    .bind(name, key, isoNow())
    .first();
  return json({ ok: true, project: row, ...projectUrls(request, row) }, 201);
}

const stringList = (v) => Array.isArray(v) && v.length <= 50 && v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 200);

async function updateProject(request, env, { id }) {
  const body = await readJson(request);
  if (!body) return fail(400, "Send a JSON body.");
  const sets = [];
  const args = [];
  const add = (col, v) => {
    args.push(v);
    sets.push(`${col} = ?${args.length}`);
  };
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 100) return fail(400, "name: 1-100 characters.");
    add("name", body.name.trim());
  }
  if (body.active !== undefined) {
    if (typeof body.active !== "boolean") return fail(400, "active: true or false.");
    add("active", body.active ? 1 : 0);
  }
  if (body.sample_rate !== undefined) {
    if (typeof body.sample_rate !== "number" || !(body.sample_rate > 0 && body.sample_rate <= 1)) return fail(400, "sample_rate: a number above 0, at most 1.");
    add("sample_rate", body.sample_rate);
  }
  for (const col of ["in_app_rules", "scrub_patterns"]) {
    if (body[col] === undefined) continue;
    if (!stringList(body[col])) return fail(400, `${col}: a list of up to 50 strings.`);
    if (col === "scrub_patterns") {
      for (const p of body[col]) {
        try {
          new RegExp(p);
        } catch {
          return fail(400, `scrub_patterns: "${p}" isn't a valid regular expression.`);
        }
      }
    }
    add(col, JSON.stringify(body[col]));
  }
  if (body.rotate_key !== undefined) {
    if (body.rotate_key !== true) return fail(400, "rotate_key: true, or leave it out.");
    // A new public key: reports with the old one are refused (and counted) from now on.
    add("public_key", randomHex(16));
  }
  if (!sets.length) return fail(400, "Nothing to change: name, active, sample_rate, in_app_rules, scrub_patterns or rotate_key.");
  args.push(Number(id));
  const row = await env.DB.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?${args.length} RETURNING *`)
    .bind(...args)
    .first();
  if (!row) return fail(404, `No project ${id}.`);
  return json({ ok: true, project: row, ...projectUrls(request, row) });
}

// ── Issues ──────────────────────────────────────────────────────────────────

const STATUSES = ["unresolved", "resolved", "ignored"];

async function listIssues(request, env) {
  const url = new URL(request.url);
  const project = url.searchParams.get("project");
  const st = url.searchParams.get("status");
  if (st && !STATUSES.includes(st) && st !== "all") return fail(400, "status: unresolved, resolved, ignored or all.");
  const limit = intParam(url, "limit", 50, 500);
  const { results } = await env.DB.prepare(
    `SELECT id, project_id, title, culprit, kind, level, status, regressed, first_seen, last_seen, first_release, last_release,
            resolved_in_release, seen_after_resolve, event_count
     FROM issues
     WHERE status != 'merged' AND event_count > 0 AND (?1 IS NULL OR project_id = ?1) AND (?2 = 'all' OR status = ?2)
     ORDER BY last_seen DESC LIMIT ?3`,
  )
    .bind(project ? Number(project) : null, st ?? "unresolved", limit)
    .all();
  return json({ ok: true, issues: results });
}

async function getIssue(_request, env, { id }) {
  const issue = await env.DB.prepare("SELECT * FROM issues WHERE id = ?1").bind(Number(id)).first();
  if (!issue) return fail(404, `No issue ${id}.`);
  const [releases, days, latest] = await env.DB.batch([
    env.DB.prepare(
      `SELECT release, SUM(count) AS count, MIN(day) AS first_day, MAX(day) AS last_day FROM issue_days
       WHERE issue_id = ?1 GROUP BY release ORDER BY last_day DESC LIMIT 50`,
    ).bind(issue.id),
    env.DB.prepare("SELECT day, SUM(count) AS count FROM issue_days WHERE issue_id = ?1 GROUP BY day ORDER BY day DESC LIMIT 30").bind(issue.id),
    env.DB.prepare("SELECT * FROM events WHERE issue_id = ?1 ORDER BY received_at DESC LIMIT 1").bind(issue.id),
  ]);
  const rel = [];
  for (const r of releases.results) {
    const info = r.release ? describeRelease(await releaseInfo(env, r.release)) : "";
    rel.push({ ...r, release: r.release || "unknown", updates: info || undefined });
  }
  let event = latest.results[0] ?? null;
  if (event) {
    const { results: att } = await env.DB.prepare("SELECT id, name, kind, size, deleted_at FROM attachments WHERE event_id = ?1").bind(event.id).all();
    event = { ...event, exception: parse(event.exception), extra: parse(event.extra), attachments: att };
  }
  const note = !issue.last_release ? "No release was sent with these reports, so regressions can't be detected for them." : undefined;
  return json({ ok: true, issue, releases: rel, days: days.results, latestEvent: event, note });
}

/** Guarded state change: does nothing (409) unless the issue is in one of `from`. */
function changeStatus(to) {
  const from = { resolved: ["unresolved", "ignored"], ignored: ["unresolved", "resolved"], unresolved: ["resolved", "ignored"] }[to];
  return async (request, env, { id }) => {
    const body = (await readJson(request)) ?? {};
    if (body.release !== undefined && (typeof body.release !== "string" || body.release.length > 200)) return fail(400, "release: a string.");
    const now = isoNow();
    let res;
    if (to === "resolved") {
      res = await env.DB.prepare(
        `UPDATE issues SET status = 'resolved', regressed = 0, resolved_at = ?2, resolved_in_release = COALESCE(?3, last_release), seen_after_resolve = 0
         WHERE id = ?1 AND status IN ('unresolved', 'ignored') RETURNING *`,
      )
        .bind(Number(id), now, body.release || null)
        .first();
    } else if (to === "ignored") {
      res = await env.DB.prepare("UPDATE issues SET status = 'ignored' WHERE id = ?1 AND status IN ('unresolved', 'resolved') RETURNING *").bind(Number(id)).first();
    } else {
      res = await env.DB.prepare(
        `UPDATE issues SET status = 'unresolved', regressed = 0, resolved_at = NULL, resolved_in_release = NULL
         WHERE id = ?1 AND status IN ('resolved', 'ignored') RETURNING *`,
      )
        .bind(Number(id))
        .first();
    }
    if (res) return json({ ok: true, issue: res });
    const cur = await env.DB.prepare("SELECT status FROM issues WHERE id = ?1").bind(Number(id)).first();
    if (!cur) return fail(404, `No issue ${id}.`);
    return fail(409, `Issue ${id} is ${cur.status}; it can only become ${to} from ${from.join(" or ")}.`);
  };
}

/** Merges issue :id into { into }. Future events for its fingerprints follow. */
async function mergeIssue(request, env, { id }) {
  const body = await readJson(request);
  const a = Number(id);
  const b = Number(body?.into);
  if (!Number.isSafeInteger(b) || b === a) return fail(400, "Send { into: <another issue id> }.");
  const tok = randomHex(12);
  const mine = "EXISTS (SELECT 1 FROM issues WHERE id = ?1 AND change_token = ?3)";
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE issues SET status = 'merged', merged_into = ?2, change_token = ?3
       WHERE id = ?1 AND status != 'merged'
         AND EXISTS (SELECT 1 FROM issues t WHERE t.id = ?2 AND t.status != 'merged' AND t.project_id = issues.project_id)`,
    ).bind(a, b, tok),
    env.DB.prepare(
      `INSERT OR REPLACE INTO fingerprint_map (project_id, fingerprint, issue_id)
       SELECT project_id, fingerprint, ?2 FROM issues WHERE id = ?1 AND change_token = ?3`,
    ).bind(a, b, tok),
    env.DB.prepare(`UPDATE fingerprint_map SET issue_id = ?2 WHERE issue_id = ?1 AND ${mine}`).bind(a, b, tok),
    env.DB.prepare(
      `UPDATE issues SET event_count = event_count + (SELECT event_count FROM issues WHERE id = ?1),
         first_seen = MIN(first_seen, (SELECT first_seen FROM issues WHERE id = ?1)),
         last_seen = MAX(last_seen, (SELECT last_seen FROM issues WHERE id = ?1))
       WHERE id = ?2 AND ${mine}`,
    ).bind(a, b, tok),
    env.DB.prepare(
      `INSERT INTO issue_days (issue_id, day, release, count) SELECT ?2, day, release, count FROM issue_days WHERE issue_id = ?1 AND ${mine}
       ON CONFLICT (issue_id, day, release) DO UPDATE SET count = count + excluded.count`,
    ).bind(a, b, tok),
    env.DB.prepare(`DELETE FROM issue_days WHERE issue_id = ?1 AND ${mine} AND ?2 = ?2`).bind(a, b, tok),
    env.DB.prepare(`UPDATE events SET issue_id = ?2 WHERE issue_id = ?1 AND ${mine}`).bind(a, b, tok),
  ]);
  if (!results[0].meta.changes) return fail(409, `Can't merge ${a} into ${b}: both must exist in the same project and not be merged already.`);
  const target = await env.DB.prepare("SELECT * FROM issues WHERE id = ?1").bind(b).first();
  return json({ ok: true, issue: target });
}

// ── Events, attachments, minidumps ──────────────────────────────────────────

async function getEvent(_request, env, { id }) {
  const e = await env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(id).first();
  if (!e) return fail(404, `No event ${id}.`);
  const { results } = await env.DB.prepare("SELECT * FROM attachments WHERE event_id = ?1").bind(id).all();
  return json({ ok: true, event: { ...e, exception: parse(e.exception), extra: parse(e.extra) }, attachments: results });
}

/** The raw body an attachment is inside, exactly as received; headers say how to get it out. */
async function getAttachment(_request, env, { id }) {
  const a = await env.DB.prepare("SELECT * FROM attachments WHERE id = ?1").bind(Number(id)).first();
  if (!a) return fail(404, `No attachment ${id}.`);
  if (a.deleted_at) return fail(410, "That attachment was deleted (retention, the storage cap or forget).");
  if (!env.DUMPS) return fail(503, "No R2 bucket is bound.");
  const obj = await env.DUMPS.get(a.r2_key);
  if (!obj) return fail(410, "That attachment's file is gone from R2.");
  return new Response(obj.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Container": a.container,
      "X-Encoding": a.encoding,
      "X-Original-Content-Type": a.content_type,
      "X-Part-Name": encodeURIComponent(a.name),
      "X-Item-Index": a.item_index === null ? "" : String(a.item_index),
      "X-Kind": a.kind,
    },
  });
}

async function listMinidumps(request, env) {
  const url = new URL(request.url);
  const project = url.searchParams.get("project");
  const limit = intParam(url, "limit", 50, 200);
  const { results } = await env.DB.prepare(
    `SELECT e.id, e.project_id, e.received_at, e.release, e.platform, e.os, e.process_type, e.issue_id,
            a.id AS attachment_id, a.name, a.kind, a.size, a.container, a.encoding, a.item_index
     FROM events e JOIN attachments a ON a.event_id = e.id AND a.deleted_at IS NULL AND a.kind IN ('minidump', 'raw')
     WHERE e.state = 'pending' AND (?1 IS NULL OR e.project_id = ?1)
     ORDER BY e.received_at LIMIT ?2`,
  )
    .bind(project ? Number(project) : null, limit)
    .all();
  const byEvent = new Map();
  for (const r of results) {
    const { attachment_id, name, kind, size, container, encoding, item_index, ...ev } = r;
    if (!byEvent.has(ev.id)) byEvent.set(ev.id, { ...ev, attachments: [] });
    byEvent.get(ev.id).attachments.push({ id: attachment_id, name, kind, size, container, encoding, itemIndex: item_index });
  }
  return json({ ok: true, pending: [...byEvent.values()] });
}

/**
 * Puts failed reports whose raw body is still stored back in the queue
 * (failure is otherwise final). Processing them again moves them out of
 * "couldn't process" into wherever their frames group.
 */
async function retryFailed(request, env) {
  const body = await readJson(request);
  if (!body) return fail(400, "Send a JSON body: {} or { project }.");
  if (body.project !== undefined && !(Number.isSafeInteger(body.project) && body.project > 0)) return fail(400, "project: a project id (a positive whole number), or leave it out.");
  const project = body.project ?? null;
  const res = await env.DB.prepare(
    `UPDATE events SET state = 'pending', error = NULL
     WHERE id IN (SELECT id FROM events WHERE state = 'failed' AND raw_key IS NOT NULL AND (?1 IS NULL OR project_id = ?1) ORDER BY received_at LIMIT 200)`,
  )
    .bind(project)
    .run();
  return json({ ok: true, requeued: res.meta.changes ?? 0 });
}

async function postProcessed(request, env, { id }, ctx) {
  const body = await readJson(request, 4 * 1024 * 1024);
  if (!body) return fail(400, "Send a JSON body: { minidump }, { event } or { failed }.");
  const r = await applyProcessed(env, ctx, readConfig(env), id, body);
  if (r.status !== 200) return fail(r.status, r.error);
  return json({ ok: true, ...r });
}

// ── Alerts, forget ──────────────────────────────────────────────────────────

async function listAlerts(request, env) {
  const limit = intParam(new URL(request.url), "limit", 50, 500);
  const { results } = await env.DB.prepare(
    "SELECT id, issue_id, kind, state, subject, created_at, sent_at, attempts, channels, error FROM alerts ORDER BY id DESC LIMIT ?1",
  )
    .bind(limit)
    .all();
  return json({ ok: true, alerts: results });
}

async function testAlert(_request, env) {
  const cfg = readConfig(env);
  const missing = [];
  if (!cfg.email) missing.push("Email: set ALERT_EMAIL_TO (a verified destination address in Email Routing) and ALERT_EMAIL_FROM (an address on a domain with Email Routing on).");
  if (cfg.email && (!env.EMAIL || typeof env.EMAIL.send !== "function")) missing.push('Email: the "EMAIL" send_email binding is missing from wrangler.jsonc.');
  if (!cfg.webhook) missing.push("Webhook: set the WEBHOOK_URL secret (and WEBHOOK_FORMAT).");
  if (!cfg.email && !cfg.webhook) return json({ ok: false, results: [], missing }, 400);
  const results = await deliver(env, cfg, {
    subject: "Test alert from perchlight-crashes",
    text: "This is a test. If you can read it, new-issue and regression alerts will reach you here.",
  });
  const ok = results.length > 0 && results.every((r) => r.ok);
  return json({ ok, results, missing }, ok ? 200 : 502);
}

/** Deletes every stored event and file for an install id (erasure requests). Call until more is false. */
async function forget(request, env) {
  const body = await readJson(request);
  const installId = typeof body?.install_id === "string" ? body.install_id : "";
  if (!installId || installId.length > 200) return fail(400, "Send { install_id, project? }.");
  const projects = body.project
    ? [Number(body.project)]
    : (await env.DB.prepare("SELECT id FROM projects ORDER BY id LIMIT 90").all()).results.map((p) => p.id);
  const hashes = await Promise.all(projects.map((p) => installHash(p, installId)));
  if (!hashes.length) return json({ ok: true, deleted: 0, more: false });
  const ph = hashes.map((_, i) => `?${i + 2}`).join(", ");
  const { results } = await env.DB.prepare(`SELECT id, raw_key, raw_size FROM events WHERE install_hash IN (${ph}) LIMIT ?1`)
    .bind(200, ...hashes)
    .all();
  if (!results.length) return json({ ok: true, deleted: 0, more: false });
  const keys = [...new Set(results.map((r) => r.raw_key).filter(Boolean))];
  if (keys.length && env.DUMPS) await env.DUMPS.delete(keys);
  const bytes = results.reduce((n, r) => n + (r.raw_key ? r.raw_size : 0), 0);
  const stmts = [];
  for (const part of chunks(results.map((r) => r.id), 90)) {
    const p = part.map((_, i) => `?${i + 1}`).join(", ");
    stmts.push(env.DB.prepare(`DELETE FROM attachments WHERE event_id IN (${p})`).bind(...part));
    stmts.push(env.DB.prepare(`DELETE FROM events WHERE id IN (${p})`).bind(...part));
  }
  if (bytes) stmts.push(env.DB.prepare("UPDATE state SET value = CAST(MAX(CAST(value AS INTEGER) - CAST(?1 AS INTEGER), 0) AS TEXT) WHERE key = 'r2_bytes'").bind(bytes));
  await env.DB.batch(stmts);
  return json({ ok: true, deleted: results.length, more: results.length === 200 });
}

const V = "([^/]+)";
const N = "(\\d+)";
const ROUTES = [
  ["GET", /^status$/, [], status],
  ["GET", /^usage$/, [], usage],
  ["GET", /^projects$/, [], listProjects],
  ["POST", /^projects$/, [], createProject],
  ["PATCH", new RegExp(`^projects/${N}$`), ["id"], updateProject],
  ["GET", /^issues$/, [], listIssues],
  ["GET", new RegExp(`^issues/${N}$`), ["id"], getIssue],
  ["POST", new RegExp(`^issues/${N}/resolve$`), ["id"], changeStatus("resolved")],
  ["POST", new RegExp(`^issues/${N}/ignore$`), ["id"], changeStatus("ignored")],
  ["POST", new RegExp(`^issues/${N}/reopen$`), ["id"], changeStatus("unresolved")],
  ["POST", new RegExp(`^issues/${N}/merge$`), ["id"], mergeIssue],
  ["GET", new RegExp(`^events/${V}$`), ["id"], getEvent],
  ["POST", new RegExp(`^events/${V}/processed$`), ["id"], postProcessed],
  ["GET", new RegExp(`^attachments/${N}$`), ["id"], getAttachment],
  ["GET", /^minidumps$/, [], listMinidumps],
  ["POST", /^minidumps\/retry$/, [], retryFailed],
  ["GET", /^alerts$/, [], listAlerts],
  ["POST", /^test-alert$/, [], testAlert],
  ["POST", /^forget$/, [], forget],
];

/** @param {string} rest the path after /api/ */
export async function handleAdmin(request, env, ctx, rest) {
  if (!env.ADMIN_TOKEN) return fail(503, "ADMIN_TOKEN isn't set. Run: npx wrangler secret put ADMIN_TOKEN");
  if (String(env.ADMIN_TOKEN).length < 16) {
    return fail(503, "ADMIN_TOKEN is too short to be safe. Set one of at least 16 characters (e.g. openssl rand -hex 32).");
  }
  if (!(await authorised(request, env))) return fail(401, "Missing or wrong admin token.");
  const allowed = [];
  for (const [method, re, names, handler] of ROUTES) {
    const m = re.exec(rest);
    if (!m) continue;
    if (method !== request.method) {
      allowed.push(method);
      continue;
    }
    const params = {};
    try {
      names.forEach((n, i) => (params[n] = decodeURIComponent(m[i + 1])));
    } catch {
      return fail(400, "Badly encoded path.");
    }
    return handler(request, env, params, ctx);
  }
  return allowed.length ? json({ ok: false, error: "Method not allowed" }, 405, { Allow: allowed.join(", ") }) : fail(404, "Not found");
}
