const { randomUUID } = require('node:crypto');
const { StartExecutionCommand } = require('@aws-sdk/client-sfn');

const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 10_000;
const PERMANENT_SFN_ERRORS = new Set([
  'InvalidArn', 'InvalidName', 'InvalidExecutionInput', 'StateMachineDoesNotExist', 'StateMachineDeleting', 'ValidationException'
]);

class PermanentError extends Error {}

function backoffMs(attempts, random = Math.random) {
  const ceiling = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempts);
  return Math.round(ceiling / 2 + random() * ceiling / 2);
}

async function enqueue(client, {
  kind = 'amqp',
  idpk = randomUUID(),
  type,
  data,
  cycleId,
  routingKey,
  stateMachineArn,
  input,
  aggregateKey,
  deadlineAt,
  priority = 100,
  now = new Date()
}) {
  const msgId = randomUUID();
  const payload = kind === 'amqp'
    ? { idpk, msgId, type, timestamp: now.toISOString(), cycleId, data }
    : { stateMachineArn, name: idpk, input };
  const { rows } = await client.query(
    `INSERT INTO outbox (idpk, msg_id, kind, routing_key, payload, aggregate_key, cycle_id, deadline_at, priority, next_attempt_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
     ON CONFLICT DO NOTHING
     RETURNING seq`,
    [idpk, msgId, kind, routingKey, payload, aggregateKey, cycleId, deadlineAt, priority, now]
  );
  if (!rows.length) return { duplicate: true, idpk };
  await client.query("SELECT pg_notify('outbox', '')");
  return { duplicate: false, seq: Number(rows[0].seq), idpk, msgId, payload };
}

async function expireOverdue(pool, now) {
  await pool.query(
    `UPDATE outbox SET status = 'expired', last_error = 'deadline vencido antes de publicar'
      WHERE seq IN (
        SELECT seq FROM outbox
         WHERE status = 'pending' AND deadline_at <= $1
         FOR UPDATE SKIP LOCKED)`,
    [now]
  );
}

async function runOnce(pool, handlers, { now = () => new Date(), batchSize = 50, random = Math.random } = {}) {
  await expireOverdue(pool, now());
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM outbox o
        WHERE o.status = 'pending' AND o.next_attempt_at <= $1
          AND (o.aggregate_key IS NULL OR NOT EXISTS (
                SELECT 1 FROM outbox p
                 WHERE p.status = 'pending' AND p.aggregate_key = o.aggregate_key AND p.seq < o.seq))
        ORDER BY o.priority, o.seq
        LIMIT $2
        FOR UPDATE SKIP LOCKED`,
      [now(), batchSize]
    );
    for (const row of rows) {
      try {
        await handlers[row.kind](row);
        await client.query(
          `UPDATE outbox SET status = 'published', published_at = $2, attempts = attempts + 1, last_error = NULL WHERE seq = $1`,
          [row.seq, now()]
        );
      } catch (err) {
        await client.query(
          `UPDATE outbox SET status = $2, attempts = attempts + 1, next_attempt_at = $3, last_error = $4 WHERE seq = $1`,
          [row.seq, err instanceof PermanentError ? 'failed' : 'pending',
            new Date(+now() + backoffMs(row.attempts, random)), err.message]
        );
      }
    }
    await client.query('COMMIT');
    return rows.length;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function connectorHandler(connectorUrl, { fetchFn = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  return async (row) => {
    const res = await fetchFn(`${connectorUrl}/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...row.payload, routingKey: row.routing_key }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (res.status === 400) throw new PermanentError(`connector rechazó el mensaje: ${await res.text()}`);
    if (!res.ok) throw new Error(`connector respondió ${res.status}`);
  };
}

function startExecutionHandler(sfnClient, { timeoutMs = 10_000 } = {}) {
  return async (row) => {
    const { stateMachineArn, name, input } = row.payload;
    try {
      await sfnClient.send(
        new StartExecutionCommand({ stateMachineArn, name, input: JSON.stringify(input) }),
        { abortSignal: AbortSignal.timeout(timeoutMs) }
      );
    } catch (err) {
      if (err.name === 'ExecutionAlreadyExists') return;
      if (PERMANENT_SFN_ERRORS.has(err.name)) throw new PermanentError(`${err.name}: ${err.message}`);
      throw err;
    }
  };
}

async function getLag(pool, now = new Date()) {
  const { rows: [row] } = await pool.query(
    `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
            count(*) FILTER (WHERE status = 'failed')::int AS failed,
            min(created_at) FILTER (WHERE status = 'pending') AS oldest
       FROM outbox`
  );
  return {
    pending: row.pending,
    failed: row.failed,
    oldestPendingAgeMs: row.oldest ? +now - +row.oldest : 0
  };
}

function startLagReporter(pool, { record, intervalMs = 15_000, now = () => new Date(), onError }) {
  const tick = async () => {
    try {
      record(await getLag(pool, now()));
    } catch (err) {
      onError(err);
    }
  };
  const timer = setInterval(tick, intervalMs);
  tick();
  return { stop: () => clearInterval(timer) };
}

const RETENTION_MS = 14 * 24 * 60 * 60_000;

async function pruneOutbox(pool, now = new Date()) {
  const { rowCount } = await pool.query(
    "DELETE FROM outbox WHERE status = 'published' AND published_at < $1",
    [new Date(+now - RETENTION_MS)]
  );
  return rowCount;
}

function startOutboxPruner(pool, { intervalMs = 60 * 60_000, now = () => new Date(), onError }) {
  const tick = async () => {
    try {
      await pruneOutbox(pool, now());
    } catch (err) {
      onError(err);
    }
  };
  const timer = setInterval(tick, intervalMs);
  tick();
  return { stop: () => clearInterval(timer) };
}

function startRelay(pool, handlers, {
  enabled,
  intervalMs = 1_000,
  batchSize = 50,
  now = () => new Date(),
  onError = (err) => console.error('[outbox] Error del relay:', err.message)
}) {
  if (!enabled) return { stop: async () => {}, wake: () => {} };
  let stopped = false;
  let running = false;
  let again = false;
  let listener;

  async function drain() {
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        while (!stopped && await runOnce(pool, handlers, { now, batchSize }) > 0);
      } while (again && !stopped);
    } catch (err) {
      onError(err);
    } finally {
      running = false;
    }
  }

  const timer = setInterval(drain, intervalMs);
  const listening = pool.connect().then(async (client) => {
    listener = client;
    client.on('notification', drain);
    client.on('error', onError);
    await client.query('LISTEN outbox');
  });
  drain();

  return {
    wake: drain,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await listening;
      await listener.query('UNLISTEN outbox');
      listener.release();
    }
  };
}

module.exports = {
  PermanentError,
  backoffMs,
  enqueue,
  runOnce,
  connectorHandler,
  startExecutionHandler,
  getLag,
  startLagReporter,
  pruneOutbox,
  startOutboxPruner,
  startRelay
};
