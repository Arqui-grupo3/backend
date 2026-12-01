CREATE INDEX IF NOT EXISTS idx_outbox_published ON outbox (published_at) WHERE status = 'published';
