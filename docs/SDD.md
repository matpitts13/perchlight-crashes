# SDD: perchlight-crashes

**Version:** 0.1
**Date:** 2026-11-10
**Status:** Approved (2026-11-10). Built as v0.1; see [Open questions](#open-questions) for the answers and [What the build found](#what-the-build-found) for what changed.

## Summary

A free, self-hosted crash and error report collector for desktop apps and games. It runs on the developer's own Cloudflare account (Workers + D1 + R2). Apps send reports to it in formats they already know:
- **Electron's built-in `crashReporter`** (Crashpad minidumps): the only change is the `submitURL`.
- **Sentry SDKs** (`@sentry/electron`, `sentry` for Rust/Tauri, `sentry-godot`, `sentry-unity`): the only change is the DSN.
- **A small JSON format** for apps that want to send errors from a few lines of their own code.

It groups reports into issues and counts them per release and per day. It records when each issue was first and last seen and spots regressions (a fixed issue coming back in a newer release). It sends one email or webhook per new issue or regression, not one per crash. Minidumps are stored in R2, and a local command-line tool turns them into stack traces using your symbols. Part of the Perchlight family.

## Why

Crash reporting is usually a monthly subscription (Sentry, BugSplat, Backtrace, Bugsnag), priced by event volume, with your users' crash data on someone else's servers. A small product needs much less than those plans offer. It needs to know which crash is new, which release it came in, how often it happens, and whether a fix worked. Electron, Tauri and the big game engines can already send this data. They just need somewhere to send it that you own and that costs nothing.

## Requirements

### Must have

- **Electron `crashReporter` drop-in.** `crashReporter.start({ submitURL: "https://crashes.example.com/api/1/minidump/?sentry_key=<key>" })` works with no other app change. This URL has the same shape as Sentry's minidump endpoint, so one route serves both. The Worker accepts the `multipart/form-data` POST, gzip-compressed or not. It reads Electron's fields (`ver`, `platform`, `process_type`, `guid`, `_version`, `_productName`, `prod`, plus every `extra` / `globalExtra` key) and stores `upload_file_minidump` in R2. The response body is the report id, which Electron records as the report's id.
- **Sentry SDK ingest (events, plus minidump attachments).** It accepts `POST /api/<project_id>/envelope/` and, for older SDKs, `POST /api/<project_id>/store/`. Auth can come from the `X-Sentry-Auth` header, the `sentry_key` query parameter, or the envelope header's `dsn`. Bodies can be gzip- or deflate-compressed. What happens to each item type:
  - `event` is parsed and grouped.
  - `attachment` is stored in R2. An attachment with `attachment_type: event.minidump` makes the event a native crash.
  - Every other item type is counted and discarded: `transaction`, `session`, `sessions`, `client_report`, `replay_*`, `profile*`, `span`, `log`, `check_in`, `feedback`, `user_report`. The response also carries `X-Sentry-Rate-Limits` telling the SDK to stop sending those categories for 24 hours, so they stop costing Worker requests. (See the justification below.)
- **A simple JSON format** at `POST /api/<project_id>/report/?sentry_key=<key>`. It takes `message`, `type`, `stack` (a string or a list of frames), `release`, `platform`, `install_id` and `extra`. String stacks are parsed for the common formats: V8/JavaScript, Rust panic backtraces, .NET/Unity and Godot script backtraces. If the stack can't be parsed, the report is grouped by message.
- **Projects:** one deployment serves several apps. Each project has a numeric id (Sentry SDKs put it in the DSN path) and a public key. The key is not a secret, because it ships inside the app. It only says which project a report belongs to, and reports with a wrong or switched-off key are refused.
- **Grouping into issues** (see [Grouping](#grouping)). A Sentry SDK's own `fingerprint` is honored.
- **Per issue:** count per release per day, first seen, last seen, first and last release, and a status (`unresolved` / `resolved` / `ignored`).
- **Regressions:** an issue resolved in release R that gets a new event from a release newer than R is reopened and marked as a regression. An event from R or older after the resolve is counted ("still seen in older releases") but doesn't reopen the issue.
- **Alerts, once per issue per kind:** new issue, and regression. Channels:
  - **Email** through the Workers `send_email` binding to your verified address (Email Routing), as perchlight-guard does.
  - **A webhook**, with ready-made formats for Discord, Slack, ntfy and plain JSON.

  At most `ALERTS_PER_HOUR` alerts are sent in an hour (default 10). The rest go into one "and 23 more" digest on the next hourly run, so a bad release can't send 200 emails.
- **Abuse and cost limits** (see [Limits and abuse](#limits-and-abuse)): request size caps, per-install / per-IP rate limits, a per-issue daily storage cap, a daily budget for events and R2 bytes, and a total R2 storage cap. Past the budget, the Worker answers `429` with `Retry-After` set to the next 00:00 UTC, and Sentry SDKs stop sending until then.
- **Nothing is dropped silently.** Each of these is shown on the usage screen and in the daily summary, with a count:
  - reports that can't be read: kept as events in a per-project "Unreadable reports (reason)" issue, with the raw body in R2 while the budget allows;
  - refused keys;
  - reports turned away over budget (an estimate; see [Edge cases](#edge-cases));
  - discarded Sentry item types;
  - minidumps not kept because of the storage cap.
- **Privacy by default** (see [Privacy](#privacy)): no IP addresses stored, user paths and user names scrubbed from stack traces and messages, retention limits, and a `forget` command.
- **Minidumps:** stored in R2 and listed with their metadata. A local CLI command (`process`) turns them into stack traces with your symbols and sends the result back (see [Symbolication](#symbolication)). Until then, native crashes group as "Native crash, not processed yet" for each release and process type. They are shown and alerted on, never hidden.
- **Admin API** behind one bearer token (`ADMIN_TOKEN`, constant-time compare, as in perchlight-updates):
  - create and switch off projects (create returns the DSN and the Electron URL);
  - list and show issues;
  - resolve, ignore, reopen and merge issues;
  - get an event, download an attachment;
  - list pending minidumps and post processed results;
  - `test-alert`, and `forget`.
- **CLI** (`cli/perchlight-crashes.mjs`, plain Node 22, no dependencies): `project`, `issues`, `show <issue>` (latest stack trace in the terminal), `resolve`, `process`, `forget`, `test-alert`.
- **Perchlight desktop app screens** (`perchlight/perchlight.json`):
  - issues, with **Resolve** and **Ignore** actions;
  - events per release per day;
  - recent events;
  - pending minidumps;
  - alerts sent;
  - daily usage and budget.
- **Its own footprint is small and stated** (see [Footprint](#footprint-on-the-free-plan)).
- **Deploy to Cloudflare button**, tests, README, MIT licence, v0.1.0 release, graphify on creation.

### Should have

- **perchlight-updates integration** (see [Integration with perchlight-updates](#integration-with-perchlight-updates)): an optional second D1 binding to read the updates server's `releases` table and show each release's channel and rollout % beside its crash counts.
- **Crash-free sessions per release** (`SESSIONS=on`, off by default): one counter upsert per session envelope. It's off by default because sessions cost one request per app start. *Not in v0.1 (open question 1): sessions are counted and discarded like the other item types.*
- Example setups for Electron (`crashReporter` alone, and `@sentry/electron`), Tauri (`sentry` crate), Godot (`sentry-godot`) and Unity (`sentry-unity`, and `Application.logMessageReceived` with the JSON format).

### Out of scope (v0.1)

- **A read-only issue page** at `/` (was a Should have). The CLI's `show` and the Perchlight desktop app's screens cover it (open question 5). Later, if wanted.
- **Symbolication inside the Worker.** It's too heavy for 10 ms of CPU (see below).
- Performance monitoring, tracing, session replay, profiling and logs. Those item types are refused politely, as described above.
- Uploading symbols to the server, and a symbol server.
- Source maps for minified JavaScript. Electron main and renderer code is usually not minified; this is listed as a later idea.
- User feedback dialogs, issue assignment, multiple users, and integrations with issue trackers.
- Pulling a release automatically when it crashes. It alerts; you decide, and `perchlight-updates pull` is one command.
- Mobile-only SDK features (ANR, app hangs), and consoles. Console SDKs need dev kits we don't have.

## Technical design

### Pieces

```
Electron crashReporter ──(multipart, gzip)──▶ /api/<p>/minidump/ ─┐
Sentry SDKs ──(envelope, gzip/deflate)──────▶ /api/<p>/envelope/ ─┼─▶ Worker ──▶ R2: raw bodies, minidumps, attachments
Own code (Tauri hook, Unity, Godot) ─(JSON)─▶ /api/<p>/report/   ─┘     │  ├──▶ D1: projects, issues, events, counts, usage, alerts
                                                                        │  ├──▶ send_email ──▶ your verified address
                                                                        │  └──▶ webhook (Discord / Slack / ntfy / JSON)
Cron (hourly): retention, alert digest, daily summary ──────────────────┘
Your machine: CLI `process` ──(admin API)──▶ pending minidumps ──▶ minidump-stackwalk + your symbols ──▶ results back to D1
Perchlight desktop app ──(Cloudflare API)──▶ D1 (same tables)
```

- **Worker** (`src/`): the ingest routes, the admin API, the optional issue page, and one hourly cron. Cloudflare's free plan allows 5 cron triggers per account. guard and updates use one each, and this uses one.
- **D1 binding** `DB`, **R2 binding** `DUMPS` (no S3 keys anywhere), **`send_email` binding** `EMAIL`, **Rate Limiting binding** `LIMITER` (if available on Free; see [Open questions](#open-questions)), and optionally `UPDATES_DB`.
- **No runtime dependencies.** Multipart parsing uses `Request.formData()` for small bodies and a small streaming boundary scanner for large ones. Decompression uses the built-in `DecompressionStream`, and hashing uses `crypto.subtle`.

### Ingest formats

**1. Crashpad / Breakpad multipart** (`/api/<project>/minidump/?sentry_key=`): this is what Electron sends, according to Electron's crashReporter docs.
- **Method:** a `multipart/form-data` POST.
- **Compression:** `compress` defaults to `true`, which gzips the whole body and sends `Content-Encoding: gzip`.
- **Fields:** `ver`, `platform`, `process_type`, `guid`, `_version`, `_productName`, `prod`, `_companyName` (deprecated), and the minidump in `upload_file_minidump`. Every top-level key of `globalExtra` is uploaded with crashes from any process. `extra` is uploaded only with main-process crashes.
- **Size limits on extras:** keys are at most 39 bytes and values at most 20,320 bytes.
- **Not part of Electron's API:** "Crashpad and Chromium may add other fields to the upload", so unknown fields are kept as extra data and never relied on.
- **Sentry fields:** the `sentry` field (JSON, or flattened `sentry[release]`, `sentry[tags][x]`) is honored as Sentry's minidump endpoint documents it.

How each upload is handled:
- **Release:** `sentry[release]`, else `_version`. Install id: a `globalExtra` key `install_id`, if the app sets one. The README suggests a random id stored in the app's user data, never anything personal.
- **CPU:** a gzipped multipart body can't be read without inflating it, and inflating a multi-megabyte minidump can take longer than 10 ms. So the Worker:
  1. keeps the raw body exactly as received in R2, without inflating it;
  2. inflates only the start of a copy until it has read every text field (Crashpad writes form fields before the file, per its `HTTPMultipartBuilder`; to be confirmed with a real upload), then stops;
  3. records the event with the fields and marks it `pending`.

  The minidump is unpacked later, by the CLI.

**2. Sentry envelope** (`/api/<project>/envelope/`), from Sentry's developer docs:
- **Shape:** a JSON header line, then items. Each item is a JSON header with `type` and a recommended `length`, followed by its payload.
- **DSN:** `{PROTOCOL}://{PUBLIC_KEY}@{HOST}{PATH}/{PROJECT_ID}`. The endpoint is `{BASE_URI}/api/{PROJECT_ID}/envelope/`, and the secret part of the DSN is "optional and effectively deprecated".
- **Auth:** `X-Sentry-Auth: Sentry sentry_version=7, sentry_key=…, sentry_client=…`, the same values in the query string, or `dsn` in the envelope header. If more than one is sent, they must match.
- **Compression:** Relay accepts gzip, deflate, br and zstd through `Content-Encoding`. Workers' `DecompressionStream` handles gzip and deflate. **br and zstd are refused with `415`** and counted (whether any desktop SDK uses them by default is unconfirmed).
- **Limits** (Sentry's): 1 MiB per event item, 200 MiB per envelope. Ours is lower (`MAX_UPLOAD_MB`, default 20 MB compressed). Sentry's own minidump endpoint allows 40 MB compressed.
- **Responses:** `200 {"id": …}` on success. `429` plus `Retry-After` and `X-Sentry-Rate-Limits` when over budget. Sentry's docs say SDKs "MUST honor the 429" and must handle `X-Sentry-Rate-Limits` on a `200` the same way, per category.

**Why v0.1 supports Sentry events (and minidump attachments) but nothing else:**
- **It fits in 10 ms.** A typical desktop error event is 5–50 KB of JSON. Parsing it, hashing a fingerprint and scrubbing paths with a few regexes is estimated at under 2 ms of CPU (to be measured in the build). D1 and R2 calls are I/O, which doesn't count toward CPU time, according to Cloudflare's Workers limits page.
- **Envelopes with a minidump attachment** are handled like Crashpad uploads. If the body is uncompressed, items are sliced by their `length`, which costs almost no CPU. If it's compressed and larger than `INLINE_DECOMPRESS_MAX` (default 1 MB), the raw body goes to R2 and the event is `pending` for the CLI.
- **Other item types refused politely.** Sessions, transactions, replays and the rest are the bulk of what Sentry SDKs send, and each costs a Worker request from the account-wide 100,000 a day. Grouping them is also a separate product. Telling the SDK, per category, to stop for 24 hours keeps them from using up the free plan, while error events keep flowing. Counting them first means you can see what was refused.
- **The cost of being compatible** is following a protocol we don't control. The parser is tolerant (unknown item types and fields are ignored, not failed). The tests use envelopes recorded from real SDKs, captured with `wrangler dev` (free).

**3. Simple JSON** (`/api/<project>/report/`): for a Tauri `std::panic::set_hook`, Unity's `Application.logMessageReceived`, a Godot logger, or Electron's `process.on("uncaughtException")`. A body is at most 256 KB.

**Simplest supported path per platform** (documented in the README):

| Platform | Errors | Native crashes |
|---|---|---|
| Electron | `@sentry/electron` with DSN here, or ~15 lines posting to `/report/` | `crashReporter.start({ submitURL })` alone (or `@sentry/electron`, which sends minidumps to the envelope endpoint) |
| Tauri / Rust | the official `sentry` crate with DSN here (its default panic integration turns panics into events) | rare in Rust. A community `sentry-rust-minidump` / `tauri-plugin-sentry` path exists; not tested in v0.1 |
| Godot 4 | official `sentry-godot` with DSN here (script errors as events) | the same SDK, through sentry-native minidumps on Windows/Linux |
| Unity | official `sentry-unity` with DSN here, or `Application.logMessageReceived` → `/report/` | the same SDK (native support is on by default on Windows, macOS and Linux) |

Each SDK's endpoint choice isn't documented. For example, whether sentry-native's Crashpad backend posts to `/minidump/` or `/envelope/` is unconfirmed. Both endpoints exist, so it doesn't matter.

### Grouping

- **Fingerprint** = SHA-256 of `platform` + exception type + the top 5 **in-app** frames of the crashing exception, each as module and function name. Line numbers and addresses are left out, so a rebuild doesn't split an issue.
  - **In-app:** frames the SDK marks `in_app`. Otherwise, frames outside known runtime paths (`node_modules`, `electron/js2c`, `std::`/`core::`/`tokio::`, `UnityEngine.`, and so on), with the list editable per project.
- **No usable frames:** the exception type plus the message, normalized. Numbers, hex, UUIDs, quoted strings and paths are replaced with placeholders, so "timeout after 3012 ms" and "timeout after 2998 ms" group together.
- **An SDK `fingerprint`** replaces this, with `{{ default }}` expanded to ours.
- **Native crashes:**
  - Before processing, they group as "Native crash, not processed yet" by project, release, process type and platform.
  - After processing, the CLI posts frames and the event is regrouped by the crashing thread's top 5 frames. When symbols are missing, a frame is the module plus its offset, which is stable within one build.
  - A minidump that can't be processed (corrupt, or no crashing thread) goes to "Native crash, couldn't process (reason)". It's never discarded.
- **Merge:** two issues can be merged by hand (`merge A B`), and the fingerprint is then mapped, so future events follow.
- **Titles:** `Type: message` (normalized), with the top in-app frame as the culprit.

### Data model (D1)

- `projects`: `id` (integer, the DSN project id), `name`, `public_key`, `active`, `in_app_rules` (JSON), `created_at`.
- `issues`: `id`, `project_id`, `fingerprint` (unique per project), `title`, `culprit`, `kind` (`error` | `native` | `native-pending` | `native-failed` | `unreadable`), `level`, `status` (`unresolved` | `resolved` | `ignored`), `regressed` (0/1), `first_seen`, `last_seen`, `first_release`, `last_release`, `resolved_at`, `resolved_in_release`, `event_count`.
- `issue_days`: `issue_id`, `day`, `release`, `count`. This one table gives counts per release and per day.
- `events`: `id` (UUID, also the report id returned to Electron), `issue_id`, `project_id`, `received_at`, `release`, `environment`, `platform`, `os`, `process_type`, `install_hash`, `title`, `exception` (scrubbed JSON, at most 64 KB), `extra` (scrubbed JSON, at most 16 KB), `raw_key` (R2), `state` (`ok` | `pending` | `processed` | `failed` | `unreadable`), `error`.
- `attachments`: `event_id`, `name`, `kind` (`minidump` | `log` | `other`), `r2_key`, `size`, `deleted_at`.
- `alerts`: `issue_id`, `kind` (`new` | `regression:<release>` | `digest:<hour>`), `sent_at`, `channels`, `error`. It is unique on (`issue_id`, `kind`), which is what makes "once per issue" hold when two reports for a new issue arrive at the same moment (the same trick as perchlight-guard).
- `usage_days`: `day`, `project_id`, `accepted`, `stored`, `over_budget_est`, `rejected_key`, `rejected_size`, `rate_limited_est`, `unreadable`, `discarded_items` (JSON per type), `r2_bytes`, `dumps_not_kept`.
- Issue state changes (resolve, reopen, regression) are single D1 batches that re-check the state they expect, as perchlight-updates does. A second, concurrent change does nothing and gets `409`.

**Release order** (for regressions): releases are compared as semver after removing any `name@` prefix (Sentry's `myapp@1.2.3` style). If a release isn't semver, a release first seen after the resolve counts as newer. The README says so.

### Symbolication

A minidump is a memory snapshot. Turning it into function names means walking the stack using each module's unwind info and symbols. Sentry does this with a separate service (Symbolicator) and debug-file uploads. In a Worker it's out of reach: the free plan's 10 ms of CPU is far too little. One published account measured an Electron minidump at 20 ms without symbols and 14 s with them (Bugsnag's write-up; not a primary source). Loading symbol files that are often hundreds of megabytes would also be too much. So v0.1 is honest about it:

1. **The Worker stores and lists.** Each minidump is kept in R2 with its upload's metadata: app, release, Electron version, process type, platform and extras. The event shows up at once under "Native crash, not processed yet", and the new-issue alert is sent for that group.
2. **The CLI processes, on your machine:** `perchlight-crashes process [--project 1] [--symbols ./symbols] [--symbols-url <tecken server>]`.
   - It downloads pending reports through the admin API, unpacks them, and runs **`minidump-stackwalk`**. That's Mozilla's rust-minidump tool (`cargo install minidump-stackwalk`), an external tool you install, not a dependency of ours. Its `--json` output is documented as stable since 0.9.6.
   - For each report it posts the result back: crash reason and address, crashing thread frames, and the module list with code ids. The event is regrouped, and the alert logic runs again for its new issue.
   - Symbols are Breakpad `.sym` files, made from PDB / dSYM / ELF debug info with `dump_syms` during your build. A Tecken-protocol server can be added with `--symbols-url`. For Electron's own frames, the CLI can fetch the matching Electron release's symbols, which Electron publishes per version. Their exact archive format and use with `minidump-stackwalk` are to be confirmed during the build.
   - Without symbols, you still get the crash reason, the crashing module and offsets, and the module list. That's usually enough to tell "our native addon" from "the GPU driver".
3. **Later, not v0.1:** a GitHub Actions example that runs `process` on a schedule, for people who don't want to run it by hand. Public repos run it free, and private repos use Actions minutes, which perchlight-guard can watch.

### Limits and abuse

The ingest endpoint is public and the key ships in the app, so anyone can send reports. The design assumes that.

- **Size caps:** `Content-Length` over `MAX_UPLOAD_MB` (default 20) gets `413` before the body is read. Chunked bodies are counted as they stream and cut off at the cap. JSON reports are capped at 256 KB, and event items at 1 MiB, as in Sentry.
- **Rate limit per install or IP:** the `LIMITER` binding (Cloudflare documents a 10 s or 60 s period, counted per Cloudflare location and eventually consistent). It's keyed on a SHA-256 of project + install id, or project + IP when there's no install id. Default: 10 reports a minute per key. Over the limit: `429` with `Retry-After: 60`. No D1 write is made for a rate-limited request.
- **Per-issue storage cap:** after `EVENTS_PER_ISSUE_PER_DAY` (default 100) stored events in a day, more events for that issue only increase its counters: no event row, no R2 object. The counts stay exact.
- **Sampling:** `SAMPLE_RATE` per project (default 1.0) applies only to *storing* events beyond the first 10 per issue per day. Counting is never sampled. SDK-side sampling (`sampleRate`, Electron's `rateLimit: true`) is recommended in the README for large audiences.
- **Daily budget:** `DAILY_EVENTS` (default 2,000 stored events) and `DAILY_R2_MB` (default 100). Reaching either sets the day's budget row to full. After that, every request costs 2 D1 reads and no writes, and gets `429` plus `Retry-After` until 00:00 UTC, and `X-Sentry-Rate-Limits` for `error`/`default`. The turned-away count is kept by writing 1 in 100 refusals with weight 100, so it's an estimate, and it's labelled as one.
- **Storage cap:** `R2_CAP_GB` (default 8, under the free 10 GB) is checked against a running total in D1. Past it, events are still recorded, but minidumps are not kept, and each one is counted in `dumps_not_kept`. The cron then deletes the oldest minidumps first.
- **What we can't stop:** every request, even a refused one, counts toward the account's 100,000 Worker requests a day, **shared with your other Workers**. A crash loop in an app that ignores `429` (Electron's `crashReporter` does; it uploads each crash once and has an optional 1-per-hour limit) could use a share of that. Defenses:
  - Electron's `rateLimit: true`;
  - Sentry SDKs, which honor `429` and stop until midnight;
  - optionally, a Cloudflare WAF rate-limiting rule on a custom domain, which runs before the Worker and doesn't count as a Worker request (whether the free plan includes one is to be confirmed).

  The README states this risk plainly.

### Privacy

- **No IP addresses are stored.** The IP is used only, hashed and in memory, as a rate-limit key. A Sentry `user.ip_address` (including `{{auto}}`) is removed, as are `request.headers` cookies and auth headers. `KEEP_IP=true` exists for people who want it, and is off by default.
- **Scrubbing,** before anything is written to D1:
  - user home paths in frames, messages and extras (`C:\Users\<name>\`, `/Users/<name>/`, `/home/<name>/`) become `~/`;
  - the OS user name, if an SDK sent it, is removed;
  - keys that look like secrets (`password`, `token`, `secret`, `authorization`, `cookie`, `api_key`) are masked.

  Extra patterns can be set per project.
- **Raw bodies and minidumps in R2 are not scrubbed,** because the Worker can't parse them in time. A minidump holds stack memory, which can include anything the app had in memory. The README says this, and retention is shorter for them.
- **Retention:** minidumps and raw bodies 30 days (`RETENTION_DUMPS_DAYS`), events 90 days (`RETENTION_EVENTS_DAYS`). Issues and daily counts are kept until deleted. The cron deletes expired data in small batches.
- **`forget <install-id>`:** deletes every event and attachment for that install hash, for erasure requests.
- **GDPR note** (in the README, not legal advice):
  - You, the developer, are the controller of this data.
  - Crash reports can be personal data: install ids, paths, memory in minidumps.
  - Say in your app's privacy notice that crash reports are sent and kept for 30/90 days, consider asking before sending (both Electron and Sentry SDKs can start reporting after consent), and use `forget` for erasure requests.
  - Data stays in your own Cloudflare account. D1 and R2 location hints can keep it in the EU.

### Integration with perchlight-updates

Release names already match, because both use the app's version. With an optional `UPDATES_DB` binding to the updates server's D1 database (same account, read-only use), each release's crash counts show its channel, state and rollout %. A new issue or regression alert then reads, for example, "first seen in 1.4.0 (beta, rollout 10%)", plus the `perchlight-updates pull` command to run if you want. Nothing is pulled automatically. If the binding isn't set, everything else works the same.

### Config

- **`vars`:**

  | Var | Default |
  |---|---|
  | `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM` | |
  | `WEBHOOK_FORMAT` | `json` |
  | `ALERTS_PER_HOUR` | `10` |
  | `DAILY_SUMMARY` | `false` |
  | `DAILY_EVENTS` | `2000` |
  | `DAILY_R2_MB` | `100` |
  | `R2_CAP_GB` | `8` |
  | `D1_CAP_GB` | `4` |
  | `MAX_UPLOAD_MB` | `20` |
  | `INLINE_DECOMPRESS_MAX` | `1048576` |
  | `EVENTS_PER_ISSUE_PER_DAY` | `100` |
  | `RATE_PER_MINUTE` | `10` |
  | `RETENTION_EVENTS_DAYS` | `90` |
  | `RETENTION_DUMPS_DAYS` | `30` |
  | `KEEP_IP` | `false` |
  | `SESSIONS` | `off` |
- **Per project, in D1:** `SAMPLE_RATE`, in-app rules, extra scrub patterns.
- **Secrets:** `ADMIN_TOKEN`, `WEBHOOK_URL`, `STATUS_PASSWORD` (issue page).
- **Bindings:** `DB`, `DUMPS`, `EMAIL`, `LIMITER`, optional `UPDATES_DB`.
- **A bad setting never stops ingest.** The default is used instead and the problem is listed by `GET /api/status`, as in guard.

### Edge cases

- **A crash at startup in every launch** (a crash loop): the per-install rate limit and the per-issue cap keep it to counters. One new-issue alert is sent, not one per crash.
- **Two reports creating the same new issue at once:** the issue insert is `INSERT … ON CONFLICT(project_id, fingerprint) DO UPDATE`, and the `alerts` uniqueness makes only one alert go out.
- **Email or webhook failing:** the alert row records the error, and the hourly cron retries up to 3 times. `test-alert` says exactly what's missing (no verified address, binding missing, sender not on a routing domain).
- **A minidump without a release** (an app that didn't set `_version`): the release is shown as "unknown", never guessed. Regression logic skips it, and the issue page says why.
- **A body that can't be decompressed or parsed:** `400`. The event is stored under "Unreadable reports (reason)" with the first 64 KB of the raw body in R2 (within budget), and counted.
- **A wrong or switched-off key:** `403`, counted in `rejected_key` without storing the body, so a typo in a DSN shows up on the usage screen rather than looking like "no crashes".
- **The Worker running long on an unusually large event:** the 10 ms limit "has some built-in flexibility" for occasional overruns (Cloudflare's docs), but not for regular ones. Event items over 256 KB are stored raw and marked pending, rather than parsed inline.
- **Clock and day boundaries:** all days are UTC, matching the free plan's daily reset.
- **The CLI processing the same report twice** (two machines): posting a result re-checks `state = 'pending'`, so the second gets `409` and changes nothing.

### Footprint on the free plan

Estimates, to be measured during the build (guard's first estimate was too low, so these are rounded up):

| Resource | Per stored event | At the default daily budget (2,000 stored events) | Free limit | Share |
|---|---|---|---|---|
| Worker requests | 1 | about 2,000 + 24 (cron) | 100,000/day (shared, account-wide) | about 2% |
| CPU | under 2 ms (JSON event), under 3 ms (minidump: store + read fields) | | 10 ms/request | |
| D1 rows written | about 10 (event, issue, issue-day, usage, with index writes) | about 20,000 | 100,000/day | about 20% |
| D1 rows read | about 5 | about 10,000, plus screens | 5,000,000/day | under 1% |
| R2 Class A (writes) | 1 per raw body or attachment | at most about 2,000/day, about 60,000/month | 1,000,000/month | about 6% |
| R2 Class B (reads) | 0 at ingest; 1 per CLI download | small | 10,000,000/month | under 1% |
| R2 storage | | at most 100 MB/day × 30 days ≈ 3 GB, hard cap 8 GB | 10 GB | at most 80% (cap) |
| D1 storage | about 10–60 KB per event | about 90 days × 2,000 × 30 KB ≈ 5.4 GB worst case | 5 GB | **too high**; see below |

D1 storage at the worst case is over the free 5 GB. So events keep at most 64 KB of exception and 16 KB of extra data. The default budget is sized so that a typical 10 KB event makes 90 days ≈ 1.8 GB. A D1 storage cap check (`D1_CAP_GB`, default 4) then shortens event retention automatically and says so. Counters and issues are tiny. Workers Free requests are the one resource shared with your other Workers. That is why the defaults stay around 2% of them and the README explains how to lower them.

**R2 needs a payment method on file** to be turned on, even though use inside the free tier costs nothing. The README says this up front. Without R2, the tool runs in events-only mode: minidumps are refused with a counted `507`, and everything else works. (Open question 2.)

## Testing

- **Unit tests** (vitest):
  - Crashpad multipart parsing (gzip and plain, fields before the file, unknown fields);
  - Sentry envelope parsing (with and without `length`, every item type, auth by header, query and envelope `dsn`, gzip and deflate, br refused);
  - DSN parsing with a path prefix;
  - stack-string parsers (V8, Rust panic, .NET/Unity, Godot);
  - fingerprinting and message normalization;
  - semver and non-semver release order;
  - scrubbing (Windows, macOS and Linux home paths; secret keys);
  - `X-Sentry-Rate-Limits` formatting.
- **Integration tests** with `@cloudflare/vitest-pool-workers` (local D1 and R2):
  - full ingest for each route;
  - new issue, then the same issue, then resolve, then an older release (no reopen), then a newer release (regression, one alert);
  - two concurrent new-issue reports (one alert);
  - per-issue cap, daily budget and `429`, the storage cap;
  - unreadable reports kept and counted;
  - wrong keys counted;
  - CLI result posting and regrouping, double-processing `409`;
  - retention clean-up, `forget`, test-alert with a fake `send_email` and a fake webhook.
- **Recorded fixtures:** real requests captured, free and local, with `wrangler dev`:
  - a small Electron app calling `process.crash()` with `crashReporter`, and again with `@sentry/electron`;
  - a small Rust program with the `sentry` crate panicking;
  - a Godot 4 project with `sentry-godot`.

  This settles the unconfirmed points below (field order, chunked uploads, compression, which endpoint sentry-native uses).
- **End-to-end, local and free:** the Electron app's crash appears in `issues`, `process` with `minidump-stackwalk` gives a crashing module, and the new-issue email reaches a fake mailer.
- **Not tested, because it costs money or needs things we don't have:**
  - Real R2 on a deployed account needs a payment method on file. It's free inside the limits, but it's the user's card, so this is done with the user or left to them. The local tests use Miniflare's R2.
  - Signed macOS builds (Apple developer account, $99 a year).
  - Console SDKs (dev kits).
  - Unity: Unity Personal is free but heavy to automate. It's tested once by hand if the user wants, otherwise "documented, not tested".
  - Workers Paid behaviour.
  - Behaviour at real crash-storm volumes.

## Open questions

All answered by the user on 2026-11-10:

1. **Sentry compatibility scope:** resolved. Error events and minidump attachments only; every other item type is counted, discarded and rate-limited for 24 hours. Sessions are not in v0.1.
2. **Minidumps and R2:** resolved. Minidumps are in v0.1 (R2, plus the local CLI `process` with `minidump-stackwalk`). Events-only must still work when R2 isn't bound, and it does: crash uploads get a counted `507`, Sentry events still count, and an envelope's minidump is counted as not kept.
3. **Default budgets:** resolved. Kept as proposed: 2,000 stored events a day, 100 MB of R2 a day, an 8 GB R2 cap, minidumps 30 days, events 90 days.
4. **perchlight-updates link:** resolved. Yes, as an optional `UPDATES_DB` binding; the tool works the same without it.
5. **Issue page:** resolved. Not in v0.1; moved to Out of scope. The Perchlight desktop screens and CLI `show` cover it.
6. **First real user:** resolved. Ravenburst, later, as a separate step.
7. **To confirm during the build (free):** see [What the build found](#what-the-build-found).

## What the build found

Checked on 2026-11-10 with a real Electron 45.2.3 app, `@sentry/node` 11.10.0 and `@sentry/electron` 8.4.0 against `wrangler dev` (Windows 11):

- **Crashpad's field order: confirmed.** Text fields come first, sorted by name, and the minidump is the last part, so reading only the start of the body works. Uploads are **chunked** (`Transfer-Encoding: chunked`, no `Content-Length`) and gzip-compressed. Crashpad also adds `product`, `version` (Electron's version, not the app's) and `guid` to the query string. The app records the response body as the report id (`getUploadedReports()`).
- **Which SDKs compress: partly confirmed.** `@sentry/node` gzips bodies over 32 KB; `@sentry/electron` sent its minidump envelope gzipped. Neither used br or zstd.
- **`@sentry/node` 11 sends `span` items, not `transaction`s.** Both are discarded and rate-limited. The SDK honored `X-Sentry-Rate-Limits`: the second span never arrived, and its client report said why.
- **Gzip bodies arriving still compressed: confirmed under `wrangler dev` only.** Production isn't confirmed. The Worker checks the gzip magic bytes rather than trusting the header, so both cases work, and `GET /api/status` (`gzipBodies`) says which one happened on your deployment.
- **CPU: measured in V8 (Node 24), not on Cloudflare.** About 0.9 ms per Sentry error event (a 17 KB envelope) and 0.8 ms per gzip Crashpad upload (105 KB), for parsing, scrubbing and fingerprinting. D1 and R2 calls are I/O.
- **D1 rows, measured in the tests** (index writes included): a repeat Sentry error writes 14 rows and reads 21 (3 of those writes claim its event_id); a new issue writes 30 (with its alert); a new crash upload writes 32; a refusal reads about 3 and writes only the first of its kind per day, then 1 in 100. The hourly job reads about 12 rows a run however many events are stored (partial index `events_raw`, migration 0002), and stays under 45 subrequests.
- **Rate Limiting binding on Workers Free: not confirmed.** It's left commented out in `wrangler.jsonc` so the Deploy button can't fail on it; the per-isolate fallback plus the daily budget apply.
- **Not confirmed:** Electron's symbol server with `minidump-stackwalk` (the CLI has `--electron-symbols` for `symbols.electronjs.org`); whether sentry-native's Crashpad backend posts to `/minidump/` or `/envelope/` (both work); a WAF rate-limiting rule on a free zone; the Rust `sentry` crate, `sentry-godot` and `sentry-unity` (no builds here). `minidump-stackwalk`'s `--json` fields were checked against its documented schema, but the real tool wasn't run in this build; the round trip is tested with a stand-in that prints the same JSON.

Changes from the design above:

- Discarded item types are counted in their own table (`discarded_days`) instead of a JSON column in `usage_days`, so the Perchlight screen can show them.
- Raw bodies are always kept exactly as received (for Crashpad uploads, the whole multipart body) and the CLI takes the minidump out. Each attachment row records where it is inside the raw body.
- The Crashpad `guid` is used as the install id when the app doesn't set `install_id`. It's stored only as a hash, like every install id.
- Sentry's `server_name`, `contexts.device.name` (machine names often contain a person's name) and `user.email` are dropped, as well as the IP address and user name.
- Over budget, `X-Sentry-Rate-Limits` names every category (an empty list), since everything is refused until midnight anyway.
- After an independent review: the key is checked before any body is inflated or parsed (an envelope's DSN is read from its first line only), and envelopes that inflate past 4 MB are kept raw for the CLI. Wrong keys, size and encoding refusals are sampled like the `429`s (first per kind per day exact, then 1 in 100), so `rejected_key`, `rejected_size` and `refused_encoding` are estimates too. A resent event (same `event_id`) is counted and stored once, even when copies arrive together (`seen_events`, migration 0003). An envelope too large to inflate in the Worker is read from its first 4 MB; if more follows, the report stays pending for the CLI. `process --retry-failed` and `project set --rotate-key` were added. Minidumps not stored because of the per-issue cap, sampling or the budget count in `dumps_not_kept`. The hourly job works within a 45-subrequest budget per run.

## Acceptance criteria

- An Electron app with only `crashReporter.start({ submitURL })` changed sends a crash. It appears as a pending native crash with the right release and process type, and the app records the returned report id.
- An app using `@sentry/electron`, the Rust `sentry` crate or `sentry-godot` with a DSN pointing here reports errors with no other change. Transactions and sessions are refused with `X-Sentry-Rate-Limits` and counted.
- 50 identical errors make 1 issue with a count of 50 and send 1 alert.
- Resolving an issue in 1.2.0, then an event from 1.1.0: no reopen. Then an event from 1.3.0: the issue is reopened as a regression and 1 alert is sent.
- `process` with `minidump-stackwalk` turns a pending minidump into a stack trace and regroups it. A corrupt minidump lands in "couldn't process", visibly.
- A crash loop from one install stays within the per-install rate limit and the per-issue cap. Over the daily budget, the Worker answers `429` with no D1 writes, apart from the sampled counter.
- An unreadable body, a wrong key and an over-budget refusal each show up as a count on the usage screen. None is silently dropped.
- Stored events contain no IP address and no home-directory user names.
- Everything above runs on the Workers Free plan within the stated footprint (measured, and the numbers in this document corrected).

## Sources (checked 2026-11-10)

- Electron `crashReporter` API docs (electronjs.org/docs/latest/api/crash-reporter): fields, gzip default, extra limits, response body as report id.
- Sentry developer docs (develop.sentry.dev): envelopes; envelope items; transport, authentication, compression and rate-limiting pages.
- Sentry docs: native minidump endpoint (`upload_file_minidump`, `sentry[...]` fields, compression, 40 MB limit); Electron `SentryMinidump` integration (sends minidumps to the envelope endpoint); Unity native support; Godot SDK.
- Cloudflare docs: Workers limits (10 ms CPU, I/O not counted, flexibility for occasional overruns, 5 cron triggers, 128 MB memory); Rate Limiting binding.
- rust-minidump's `minidump-stackwalk` README (install, `--symbols-url`, `--json` stable since 0.9.6).
- Not primary: Bugsnag's write-up on Electron minidump processing times. Not found in primary docs: Crashpad's multipart field order, sentry-native's upload endpoint, Electron symbol archive format, free-plan availability of the Rate Limiting binding.
