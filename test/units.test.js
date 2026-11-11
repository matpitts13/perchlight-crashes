import { describe, it, expect } from "vitest";
import { parseStack } from "../src/lib/stack.js";
import { groupOf, normalizeMessage, isInApp } from "../src/lib/group.js";
import { compareSemver, isNewerThanResolved } from "../src/lib/release.js";
import { scrub } from "../src/lib/scrub.js";
import { formatRateLimits, discardHeader } from "../src/lib/ratelimits.js";
import { parseDsn, parseEnvelope, keyFromAuthHeader, itemJson } from "../src/lib/envelope.js";
import { parseFields, sentryFields, extractFile, boundaryOf } from "../src/lib/multipart.js";
import { actualEncoding, inflate } from "../src/lib/body.js";
import { fromSentryEvent } from "../src/lib/normalize.js";
import { envelope, multipart, fakeDump, gzip, sentryEvent } from "./helpers.js";

describe("stack strings", () => {
  it("V8 / JavaScript", () => {
    const r = parseStack(
      "TypeError: Cannot read properties of undefined (reading 'id')\n    at loadUser (C:\\Users\\mat\\app\\src\\user.js:12:5)\n    at async main (file:///app/main.js:3:1)\n    at node:internal/process/task_queues:95:5",
    );
    expect(r.format).toBe("v8");
    expect(r.type).toBe("TypeError");
    expect(r.frames[0]).toMatchObject({ function: "loadUser", lineno: 12, colno: 5 });
    expect(r.frames).toHaveLength(3);
  });

  it("Rust panic backtrace (new and old panic lines)", () => {
    const text = [
      "thread 'main' panicked at src/main.rs:4:5:",
      "called `Option::unwrap()` on a `None` value",
      "stack backtrace:",
      "   0: rust_begin_unwind",
      "             at /rustc/abc/library/std/src/panicking.rs:665:5",
      "   1: core::panicking::panic",
      "   2: myapp::config::load::h0123456789abcdef",
      "             at ./src/config.rs:10:5",
      "   3: myapp::main",
      "             at ./src/main.rs:4:5",
    ].join("\n");
    const r = parseStack(text);
    expect(r.format).toBe("rust");
    expect(r.type).toBe("panic");
    expect(r.message).toBe("called `Option::unwrap()` on a `None` value");
    expect(r.frames[2]).toMatchObject({ module: "myapp::config", function: "load", filename: "./src/config.rs", lineno: 10 });
    expect(parseStack("thread 'main' panicked at 'boom', src/main.rs:4:5\n   0: myapp::main").message).toBe("boom");
  });

  it(".NET and Unity", () => {
    const net = parseStack(
      "System.NullReferenceException: Object reference not set\n   at Game.Player.Update () [0x00012] in /proj/Assets/Player.cs:42\n   at UnityEngine.Internal.Loop () [0x00000] in <filename unknown>:0",
    );
    expect(net.format).toBe("dotnet");
    expect(net.type).toBe("System.NullReferenceException");
    expect(net.frames[0]).toMatchObject({ module: "Game.Player", function: "Update", lineno: 42 });
    const unity = parseStack("NullReferenceException: x\nPlayerController.Update () (at Assets/Scripts/PlayerController.cs:31)\nUnityEngine.Debug:Log (object)");
    expect(unity.frames[0]).toMatchObject({ module: "PlayerController", function: "Update", filename: "Assets/Scripts/PlayerController.cs", lineno: 31 });
    expect(unity.frames[1]).toMatchObject({ module: "UnityEngine.Debug", function: "Log" });
  });

  it("Godot script backtraces", () => {
    const a = parseStack("Frame 0 - res://player.gd:12 in function '_process'\nFrame 1 - res://main.gd:5 in function '_ready'");
    expect(a.format).toBe("godot");
    expect(a.frames[0]).toMatchObject({ function: "_process", module: "res://player.gd", lineno: 12 });
    const b = parseStack("[0] _ready (res://main.gd:5)\n[1] start (res://boot.gd:2)");
    expect(b.frames[1]).toMatchObject({ function: "start", lineno: 2 });
  });

  it("unparseable text gives no frames (the report groups by message)", () => {
    expect(parseStack("something odd happened").frames).toEqual([]);
  });
});

describe("grouping", () => {
  it("normalizes numbers, hex, UUIDs, quoted strings and paths", () => {
    expect(normalizeMessage("timeout after 3012 ms")).toBe(normalizeMessage("timeout after 2998 ms"));
    expect(normalizeMessage("no file '/home/a/x.txt' id 6f1d7a5e-0000-4000-8000-000000000001 at 0xdeadbeef")).toBe("no file <str> id <uuid> at <hex>");
    expect(normalizeMessage("open C:\\data\\saves\\slot1.sav failed")).toBe("open <path> failed");
  });

  it("ignores line numbers, so a rebuild doesn't split an issue", async () => {
    const f = (line) => ({ kind: "error", platform: "node", type: "E", message: "x", frames: [{ function: "go", filename: "/app/a.js", lineno: line }] });
    expect((await groupOf(f(10))).fingerprint).toBe((await groupOf(f(99))).fingerprint);
  });

  it("uses only in-app frames, and the SDK's fingerprint with {{ default }}", async () => {
    const frames = [{ function: "x", filename: "node_modules/lib/a.js" }, { function: "mine", filename: "/app/src/b.js" }];
    const base = { kind: "error", platform: "node", type: "E", message: "m", frames };
    const other = { ...base, frames: [{ function: "y", filename: "node_modules/other/z.js" }, ...frames.slice(1)] };
    expect((await groupOf(base)).fingerprint).toBe((await groupOf(other)).fingerprint);
    const custom = await groupOf({ ...base, sdkFingerprint: ["{{ default }}", "tenant-a"] });
    expect(custom.fingerprint).not.toBe((await groupOf(base)).fingerprint);
    expect((await groupOf({ ...base, sdkFingerprint: ["only-this"] })).fingerprint).toBe((await groupOf({ ...other, sdkFingerprint: ["only-this"] })).fingerprint);
  });

  it("no frames: type plus normalized message; title Type: message", async () => {
    const a = await groupOf({ kind: "error", type: "Timeout", message: "after 3012 ms", frames: [] });
    const b = await groupOf({ kind: "error", type: "Timeout", message: "after 12 ms", frames: [] });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.title).toBe("Timeout: after <n> ms");
  });

  it("in-app: SDK flag first, then runtime paths, then project rules", () => {
    expect(isInApp({ filename: "node_modules/x.js", in_app: true })).toBe(true);
    expect(isInApp({ module: "std::panicking" })).toBe(false);
    expect(isInApp({ module: "UnityEngine.Debug" })).toBe(false);
    expect(isInApp({ filename: "/app/vendor/x.js" }, ["vendor/"])).toBe(false);
    expect(isInApp({ filename: "node_modules/@me/core/x.js" }, ["+@me/core"])).toBe(true);
  });
});

describe("release order", () => {
  it("semver with name@ prefixes and pre-releases", () => {
    expect(compareSemver("myapp@1.3.0", "1.2.9")).toBe(1);
    expect(compareSemver("1.2.0-beta.2", "1.2.0")).toBe(-1);
    expect(compareSemver("1.2.0-beta.10", "1.2.0-beta.2")).toBe(1);
    expect(compareSemver("nightly", "1.0.0")).toBe(null);
  });
  it("non-semver: a release first seen after the resolve is newer", () => {
    const base = { resolvedInRelease: "build-7", resolvedAt: "2026-11-10T10:00:00Z", now: "2026-11-10T12:00:00Z" };
    expect(isNewerThanResolved({ ...base, release: "build-8", releaseFirstSeen: null })).toBe(true);
    expect(isNewerThanResolved({ ...base, release: "build-6", releaseFirstSeen: "2026-11-01T00:00:00Z" })).toBe(false);
    expect(isNewerThanResolved({ ...base, release: "build-7", releaseFirstSeen: null })).toBe(false);
    expect(isNewerThanResolved({ ...base, release: "", releaseFirstSeen: null })).toBe(false);
  });
});

describe("scrubbing", () => {
  it("home paths on Windows, macOS and Linux, and the user name elsewhere", () => {
    const out = scrub({
      a: "at C:\\Users\\alice\\AppData\\Roaming\\app\\main.js:3",
      b: "file:///C:/Users/alice/app/x.js",
      c: "/Users/bob/Library/x and /home/carol/.config/y",
      d: "hello alice, your build failed",
      e: "C:\\Users\\alice",
    });
    expect(out.a).toBe("at ~/AppData\\Roaming\\app\\main.js:3");
    expect(out.b).toBe("file:///~/app/x.js");
    expect(out.c).toBe("~/Library/x and ~/.config/y");
    expect(out.d).toBe("hello <user>, your build failed");
    expect(out.e).toBe("~");
    expect(JSON.stringify(out)).not.toMatch(/alice|bob|carol/);
  });
  it("masks values under secret-looking keys, and extra per-project patterns", () => {
    const out = scrub({ password: "hunter2", api_key: "k", Authorization: "Bearer x", nested: { auth_token: "t", count: 3 }, note: "card 4111-1111" }, ["\\d{4}-\\d{4}"]);
    expect(out).toEqual({ password: "[Filtered]", api_key: "[Filtered]", Authorization: "[Filtered]", nested: { auth_token: "[Filtered]", count: 3 }, note: "card [Filtered]" });
  });
  it("a Sentry event loses its IP, user name, email and machine name", () => {
    const r = fromSentryEvent(sentryEvent());
    const s = JSON.stringify(r);
    expect(s).not.toMatch(/MATS-LAPTOP|ip_address|\{\{auto\}\}|"username"/);
    expect(r.installId).toBe("install-abc");
  });
});

describe("protocol pieces", () => {
  it("X-Sentry-Rate-Limits formatting", () => {
    expect(formatRateLimits([{ seconds: 60, categories: [] }])).toBe("60::organization");
    expect(formatRateLimits([{ seconds: 86400, categories: ["transaction", "session"], reason: "x" }, { seconds: 5 }])).toBe("86400:transaction;session:organization:x, 5::organization");
    expect(discardHeader()).toMatch(/^86400:transaction;session;.*:organization:not_collected$/);
    expect(discardHeader()).not.toMatch(/\berror\b|default|attachment/);
  });

  it("DSNs, with and without a path prefix", () => {
    expect(parseDsn("https://abc123@crashes.example.com/7")).toMatchObject({ publicKey: "abc123", projectId: 7, pathPrefix: "" });
    expect(parseDsn("https://abc:secret@example.com/crashes/12")).toMatchObject({ publicKey: "abc", projectId: 12, pathPrefix: "/crashes" });
    expect(parseDsn("https://example.com/12")).toBe(null);
    expect(keyFromAuthHeader("Sentry sentry_version=7, sentry_client=x/1, sentry_key=deadbeef")).toBe("deadbeef");
  });

  it("envelopes with and without item lengths", () => {
    const withLen = envelope({ dsn: "https://k@h/1" }, [{ type: "event", payload: { a: 1 } }, { type: "attachment", payload: new Uint8Array([10, 0, 10]), header: { filename: "x.bin" } }]);
    const e = parseEnvelope(withLen);
    expect(e.header.dsn).toBe("https://k@h/1");
    expect(e.items.map((i) => i.type)).toEqual(["event", "attachment"]);
    expect(e.items[1].end - e.items[1].start).toBe(3); // a newline inside a length-delimited payload is fine
    const noLen = envelope({}, [{ type: "session", payload: { s: 1 }, noLength: true }, { type: "event", payload: { b: 2 }, noLength: true }]);
    const n = parseEnvelope(noLen);
    expect(itemJson(noLen, n.items[1])).toEqual({ b: 2 });
  });

  it("multipart fields before the file; Sentry's flattened fields; extracting the file", () => {
    const dump = fakeDump(300);
    const mp = multipart({ ver: "39.0.0", "sentry[release]": "app@2.0.0", "sentry[tags][shard]": "eu" }, { upload_file_minidump: dump });
    const boundary = boundaryOf(mp.contentType);
    const text = new TextDecoder().decode(mp.body);
    const f = parseFields(text, boundary);
    expect(f.reachedFile).toBe(true);
    expect(f.fields.ver).toBe("39.0.0");
    expect(sentryFields(f.fields)).toEqual({ release: "app@2.0.0", tags: { shard: "eu" } });
    expect(sentryFields({ sentry: '{"release":"x@1"}' }).release).toBe("x@1");
    expect([...extractFile(mp.body, boundary, "upload_file_minidump")]).toEqual([...dump]);
  });

  it("a gzip label on a body that isn't gzip is read as it is; only the start is inflated when asked", async () => {
    expect(actualEncoding("gzip", new TextEncoder().encode("{}"))).toBe("");
    const big = new TextEncoder().encode("A".repeat(200_000) + "STOP" + "B".repeat(200_000));
    const z = await gzip(big);
    expect(actualEncoding("gzip", z)).toBe("gzip");
    const part = await inflate(z, "gzip", { until: (s) => s.includes("STOP") });
    expect(part.complete).toBe(false);
    expect(part.bytes.length).toBeLessThan(big.length);
  });
});
