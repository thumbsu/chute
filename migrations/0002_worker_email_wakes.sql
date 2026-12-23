CREATE TABLE IF NOT EXISTS worker_email_wakes (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  pending_seq INTEGER,
  sending_nonce TEXT,
  lease_until INTEGER,
  last_sent_at INTEGER NOT NULL DEFAULT 0,
  last_ticket_seq INTEGER NOT NULL DEFAULT 0
);
