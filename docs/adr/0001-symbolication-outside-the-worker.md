# ADR 0001: Minidumps are stored by the Worker and turned into stack traces on your machine

**Date:** 2026-11-10
**Status:** Accepted

## Context

A native crash arrives as a minidump: a snapshot of the crashed process's threads, registers and some stack memory. Turning it into function names means walking each thread's stack with the modules' unwind information and looking up symbols, from symbol files that are often hundreds of megabytes. Sentry does this in a separate service (Symbolicator) fed by debug-file uploads.

On the Workers Free plan a request gets 10 ms of CPU. One published account (Bugsnag's write-up, not a primary source) measured an Electron minidump at about 20 ms without symbols and 14 s with them. Electron's uploads are also gzip-compressed by default, and inflating a multi-megabyte body is CPU too.

The approved scope (open question 2) puts minidumps in v0.1, and the tool must still work events-only when R2 isn't bound.

## Options considered

1. **Symbolicate in the Worker.** Pros: stack traces appear by themselves. Cons: far over 10 ms even without symbols; would need Workers Paid (and a symbol store and upload path); symbol files don't fit the Worker's memory either.
2. **A separate paid service** (a container, or Sentry's own). Pros: automatic. Cons: costs money every month, or sends your users' crash memory to someone else, which is what this tool exists to avoid.
3. **Store in the Worker, process on your machine.** The Worker keeps each upload in R2 exactly as received (still compressed), reads only the text fields at its start for the release and process type, and groups it as "Native crash, not processed yet". A command-line tool downloads pending reports, unpacks them, runs Mozilla's `minidump-stackwalk` with your symbols, and posts the frames back; the server regroups the event in one guarded D1 batch. Pros: fits 10 ms (measured at about 0.8 ms in V8 for a real 105 KB Electron upload); free; symbols never leave your machine; the crash still shows up and alerts at once. Cons: stack traces wait until you run `process`; you install one external tool.

## Decision

Option 3.

## Consequences

- Positive: every native crash is counted and alerted on at once, with its release and process type, before any processing.
- Positive: `process` can run anywhere you have symbols, including a scheduled CI job later, and a second machine processing the same report gets `409` and changes nothing.
- Positive: without R2 the rest still works; minidumps are refused or counted as not kept, never silently lost.
- Negative: grouping of native crashes is coarse until processed (one issue per release, process type and platform).
- Negative: raw bodies in R2 can't be scrubbed (the Worker never parses the minidump), so their retention is shorter (30 days) and the README says so.
- Follow-up: confirm Electron's symbol server works with `minidump-stackwalk --symbols-url`, and add a GitHub Actions example that runs `process` on a schedule.
