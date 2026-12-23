ALTER TABLE tickets ADD COLUMN waiting_question_id TEXT;
ALTER TABLE worker_email_wakes ADD COLUMN pending_reply_seq INTEGER;
ALTER TABLE worker_email_wakes ADD COLUMN last_reply_seq INTEGER NOT NULL DEFAULT 0;

CREATE TABLE ticket_replies (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  ticket_id    TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('question','answer')),
  question_id  TEXT REFERENCES ticket_replies(id) ON DELETE CASCADE,
  author_id    TEXT NOT NULL,
  source       TEXT NOT NULL,
  body         TEXT NOT NULL,
  idem_key     TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  UNIQUE (ticket_id, kind, author_id, source, idem_key),
  CHECK ((kind='question' AND question_id IS NULL) OR (kind='answer' AND question_id IS NOT NULL))
);
CREATE UNIQUE INDEX one_ticket_answer ON ticket_replies(question_id) WHERE kind='answer';
CREATE INDEX ticket_reply_lookup ON ticket_replies(ticket_id, seq);
