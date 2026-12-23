CREATE INDEX IF NOT EXISTS tickets_thread_created_at ON tickets(thread_id, created_at);
CREATE INDEX IF NOT EXISTS results_thread_created_at ON results(thread_id, created_at);
CREATE INDEX IF NOT EXISTS messages_thread_created_at ON messages(thread_id, created_at);
