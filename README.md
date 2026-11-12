# perchlight-crashes

[![CI](https://github.com/matpitts13/perchlight-crashes/actions/workflows/ci.yml/badge.svg)](https://github.com/matpitts13/perchlight-crashes/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/matpitts13/perchlight-crashes)

**A free, self-hosted crash and error collector for desktop apps and games, on your own Cloudflare account.** Electron's built-in `crashReporter` and the Sentry SDKs (`@sentry/electron`, the Rust `sentry` crate, `sentry-godot`, `sentry-unity`) send to it unchanged: you only change the upload URL or the DSN. It groups reports into issues, counts them per release and per day, spots regressions, and sends one email or webhook per new issue, not one per crash.

It replaces a crash-reporting subscription (Sentry, BugSplat, Backtrace, Bugsnag), priced by event volume, for a small product that needs to know which crash is new, which release it came in, how often it happens and whether a fix worked. Your users' crash data stays in your account. It runs on Cloudflare Workers, D1 and R2, and a typical indie app fits inside the free plans.

Part of [Perchlight](https://github.com/matpitts13/perchlight), a free toolkit for running a product on Cloudflare.

## What it does

- **Electron `crashReporter` drop-in.** Point `submitURL` here; nothing else in the app changes. Native crashes from the main process, renderers and the GPU process arrive with the app's version, the process type and your extra fields. The app records the server's report id.
- **Sentry SDK drop-in.** Error events and minidump attachments, from the envelope endpoint (and the older store endpoint). Gzip and deflate bodies.
- **A simple JSON format** for a few lines of your own code (a Tauri panic hook, Unity's `logMessageReceived`, a Godot logger). Stack traces as text are parsed for JavaScript, Rust panics, .NET/Unity and Godot.
- **Issues:** grouped by the top in-app frames (line numbers left out, so a rebuild doesn't split an issue), or by a normalized message when there are no frames. A Sentry SDK's own `fingerprint` is honored. Merge two issues by hand and future reports follow.
- **Regressions:** resolve an issue in 1.2.0; a report from 1.1.0 is counted but doesn't reopen it; one from 1.3.0 reopens it and alerts once.
- **Alerts, once per issue:** new issue, and regression. Email to your own verified address (free) and/or a Discord, Slack, ntfy or JSON webhook. At most 10 an hour; the rest arrive as one digest.
- **Minidumps:** kept in R2 exactly as uploaded, and turned into stack traces on your machine by `perchlight-crashes process` with Mozilla's `minidump-stackwalk` and your symbols ([why](docs/adr/0001-symbolication-outside-the-worker.md)). Until then they show up, and alert, as "Native crash, not processed yet".
- **Nothing dropped silently:** wrong keys, over-budget and rate-limited reports, unreadable bodies, Sentry item types it doesn't collect, and minidumps it couldn't keep are each counted on the usage screen.
- **Privacy by default:** no IP addresses, home-directory paths and user names scrubbed, retention limits, and `forget` for erasure requests.
- **Optional link to [perchlight-updates](https://github.com/matpitts13/perchlight-updates):** each release's channel and rollout next to its crashes, and in alerts.
- **Screens for the [Perchlight desktop app](https://github.com/matpitts13/perchlight)**, with **Resolve** and **Ignore**.

## What it costs

Nothing, inside the free plans, at the default budget of 2,000 stored reports a day:

| | Per report | At 2,000 stored a day | Free plan | Share |
|---|---|---|---|---|
| Worker requests | 1 | about 2,000, plus 24 for the hourly job | 100,000 a day, **shared with your other Workers** | about 2% |
| CPU | about 0.9 ms (an error event), 0.8 ms (a gzip Electron upload) | | 10 ms a request | |
| D1 rows written | 14 for a repeat Sentry error; 30 for a new issue; 32 for a new crash upload | about 28,000 | 100,000 a day | about 28% |
| D1 rows read | about 21 | about 42,000, plus about 300 for the hourly job, plus screens | 5,000,000 a day | under 1% |
| R2 writes (Class A) | 1 per minidump or attachment | at most 2,000 a day | 1,000,000 a month | about 6% |
| R2 storage | | at most 100 MB a day, kept 30 days; hard cap 8 GB | 10 GB | at most 80% |
| D1 storage | 10-80 KB per stored event | about 1.8 GB at 10 KB events over 90 days | 5 GB | capped at 4 GB |

The D1 numbers were measured in the test suite; the CPU numbers in Node's V8 (the engine Workers use), not on Cloudflare. A refusal (a wrong key, too large, unsupported compression, over budget, rate limited) costs one D1 read for the key check, and nothing is inflated or parsed before it. Refusals are counted exactly the first time of each kind per day for each real project (all unknown project ids share one count), per Worker instance, then 1 in 100 with weight 100, so those counters are estimates. The hourly job reads about 12 rows and makes under 10 subrequests a run, however many events are stored (measured in the tests), and never more than 45 subrequests (Free allows 50); what doesn't fit waits for the next run.

**R2 needs a payment method on file** before Cloudflare lets you turn it on, even though staying inside the free tier costs nothing. Without R2, delete the `r2_buckets` block in `wrangler.jsonc`: errors still work, and minidump uploads are refused with a counted `507`.

**What it can't stop:** every request, even a refused one, counts toward the 100,000 Worker requests a day that all your Workers share. Sentry SDKs obey the `429` and stop until midnight UTC. Electron's `crashReporter` uploads each crash once; set `rateLimit: true` in it for a large audience (one upload an hour per user).

## Set up

### One click

Click **Deploy to Cloudflare** above. Cloudflare copies this repo to your GitHub account, creates the D1 database and R2 bucket, applies the migrations and deploys. Its setup page asks for `ADMIN_TOKEN`: use a long random string (`openssl rand -hex 32`; under 16 characters is refused) and keep it safe. Leave `WEBHOOK_URL` empty unless you want one. Then set `ALERT_EMAIL_TO` and `ALERT_EMAIL_FROM` in your copy's `wrangler.jsonc`.

### By hand

You need Node 22+ and a Cloudflare account (with R2 turned on, for minidumps).

```sh
git clone https://github.com/matpitts13/perchlight-crashes
cd perchlight-crashes
npm install
npx wrangler login
# edit wrangler.jsonc: ALERT_EMAIL_TO, ALERT_EMAIL_FROM
npm run deploy                       # creates the database and bucket, applies migrations, deploys
npx wrangler secret put ADMIN_TOKEN  # a long random string
```

### Email (recommended)

Turn on Email Routing on one of your domains (Cloudflare dashboard → your domain → **Email** → **Email Routing**), and add and verify your own address under **Destination addresses**. Alerts go from an address on that domain to that verified address.

### Make a project

```sh
export PERCHLIGHT_CRASHES_URL=https://perchlight-crashes.<your-account>.workers.dev
export PERCHLIGHT_CRASHES_TOKEN=<your ADMIN_TOKEN>

node cli/perchlight-crashes.mjs project create "My App"
node cli/perchlight-crashes.mjs test-alert
```

It prints a Sentry DSN, an Electron `submitURL` and a JSON report URL. The key in them isn't a secret (it ships inside your app); it only says which project a report belongs to. One deployment serves several apps.

## Point your app at it

**Electron, crashReporter only** (native crashes):

```js
const { app, crashReporter } = require("electron");
crashReporter.start({
  submitURL: "https://crashes.example.com/api/1/minidump/?sentry_key=<key>",
  // optional: a random id you store in userData, never anything personal
  globalExtra: { install_id: installId },
});
```

The release is your app's version (`app.getVersion()`), sent by Electron. Without `install_id`, Crashpad's own per-install id is used; both are stored only as hashes.

**Electron, `@sentry/electron`** (JavaScript errors and native crashes): `Sentry.init({ dsn: "https://<key>@crashes.example.com/1", release: "my-app@" + app.getVersion() })`.

**Tauri / Rust:** the official `sentry` crate with the DSN; its default panic integration turns panics into events.

**Godot 4:** the official `sentry-godot` SDK with the DSN (script errors, and native crashes on Windows and Linux).

**Unity:** the official `sentry-unity` SDK with the DSN, or post from `Application.logMessageReceived` to the JSON URL.

**Your own code** (the JSON format, at most 256 KB):

```js
process.on("uncaughtException", (err) => {
  fetch("https://crashes.example.com/api/1/report/?sentry_key=<key>", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: err.message, type: err.name, stack: err.stack, release: app.getVersion(), platform: "electron", install_id: installId }),
  });
});
```

Fields: `message`, `type`, `stack` (text, or a list of `{ function, module | file, line, in_app }`, crashing frame first), `release`, `platform`, `install_id`, `level`, `environment`, `os`, `process_type`, `extra`.

**Sentry SDKs send more than errors.** Sessions, transactions, spans, replays, profiles and logs are counted and discarded, and the response tells the SDK to stop sending them for 24 hours (`X-Sentry-Rate-Limits`), so they don't use up your Worker requests. You can also turn them off in the SDK (for example `tracesSampleRate: 0`).

## Get stack traces for native crashes

```sh
cargo install minidump-stackwalk          # Mozilla's tool, once
node cli/perchlight-crashes.mjs process --symbols ./symbols
node cli/perchlight-crashes.mjs process --electron-symbols   # also Electron's own symbol server
```

`process` downloads each pending report, takes the minidump out, runs `minidump-stackwalk --json` and posts the crash reason, the crashing thread's frames and the module list back. The report moves to the issue its frames group into, and the new-issue alert logic runs again. Symbols are Breakpad `.sym` files (made from PDB, dSYM or ELF debug info with `dump_syms` in your build), or a symbol server with `--symbols-url`. Without symbols you still get the crash reason, the crashing module and offsets, which is usually enough to tell your native addon from a GPU driver. A minidump that can't be read lands in "Native crash, couldn't process (reason)", never lost; one bad report never stops the run, but a setup problem (no `minidump-stackwalk`, a server error) stops it without marking anything failed. `process --retry-failed` puts failed reports whose minidump is still stored back in the queue, for example after you add symbols.

## Day to day

```sh
node cli/perchlight-crashes.mjs issues                    # unresolved, newest first
node cli/perchlight-crashes.mjs show 12                   # counts per release, latest stack trace
node cli/perchlight-crashes.mjs resolve 12                # resolved in its latest release
node cli/perchlight-crashes.mjs resolve 12 --release 1.4.1
node cli/perchlight-crashes.mjs ignore 13                 # keeps counting, no alerts
node cli/perchlight-crashes.mjs merge 14 12               # 14 into 12
node cli/perchlight-crashes.mjs usage                     # daily counts, including what was refused
node cli/perchlight-crashes.mjs status                    # settings problems, budget, storage
node cli/perchlight-crashes.mjs forget <install-id>       # an erasure request
```

**Release order:** releases are compared as semver after removing a `name@` prefix (`my-app@1.2.3`). A release that isn't semver counts as newer if it was first seen after the resolve. Reports with no release never reopen an issue.

## Limits

- **Size:** uploads over `MAX_UPLOAD_MB` (20) get `413`; JSON reports over 256 KB and Sentry event items over 1 MiB too.
- **Per install:** 10 reports a minute per install (or per IP without an install id), then `429` with `Retry-After: 60`. Without Cloudflare's Rate Limiting binding this is counted per Worker instance, so it catches a crash loop but isn't exact. The binding is commented out in `wrangler.jsonc` because whether the Free plan offers it isn't confirmed; try uncommenting it.
- **One sender can use up the day.** The install id is chosen by the app, so someone who copies your public key out of the app can send a new id with every report, and the per-install limit won't stop them. The daily budget will: they can fill it, after which real reports get `429` until 00:00 UTC (your other Workers aren't affected beyond the requests themselves). If that happens: rotate the project's key (`project set <id> --rotate-key`; the old key is refused from then on, so ship a release with the new DSN) or switch the project off (`--active off`), lower `DAILY_EVENTS`, or add a Cloudflare WAF rate-limiting rule on a custom domain (whether the free plan includes one isn't confirmed).
- **Per issue:** after 100 stored reports in a day, more are counted only (no stored event, no R2 object). Counts stay exact.
- **Daily budget:** 2,000 stored reports and 100 MB of R2 a day. Past it, every report gets `429` until 00:00 UTC, and Sentry SDKs stop until then.
- **Storage caps:** past `R2_CAP_GB` (8) minidumps aren't kept (and are counted), and the hourly job deletes the oldest. Past `D1_CAP_GB` (4) the oldest events are deleted early, and `status` says so.

## Privacy

- No IP addresses are stored (`KEEP_IP=true` if you want them). A Sentry `user.ip_address`, user name and email, and the machine's name are removed.
- Before anything is written to D1, home-directory paths (`C:\Users\<name>\`, `/Users/<name>/`, `/home/<name>/`) become `~/`, the user name found in them is removed wherever else it appears, and values under keys like `password`, `token`, `secret`, `authorization`, `cookie` and `api_key` are masked. Add your own patterns per project (`PATCH /api/projects/:id` with `scrub_patterns`).
- **Minidumps and raw bodies in R2 are not scrubbed**: the Worker never parses them. A minidump holds stack memory, which can include anything your app had in memory. That's why they're kept for 30 days, events for 90.
- `forget <install-id>` deletes every stored event and file for that install.

**GDPR (not legal advice):** you, the developer, are the controller of this data. Crash reports can be personal data (install ids, paths, memory in minidumps). Say in your app's privacy notice that crash reports are sent and kept for 30/90 days, consider asking before sending (both Electron and the Sentry SDKs can start after consent), and use `forget` for erasure requests. The data stays in your Cloudflare account; D1 and R2 location hints can keep it in the EU.

## Settings

`vars` in `wrangler.jsonc`:

| Setting | Default | |
|---|---|---|
| `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM` | | your verified address; an address on your Email Routing domain |
| `WEBHOOK_FORMAT` | `json` | `discord`, `slack`, `ntfy` or `json` (with the `WEBHOOK_URL` secret) |
| `ALERTS_PER_HOUR` | `10` | the rest arrive as one digest |
| `DAILY_SUMMARY`, `SUMMARY_HOUR` | `false`, `8` | one message a day with yesterday's counts, at this hour UTC |
| `DAILY_EVENTS`, `DAILY_R2_MB` | `2000`, `100` | the daily budget, for all projects |
| `R2_CAP_GB`, `D1_CAP_GB` | `8`, `4` | storage caps |
| `MAX_UPLOAD_MB` | `20` | largest upload |
| `INLINE_DECOMPRESS_MAX` | `1048576` | larger compressed Sentry envelopes are stored and read by `process` |
| `EVENTS_PER_ISSUE_PER_DAY` | `100` | stored reports per issue per day |
| `RATE_PER_MINUTE` | `10` | per install, without the Rate Limiting binding |
| `RETENTION_EVENTS_DAYS`, `RETENTION_DUMPS_DAYS` | `90`, `30` | |
| `KEEP_IP` | `false` | |

Per project (`project set`, or `PATCH /api/projects/:id`): `active`, `sample_rate` (applies to storing reports beyond the first 10 per issue per day; counting is never sampled), `in_app_rules` (strings that mark frames as not your code; prefix with `+` to mark them as yours) and `scrub_patterns`.

A bad setting never stops reports coming in: the default is used and `status` lists the problem.

## perchlight-updates link (optional)

Add a second D1 binding to `wrangler.jsonc` pointing at your perchlight-updates database (same account):

```jsonc
{ "binding": "UPDATES_DB", "database_name": "perchlight-updates", "database_id": "<its id>" }
```

Then `show` lists each release's channel, state and rollout, and alerts say, for example, "first seen in 1.4.0 (beta, live, rollout 10%)" with the `perchlight-updates pull` command to run if you want. Nothing is pulled automatically. Without the binding everything else works the same.

## Perchlight desktop app

[`perchlight/perchlight.json`](perchlight/perchlight.json) adds screens for issues (with **Resolve** and **Ignore**), events per release per day, recent events, minidumps waiting to be processed, alerts sent (with **Try again**), daily usage and what was refused, the daily budget, Sentry items not collected, and projects. Replace `YOUR-D1-DATABASE-ID` and import it.

## Tested, and not tested

- `npm test`: 112 tests: 107 against a local D1 and R2, and 5 that run the command-line tool against `wrangler dev`. They cover:
  - Crashpad multipart (plain and gzip, fields before the minidump, Sentry's `sentry[...]` fields, no release), Sentry envelopes (with and without item lengths; auth by header, query string and envelope `dsn`; gzip and deflate; br and zstd refused with `415`), the store endpoint, the JSON format, a path prefix
  - stack-text parsers (V8, Rust panics, .NET/Unity, Godot), fingerprints and message normalization, semver and non-semver release order
  - 50 identical errors making 1 issue and 1 alert; 6 concurrent reports for a new issue making 1 alert; resolve / older release / newer release; merge; ignore
  - claim-then-send alerts: a failed send releases its claim and the hourly job retries (failed after 3 tries); a dead claim recovered once; the hourly cap and digest; webhooks; the daily summary; the perchlight-updates link
  - the per-issue cap, sampling, the daily budget and its `429` (no writes but the counter), the per-install limit (in memory and with a `LIMITER` binding), the R2 and D1 caps, retention, `forget`, scrubbing, events-only mode without R2
  - admin auth, projects, `test-alert`, posting processed results (and `409` for a second or concurrent post), and the CLI's `process` → `show` → `attachment` round trip against `wrangler dev` with a stand-in for `minidump-stackwalk`
  - D1 rows read and written per report, and per hourly run (the numbers above)
  - fixes from an independent review: the key checked before anything is inflated (a gzip bomb with a wrong key costs nothing), refusal sampling, at most 10 learned user names per report, scrubbed module paths and failure reasons, no mentions in Discord/Slack, minidumps over the cap counted as not kept, the hourly job's subrequest budget, resent events counted and stored once (also when copies arrive at the same moment), key rotation, re-queuing failed reports, no orphaned R2 objects, digests that can't lose alerts, rate-limit eviction, and a `process` run that marks a corrupt report, a gzip bomb (capped at 512 MB inflated) or a hung `minidump-stackwalk` failed and carries on
- **End-to-end, free and local:** [`e2e/`](e2e) starts `wrangler dev` and runs a real Electron 45 app, `@sentry/node` 11 and `@sentry/electron` 8 against it (`cd e2e && npm install && npm run check`; 14 checks, all passing on 2026-11-10 on Windows 11). It confirmed that Crashpad writes its text fields (sorted by name) before the minidump and uploads chunked and gzip-compressed; that main-process and renderer crashes arrive with the right release and process type; that the app records the server's report id; that `@sentry/node` errors group (including a gzip-compressed one) and that the SDK stops sending spans after the first `X-Sentry-Rate-Limits`; and that `@sentry/electron`'s native crash arrives as a gzip envelope with a minidump attachment.
- **Not tested here:**
  - the real `minidump-stackwalk` (its JSON fields were checked against its documented schema; `e2e/` runs it if it's installed), and Electron's symbol server with it
  - the Rust `sentry` crate, `sentry-godot` and `sentry-unity` (no builds of them here), and which endpoint sentry-native's Crashpad backend uses (both exist)
  - macOS and Linux crash uploads, and signed macOS builds (an Apple developer account is $99 a year)
  - **production behaviour, left to you:** a deployed Worker with real R2 (R2 needs a payment method on file), whether production Workers deliver gzip bodies still compressed (both cases are handled; `status` shows `gzipBodies` once one arrives), whether the Rate Limiting binding works on the Free plan, a WAF rate-limiting rule on a free zone, real email delivery through Email Routing, CPU time on Cloudflare itself, and crash-storm volumes.

## Admin API

Everything the tool does goes through `/api/`, with `Authorization: Bearer <ADMIN_TOKEN>`:

| | |
|---|---|
| `GET /api/status`, `GET /api/usage?days=30` | settings problems, budget, storage; daily counts |
| `GET /api/projects`, `POST /api/projects`, `PATCH /api/projects/:id` | `{ name }`; `{ name?, active?, sample_rate?, in_app_rules?, scrub_patterns? }` |
| `GET /api/issues?project=&status=&limit=`, `GET /api/issues/:id` | |
| `POST /api/issues/:id/resolve`, `.../ignore`, `.../reopen` | `{ release? }` for resolve; `409` if it's not in a state that can change |
| `POST /api/issues/:id/merge` | `{ into }` |
| `GET /api/events/:id`, `GET /api/attachments/:id` | an attachment comes back inside its raw body, with headers saying how to get it out |
| `GET /api/minidumps`, `POST /api/events/:id/processed` | `{ minidump, event? }` or `{ failed: reason }`; `409` if already processed |
| `GET /api/alerts`, `POST /api/test-alert`, `POST /api/forget` | `{ install_id, project? }`; call again while `more` is true |

Ingest (no admin token): `POST /api/<project>/minidump/`, `/envelope/`, `/store/`, `/report/`.

Design notes: [docs/SDD.md](docs/SDD.md) and [docs/adr](docs/adr).

## License

MIT. See [LICENSE](LICENSE). Not affiliated with Cloudflare, Sentry, Electron or Mozilla.
