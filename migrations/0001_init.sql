-- perchlight-crashes: projects, issues, events, counters, alerts.
-- Times are ISO 8601 UTC strings written by the Worker; days are YYYY-MM-DD (UTC).

-- One per app. id is the project id in the DSN; public_key ships inside the
-- app (not a secret). in_app_rules / scrub_patterns: JSON arrays of strings.
CREATE TABLE projects (
  id             INTEGER PRIMARY KEY,
  name           TEXT NOT NULL,
  public_key     TEXT NOT NULL UNIQUE,
  active         INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  sample_rate    REAL NOT NULL DEFAULT 1 CHECK (sample_rate > 0 AND sample_rate <= 1),
  in_app_rules   TEXT NOT NULL DEFAULT '[]',
  scrub_patterns TEXT NOT NULL DEFAULT '[]',
  created_at     TEXT NOT NULL
);

-- kind:   error | native | native-pending | native-failed | unreadable
-- status: unresolved | resolved | ignored | merged (into merged_into)
-- day / day_count: events seen today, for the per-issue storage cap.
-- seen_after_resolve: events from the resolved release or older since the resolve.
-- change_token: ties the statements of one guarded batch together.
CREATE TABLE issues (
  id                  INTEGER PRIMARY KEY,
  project_id          INTEGER NOT NULL REFERENCES projects (id),
  fingerprint         TEXT NOT NULL,
  title               TEXT NOT NULL,
  culprit             TEXT NOT NULL DEFAULT '',
  kind                TEXT NOT NULL CHECK (kind IN ('error', 'native', 'native-pending', 'native-failed', 'unreadable')),
  level               TEXT NOT NULL DEFAULT 'error',
  platform            TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'unresolved' CHECK (status IN ('unresolved', 'resolved', 'ignored', 'merged')),
  regressed           INTEGER NOT NULL DEFAULT 0 CHECK (regressed IN (0, 1)),
  merged_into         INTEGER,
  first_seen          TEXT NOT NULL,
  last_seen           TEXT NOT NULL,
  first_release       TEXT,
  last_release        TEXT,
  resolved_at         TEXT,
  resolved_in_release TEXT,
  seen_after_resolve  INTEGER NOT NULL DEFAULT 0,
  event_count         INTEGER NOT NULL DEFAULT 0,
  day                 TEXT,
  day_count           INTEGER NOT NULL DEFAULT 0,
  change_token        TEXT,
  UNIQUE (project_id, fingerprint)
);
CREATE INDEX issues_project_seen ON issues (project_id, last_seen);

-- After a merge, the merged issue's fingerprints point at the issue it went into.
CREATE TABLE fingerprint_map (
  project_id  INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  issue_id    INTEGER NOT NULL,
  PRIMARY KEY (project_id, fingerprint)
);

-- Events per issue per day per release ('' = unknown). Never sampled.
CREATE TABLE issue_days (
  issue_id INTEGER NOT NULL,
  day      TEXT NOT NULL,
  release  TEXT NOT NULL DEFAULT '',
  count    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (issue_id, day, release)
);

-- When each release was first seen, for releases that aren't semver.
CREATE TABLE project_releases (
  project_id INTEGER NOT NULL,
  release    TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  PRIMARY KEY (project_id, release)
);

-- Stored events (scrubbed). id is also the report id returned to Electron.
-- state: ok | pending (a minidump waiting for the CLI) | processed | failed | unreadable
CREATE TABLE events (
  id           TEXT PRIMARY KEY,
  issue_id     INTEGER NOT NULL,
  project_id   INTEGER NOT NULL,
  received_at  TEXT NOT NULL,
  release      TEXT NOT NULL DEFAULT '',
  environment  TEXT,
  platform     TEXT,
  os           TEXT,
  process_type TEXT,
  install_hash TEXT,
  title        TEXT NOT NULL DEFAULT '',
  exception    TEXT,
  extra        TEXT,
  raw_key      TEXT,
  raw_size     INTEGER NOT NULL DEFAULT 0,
  state        TEXT NOT NULL CHECK (state IN ('ok', 'pending', 'processed', 'failed', 'unreadable')),
  error        TEXT,
  change_token TEXT
);
CREATE INDEX events_issue ON events (issue_id, received_at);
CREATE INDEX events_received ON events (received_at);
CREATE INDEX events_install ON events (install_hash) WHERE install_hash IS NOT NULL;
CREATE INDEX events_pending ON events (project_id, received_at) WHERE state = 'pending';

-- Files that came with an event. The bytes are inside the event's raw body in
-- R2 (raw_key), exactly as received: container says how to get them out.
-- container: file | multipart (field `name`) | envelope (item number item_index)
-- encoding: '' | gzip | deflate (of the whole raw body)
CREATE TABLE attachments (
  id           INTEGER PRIMARY KEY,
  event_id     TEXT NOT NULL,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('minidump', 'log', 'other', 'raw')),
  r2_key       TEXT NOT NULL,
  size         INTEGER NOT NULL,
  container    TEXT NOT NULL CHECK (container IN ('file', 'multipart', 'envelope')),
  content_type TEXT NOT NULL DEFAULT '',
  encoding     TEXT NOT NULL DEFAULT '',
  item_index   INTEGER,
  created_at   TEXT NOT NULL,
  deleted_at   TEXT
);
CREATE INDEX attachments_event ON attachments (event_id);

-- Every alert. UNIQUE (issue_id, kind) is what makes "once per issue" hold
-- when two reports for a new issue arrive at the same moment.
-- kind:  new | regression:<release> | digest:<hour> | summary:<day> (issue_id 0)
-- state: queued -> sending (claimed) -> sent; a failed send goes back to retry
--        (failed after 3 tries); digested = sent inside a digest.
CREATE TABLE alerts (
  id         INTEGER PRIMARY KEY,
  issue_id   INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  state      TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sending', 'sent', 'retry', 'failed', 'digested')),
  subject    TEXT NOT NULL DEFAULT '',
  message    TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  sent_at    TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  channels   TEXT NOT NULL DEFAULT '',
  error      TEXT,
  claim      TEXT,
  UNIQUE (issue_id, kind)
);
CREATE INDEX alerts_state ON alerts (state, created_at);

-- Daily counters per project (project 0: reports for a project that doesn't
-- exist). *_est columns are estimates: 1 in 100 refusals is written, weight 100.
CREATE TABLE usage_days (
  day              TEXT NOT NULL,
  project_id       INTEGER NOT NULL,
  accepted         INTEGER NOT NULL DEFAULT 0,
  stored           INTEGER NOT NULL DEFAULT 0,
  over_budget_est  INTEGER NOT NULL DEFAULT 0,
  rate_limited_est INTEGER NOT NULL DEFAULT 0,
  rejected_key     INTEGER NOT NULL DEFAULT 0,
  rejected_size    INTEGER NOT NULL DEFAULT 0,
  refused_encoding INTEGER NOT NULL DEFAULT 0,
  unreadable       INTEGER NOT NULL DEFAULT 0,
  discarded        INTEGER NOT NULL DEFAULT 0,
  r2_bytes         INTEGER NOT NULL DEFAULT 0,
  dumps_not_kept   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, project_id)
);

-- Sentry item types counted and discarded (transaction, session, ...).
CREATE TABLE discarded_days (
  day        TEXT NOT NULL,
  project_id INTEGER NOT NULL,
  item_type  TEXT NOT NULL,
  count      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, project_id, item_type)
);

-- The daily budget, for all projects together. full = 1: refuse until 00:00 UTC.
CREATE TABLE budget_days (
  day      TEXT PRIMARY KEY,
  stored   INTEGER NOT NULL DEFAULT 0,
  r2_bytes INTEGER NOT NULL DEFAULT 0,
  full     INTEGER NOT NULL DEFAULT 0 CHECK (full IN (0, 1))
);

-- Small pieces of state: r2_bytes (running total in R2), gzip_bodies, d1_note.
CREATE TABLE state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- For the Perchlight desktop app's screens (it shows whole tables).
CREATE VIEW pending_minidumps AS
  SELECT e.id, e.project_id, e.received_at, e.release, e.platform, e.process_type, e.os,
         a.name AS file, a.size, e.issue_id
  FROM events e LEFT JOIN attachments a ON a.event_id = e.id AND a.kind IN ('minidump', 'raw') AND a.deleted_at IS NULL
  WHERE e.state = 'pending';

CREATE VIEW recent_events AS
  SELECT id, project_id, issue_id, received_at, release, platform, os, process_type, title, state, error
  FROM events ORDER BY received_at DESC LIMIT 500;
