CREATE TABLE IF NOT EXISTS outbox (
  seq BIGSERIAL PRIMARY KEY,
  idpk TEXT NOT NULL,
  msg_id UUID NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('amqp', 'start-execution')),
  routing_key TEXT,
  payload JSONB NOT NULL,
  aggregate_key TEXT,
  cycle_id TEXT,
  deadline_at TIMESTAMPTZ,
  priority SMALLINT NOT NULL DEFAULT 100,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'failed', 'expired')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_outbox_start_execution ON outbox (idpk) WHERE kind = 'start-execution';
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox (priority, seq) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_outbox_pending_aggregate ON outbox (aggregate_key, seq) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_outbox_cycle ON outbox (cycle_id);
