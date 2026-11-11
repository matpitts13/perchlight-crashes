// Measures D1 rows read and written per report (index writes included, as
// D1 reports them), so the README's footprint numbers stay honest.
import { describe, it, expect, beforeEach } from "vitest";
import { env, newProject, resetAll, sendEvent, sentryEvent, sendCrashpad } from "./helpers.js";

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
    // Stored repeat event: the SDD estimated about 10 rows written.
    expect(repeat.written).toBeLessThanOrEqual(14);
    // Over budget: reads only (the 1-in-100 sampled counter aside).
    expect(refused.written).toBeLessThanOrEqual(1);
  });
});
