-- Indexes so the hourly job and the alert allowance never scan whole tables.

-- Events that still have a raw body in R2, oldest first: retention and the
-- R2 cap read only these (without it, every hour read every old event).
CREATE INDEX events_raw ON events (received_at) WHERE raw_key IS NOT NULL;

-- "How many alerts went out this hour?" reads only this hour's sent alerts.
CREATE INDEX alerts_state_sent ON alerts (state, sent_at);
