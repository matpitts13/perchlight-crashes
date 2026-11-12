// Measures D1 rows read and written per report (index writes included, as
// D1 reports them), so the README's footprint numbers stay honest.
import { describe, it, expect, beforeEach } from "vitest";
import { env, newProject, resetAll, sendEvent, sentryEvent, sendCrashpad, cron } from "./helpers.js";

beforeEach(resetAll);

function meter() {
  const t = { read: 0, written: 0 };
  const add = (r) => {
    for (const x of Array.isArray(r) ? r : [r]) {
      t.read += x?.meta?.rows_read ?? 0;
      t.written += x?.meta?.rows_written ?? 0;
    }
    return r;
  };
  const wrap = (s) => ({
    __inner: s,
    bind: (...a) => wrap(s.bind(...a)),
    run: async () => add(await s.run()),
    all: async () => add(await s.all()),
    first: async (c) => {
      const r = await s.all();
      add(r);
      const row = r.results[0] ?? null;
      return c && row ? row[c] : row;
    },
  });
  const DB = {
    prepare: (sql) => wrap(env.DB.prepare(sql)),
    batch: async (stmts) => add(await env.DB.batch(stmts.map((s) => s.__inner ?? s))),
  };
  return { DB, t };
}

describe("footprint per report", () => {
  it("a new error, a repeat, a refusal over budget, and a crash upload", async () => {
    const p = await newProject();
    const m = meter();
    const o = { envOverrides: { DB: m.DB } };
    await sendEvent(p, sentryEvent({ user: { id: "a" } }), o);
    const first = { ...m.t };
    m.t.read = m.t.written = 0;
    await sendEvent(p, sentryEvent({ user: { id: "b" } }), o);
    const repeat = { ...m.t };
    m.t.read = m.t.written = 0;
    await sendCrashpad(p, { install_id: "c" }, o);
    const crash = { ...m.t };
    m.t.read = m.t.written = 0;
    await env.DB.prepare("UPDATE budget_days SET full = 1").run();
    await sendEvent(p, sentryEvent({ user: { id: "d" } }), { envOverrides: { DB: m.DB, REFUSAL_SAMPLE: "100" } });
    const refused = { ...m.t };
    console.log(`D1 rows per report: new issue ${JSON.stringify(first)}, repeat ${JSON.stringify(repeat)}, crash upload ${JSON.stringify(crash)}, over budget ${JSON.stringify(refused)}`);
    // Stored repeat Sentry event (the README says 14, including the event_id claim).
    expect(repeat.written).toBeLessThanOrEqual(14);
    expect(first.written).toBeLessThanOrEqual(30);
    expect(crash.written).toBeLessThanOrEqual(32);
    // Over budget: reads only (the 1-in-100 sampled counter aside).
    expect(refused.written).toBeLessThanOrEqual(1);
  });

  it("the hourly job: a handful of rows read, whatever the number of stored events", async () => {
    const p = await newProject();
    const day = (d) => new Date(Date.now() - d * 86400000).toISOString();
    const stmts = [];
    for (let i = 0; i < 500; i++) {
      stmts.push(env.DB.prepare("INSERT INTO events (id, issue_id, project_id, received_at, state) VALUES (?1, 1, ?2, ?3, 'ok')").bind(`e${i}`, p.id, day(i % 89)));
    }
    await env.DB.batch(stmts);
    for (let i = 0; i < 3; i++) await sendCrashpad(p, { install_id: `i${i}` });
    const m = meter();
    const out = await cron(new Date(), { DB: m.DB });
    console.log(`D1 rows per hourly run with 503 stored events: ${JSON.stringify(m.t)}, ${out.subrequests} subrequests`);
    // 24 runs a day must stay far below D1's free 5 million reads.
    expect(m.t.read).toBeLessThan(60);
    expect(out.subrequests).toBeLessThanOrEqual(45);
  });
});