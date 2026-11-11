import { describe, it, expect, beforeEach } from "vitest";
import { env, api, call, newProject, resetAll, sendCrashpad, sendEnvelope, sendEvent, sentryEvent, fakeDump, q, TOKEN } from "./helpers.js";
import * as h from "./helpers.js";

beforeEach(resetAll);

const stackwalk = (fn = "crash_here") => ({
  crashReason: "EXCEPTION_ACCESS_VIOLATION_WRITE",
  crashAddress: "0x0",
  crashingThread: 0,
  frames: [
    { module: "electron.exe", function: fn, module_offset: "0x1234", offset: "0x7ff61234", trust: "context" },
    { module: "electron.exe", module_offset: "0x99aa", offset: "0x7ff699aa", trust: "cfi" },
  ],
  modules: [{ filename: "electron.exe", codeId: "ABC", debugId: "DEF1", version: "39.2.0", missingSymbols: false }],
});

describe("admin auth", () => {
  it("missing or wrong token: 401; unset or short ADMIN_TOKEN: 503", async () => {
    expect((await api("GET", "issues", undefined, {}, null)).status).toBe(401);
    expect((await api("GET", "issues", undefined, {}, "wrong-token-wrong-token")).status).toBe(401);
    expect((await api("GET", "issues", undefined, { ADMIN_TOKEN: "" })).status).toBe(503);
    const short = await api("GET", "issues", undefined, { ADMIN_TOKEN: "short" }, "short");
    expect(short.status).toBe(503);
    expect(short.data.error).toContain("16 characters");
    expect((await api("GET", "issues")).status).toBe(200);
    expect((await api("DELETE", "issues")).status).toBe(405);
    expect((await api("GET", "nothing-here")).status).toBe(404);
  });

  it("ingest needs no admin token; health and / answer", async () => {
    expect((await call("/health")).status).toBe(200);
    expect(await (await call("/")).text()).toContain("running");
    expect(TOKEN.length).toBeGreaterThanOrEqual(16);
  });
});

describe("projects and status", () => {
  it("create returns the DSN and the Electron URL; settings are validated", async () => {
    const r = await api("POST", "projects", { name: "Ravenburst" });
    expect(r.status).toBe(201);
    const { id, public_key } = r.data.project;
    expect(public_key).toMatch(/^[0-9a-f]{32}$/);
    expect(r.data.dsn).toBe(`https://${public_key}@crashes.test/${id}`);
    expect(r.data.electronUrl).toBe(`https://crashes.test/api/${id}/minidump/?sentry_key=${public_key}`);
    expect((await api("PATCH", `projects/${id}`, { sample_rate: 2 })).status).toBe(400);
    expect((await api("PATCH", `projects/${id}`, { scrub_patterns: ["(unclosed"] })).status).toBe(400);
    const ok = await api("PATCH", `projects/${id}`, { in_app_rules: ["vendor/", "+@me/"], name: "Ravenburst 2" });
    expect(ok.data.project).toMatchObject({ name: "Ravenburst 2", in_app_rules: '["vendor/","+@me/"]' });
    expect((await api("PATCH", "projects/999", { name: "x" })).status).toBe(404);
    expect((await api("GET", "projects")).data.projects).toHaveLength(1);
  });

  it("status lists problems, bindings and today's budget; a bad setting never stops ingest", async () => {
    const p = await newProject();
    expect((await sendEvent(p, sentryEvent(), { envOverrides: { DAILY_EVENTS: "lots" } })).status).toBe(200);
    const s = await api("GET", "status", undefined, { DAILY_EVENTS: "lots" });
    expect(s.data.problems.join(" ")).toContain('DAILY_EVENTS "lots"');
    expect(s.data.bindings).toMatchObject({ r2: true, email: true, limiter: false, updatesDb: true });
    expect(s.data.today).toMatchObject({ storedEvents: 1, dailyEvents: 2000 });
    const u = await api("GET", "usage?days=7");
    expect(u.data.usage[0]).toMatchObject({ accepted: 1, stored: 1 });
  });

  it("test-alert reports each channel, and says what's missing", async () => {
    const r = await api("POST", "test-alert");
    expect(r.status).toBe(200);
    expect(r.data.results).toEqual([{ channel: "email", ok: true }]);
    expect(h.mail.sent).toHaveLength(1);
    const none = await api("POST", "test-alert", undefined, { ALERT_EMAIL_TO: "", ALERT_EMAIL_FROM: "" });
    expect(none.status).toBe(400);
    expect(none.data.missing.join(" ")).toContain("ALERT_EMAIL_TO");
    const noBinding = await api("POST", "test-alert", undefined, { EMAIL: undefined });
    expect(noBinding.status).toBe(502);
    expect(noBinding.data.missing.join(" ")).toContain("send_email binding");
  });
});

describe("minidump processing (what the CLI posts)", () => {
  it("lists pending minidumps, downloads one exactly as received, and regroups it with its frames", async () => {
    const p = await newProject();
    const a = await sendCrashpad(p, { install_id: "x1" }, { compress: true });
    const b = await sendCrashpad(p, { install_id: "x2" });
    const list = await api("GET", "minidumps");
    expect(list.data.pending.map((e) => e.id).sort()).toEqual([a.data, b.data].sort());
    const att = list.data.pending.find((e) => e.id === a.data).attachments[0];
    expect(att).toMatchObject({ kind: "minidump", container: "multipart", encoding: "gzip" });
    const dl = await call(`/api/attachments/${att.id}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(dl.headers.get("X-Encoding")).toBe("gzip");
    expect(dl.headers.get("X-Part-Name")).toBe("upload_file_minidump");
    expect(new Uint8Array(await dl.arrayBuffer())[0]).toBe(0x1f);

    const pendingIssue = (await q("SELECT id FROM issues"))[0].id;
    const r = await api("POST", `events/${a.data}/processed`, { minidump: stackwalk() });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ isNew: true, kind: "native" });
    expect(r.data.title).toBe("EXCEPTION_ACCESS_VIOLATION_WRITE: in electron.exe!crash_here");
    const issues = await q("SELECT id, kind, event_count, culprit FROM issues ORDER BY id");
    expect(issues).toEqual([
      { id: pendingIssue, kind: "native-pending", event_count: 1, culprit: "" },
      { id: r.data.issueId, kind: "native", event_count: 1, culprit: "crash_here (electron.exe)" },
    ]);
    const [ev] = await q("SELECT state, issue_id, exception FROM events WHERE id = ?1", a.data);
    expect(ev).toMatchObject({ state: "processed", issue_id: r.data.issueId });
    expect(JSON.parse(ev.exception).native.crashReason).toBe("EXCEPTION_ACCESS_VIOLATION_WRITE");
    // A second machine processing the same report: 409, nothing changes.
    expect((await api("POST", `events/${a.data}/processed`, { minidump: stackwalk() })).status).toBe(409);
    expect((await q("SELECT event_count FROM issues WHERE id = ?1", r.data.issueId))[0].event_count).toBe(1);
    // The second crash has the same frames: same issue, no new alert.
    const before = h.mail.sent.length;
    const r2 = await api("POST", `events/${b.data}/processed`, { minidump: stackwalk() });
    expect(r2.data).toMatchObject({ issueId: r.data.issueId, isNew: false });
    expect(h.mail.sent.length).toBe(before);
    expect((await q("SELECT event_count FROM issues WHERE id = ?1", pendingIssue))[0].event_count).toBe(0);
    expect((await api("GET", "issues")).data.issues.map((i) => i.id)).toEqual([r.data.issueId]);
  });

  it("two concurrent posts for one report: exactly one wins", async () => {
    const p = await newProject();
    const a = await sendCrashpad(p);
    const results = await Promise.all([1, 2, 3].map(() => api("POST", `events/${a.data}/processed`, { minidump: stackwalk() })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect((await q("SELECT SUM(count) AS n FROM issue_days"))[0].n).toBe(1);
  });

  it("a minidump that can't be processed lands in 'couldn't process', visibly", async () => {
    const p = await newProject();
    const a = await sendCrashpad(p);
    const r = await api("POST", `events/${a.data}/processed`, { failed: "minidump header mismatch" });
    expect(r.status).toBe(200);
    expect((await q("SELECT title, kind FROM issues WHERE id = ?1", r.data.issueId))[0]).toEqual({
      title: "Native crash, couldn't process (minidump header mismatch)",
      kind: "native-failed",
    });
    expect((await q("SELECT state, error FROM events"))[0]).toEqual({ state: "failed", error: "minidump header mismatch" });
  });

  it("a Sentry minidump envelope: the CLI can send the event back with the frames", async () => {
    const p = await newProject();
    const evt = sentryEvent({ exception: undefined, release: "7.0.0", level: "fatal" });
    await sendEnvelope(p, [
      { type: "event", payload: evt },
      { type: "attachment", payload: fakeDump(1024), header: { filename: "m.dmp", attachment_type: "event.minidump" } },
    ]);
    const [{ id }] = await q("SELECT id FROM events");
    const r = await api("POST", `events/${id}/processed`, { minidump: stackwalk("other_fn"), event: evt });
    expect(r.status).toBe(200);
    const [ev] = await q("SELECT release, os, process_type FROM events");
    expect(ev).toEqual({ release: "7.0.0", os: "Windows 10.0.26200", process_type: "browser" });
  });

  it("bad bodies and unknown events", async () => {
    expect((await api("POST", "events/nope/processed", { failed: "x" })).status).toBe(404);
    const p = await newProject();
    const a = await sendCrashpad(p);
    expect((await api("POST", `events/${a.data}/processed`, { what: 1 })).status).toBe(400);
  });
});

describe("forget", () => {
  it("deletes every event and file for an install id, in every project", async () => {
    const p1 = await newProject("One");
    const p2 = await newProject("Two");
    await sendCrashpad(p1, { install_id: "user-42" });
    await sendEvent(p2, sentryEvent({ user: { id: "user-42" } }));
    await sendEvent(p2, sentryEvent({ user: { id: "someone-else" } }));
    expect((await env.DUMPS.list()).objects).toHaveLength(1);
    const r = await api("POST", "forget", { install_id: "user-42" });
    expect(r.data).toEqual({ ok: true, deleted: 2, more: false });
    expect(await q("SELECT id FROM events")).toHaveLength(1);
    expect((await env.DUMPS.list()).objects).toHaveLength(0);
    expect(await q("SELECT id FROM attachments")).toHaveLength(0);
    expect((await api("POST", "forget", {})).status).toBe(400);
  });
});
