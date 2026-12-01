const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');

const TICKET_TTL_MS = 60_000;
const BATCH_SIZE = 500;
const GAP_WAIT_MS = 3_000;
const GAP_RETRY_MS = 500;
const HEARTBEAT_MS = 15_000;
const INITIAL_BACKLOG = 100;
const RETENTION_MS = 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;

function sign(secret, payload) {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

function issueTicket(secret, subject, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({
    sub: subject, exp: now + TICKET_TTL_MS, nonce: randomBytes(8).toString('hex')
  })).toString('base64url');
  return `${payload}.${sign(secret, payload)}`;
}

function verifyTicket(secret, ticket, now = Date.now()) {
  const [payload, signature] = String(ticket).split('.');
  if (!payload || !signature) return null;
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  return claims.exp > now ? claims : null;
}

function toMessage(row) {
  const body = {
    seq: Number(row.seq), kind: row.kind, type: row.type, cycleId: row.cycle_id,
    ref: row.ref, data: row.data, at: row.created_at
  };
  return `id: ${row.seq}\nevent: ${row.kind}\ndata: ${JSON.stringify(body)}\n\n`;
}

function createFeedHub(pool, { onError, now = () => Date.now(), gapWaitMs = GAP_WAIT_MS, heartbeatMs = HEARTBEAT_MS }) {
  const clients = new Set();
  let safeSeq = 0;
  let gapSince = null;
  let draining = null;
  let again = false;
  let retryTimer;
  let heartbeat;
  let prune;
  let listener;

  async function read(afterSeq, upToSeq) {
    const { rows } = await pool.query(
      `SELECT seq, kind, type, cycle_id, ref, data, created_at FROM feed_events
        WHERE seq > $1 AND ($2::bigint IS NULL OR seq <= $2)
        ORDER BY seq LIMIT $3`,
      [afterSeq, upToSeq, BATCH_SIZE]
    );
    return rows;
  }

  async function advance() {
    for (;;) {
      const rows = await read(safeSeq, null);
      for (const row of rows) {
        const seq = Number(row.seq);
        if (seq !== safeSeq + 1) {
          gapSince ??= now();
          if (now() - gapSince < gapWaitMs) {
            clearTimeout(retryTimer);
            retryTimer = setTimeout(drain, GAP_RETRY_MS);
            return;
          }
        }
        gapSince = null;
        safeSeq = seq;
        for (const client of clients) client.push(row);
      }
      if (rows.length < BATCH_SIZE) return;
    }
  }

  function drain() {
    if (draining) {
      again = true;
      return draining;
    }
    draining = (async () => {
      try {
        do {
          again = false;
          await advance();
        } while (again);
      } catch (err) {
        onError(err);
      } finally {
        draining = null;
      }
    })();
    return draining;
  }

  async function start() {
    const { rows: [row] } = await pool.query('SELECT coalesce(max(seq), 0) AS seq FROM feed_events');
    safeSeq = Number(row.seq);
    listener = await pool.connect();
    listener.on('notification', drain);
    listener.on('error', onError);
    await listener.query('LISTEN feed');
    heartbeat = setInterval(() => { for (const client of clients) client.ping(); }, heartbeatMs);
    prune = setInterval(() => {
      pool.query('DELETE FROM feed_events WHERE created_at < $1', [new Date(now() - RETENTION_MS)]).catch(onError);
    }, PRUNE_EVERY_MS);
  }

  async function subscribe(res, lastEventId) {
    const client = {
      last: lastEventId === null ? Math.max(0, safeSeq - INITIAL_BACKLOG) : lastEventId,
      ready: false,
      queue: [],
      send(row) {
        const seq = Number(row.seq);
        if (seq <= client.last) return;
        client.last = seq;
        res.write(toMessage(row));
      },
      push(row) {
        if (client.ready) client.send(row);
        else client.queue.push(row);
      },
      ping() { res.write(': ping\n\n'); }
    };
    clients.add(client);
    for (;;) {
      const rows = await read(client.last, safeSeq);
      rows.forEach(client.send);
      if (rows.length < BATCH_SIZE) break;
    }
    client.ready = true;
    client.queue.forEach(client.send);
    client.queue = [];
    return () => clients.delete(client);
  }

  async function stop() {
    clearTimeout(retryTimer);
    clearInterval(heartbeat);
    clearInterval(prune);
    await listener.query('UNLISTEN feed');
    listener.release();
  }

  return { start, stop, subscribe, drain, clientCount: () => clients.size };
}

module.exports = { TICKET_TTL_MS, issueTicket, verifyTicket, toMessage, createFeedHub };
