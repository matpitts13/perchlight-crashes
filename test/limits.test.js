import { describe, it, expect, beforeEach } from "vitest";
import { env, api, newProject, resetAll, sendEvent, sentryEvent, sendCrashpad, q, cron } from "./helpers.js";

beforeEach(resetAll);

const ev = (i, extra = {}) => sentryEvent({ user: { id: `install-${i}` }, ...extra });

describe("budgets, caps and rate limits", () => {
  it("per-issue daily cap: counts stay exact, only the first N are stored", async () => {
    const p = await newProject();
    const o = { envOverrides: { EVENTS_PER_ISSUE_PER_DAY: "3" } };
    for (let i = 0; i < 5; i++) expect((await sendEvent(p, ev(i), o)).status).toBe(200);
    expect((await q("SELECT event_count FROM issues"))[0].event_count).toBe(5);
    expect(await q("SELECT id FROM events")).toHaveLength(3);
    expect((await q("SELECT accepted, stored FROM usage_days"))[0]).toEqual({ accepted: 5, stored: 3 });
  });

  it("sampling applies only to storing, after the first 10 per issue per day", async () => {
    const p = await newProject();
    await api("PATCH", `projects/${p.id}`, { sample_rate: 0.001 });
    for (let i = 0; i < 14; i++) await sendEvent(p, ev(i));
    expect((await q("SELECT event_count FROM issues"))[0].event_count).toBe(14);
    const stored = (await q("SELECT COUNT(*) AS n FROM events"))[0].n;
    expect(stored).toBeGreaterThanOrEqual(10);
    expect(stored).toBeLessThan(14);
  });

  it("daily budget: once full, 429 until 00:00 UTC with Retry-After and X-Sentry-Rate-Limits, and nothing written but the counter", async () => {
    const p = await newProject();
    const o = { envOverrides: { DAILY_EVENTS: "3" } };
    for (let i = 0; i < 3; i++) expect((await sendEvent(p, ev(i), o)).status).toBe(200);
    expect((await q("SELECT stored, full FROM budget_days"))[0]).toEqual({ stored: 3, full: 1 });
    const before = await q("SELECT event_count FROM issues");
    const r = await sendEvent(p, ev(9), o);
    expect(r.status).toBe(429);
    const wait = Number(r.headers.get("Retry-After"));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(86400);
    expect(r.headers.get("X-Sentry-Rate-Limits")).toBe(`${wait}::organization:quota_exceeded`);
    expect(await q("SELECT event_count FROM issues")).toEqual(before);
    expect((await q("SELECT over_budget_est FROM usage_days"))[0].over_budget_est).toBe(1);
    // Crashpad uploads are turned away too.
    expect((await sendCrashpad(p, {}, o)).status).toBe(429);
  });

  it("the daily R2 budget fills the day's budget as well", async () => {
    const p = await newProject();
    const o = { envOverrides: { DAILY_R2_MB: "0.001" } };
    expect((await sendCrashpad(p, {}, o)).status).toBe(200);
    expect((await q("SELECT full FROM budget_days"))[0].full).toBe(1);
    expect((await sendCrashpad(p, {}, o)).status).toBe(429);
  });

  it("per-install rate limit (in-memory, without a LIMITER binding): 429 with Retry-After 60, no D1 write but the counter", async () => {
    const p = await newProject();
    for (let i = 0; i < 10; i++) expect((await sendEvent(p, ev("same"))).status).toBe(200);
    const r = await sendEvent(p, ev("same"));
    expect(r.status).toBe(429);
    expect(r.headers.get("Retry-After")).toBe("60");
    expect((await q("SELECT event_count FROM issues"))[0].event_count).toBe(10);
    expect((await q("SELECT rate_limited_est FROM usage_days"))[0].rate_limited_est).toBe(1);
    expect((await sendEvent(p, ev("other"))).status).toBe(200);
  });

  it("uses the LIMITER binding when there is one", async () => {
    const p = await newProject();
    const keys = [];
    const LIMITER = { limit: async ({ key }) => (keys.push(key), { success: keys.length < 2 }) };
    expect((await sendEvent(p, ev(1), { envOverrides: { LIMITER } })).status).toBe(200);
    expect((await sendEvent(p, ev(1), { envOverrides: { LIMITER } })).status).toBe(429);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/); // a hash, never the install id or IP
  });

  it("R2 storage cap: past it, crashes are still counted but minidumps aren't kept (counted)", async () => {
    const p = await newProject();
    const r = await sendCrashpad(p, {}, { envOverrides: { R2_CAP_GB: "0.000001" } });
    expect(r.status).toBe(200);
    expect((await q("SELECT kind, title FROM issues"))[0]).toEqual({ kind: "native-failed", title: "Native crash, couldn't process (minidump not kept: R2 storage cap)" });
    expect((await q("SELECT dumps_not_kept FROM usage_days"))[0].dumps_not_kept).toBe(1);
    expect((await env.DUMPS.list()).objects).toHaveLength(0);
  });

  it("the cron deletes the oldest minidumps while over the R2 cap", async () => {
    const p = await newProject();
    await sendCrashpad(p, { install_id: "a" });
    await sendCrashpad(p, { install_id: "b" });
    const total = Number((await q("SELECT value FROM state WHERE key = 'r2_bytes'"))[0].value);
    expect(total).toBeGreaterThan(0);
    await env.DB.prepare("UPDATE events SET received_at = '2026-01-01T00:00:00.000Z' WHERE install_hash = (SELECT install_hash FROM events ORDER BY rowid LIMIT 1)").run();
    const out = await cron(new Date(), { R2_CAP_GB: String(total / 1024 ** 3 - 1 / 1024 ** 3) });
    expect(out.raw.deleted).toBe(1);
    expect((await env.DUMPS.list()).objects).toHaveLength(1);
    expect(Number((await q("SELECT value FROM state WHERE key = 'r2_bytes'"))[0].value)).toBeLessThan(total);
  });
});

describe("retention", () => {
  it("minidumps after 30 days (pending ones become failed, visibly), events after 90", async () => {
    const p = await newProject();
    const crash = await sendCrashpad(p);
    await sendEvent(p, ev(1));
    const now = new Date();
    const daysAgo = (d) => new Date(now.getTime() - d * 86400000).toISOString();
    await env.DB.prepare("UPDATE events SET received_at = ?1 WHERE id = ?2").bind(daysAgo(40), crash.data).run();
    await env.DB.prepare("UPDATE events SET received_at = ?1 WHERE id != ?2").bind(daysAgo(100), crash.data).run();
    const out = await cron(now);
    expect(out.raw.deleted).toBe(1);
    expect(out.events.deleted).toBe(1);
    const rows = await q("SELECT id, state, raw_key, error FROM events");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: crash.data, state: "failed", raw_key: null });
    expect(rows[0].error).toContain("before it was processed");
    expect((await env.DUMPS.list()).objects).toHaveLength(0);
    expect((await q("SELECT deleted_at FROM attachments"))[0].deleted_at).not.toBe(null);
    // Issues and daily counts are kept.
    expect((await q("SELECT COUNT(*) AS n FROM issues"))[0].n).toBe(2);
    expect((await q("SELECT value FROM state WHERE key = 'r2_bytes'"))[0].value).toBe("0");
  });

  it("over D1_CAP_GB: the oldest events go early, and status says so", async () => {
    const p = await newProject();
    for (let i = 0; i < 3; i++) await sendEvent(p, ev(i));
    const out = await cron(new Date(), { D1_CAP_GB: "0" });
    expect(typeof out.d1.size).toBe("number");
    expect(out.d1.over).toBe(true);
    expect(await q("SELECT id FROM events")).toHaveLength(0);
    expect((await q("SELECT event_count FROM issues"))[0].event_count).toBe(3);
    const s = await api("GET", "status");
    expect(s.data.d1).toContain("over D1_CAP_GB");
    await cron(new Date());
    expect((await api("GET", "status")).data.d1).toBe(null);
  });

  it("the daily summary goes out once, at SUMMARY_HOUR", async () => {
    const p = await newProject();
    await sendEvent(p, ev(1));
    const at = new Date();
    at.setUTCHours(8, 23, 0, 0);
    const tomorrow = new Date(at.getTime() + 86400000);
    await env.DB.prepare("UPDATE usage_days SET day = ?1").bind(at.toISOString().slice(0, 10)).run();
    const before = (await q("SELECT COUNT(*) AS n FROM alerts"))[0].n;
    await cron(tomorrow, { DAILY_SUMMARY: "true" });
    await cron(tomorrow, { DAILY_SUMMARY: "true" });
    const rows = await q("SELECT kind, message, state FROM alerts WHERE kind LIKE 'summary:%'");
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe("sent");
    expect(rows[0].message).toContain("1 reports received, 1 stored");
    expect((await q("SELECT COUNT(*) AS n FROM alerts"))[0].n).toBe(before + 1);
  });
});
