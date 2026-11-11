import { describe, it, expect, beforeEach } from "vitest";
import { env, api, newProject, resetAll, sendEvent, sentryEvent, sendReport, q, cron } from "./helpers.js";
import { queueAlert } from "../src/lib/alerts.js";
import { readConfig } from "../src/lib/config.js";
import * as h from "./helpers.js";

beforeEach(resetAll);

const ev = (release, extra = {}) => sentryEvent({ release, ...extra });

describe("issues, counts and once-per-issue alerts", () => {
  it("50 identical errors: 1 issue, a count of 50, 1 alert, counts per release per day", async () => {
    const p = await newProject();
    for (let i = 0; i < 50; i++) await sendEvent(p, ev(i < 30 ? "1.0.0" : "1.0.1", { user: { id: `install-${i}` } }));
    const issues = await q("SELECT id, event_count, first_release, last_release FROM issues");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ event_count: 50, first_release: "1.0.0", last_release: "1.0.1" });
    expect(h.mail.sent).toHaveLength(1);
    expect(await q("SELECT release, count FROM issue_days ORDER BY release")).toEqual([
      { release: "1.0.0", count: 30 },
      { release: "1.0.1", count: 20 },
    ]);
    expect(await q("SELECT kind, state, channels FROM alerts")).toEqual([{ kind: "new", state: "sent", channels: "email" }]);
  });

  it("two reports creating the same new issue at the same moment send one alert", async () => {
    const p = await newProject();
    const results = await Promise.all(Array.from({ length: 6 }, () => sendEvent(p, ev("1.0.0"))));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await q("SELECT event_count FROM issues")).toEqual([{ event_count: 6 }]);
    expect(await q("SELECT id FROM alerts")).toHaveLength(1);
    expect(h.mail.sent).toHaveLength(1);
  });

  it("resolve in 1.2.0; 1.1.0 doesn't reopen; 1.3.0 reopens as a regression with 1 alert", async () => {
    const p = await newProject();
    await sendEvent(p, ev("1.2.0"));
    const [{ id }] = await q("SELECT id FROM issues");
    const res = await api("POST", `issues/${id}/resolve`, {});
    expect(res.data.issue).toMatchObject({ status: "resolved", resolved_in_release: "1.2.0" });
    expect((await api("POST", `issues/${id}/resolve`, {})).status).toBe(409);

    await sendEvent(p, ev("1.1.0"));
    let [issue] = await q("SELECT status, regressed, seen_after_resolve FROM issues");
    expect(issue).toEqual({ status: "resolved", regressed: 0, seen_after_resolve: 1 });

    await sendEvent(p, ev("1.3.0"));
    await sendEvent(p, ev("1.3.0"));
    [issue] = await q("SELECT status, regressed, event_count FROM issues");
    expect(issue).toEqual({ status: "unresolved", regressed: 1, event_count: 4 });
    expect((await q("SELECT kind FROM alerts ORDER BY id")).map((a) => a.kind)).toEqual(["new", "regression:1.3.0"]);
    expect(h.mail.sent).toHaveLength(2);
    expect(h.mail.sent[1].to).toBe("me@example.com");
  });

  it("an issue resolved from the Perchlight screen (status set directly) uses its last release", async () => {
    const p = await newProject();
    await sendEvent(p, ev("2.0.0"));
    await env.DB.prepare("UPDATE issues SET status = 'resolved', regressed = 0").run(); // what the Resolve action does
    await sendEvent(p, ev("2.0.0"));
    expect((await q("SELECT status, resolved_in_release FROM issues"))[0]).toEqual({ status: "resolved", resolved_in_release: "2.0.0" });
    await sendEvent(p, ev("2.0.1"));
    expect((await q("SELECT status, regressed FROM issues"))[0]).toEqual({ status: "unresolved", regressed: 1 });
  });

  it("non-semver releases: one first seen after the resolve counts as newer", async () => {
    const p = await newProject();
    await sendEvent(p, ev("build-aaa"));
    const [{ id }] = await q("SELECT id FROM issues");
    await api("POST", `issues/${id}/resolve`, {});
    await sendEvent(p, ev("build-aaa"));
    expect((await q("SELECT status FROM issues"))[0].status).toBe("resolved");
    await new Promise((r) => setTimeout(r, 5));
    await sendEvent(p, ev("build-bbb"));
    expect((await q("SELECT status, regressed FROM issues"))[0]).toEqual({ status: "unresolved", regressed: 1 });
  });

  it("ignored issues keep counting but never alert; reopen works", async () => {
    const p = await newProject();
    await sendEvent(p, ev("1.0.0"));
    const [{ id }] = await q("SELECT id FROM issues");
    expect((await api("POST", `issues/${id}/ignore`, {})).data.issue.status).toBe("ignored");
    await sendEvent(p, ev("9.9.9"));
    expect((await q("SELECT status, event_count FROM issues"))[0]).toEqual({ status: "ignored", event_count: 2 });
    expect(await q("SELECT id FROM alerts")).toHaveLength(1);
    expect((await api("POST", `issues/${id}/reopen`, {})).data.issue.status).toBe("unresolved");
    expect((await api("POST", `issues/${id}/reopen`, {})).status).toBe(409);
  });

  it("merge: counts move, and future events for the merged fingerprint follow", async () => {
    const p = await newProject();
    await sendEvent(p, ev("1.0.0", { exception: { values: [{ type: "A", value: "first" }] } }));
    await sendEvent(p, ev("1.0.0", { exception: { values: [{ type: "B", value: "second" }] } }));
    await sendEvent(p, ev("1.0.0", { exception: { values: [{ type: "B", value: "second" }] } }));
    const [a, b] = await q("SELECT id FROM issues ORDER BY id");
    const r = await api("POST", `issues/${b.id}/merge`, { into: a.id });
    expect(r.status).toBe(200);
    expect(r.data.issue.event_count).toBe(3);
    expect((await api("POST", `issues/${b.id}/merge`, { into: a.id })).status).toBe(409);
    await sendEvent(p, ev("1.0.0", { exception: { values: [{ type: "B", value: "second" }] } }));
    expect(await q("SELECT id, status, event_count FROM issues ORDER BY id")).toEqual([
      { id: a.id, status: "unresolved", event_count: 4 },
      { id: b.id, status: "merged", event_count: 2 },
    ]);
    expect(await q("SELECT SUM(count) AS n FROM issue_days WHERE issue_id = ?1", a.id)).toEqual([{ n: 4 }]);
    expect((await q("SELECT COUNT(*) AS n FROM events WHERE issue_id = ?1", a.id))[0].n).toBe(4);
  });
});

describe("alert delivery", () => {
  it("claim-then-send: a failed send releases the claim; the cron retries; failed after 3 tries", async () => {
    const p = await newProject();
    h.mail.fail = true;
    await sendEvent(p, ev("1.0.0"));
    let [a] = await q("SELECT state, attempts, claim, error FROM alerts");
    expect(a).toMatchObject({ state: "retry", attempts: 1, claim: null });
    expect(a.error).toContain("E_RECIPIENT_NOT_ALLOWED");

    // The same issue again doesn't queue a second alert.
    await sendEvent(p, ev("1.0.0"));
    expect(await q("SELECT id FROM alerts")).toHaveLength(1);

    await cron(new Date());
    [a] = await q("SELECT state, attempts FROM alerts");
    expect(a).toEqual({ state: "retry", attempts: 2 });
    h.mail.fail = false;
    await cron(new Date());
    [a] = await q("SELECT state, attempts, channels FROM alerts");
    expect(a).toEqual({ state: "sent", attempts: 3, channels: "email" });
    expect(h.mail.sent).toHaveLength(1);
  });

  it("gives up after 3 failed tries, visibly", async () => {
    const p = await newProject();
    h.mail.fail = true;
    await sendEvent(p, ev("1.0.0"));
    await cron(new Date());
    await cron(new Date());
    await cron(new Date());
    expect((await q("SELECT state, attempts FROM alerts"))[0]).toEqual({ state: "failed", attempts: 3 });
  });

  it("a claim left by a send that died is picked up after 10 minutes, and only once", async () => {
    await env.DB.prepare(
      "INSERT INTO alerts (issue_id, kind, subject, message, created_at, state, claim, sent_at, attempts) VALUES (1, 'new', 's', 'm', ?1, 'sending', 'dead', ?1, 1)",
    )
      .bind(new Date(Date.now() - 20 * 60 * 1000).toISOString())
      .run();
    await Promise.all([cron(new Date()), cron(new Date())]);
    expect((await q("SELECT state FROM alerts"))[0].state).toBe("sent");
    expect(h.mail.sent).toHaveLength(1);
  });

  it("at most ALERTS_PER_HOUR an hour; the rest arrive as one digest on the next run", async () => {
    const p = await newProject();
    const overrides = { envOverrides: { ALERTS_PER_HOUR: "2" } };
    for (let i = 0; i < 5; i++) {
      await sendReport(p, { type: `Err${i}`, message: "x", release: "1.0.0" }, overrides);
    }
    expect(h.mail.sent).toHaveLength(2);
    expect((await q("SELECT COUNT(*) AS n FROM alerts WHERE state = 'queued'"))[0].n).toBe(3);
    await cron(new Date(Date.now() + 3600 * 1000), { ALERTS_PER_HOUR: "2" });
    expect(h.mail.sent).toHaveLength(3);
    expect((await q("SELECT COUNT(*) AS n FROM alerts WHERE state = 'digested'"))[0].n).toBe(3);
    expect((await q("SELECT subject FROM alerts WHERE kind LIKE 'digest:%'"))[0].subject).toBe("3 new crash and error alerts");
  });

  it("webhooks (Discord format) and no channel at all", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response("ok");
    };

    const cfg = readConfig({ ...env, ALERT_EMAIL_TO: "", ALERT_EMAIL_FROM: "", WEBHOOK_URL: "https://hooks.test/x", WEBHOOK_FORMAT: "discord" });
    await queueAlert({ ...env }, null, cfg, { issueId: 99, kind: "new", subject: "New crash", message: "body", fetchImpl });
    expect(calls[0].url).toBe("https://hooks.test/x");
    expect(calls[0].body.content).toContain("**New crash**");
    const none = readConfig({ ...env, ALERT_EMAIL_TO: "", ALERT_EMAIL_FROM: "" });
    await queueAlert({ ...env }, null, none, { issueId: 100, kind: "new", subject: "s", message: "m" });
    expect((await q("SELECT state, error FROM alerts WHERE issue_id = 100"))[0]).toMatchObject({ state: "failed" });
  });

  it("with UPDATES_DB, the alert names the release's channel and rollout", async () => {
    const p = await newProject();
    await env.UPDATES_DB.prepare("INSERT INTO releases (channel, version, state, rollout) VALUES ('beta', '1.4.0', 'live', 10)").run();
    await sendEvent(p, ev("myapp@1.4.0"));
    const [a] = await q("SELECT message FROM alerts");
    expect(a.message).toContain("first seen in myapp@1.4.0 (beta, live, rollout 10%)");
    expect(a.message).toContain("perchlight-updates pull 1.4.0");
    // Without the binding, the same alert simply leaves it out.
    await sendEvent(p, ev("1.5.0", { exception: { values: [{ type: "Other", value: "y" }] } }), { envOverrides: { UPDATES_DB: undefined } });
    const [b] = await q("SELECT message FROM alerts ORDER BY id DESC LIMIT 1");
    expect(b.message).toContain("first seen in 1.5.0.");
  });
});

describe("issue screens", () => {
  it("show: counts per release, latest event, attachments", async () => {
    const p = await newProject();
    await sendEvent(p, ev("1.0.0"));
    await sendEvent(p, ev("1.1.0"));
    const [{ id }] = await q("SELECT id FROM issues");
    const r = await api("GET", `issues/${id}`);
    expect(r.status).toBe(200);
    expect(r.data.releases.map((x) => [x.release, x.count])).toEqual(expect.arrayContaining([["1.0.0", 1], ["1.1.0", 1]]));
    expect(r.data.latestEvent.exception.type).toBe("TypeError");
    const list = await api("GET", "issues?status=all");
    expect(list.data.issues).toHaveLength(1);
  });

});
