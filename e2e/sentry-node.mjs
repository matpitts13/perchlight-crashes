// A real @sentry/node pointed at the local server: a transaction, an error, a
// large error (over 32 KB, which the SDK sends gzip-compressed), then another
// transaction, which the SDK should drop on its own after the server's
// X-Sentry-Rate-Limits.
import * as Sentry from "@sentry/node";

Sentry.init({ dsn: process.env.SENTRY_DSN, release: "e2e-node@2.0.0", environment: "e2e", tracesSampleRate: 1 });

// A transaction first: its response carries X-Sentry-Rate-Limits (24 hours
// for transactions), so the SDK should never send the second one.
Sentry.startSpan({ name: "e2e-transaction-1", op: "test" }, () => {});
await Sentry.flush(5000);

function deep(n) {
  if (n === 0) throw new Error("e2e boom from @sentry/node");
  return deep(n - 1);
}
try {
  deep(3);
} catch (e) {
  Sentry.captureException(e);
}
Sentry.captureException(new RangeError("e2e large event"), { extra: { blob: "x".repeat(60 * 1024) } });
await Sentry.flush(5000);

Sentry.startSpan({ name: "e2e-transaction-2", op: "test" }, () => {});
await Sentry.flush(5000);

process.stdout.write(`E2E_RESULT ${JSON.stringify({ done: true })}\n`);
