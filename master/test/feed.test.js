const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const { Pool } = require('pg');
const { migrate } = require('../ledger');
const feed = require('../feed');

if (!process.env.TEST_DATABASE_URL) throw Error('Define TEST_DATABASE_URL de pruebas');

const SECRET = 'secreto-de-prueba';

async function fixture(t) {
  const schema = 'feed_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  const closing = [];
  t.after(async () => {
    for (const close of closing) await close();
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await pool.query(`CREATE TABLE events(id UUID PRIMARY KEY,idpk TEXT UNIQUE NOT NULL,msg_id UUID,type TEXT NOT NULL,cycle_id TEXT,package_body JSONB,received_at TIMESTAMPTZ NOT NULL,seq BIGSERIAL);
    CREATE TABLE api_audit(id UUID PRIMARY KEY,idpk TEXT,msg_id UUID,type TEXT,cycle_id TEXT,reason TEXT,details JSONB,received_at TIMESTAMPTZ,seq BIGSERIAL);`);
  await migrate(pool);
  return { pool, schema, closing };
}

const feedRows = async (pool) => (await pool.query('SELECT kind, type, cycle_id, ref, data FROM feed_events ORDER BY seq')).rows;
const publish = (pool, type) => pool.query("SELECT feed_publish('alert', $1, NULL, NULL, '{}'::jsonb)", [type]);

function fakeResponse() {
  const chunks = [];
  return {
    chunks,
    write(chunk) { chunks.push(chunk); },
    ids: () => chunks.filter((c) => c.startsWith('id: ')).map((c) => Number(c.split('\n')[0].slice(4))),
    types: () => chunks.filter((c) => c.startsWith('id: ')).map((c) => JSON.parse(c.split('\n')[2].slice(6)).type)
  };
}

async function startHub({ pool, closing }, options = {}) {
  const hub = feed.createFeedHub(pool, { onError: (err) => assert.fail(err.message), ...options });
  await hub.start();
  closing.push(() => hub.stop());
  return hub;
}

test('el ticket firmado vale 60 s y se rechaza vencido, alterado o con otro secreto', () => {
  const now = Date.parse('2030-01-01T12:00:00Z');
  const ticket = feed.issueTicket(SECRET, 'auth0|operador', now);
  assert.equal(feed.verifyTicket(SECRET, ticket, now + 59_999).sub, 'auth0|operador');
  assert.equal(feed.verifyTicket(SECRET, ticket, now + 60_000), null);
  assert.equal(feed.verifyTicket('otro-secreto', ticket, now), null);
  const [payload, signature] = ticket.split('.');
  const forged = Buffer.from(JSON.stringify({ sub: 'x', exp: now + 999_999, nonce: 'n' })).toString('base64url');
  assert.equal(feed.verifyTicket(SECRET, `${forged}.${signature}`, now), null);
  assert.equal(feed.verifyTicket(SECRET, payload, now), null);
  assert.equal(feed.verifyTicket(SECRET, undefined, now), null);
});

test('los triggers llevan al feed ofertas, eventos de wallet, bids y transiciones de saga', async (t) => {
  const { pool } = await fixture(t);
  await pool.query(`INSERT INTO market_feed (msg_id, type, cycle_id, city_id, offer_id, payload)
    VALUES ('m1', 'offer', 'c1', 'HGW', 'HGW-c1-offer', '{"data":{"offerId":"HGW-c1-offer","quantity":10}}')`);
  await pool.query(`INSERT INTO events (id, idpk, type, cycle_id, package_body, received_at)
    VALUES ($1, 'w1', 'swap-settled', 'c1', '{"swapId":"sw-1"}', now()), ($2, 't1', 'transfer', 'c1', '{}', now())`, [randomUUID(), randomUUID()]);
  await pool.query(`INSERT INTO seller_offers (offer_id, cycle_id, total_quantity, price_per_energy) VALUES ('REE-c1-offer', 'c1', 50, 300)`);
  const bidIdpk = randomUUID();
  await pool.query(`INSERT INTO seller_bids (idpk, offer_id, cycle_id, buyer_city_id, requested_quantity, price_per_energy, status)
    VALUES ($1, 'REE-c1-offer', 'c1', 'HGW', 10, 300, 'reserved')`, [bidIdpk]);
  await pool.query(`UPDATE seller_bids SET status = 'reserved', updated_at = now() WHERE idpk = $1`, [bidIdpk]);
  await pool.query(`UPDATE seller_bids SET status = 'settled' WHERE idpk = $1`, [bidIdpk]);
  await pool.query(`INSERT INTO buyer_cycles (cycle_id, deficit_kwh, last_bid_at, closes_at) VALUES ('c1', 20, now(), now())`);
  await pool.query(`INSERT INTO buyer_bids (idpk, cycle_id, offer_id, seller_city_id, quantity, price_per_energy, status)
    VALUES ($1, 'c1', 'HGW-c1-offer', 'HGW', 10, 250, 'sent')`, [randomUUID()]);
  await pool.query(`INSERT INTO saga_runs (idpk, role, cycle_id, status) VALUES ('s1', 'seller', 'c1', 'running')`);
  await pool.query(`UPDATE saga_runs SET status = 'compensated', reason = 'SWAP_EXPIRED' WHERE idpk = 's1'`);

  const rows = await feedRows(pool);
  assert.deepEqual(rows.map((r) => [r.kind, r.type]), [
    ['market', 'offer'],
    ['wallet', 'swap-settled'],
    ['bid-received', 'reserved'],
    ['bid-received', 'settled'],
    ['bid-sent', 'sent'],
    ['saga', 'running'],
    ['saga', 'compensated']
  ]);
  assert.deepEqual(rows[0].data, { cityId: 'HGW', offerId: 'HGW-c1-offer', data: { offerId: 'HGW-c1-offer', quantity: 10 } });
  assert.equal(rows[1].ref, 'sw-1');
  assert.equal(rows[3].ref, bidIdpk);
  assert.equal(rows[6].data.reason, 'SWAP_EXPIRED');
});

test('un cliente recibe los eventos nuevos en orden, con id, tipo de evento y heartbeat', async (t) => {
  const ctx = await fixture(t);
  const { pool } = ctx;
  const hub = await startHub(ctx, { heartbeatMs: 20 });
  const res = fakeResponse();
  const unsubscribe = await hub.subscribe(res, null);
  await publish(pool, 'a');
  await publish(pool, 'b');
  await hub.drain();
  assert.deepEqual(res.types(), ['a', 'b']);
  assert.deepEqual(res.ids(), [1, 2]);
  assert.match(res.chunks.find((c) => c.startsWith('id: ')), /^id: 1\nevent: alert\ndata: \{/);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(res.chunks.includes(': ping\n\n'));
  unsubscribe();
  assert.equal(hub.clientCount(), 0);
});

test('al reconectar con Last-Event-ID recibe exactamente lo que se perdió', async (t) => {
  const ctx = await fixture(t);
  const { pool } = ctx;
  const hub = await startHub(ctx);
  const first = fakeResponse();
  const unsubscribe = await hub.subscribe(first, null);
  await publish(pool, 'a');
  await hub.drain();
  unsubscribe();
  const lastSeen = first.ids().at(-1);
  await publish(pool, 'b');
  await publish(pool, 'c');
  await hub.drain();
  const second = fakeResponse();
  await hub.subscribe(second, lastSeen);
  await publish(pool, 'd');
  await hub.drain();
  assert.deepEqual(second.types(), ['b', 'c', 'd']);
});

test('sin Last-Event-ID se entrega solo el historial reciente', async (t) => {
  const ctx = await fixture(t);
  const { pool } = ctx;
  for (let i = 0; i < 105; i++) await publish(pool, `e${i}`);
  const hub = await startHub(ctx);
  const res = fakeResponse();
  await hub.subscribe(res, null);
  assert.equal(res.ids().length, 100);
  assert.equal(res.ids()[0], 6);
});

test('ante un hueco en seq espera a que se llene y no entrega fuera de orden', async (t) => {
  const ctx = await fixture(t);
  const { pool } = ctx;
  let now = 0;
  const hub = await startHub(ctx, { now: () => now, gapWaitMs: 1_000 });
  const res = fakeResponse();
  await hub.subscribe(res, null);
  await pool.query("INSERT INTO feed_events (seq, kind, type, data) VALUES (2, 'alert', 'segundo', '{}')");
  await hub.drain();
  assert.deepEqual(res.types(), []);
  await pool.query("INSERT INTO feed_events (seq, kind, type, data) VALUES (1, 'alert', 'primero', '{}')");
  now = 500;
  await hub.drain();
  assert.deepEqual(res.types(), ['primero', 'segundo']);
});

test('un hueco que no se llena se salta pasado el tiempo de espera', async (t) => {
  const ctx = await fixture(t);
  const { pool } = ctx;
  let now = 0;
  const hub = await startHub(ctx, { now: () => now, gapWaitMs: 1_000 });
  const res = fakeResponse();
  await hub.subscribe(res, null);
  await pool.query("INSERT INTO feed_events (seq, kind, type, data) VALUES (3, 'alert', 'tercero', '{}')");
  await hub.drain();
  assert.deepEqual(res.types(), []);
  now = 1_000;
  await hub.drain();
  assert.deepEqual(res.types(), ['tercero']);
});

async function startServer(t, schema) {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const url = new URL(process.env.TEST_DATABASE_URL);
  let logs = '';
  const server = spawn(process.execPath, ['index.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env, REPORTS_ENABLED: 'false', NEW_RELIC_ENABLED: 'false', AUTH_REQUIRED: 'false', PORT: String(port),
      PGHOST: url.hostname, PGPORT: url.port, PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: url.pathname.slice(1), PGOPTIONS: `-c search_path=${schema}`,
      FEED_TICKET_SECRET: SECRET, ALERT_WEBHOOK_SECRET: 'alerta-secreta'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', (d) => { logs += d; });
  server.stderr.on('data', (d) => { logs += d; });
  t.after(async () => {
    if (server.exitCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(base + '/health')).ok) return base; } catch {}
    if (server.exitCode !== null) throw Error(logs);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Error('El servidor no inició: ' + logs);
}

async function readUntil(reader, predicate) {
  const decoder = new TextDecoder();
  let text = '';
  while (!predicate(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

test('HTTP: ticket, cabeceras SSE, Last-Event-ID inválido y alerta que llega al feed', async (t) => {
  const { schema } = await fixture(t);
  const base = await startServer(t, schema);

  assert.equal((await fetch(base + '/admin/feed')).status, 401);
  assert.equal((await fetch(base + '/admin/feed?ticket=basura')).status, 401);

  const { ticket, expiresInMs } = await (await fetch(base + '/admin/feed-ticket', { method: 'POST' })).json();
  assert.equal(expiresInMs, 60_000);
  assert.equal((await fetch(`${base}/admin/feed?ticket=${ticket}&lastEventId=abc`)).status, 400);

  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(`${base}/admin/feed?ticket=${ticket}`, { signal: controller.signal });
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  assert.equal(stream.headers.get('x-accel-buffering'), 'no');
  const reader = stream.body.getReader();
  assert.match(await readUntil(reader, (text) => text.includes('retry:')), /retry: 3000/);

  const wrong = await fetch(base + '/internal/alerts', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Alert-Secret': 'mala' }, body: '{}'
  });
  assert.equal(wrong.status, 401);
  const ok = await fetch(base + '/internal/alerts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Alert-Secret': 'alerta-secreta' },
    body: JSON.stringify({ title: 'Outbox con atraso', priority: 'CRITICAL', state: 'ACTIVATED', url: 'https://nr/issue/1' })
  });
  assert.equal(ok.status, 204);

  const text = await readUntil(reader, (s) => s.includes('event: alert'));
  const data = JSON.parse(text.split('\n').find((line) => line.startsWith('data: ')).slice(6));
  assert.equal(data.kind, 'alert');
  assert.equal(data.type, 'ACTIVATED');
  assert.deepEqual(data.data, { title: 'Outbox con atraso', priority: 'CRITICAL', state: 'ACTIVATED', url: 'https://nr/issue/1' });
});
