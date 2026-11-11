import { describe, it, expect, beforeEach } from "vitest";
import {
  env, api, call, newProject, resetAll, sendCrashpad, sendEnvelope, sendEvent, sendReport, sentryEvent, fakeDump,
  envelope, gzip, deflate, q, mail,
} from "./helpers.js";

beforeEach(resetAll);

describe("Electron crashReporter (Crashpad multipart)", () => {
  it("plain: answers with the report id, stores the body in R2, groups as a pending native crash", async () => {
    const p = await newProject();
    const r = await sendCrashpad(p, { install_id: "inst-1", custom: "hello" });
    expect(r.status).toBe(200);
    expect(r.data).toMatch(/^[0-9a-f]{32}$/);
    const [ev] = await q("SELECT * FROM events WHERE id = ?1", r.data);
    expect(ev).toMatchObject({ state: "pending", release: "1.4.0", process_type: "browser", platform: "native", os: "Windows" });
    expect(ev.install_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(ev.extra)).toMatchObject({ electron: "39.2.0", product: "TestApp", extra: { custom: "hello" } });
    expect(ev.extra).not.toContain("inst-1");
    const [issue] = await q("SELECT * FROM issues");
    expect(issue).toMatchObject({ kind: "native-pending", title: "Native crash, not processed yet (browser, 1.4.0)", event_count: 1 });
    const obj = await env.DUMPS.get(ev.raw_key);
    expect(obj).not.toBe(null);
    const [att] = await q("SELECT * FROM attachments WHERE event_id = ?1", r.data);
    expect(att).toMatchObject({ kind: "minidump", container: "multipart", encoding: "", name: "upload_file_minidump" });
    expect(mail.sent).toHaveLength(1); // the new-issue alert, for the pending group
    // The views the Perchlight screens read.
    expect(await q("SELECT id, process_type, file FROM pending_minidumps")).toEqual([{ id: r.data, process_type: "browser", file: "upload_file_minidump" }]);
    expect((await q("SELECT state FROM recent_events"))[0].state).toBe("pending");
  });

  it("gzip (Electron's default): the raw body is kept compressed, fields are read from its start", async () => {
    const p = await newProject();
    const big = fakeDump(3 * 1024 * 1024); // incompressible, larger than INLINE_DECOMPRESS_MAX
    const r = await sendCrashpad(p, { _version: "2.0.0", process_type: "renderer" }, { dump: big, compress: true });
    expect(r.status).toBe(200);
    const [ev] = await q("SELECT * FROM events WHERE id = ?1", r.data);
    expect(ev).toMatchObject({ release: "2.0.0", process_type: "renderer", state: "pending" });
    const obj = await env.DUMPS.get(ev.raw_key);
    const stored = new Uint8Array(await obj.arrayBuffer());
    expect([stored[0], stored[1]]).toEqual([0x1f, 0x8b]);
    expect((await q("SELECT encoding FROM attachments"))[0].encoding).toBe("gzip");
    expect((await q("SELECT value FROM state WHERE key = 'gzip_bodies'"))[0].value).toBe("arrive compressed");
  });

  it("Sentry's sentry[release] field wins over _version", async () => {
    const p = await newProject();
    const r = await sendCrashpad(p, { "sentry[release]": "app@3.1.0" });
    expect((await q("SELECT release FROM events WHERE id = ?1", r.data))[0].release).toBe("app@3.1.0");
  });

  it("no release: shown as unknown, never guessed", async () => {
    const p = await newProject();
    const r = await sendCrashpad(p, { _version: "" });
    expect(r.status).toBe(200);
    expect((await q("SELECT title, last_release FROM issues"))[0]).toEqual({ title: "Native crash, not processed yet (browser, unknown release)", last_release: null });
  });

  it("without R2 (events-only mode): minidumps are refused with a counted 507", async () => {
    const p = await newProject();
    const r = await sendCrashpad(p, {}, { envOverrides: { DUMPS: undefined } });
    expect(r.status).toBe(507);
    expect((await q("SELECT dumps_not_kept FROM usage_days"))[0].dumps_not_kept).toBe(1);
    expect(await q("SELECT * FROM events")).toHaveLength(0);
  });
});

describe("Sentry envelopes", () => {
  it("an error event, key in the query string: grouped, scrubbed, with the discard header", async () => {
    const p = await newProject();
    const ev = sentryEvent({ value: "ENOENT: no such file C:\\Users\\mat\\AppData\\x.json" });
    const r = await sendEvent(p, ev);
    expect(r.status).toBe(200);
    expect(r.data.id).toBe(ev.event_id);
    expect(r.headers.get("X-Sentry-Rate-Limits")).toMatch(/^86400:transaction;session;/);
    const [row] = await q("SELECT * FROM events");
    expect(row).toMatchObject({ release: "1.0.0", platform: "node", process_type: "browser", os: "Windows 10.0.26200", state: "ok" });
    const all = JSON.stringify(row);
    expect(all).not.toMatch(/C:\\\\Users\\\\mat|MATS-LAPTOP|ip_address|install-abc/);
    expect(JSON.parse(row.exception).frames[0]).toMatchObject({ function: "loadSettings" });
    const [issue] = await q("SELECT * FROM issues");
    expect(issue.title).toBe("TypeError: ENOENT: no such file <path>");
    expect(issue.culprit).toBe("loadSettings (dist/settings.js)");
  });

  it("auth by X-Sentry-Auth header, and by the envelope header's dsn", async () => {
    const p = await newProject();
    const r1 = await sendEvent(p, sentryEvent(), { query: false, headers: { "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=test/1.0, sentry_key=${p.key}` } });
    expect(r1.status).toBe(200);
    const r2 = await sendEvent(p, sentryEvent(), { query: false, header: { dsn: `https://${p.key}@crashes.test/${p.id}` } });
    expect(r2.status).toBe(200);
    // Two sources that disagree are refused.
    const r3 = await sendEvent(p, sentryEvent(), { header: { dsn: `https://0000@crashes.test/${p.id}` } });
    expect(r3.status).toBe(403);
    // A dsn for another project is refused.
    const r4 = await sendEvent(p, sentryEvent(), { query: false, header: { dsn: `https://${p.key}@crashes.test/999` } });
    expect(r4.status).toBe(403);
  });

  it("gzip and deflate bodies", async () => {
    const p = await newProject();
    expect((await sendEvent(p, sentryEvent(), { encoding: "gzip" })).status).toBe(200);
    expect((await sendEvent(p, sentryEvent(), { encoding: "deflate" })).status).toBe(200);
    expect(await q("SELECT id FROM events")).toHaveLength(2);
  });

  it("br and zstd are refused with 415 and counted", async () => {
    const p = await newProject();
    for (const e of ["br", "zstd"]) {
      const res = await call(`/api/${p.id}/envelope/?sentry_key=${p.key}`, { method: "POST", headers: { "Content-Encoding": e }, body: "xx" });
      expect(res.status).toBe(415);
    }
    expect((await q("SELECT refused_encoding FROM usage_days WHERE project_id = ?1", p.id))[0].refused_encoding).toBe(2);
  });

  it("other item types are counted and discarded; the SDK is told to stop them for 24 hours", async () => {
    const p = await newProject();
    const r = await sendEnvelope(p, [
      { type: "session", payload: { sid: "x", status: "ok" } },
      { type: "transaction", payload: { type: "transaction" } },
      { type: "transaction", payload: { type: "transaction" } },
      { type: "client_report", payload: {} },
      { type: "replay_recording", payload: new Uint8Array([1, 2, 3]) },
    ]);
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Sentry-Rate-Limits")).toContain("transaction;session");
    const rows = await q("SELECT item_type, count FROM discarded_days ORDER BY item_type");
    expect(rows).toEqual([
      { item_type: "client_report", count: 1 },
      { item_type: "replay_recording", count: 1 },
      { item_type: "session", count: 1 },
      { item_type: "transaction", count: 2 },
    ]);
    expect((await q("SELECT discarded FROM usage_days"))[0].discarded).toBe(5);
    expect(await q("SELECT id FROM issues")).toHaveLength(0);
  });

  it("an event with a minidump attachment is a pending native crash; other attachments are kept too", async () => {
    const p = await newProject();
    const ev = sentryEvent({ exception: undefined, level: "fatal", release: "5.0.0" });
    const r = await sendEnvelope(p, [
      { type: "event", payload: ev },
      { type: "attachment", payload: fakeDump(2048), header: { filename: "minidump.dmp", attachment_type: "event.minidump" } },
      { type: "attachment", payload: "log line\n", header: { filename: "main.log" } },
    ], { encoding: "gzip" });
    expect(r.status).toBe(200);
    const [row] = await q("SELECT state, issue_id FROM events");
    expect(row.state).toBe("pending");
    expect((await q("SELECT kind FROM issues"))[0].kind).toBe("native-pending");
    const att = await q("SELECT name, kind, container, item_index, encoding FROM attachments ORDER BY item_index");
    expect(att).toEqual([
      { name: "minidump.dmp", kind: "minidump", container: "envelope", item_index: 1, encoding: "gzip" },
      { name: "main.log", kind: "log", container: "envelope", item_index: 2, encoding: "gzip" },
    ]);
  });

  it("without R2 an envelope's event still counts; its minidump is counted as not kept", async () => {
    const p = await newProject();
    const r = await sendEnvelope(
      p,
      [
        { type: "event", payload: sentryEvent({ exception: undefined }) },
        { type: "attachment", payload: fakeDump(512), header: { filename: "m.dmp", attachment_type: "event.minidump" } },
      ],
      { envOverrides: { DUMPS: undefined } },
    );
    expect(r.status).toBe(200);
    expect((await q("SELECT kind, title FROM issues"))[0]).toEqual({ kind: "native-failed", title: "Native crash, couldn't process (minidump not kept: no R2 bucket)" });
    expect((await q("SELECT dumps_not_kept FROM usage_days"))[0].dumps_not_kept).toBe(1);
  });

  it("the store endpoint (older SDKs)", async () => {
    const p = await newProject();
    const res = await call(`/api/${p.id}/store/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Sentry-Auth": `Sentry sentry_key=${p.key}, sentry_version=7` },
      body: JSON.stringify(sentryEvent()),
    });
    expect(res.status).toBe(200);
    expect(await q("SELECT id FROM events")).toHaveLength(1);
  });

  it("a path prefix in front of /api works (a Worker on a sub-path)", async () => {
    const p = await newProject();
    const b = envelope({}, [{ type: "event", payload: sentryEvent() }]);
    const res = await call(`/crashes/api/${p.id}/envelope/?sentry_key=${p.key}`, { method: "POST", body: b });
    expect(res.status).toBe(200);
  });
});

describe("the simple JSON format", () => {
  it("parses a V8 stack string and groups by in-app frames", async () => {
    const p = await newProject();
    const stack = "Error: boom\n    at save (/app/src/save.js:10:3)\n    at node:internal/x:1:1";
    const r = await sendReport(p, { message: "boom", stack, release: "1.0.0", platform: "electron", install_id: "i-1", extra: { level: 3 } });
    expect(r.status).toBe(200);
    const [issue] = await q("SELECT title, culprit FROM issues");
    expect(issue).toEqual({ title: "Error: boom", culprit: "save (src/save.js)" });
  });

  it("a list of frames, and a stack that can't be parsed groups by message", async () => {
    const p = await newProject();
    await sendReport(p, { type: "GodotError", message: "bad", stack: [{ function: "_ready", file: "res://main.gd", line: 4 }] });
    await sendReport(p, { message: "weird thing 12", stack: "no frames here" });
    await sendReport(p, { message: "weird thing 99", stack: "no frames either" });
    const issues = await q("SELECT title, event_count FROM issues ORDER BY id");
    expect(issues).toEqual([
      { title: "GodotError: bad", event_count: 1 },
      { title: "Error: weird thing <n>", event_count: 2 },
    ]);
  });

  it("refuses bodies over 256 KB with 413, counted", async () => {
    const p = await newProject();
    const r = await sendReport(p, { message: "x".repeat(300 * 1024) });
    expect(r.status).toBe(413);
    expect((await q("SELECT rejected_size FROM usage_days"))[0].rejected_size).toBe(1);
  });
});

describe("refusals are counted, never silent", () => {
  it("a wrong key, an unknown project and a switched-off project: 403, counted", async () => {
    const p = await newProject();
    expect((await sendEvent({ ...p, key: "nope" })).status).toBe(403);
    expect((await sendEvent({ id: 4242, key: p.key })).status).toBe(403);
    await api("PATCH", `projects/${p.id}`, { active: false });
    expect((await sendEvent(p)).status).toBe(403);
    const rows = await q("SELECT project_id, rejected_key FROM usage_days ORDER BY project_id");
    expect(rows).toEqual([
      { project_id: 0, rejected_key: 1 },
      { project_id: p.id, rejected_key: 2 },
    ]);
  });

  it("unreadable bodies are kept in an 'Unreadable reports' issue with the start of the body in R2", async () => {
    const p = await newProject();
    const res = await call(`/api/${p.id}/envelope/?sentry_key=${p.key}`, { method: "POST", body: "this is not an envelope\n{bad json" });
    expect(res.status).toBe(400);
    const res2 = await call(`/api/${p.id}/envelope/?sentry_key=${p.key}`, { method: "POST", headers: { "Content-Encoding": "gzip" }, body: new Uint8Array([0x1f, 0x8b, 1, 2, 3]) });
    expect(res2.status).toBe(400);
    const issues = await q("SELECT kind, title, event_count FROM issues ORDER BY id");
    expect(issues[0]).toEqual({ kind: "unreadable", title: "Unreadable reports (bad envelope: the envelope header isn't JSON)", event_count: 1 });
    expect(issues[1].kind).toBe("unreadable");
    const [ev] = await q("SELECT raw_key, state FROM events ORDER BY received_at LIMIT 1");
    expect(ev.state).toBe("unreadable");
    expect(await env.DUMPS.head(ev.raw_key)).not.toBe(null);
    expect((await q("SELECT unreadable FROM usage_days"))[0].unreadable).toBe(2);
  });

  it("a multipart upload with no minidump in it is unreadable, not lost", async () => {
    const p = await newProject();
    const b = "--xx\r\nContent-Disposition: form-data; name=\"ver\"\r\n\r\n1\r\n--xx--\r\n";
    const res = await call(`/api/${p.id}/minidump/?sentry_key=${p.key}`, { method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=xx" }, body: b });
    expect(res.status).toBe(400);
    expect((await q("SELECT title FROM issues"))[0].title).toBe("Unreadable reports (no minidump in the upload)");
  });

  it("over MAX_UPLOAD_MB: 413 before the body is read", async () => {
    const p = await newProject();
    const r = await sendCrashpad(p, {}, { dump: fakeDump(2 * 1024 * 1024), envOverrides: { MAX_UPLOAD_MB: "1" } });
    expect(r.status).toBe(413);
    expect((await q("SELECT rejected_size FROM usage_days"))[0].rejected_size).toBe(1);
  });

  it("GET on an ingest route is 405; CORS preflight works", async () => {
    const p = await newProject();
    expect((await call(`/api/${p.id}/envelope/`)).status).toBe(405);
    const pre = await call(`/api/${p.id}/envelope/`, { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("Access-Control-Allow-Headers")).toContain("X-Sentry-Auth");
  });
});

describe("gzip helpers used by the tests", () => {
  it("round-trip", async () => {
    expect((await gzip("x"))[0]).toBe(0x1f);
    expect((await deflate("x"))[0]).toBe(0x78);
  });
});
