-- Event ids chosen by Sentry SDKs, claimed before an event is counted, so a
-- resent event (two copies at once included) is counted once. Kept 2 days.
CREATE TABLE seen_events (
  id         TEXT PRIMARY KEY,
  token      TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX seen_events_created ON seen_events (created_at);