// Tests for the fixes from the independent review (one block per finding).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  env, api, call, newProject, resetAll, sendCrashpad, sendEnvelope, sendEvent, sentryEvent, fakeDump, envelope, gzip, q, cron,
} from "./helpers.js";
import * as h from "./helpers.js";
import { scrub, MAX_NAMES } from "../src/lib/scrub.js";
import { deliver } from "../src/lib/channels.js";
import { memoryLimit, resetMemoryLimiter, MAX_KEYS } from "../src/lib/limits.js";

beforeEach(resetAll);
const realRandom = Math.random;
afterEach(() => {
  Math.random = realRandom;
});

/** Counts D1 rows read (and fails a chosen batch, for the clean-up test). */
function meteredDB({ failBatch } = {}) {
  const t = { read: 0, batches: 0 };
  const add = (r) => {
    for (const x of Array.isArray(r) ? r : [r]) t.read += x?.meta?.rows_read ?? 0;
    return r;
  };
  const wrap = (s) => ({
    __inner: s,
    bind: (...a) => wrap(s.bind(...a)),
    run: async () => add(await s.run()),
    all: async () => add(await s.all()),
    first: async (c) => {
      const r = add(await s.all());
      const row = r.results[0] ?? null;
      return c && row ? row[c] : row;
    },
  });
  return {
    t,
    DB: {
      prepare: (sql) => wrap(env.DB.prepare(sql)),
      batch: async (stmts) => {
        t.batches++;
        if (failBatch && failBatch(t.batches)) throw new Error("D1 is having a bad day");
        return add(await env.DB.batch(stmts.map((s) => s.__inner ?? s)));
      },
    },
  };
}

describe("1. hourly job reads", () => {
  it("doesn't scan old events that no longer have a raw body", async () => {
    const p = await newProject();
    const day = (d) => new Date(Date.now() - d * 86400000).toISOString();
    const stmts = [];
    for (let i = 0; i < 600; i++) {
      stmts.push(
        env.DB.prepare("INSERT INTO events (id, issue_id, project_id, received_at, state) VALUES (?1, 1, ?2, ?3, 'ok')").bind(`old${i}`, p.id, day(35 + (i % 50))),
      );
    }
    await env.DB.batch(stmts);
    await sendCrashpad(p); // one recent event with a raw body
    const m = meteredDB();
    const out = await cron(new Date(), { DB: m.DB });
    expect(out.raw.deleted).toBe(0);
    expect(out.events.deleted).toBe(0);
    console.log(`hourly job: ${m.t.read} D1 rows read with 601 events stored`);
    expect(m.t.read).toBeLessThan(60); // was over 600: every old event, every hour
  });
});

describe("4. scrubbing stays cheap", () => {
  it("learns at most 10 user names per report (home paths are still all scrubbed)", () => {
    const names = Array.from({ length: 300 }, (_, i) => `user${i}x`);
    const out = scrub({ paths: names.map((n) => `C:\\Users\\${n}\\app.js`), text: names.join(" ") });
    expect(out.paths.every((p) => p === "~/app.js")).toBe(true);
    const replaced = out.text.split(" ").filter((w) => w === "<user>").length;
    expect(MAX_NAMES).toBe(10);
    expect(replaced).toBe(10);
  });
});

describe("5 and 16. the key is checked before anything is inflated", () => {
  it("a gzip bomb with a wrong key: 403, nothing inflated, nothing noted", async () => {
    const p = await newProject();
    const bomb = await gzip(new Uint8Array(32 * 1024 * 1024)); // ~32 KB compressed
    const res = await call(`/api/${p.id}/envelope/?sentry_key=wrong`, { method: "POST", headers: { "Content-Encoding": "gzip" }, body: bomb });
    expect(res.status).toBe(403);
    expect(await q("SELECT * FROM state WHERE key = 'gzip_bodies'")).toHaveLength(0);
    expect(await q("SELECT id FROM events")).toHaveLength(0);
  });

  it("with the right key, an envelope that inflates past 4 MB is read only from its start; the body is kept for the CLI", async () => {
    const p = await newProject();
    const ev = sentryEvent({ exception: undefined, release: "9.1.0" });
    const big = envelope({}, [
      { type: "event", payload: ev },
      { type: "attachment", payload: fakeDump(6 * 1024 * 1024), header: { filename: "m.dmp", attachment_type: "event.minidump" } },
    ]);
    const body = await gzip(big);
    const r = await sendEnvelope(p, null, { rawBody: body, encoding: "gzip" });
    expect(r.status).toBe(200);
    expect(r.data.id).toBe(ev.event_id);
    const [row] = await q("SELECT release, state, raw_size, process_type FROM events");
    expect(row).toEqual({ release: "9.1.0", state: "pending", raw_size: body.length, process_type: "browser" });
    expect((await q("SELECT kind, container, item_index, size FROM attachments"))[0]).toEqual({ kind: "minidump", container: "envelope", item_index: 1, size: 6 * 1024 * 1024 });
  });

  it("a DSN only in the envelope header is still read (from its first line only)", async () => {
    const p = await newProject();
    const r = await sendEvent(p, sentryEvent(), { query: false, encoding: "gzip", header: { dsn: `https://${p.key}@crashes.test/${p.id}` } });
    expect(r.status).toBe(200);
  });
});

describe("6. refusals before auth are sampled", () => {
  it("the first wrong key of the day is counted exactly, then 1 in 100 with weight 100", async () => {
    const p = await newProject();
    const o = { envOverrides: { REFUSAL_SAMPLE: "100" } };
    Math.random = () => 0.5;
    for (let i = 0; i < 20; i++) expect((await sendEvent({ ...p, key: "nope" }, sentryEvent(), o)).status).toBe(403);
    expect((await q("SELECT rejected_key FROM usage_days"))[0].rejected_key).toBe(1);
    Math.random = () => 0;
    await sendEvent({ ...p, key: "nope" }, sentryEvent(), o);
    expect((await q("SELECT rejected_key FROM usage_days"))[0].rejected_key).toBe(101);
  });
});

describe("7. minidump module paths are scrubbed", () => {
  it("no home-directory user name survives in the processed event", async () => {
    const p = await newProject();
    const a = await sendCrashpad(p);
    const r = await api("POST", `events/${a.data}/processed`, {
      minidump: {
        crashReason: "EXCEPTION_ACCESS_VIOLATION_READ",
        frames: [{ module: "addon.node", function: "f", module_offset: "0x1" }],
        modules: [{ filename: "C:\\Users\\bobsmith\\AppData\\Local\\app\\addon.node", missingSymbols: true }],
      },
    });
    expect(r.status).toBe(200);
    const [ev] = await q("SELECT exception FROM events WHERE id = ?1", a.data);
    expect(ev.exception).not.toContain("bobsmith");
    expect(JSON.parse(ev.exception).native.modules[0].filename).toBe("~/AppData\\Local\\app\\addon.node");
  });

  it("and a failure reason with a path in it is scrubbed too", async () => {
    const p = await newProject();
    const a = await sendCrashpad(p);
    await api("POST", `events/${a.data}/processed`, { failed: "couldn't open C:\\Users\\bobsmith\\AppData\\x.dmp" });
    expect((await q("SELECT error FROM events WHERE id = ?1", a.data))[0].error).toBe("couldn't open ~/AppData\\x.dmp");
  });
});

describe("8. webhooks can't be made to mention everyone", () => {
  it("Discord gets allowed_mentions: none; Slack's < > & are escaped", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => (calls.push(JSON.parse(init.body)), new Response("ok"));
    const msg = { subject: "New crash: @everyone <!channel>", text: "TypeError: <@U123> & <https://evil.example|click>" };
    await deliver(env, { email: null, webhook: { url: "https://hooks.test/d", format: "discord" } }, msg, fetchImpl);
    await deliver(env, { email: null, webhook: { url: "https://hooks.test/s", format: "slack" } }, msg, fetchImpl);
    expect(calls[0].allowed_mentions).toEqual({ parse: [] });
    expect(calls[1].text).toBe("*New crash: @everyone &lt;!channel&gt;*\nTypeError: &lt;@U123&gt; &amp; &lt;https://evil.example|click&gt;");
  });
});

describe("9. minidumps over the per-issue cap are counted as not kept", () => {
  it("counts them in dumps_not_kept", async () => {
    const p = await newProject();
    const o = { envOverrides: { EVENTS_PER_ISSUE_PER_DAY: "1" } };
    await sendCrashpad(p, { install_id: "a" }, o);
    await sendCrashpad(p, { install_id: "b" }, o);
    expect((await q("SELECT dumps_not_kept, accepted, stored FROM usage_days"))[0]).toEqual({ dumps_not_kept: 1, accepted: 2, stored: 1 });
    expect((await env.DUMPS.list()).objects).toHaveLength(1);
  });
});

describe("10. the hourly job stays under the subrequest limit", () => {
  it("does what fits, reports the rest, and finishes it on later runs", async () => {
    const now = new Date();
    const stmts = [];
    for (let i = 1; i <= 20; i++) {
      stmts.push(env.DB.prepare("INSERT INTO alerts (issue_id, kind, subject, message, created_at, state, attempts) VALUES (?1, 'new', 's', 'm', ?2, 'retry', 1)").bind(i, now.toISOString()));
    }
    await env.DB.batch(stmts);
    const first = await cron(now);
    expect(first.subrequests).toBeLessThanOrEqual(45);
    expect(first.alerts.deferred).toBeGreaterThan(0);
    let runs = 1;
    while ((await q("SELECT COUNT(*) AS n FROM alerts WHERE state = 'retry'"))[0].n > 0 && runs < 10) {
      // Retries count toward ALERTS_PER_HOUR (10), so later runs are hours later.
      expect((await cron(new Date(now.getTime() + runs * 3600 * 1000))).subrequests).toBeLessThanOrEqual(45);
      runs++;
    }
    expect((await q("SELECT COUNT(*) AS n FROM alerts WHERE state = 'sent'"))[0].n).toBe(20);
    expect(h.mail.sent).toHaveLength(20);
  });
});

describe("11. storing is idempotent", () => {
  it("an SDK resending the same event (same event_id) is counted and stored once", async () => {
    const p = await newProject();
    const ev = sentryEvent({ exception: undefined });
    const items = [
      { type: "event", payload: ev },
      { type: "attachment", payload: fakeDump(1024), header: { filename: "m.dmp", attachment_type: "event.minidump" } },
    ];
    expect((await sendEnvelope(p, items)).data.id).toBe(ev.event_id);
    expect((await sendEnvelope(p, items)).data.id).toBe(ev.event_id);
    expect((await q("SELECT event_count FROM issues"))[0].event_count).toBe(1);
    expect(await q("SELECT id FROM attachments")).toHaveLength(1);
    expect((await env.DUMPS.list()).objects).toHaveLength(1);
    expect((await q("SELECT stored FROM budget_days"))[0].stored).toBe(1);
    expect(Number((await q("SELECT value FROM state WHERE key = 'r2_bytes'"))[0].value)).toBe((await q("SELECT raw_size FROM events"))[0].raw_size);
  });

  it("if the store fails, the R2 object it just wrote is deleted", async () => {
    const p = await newProject();
    // Batch 1 counts the report; batch 2 stores it, and fails.
    const m = meteredDB({ failBatch: (n) => n === 2 });
    const res = await sendCrashpad(p, {}, { envOverrides: { DB: m.DB } });
    expect(res.status).toBe(500);
    expect((await env.DUMPS.list()).objects).toHaveLength(0);
  });
});

describe("12. nothing in an envelope is dropped without a count", () => {
  it("attachments with no event, and a second event item", async () => {
    const p = await newProject();
    await sendEnvelope(p, [{ type: "attachment", payload: "log\n", header: { filename: "a.log" } }]);
    await sendEnvelope(p, [
      { type: "event", payload: sentryEvent() },
      { type: "event", payload: sentryEvent() },
    ]);
    expect(await q("SELECT item_type, count FROM discarded_days ORDER BY item_type")).toEqual([
      { item_type: "attachment (no event)", count: 1 },
      { item_type: "event (more than one)", count: 1 },
    ]);
  });
});

describe("13. digests", () => {
  it("if the digest row can't be made, its alerts stay queued for the next run", async () => {
    const p = await newProject();
    const o = { envOverrides: { ALERTS_PER_HOUR: "1" } };
    for (let i = 0; i < 3; i++) await h.sendReport(p, { type: `E${i}`, message: "x" }, o);
    const at = new Date(Date.now() + 3600 * 1000);
    await env.DB.prepare("INSERT INTO alerts (issue_id, kind, created_at, state) VALUES (0, ?1, ?2, 'sent')").bind(`digest:${at.toISOString()}`, at.toISOString()).run();
    await cron(at, { ALERTS_PER_HOUR: "1" });
    expect((await q("SELECT COUNT(*) AS n FROM alerts WHERE state = 'queued'"))[0].n).toBe(2);
    await cron(new Date(at.getTime() + 1), { ALERTS_PER_HOUR: "1" });
    expect((await q("SELECT COUNT(*) AS n FROM alerts WHERE state = 'digested'"))[0].n).toBe(2);
  });
});

describe("15. the in-memory rate limit evicts the oldest windows", () => {
  it("a limited install stays limited when the map fills up", () => {
    resetMemoryLimiter();
    const t = 1_000_000;
    for (let i = 0; i < 10; i++) memoryLimit(`filler-${i}`, 1, t);
    expect(memoryLimit("hot", 1, t)).toBe(true);
    expect(memoryLimit("hot", 1, t)).toBe(false);
    for (let i = 10; i < MAX_KEYS; i++) memoryLimit(`filler-${i}`, 1, t);
    expect(memoryLimit("hot", 1, t)).toBe(false); // the old code cleared everything here
    expect(memoryLimit("filler-0", 1, t)).toBe(true); // the oldest went instead
  });
});

describe("re-review", () => {
  it("1. junk sent to many unknown project ids makes one exact write per kind per day, then 1 in 100", async () => {
    const p = await newProject();
    const o = { envOverrides: { REFUSAL_SAMPLE: "100" } };
    Math.random = () => 0.5;
    for (let id = 900; id < 930; id++) expect((await sendEvent({ id, key: "nope" }, sentryEvent(), o)).status).toBe(403);
    expect(await q("SELECT project_id, rejected_key FROM usage_days")).toEqual([{ project_id: 0, rejected_key: 1 }]);
    // A real project's wrong key still shows up (its own first one is exact).
    await sendEvent({ ...p, key: "nope" }, sentryEvent(), o);
    expect((await q("SELECT rejected_key FROM usage_days WHERE project_id = ?1", p.id))[0].rejected_key).toBe(1);
  });

  it("4. an event, a big log, then a minidump past the part read: pending, and the CLI's result regroups it", async () => {
    const p = await newProject();
    const ev = sentryEvent({ exception: undefined, release: "9.2.0" });
    const body = await gzip(
      envelope({}, [
        { type: "event", payload: ev },
        { type: "attachment", payload: fakeDump(6 * 1024 * 1024, 3), header: { filename: "big.log" } },
        { type: "attachment", payload: fakeDump(2048), header: { filename: "m.dmp", attachment_type: "event.minidump" } },
      ]),
    );
    expect((await sendEnvelope(p, null, { rawBody: body, encoding: "gzip" })).status).toBe(200);
    const [row] = await q("SELECT state, release FROM events");
    expect(row).toEqual({ state: "pending", release: "9.2.0" });
    const list = await api("GET", "minidumps");
    expect(list.data.pending[0].attachments.map((a) => a.name)).toContain("envelope (rest not read yet)");
    const r = await api("POST", `events/${ev.event_id}/processed`, { event: ev, minidump: { crashReason: "SIGSEGV", frames: [{ module: "a.so", function: "f" }] } });
    expect(r.data.kind).toBe("native");
  });

  it("5. a large envelope over the per-issue cap counts as a minidump not kept", async () => {
    const p = await newProject();
    const body = await gzip(
      envelope({}, [
        { type: "attachment", payload: fakeDump(6 * 1024 * 1024, 5), header: { filename: "big.log" } },
        { type: "attachment", payload: fakeDump(1024), header: { filename: "m.dmp", attachment_type: "event.minidump" } },
      ]),
    );
    const o = { envOverrides: { EVENTS_PER_ISSUE_PER_DAY: "1" } };
    await sendEnvelope(p, null, { rawBody: body, encoding: "gzip", ...o });
    await sendEnvelope(p, null, { rawBody: body, encoding: "gzip", ...o });
    expect((await q("SELECT dumps_not_kept, accepted FROM usage_days"))[0]).toEqual({ dumps_not_kept: 1, accepted: 2 });
  });

  it("6. copies of one event arriving at the same moment are counted once", async () => {
    const p = await newProject();
    const ev = sentryEvent();
    const results = await Promise.all(Array.from({ length: 5 }, () => sendEvent(p, ev)));
    expect(results.every((r) => r.status === 200 && r.data.id === ev.event_id)).toBe(true);
    expect((await q("SELECT event_count FROM issues"))[0].event_count).toBe(1);
    expect((await q("SELECT accepted, stored FROM usage_days"))[0]).toEqual({ accepted: 1, stored: 1 });
    expect((await q("SELECT SUM(count) AS n FROM issue_days"))[0].n).toBe(1);
  });

  it("7. rotating a project's key: the old key is refused, the new one works", async () => {
    const p = await newProject();
    const r = await api("PATCH", `projects/${p.id}`, { rotate_key: true });
    const key = r.data.project.public_key;
    expect(key).not.toBe(p.key);
    expect(r.data.dsn).toContain(key);
    expect((await sendEvent(p)).status).toBe(403);
    expect((await sendEvent({ ...p, key })).status).toBe(200);
  });

  it("2. failed reports can be put back in the queue (only those still stored)", async () => {
    const p = await newProject();
    const a = await sendCrashpad(p, { install_id: "a" });
    await api("POST", `events/${a.data}/processed`, { failed: "boom" });
    const r = await api("POST", "minidumps/retry", {});
    expect(r.data.requeued).toBe(1);
    expect((await q("SELECT state FROM events"))[0].state).toBe("pending");
    const again = await api("POST", `events/${a.data}/processed`, { minidump: { crashReason: "X", frames: [{ module: "m", function: "f" }] } });
    expect(again.data.kind).toBe("native");
    expect((await q("SELECT event_count FROM issues WHERE kind = 'native-failed'"))[0].event_count).toBe(0);
  });
});
describe("final review", () => {
  const partlyRead = async () =>
    gzip(
      envelope({}, [
        { type: "event", payload: sentryEvent({ exception: undefined, release: "9.3.0" }) },
        { type: "attachment", payload: fakeDump(6 * 1024 * 1024, 7), header: { filename: "big.log" } },
        { type: "attachment", payload: fakeDump(512), header: { filename: "m.dmp", attachment_type: "event.minidump" } },
      ]),
    );

  it("1. without R2, a partly read envelope's event is stored as ok, not stuck pending", async () => {
    const p = await newProject();
    expect((await sendEnvelope(p, null, { rawBody: await partlyRead(), encoding: "gzip", envOverrides: { DUMPS: undefined } })).status).toBe(200);
    const [ev] = await q("SELECT state, raw_key, extra FROM events");
    expect(ev.state).toBe("ok");
    expect(ev.raw_key).toBe(null);
    expect(JSON.parse(ev.extra).partialEnvelope).toBe("rest not kept");
  });

  it("2. an unreadable body that can't be kept isn't counted as a minidump", async () => {
    const p = await newProject();
    const res = await call(`/api/${p.id}/envelope/?sentry_key=${p.key}`, { method: "POST", body: "not an envelope\n{" }, { R2_CAP_GB: "0" });
    expect(res.status).toBe(400);
    expect((await q("SELECT dumps_not_kept, unreadable FROM usage_days"))[0]).toEqual({ dumps_not_kept: 0, unreadable: 1 });
  });

  it("3. retry refuses a project that isn't a positive whole number", async () => {
    for (const project of ["abc", -1, 1.5, null]) expect((await api("POST", "minidumps/retry", { project })).status).toBe(400);
    expect((await api("POST", "minidumps/retry", {})).status).toBe(200);
  });

  it("4. the hourly job clears expired event-id claims faster than they arrive", async () => {
    const old = new Date(Date.now() - 3 * 86400000).toISOString();
    const stmts = [];
    for (let i = 0; i < 3000; i++) stmts.push(env.DB.prepare("INSERT INTO seen_events (id, token, created_at) VALUES (?1, 't', ?2)").bind(`s${i}`, old));
    await env.DB.batch(stmts);
    await env.DB.prepare("INSERT INTO seen_events (id, token, created_at) VALUES ('fresh', 't', ?1)").bind(new Date().toISOString()).run();
    await cron(new Date());
    expect(await q("SELECT id FROM seen_events")).toEqual([{ id: "fresh" }]);
  });
});