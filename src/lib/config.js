// Reads the settings from the environment. A bad setting is reported (by
// GET /api/status), never fatal: the default is used for that one setting, so
// a typo in wrangler.jsonc can't stop reports coming in.

const truthy = (v) => String(v ?? "").toLowerCase() === "true";

const NUMBERS = {
  ALERTS_PER_HOUR: { dflt: 10, min: 1, max: 1000, int: true },
  SUMMARY_HOUR: { dflt: 8, min: 0, max: 23, int: true },
  DAILY_EVENTS: { dflt: 2000, min: 1, max: 1e7, int: true },
  DAILY_R2_MB: { dflt: 100, min: 0.001, max: 1e6 },
  R2_CAP_GB: { dflt: 8, min: 0, max: 1e5 },
  D1_CAP_GB: { dflt: 4, min: 0, max: 10 },
  MAX_UPLOAD_MB: { dflt: 20, min: 0.01, max: 95 },
  INLINE_DECOMPRESS_MAX: { dflt: 1048576, min: 1024, max: 16 * 1048576, int: true },
  EVENTS_PER_ISSUE_PER_DAY: { dflt: 100, min: 1, max: 1e6, int: true },
  RATE_PER_MINUTE: { dflt: 10, min: 1, max: 1e5, int: true },
  RETENTION_EVENTS_DAYS: { dflt: 90, min: 1, max: 3650, int: true },
  RETENTION_DUMPS_DAYS: { dflt: 30, min: 1, max: 3650, int: true },
};

/**
 * @returns {{ alertsPerHour: number, summaryHour: number, dailyEvents: number, dailyR2Bytes: number,
 *   r2CapBytes: number, d1CapBytes: number, maxUploadBytes: number, inlineDecompressMax: number,
 *   eventsPerIssuePerDay: number, ratePerMinute: number, retentionEventsDays: number, retentionDumpsDays: number,
 *   keepIp: boolean, dailySummary: boolean, email: { to: string, from: string } | null,
 *   webhook: { url: string, format: string } | null, problems: string[] }}
 */
export function readConfig(env) {
  const problems = [];
  const n = {};
  for (const [name, spec] of Object.entries(NUMBERS)) {
    const raw = env[name];
    if (raw === undefined || raw === "") {
      n[name] = spec.dflt;
      continue;
    }
    const v = Number(raw);
    if (!Number.isFinite(v) || v < spec.min || v > spec.max || (spec.int && !Number.isInteger(v))) {
      problems.push(`${name} "${raw}" should be ${spec.int ? "a whole number" : "a number"} from ${spec.min} to ${spec.max}; using ${spec.dflt}.`);
      n[name] = spec.dflt;
    } else n[name] = v;
  }
  const email = env.ALERT_EMAIL_TO && env.ALERT_EMAIL_FROM ? { to: env.ALERT_EMAIL_TO, from: env.ALERT_EMAIL_FROM } : null;
  if (Boolean(env.ALERT_EMAIL_TO) !== Boolean(env.ALERT_EMAIL_FROM)) problems.push("Email needs both ALERT_EMAIL_TO and ALERT_EMAIL_FROM.");
  const format = String(env.WEBHOOK_FORMAT ?? "json").toLowerCase();
  if (!["discord", "slack", "ntfy", "json"].includes(format)) problems.push(`WEBHOOK_FORMAT "${env.WEBHOOK_FORMAT}" should be discord, slack, ntfy or json; using json.`);
  const webhook = env.WEBHOOK_URL ? { url: env.WEBHOOK_URL, format: ["discord", "slack", "ntfy", "json"].includes(format) ? format : "json" } : null;
  if (!email && !webhook) problems.push("No alert channel is set up: set ALERT_EMAIL_TO and ALERT_EMAIL_FROM, or WEBHOOK_URL.");
  if (email && (!env.EMAIL || typeof env.EMAIL.send !== "function")) problems.push('Email is set up but the "EMAIL" send_email binding is missing from wrangler.jsonc.');
  if (!env.DUMPS) problems.push("No R2 bucket (DUMPS): running events-only. Minidump uploads are refused with 507 and counted.");

  const MB = 1024 * 1024;
  const GB = 1024 * MB;
  return {
    alertsPerHour: n.ALERTS_PER_HOUR,
    summaryHour: n.SUMMARY_HOUR,
    dailyEvents: n.DAILY_EVENTS,
    dailyR2Bytes: Math.round(n.DAILY_R2_MB * MB),
    r2CapBytes: Math.round(n.R2_CAP_GB * GB),
    d1CapBytes: Math.round(n.D1_CAP_GB * GB),
    maxUploadBytes: Math.round(n.MAX_UPLOAD_MB * MB),
    inlineDecompressMax: n.INLINE_DECOMPRESS_MAX,
    eventsPerIssuePerDay: n.EVENTS_PER_ISSUE_PER_DAY,
    ratePerMinute: n.RATE_PER_MINUTE,
    retentionEventsDays: n.RETENTION_EVENTS_DAYS,
    retentionDumpsDays: n.RETENTION_DUMPS_DAYS,
    keepIp: truthy(env.KEEP_IP),
    dailySummary: truthy(env.DAILY_SUMMARY),
    email,
    webhook,
    problems,
  };
}
