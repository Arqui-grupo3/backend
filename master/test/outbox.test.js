const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { migrate } = require('../ledger');
const outbox = require('../outbox');

if (!process.env.TEST_DATABASE_URL) throw Error('Define TEST_DATABASE_URL de pruebas');

const start = new Date('2030-01-01T12:00:00Z');
const at = (ms) => new Date(+start + ms);
const clock = (ms) => () => at(ms);
const STATE_MACHINE_ARN = 'arn:aws:states:us-east-2:088674918891:stateMachine:EnergyShark-SellerSwapSaga';

async function fixture(t) {
  const schema = 'outbox_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await pool.query(`CREATE TABLE events(id UUID PRIMARY KEY,idpk TEXT UNIQUE NOT NULL,msg_id UUID,type TEXT NOT NULL,cycle_id TEXT,package_body JSONB,received_at TIMESTAMPTZ NOT NULL,seq BIGSERIAL);
    CREATE TABLE api_audit(id UUID PRIMARY KEY,idpk TEXT,msg_id UUID,type TEXT,cycle_id TEXT,reason TEXT,details JSONB,received_at TIMESTAMPTZ,seq BIGSERIAL);`);
  await migrate(pool);
  return pool;
}

async function inTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const offerMessage = (extra = {}) => ({
  type: 'offer',
  cycleId: 'cycle-A',
  data: { offerId: 'REE-cycle-A-offer', quantity: 10, pricePerEnergy: 3 },
  aggregateKey: 'REE-cycle-A-offer',
  deadlineAt: at(20 * 60_000),
  now: start,
  ...extra
});

const rowsOf = async (pool) => (await pool.query('SELECT * FROM outbox ORDER BY seq')).rows;

test('una transacción revertida no deja fila en el outbox', async (t) => {
  const pool = await fixture(t);
  await assert.rejects(inTransaction(pool, async (client) => {
    await outbox.enqueue(client, offerMessage());
    throw new Error('falla después del cambio de estado');
  }));
  assert.equal((await rowsOf(pool)).length, 0);
});

test('publica el envelope registrado, con su idpk y msgId, y marca la fila publicada', async (t) => {
  const pool = await fixture(t);
  const queued = await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage()));
  const published = [];
  assert.equal(await outbox.runOnce(pool, { amqp: async (row) => published.push(row.payload) }, { now: clock(1_000) }), 1);
  assert.equal(published.length, 1);
  assert.deepEqual(published[0], {
    idpk: queued.idpk,
    msgId: queued.msgId,
    type: 'offer',
    timestamp: start.toISOString(),
    cycleId: 'cycle-A',
    data: { offerId: 'REE-cycle-A-offer', quantity: 10, pricePerEnergy: 3 }
  });
  assert.notEqual(queued.idpk, queued.msgId);
  const [row] = await rowsOf(pool);
  assert.equal(row.status, 'published');
  assert.equal(row.attempts, 1);
  assert.equal(+row.published_at, +at(1_000));
});

test('una falla transitoria deja la fila pendiente y el reintento publica el mismo mensaje', async (t) => {
  const pool = await fixture(t);
  await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage()));
  const sent = [];
  const failing = { amqp: async (row) => { sent.push(row.payload.msgId); throw new Error('connector respondió 503'); } };
  await outbox.runOnce(pool, failing, { now: clock(0), random: () => 0 });
  let [row] = await rowsOf(pool);
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts, 1);
  assert.equal(row.last_error, 'connector respondió 503');
  assert.equal(+row.next_attempt_at, +at(500));
  assert.equal(await outbox.runOnce(pool, failing, { now: clock(499) }), 0);
  await outbox.runOnce(pool, { amqp: async (r) => sent.push(r.payload.msgId) }, { now: clock(500) });
  [row] = await rowsOf(pool);
  assert.equal(row.status, 'published');
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
});

test('el backoff crece desde 1 s hasta un tope de 10 s', () => {
  assert.equal(outbox.backoffMs(0, () => 1), 1_000);
  assert.equal(outbox.backoffMs(1, () => 1), 2_000);
  assert.equal(outbox.backoffMs(3, () => 1), 8_000);
  assert.equal(outbox.backoffMs(10, () => 1), 10_000);
  assert.equal(outbox.backoffMs(10, () => 0), 5_000);
});

test('una falla permanente deja la fila en failed y no se reintenta', async (t) => {
  const pool = await fixture(t);
  await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage()));
  await outbox.runOnce(pool, { amqp: async () => { throw new outbox.PermanentError('connector rechazó el mensaje'); } }, { now: clock(0) });
  const [row] = await rowsOf(pool);
  assert.equal(row.status, 'failed');
  assert.equal(await outbox.runOnce(pool, { amqp: async () => assert.fail('no debe reintentar') }, { now: clock(60_000) }), 0);
});

test('dos relays concurrentes publican cada fila exactamente una vez', async (t) => {
  const pool = await fixture(t);
  await inTransaction(pool, async (client) => {
    for (let i = 0; i < 20; i++) {
      await outbox.enqueue(client, { type: 'offer-updated', cycleId: 'cycle-A', data: { offerId: `o-${i}`, remaining: i }, now: start });
    }
  });
  const published = [];
  const slow = { amqp: async (row) => { await new Promise((r) => setTimeout(r, 5)); published.push(row.payload.msgId); } };
  await Promise.all([
    outbox.runOnce(pool, slow, { now: clock(0), batchSize: 20 }),
    outbox.runOnce(pool, slow, { now: clock(0), batchSize: 20 }),
    outbox.runOnce(pool, slow, { now: clock(0), batchSize: 20 })
  ]);
  assert.equal(published.length, 20);
  assert.equal(new Set(published).size, 20);
  assert.ok((await rowsOf(pool)).every((row) => row.status === 'published'));
});

test('dentro de un mismo agregado no sale un mensaje mientras el anterior siga pendiente', async (t) => {
  const pool = await fixture(t);
  await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage()));
  await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage({
    type: 'offer-updated', data: { offerId: 'REE-cycle-A-offer', remaining: 4, pricePerEnergy: 3 }
  })));
  const order = [];
  await outbox.runOnce(pool, { amqp: async () => { throw new Error('broker caído'); } }, { now: clock(0), random: () => 0 });
  assert.equal(await outbox.runOnce(pool, { amqp: async (row) => order.push(row.payload.type) }, { now: clock(100) }), 0);
  assert.deepEqual(order, []);
  await outbox.runOnce(pool, { amqp: async (row) => order.push(row.payload.type) }, { now: clock(500) });
  await outbox.runOnce(pool, { amqp: async (row) => order.push(row.payload.type) }, { now: clock(500) });
  assert.deepEqual(order, ['offer', 'offer-updated']);
});

test('una fila con su deadline vencido queda expired y no se publica', async (t) => {
  const pool = await fixture(t);
  await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage()));
  assert.equal(await outbox.runOnce(pool, { amqp: async () => assert.fail('no debe publicar') }, { now: clock(20 * 60_000) }), 0);
  const [row] = await rowsOf(pool);
  assert.equal(row.status, 'expired');
});

test('StartExecution usa el idpk como nombre y un reenvío no encola una segunda saga', async (t) => {
  const pool = await fixture(t);
  const idpk = randomUUID();
  const sagaStart = { kind: 'start-execution', idpk, stateMachineArn: STATE_MACHINE_ARN, input: { bidIdpk: idpk }, cycleId: 'cycle-A', now: start };
  const first = await inTransaction(pool, (client) => outbox.enqueue(client, sagaStart));
  const second = await inTransaction(pool, (client) => outbox.enqueue(client, sagaStart));
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal((await rowsOf(pool)).length, 1);
  const commands = [];
  const sfn = { send: async (command) => { commands.push(command.input); } };
  await outbox.runOnce(pool, { 'start-execution': outbox.startExecutionHandler(sfn) }, { now: clock(0) });
  assert.deepEqual(commands, [{ stateMachineArn: STATE_MACHINE_ARN, name: idpk, input: JSON.stringify({ bidIdpk: idpk }) }]);
  assert.equal((await rowsOf(pool))[0].status, 'published');
});

test('ExecutionAlreadyExists cuenta como publicada y un error de validación de AWS como permanente', async (t) => {
  const pool = await fixture(t);
  const existing = randomUUID();
  const invalid = randomUUID();
  await inTransaction(pool, async (client) => {
    await outbox.enqueue(client, { kind: 'start-execution', idpk: existing, stateMachineArn: STATE_MACHINE_ARN, input: {}, now: start });
    await outbox.enqueue(client, { kind: 'start-execution', idpk: invalid, stateMachineArn: 'arn:malo', input: {}, now: start });
  });
  const sfn = {
    send: async (command) => {
      const err = new Error('simulado');
      err.name = command.input.name === existing ? 'ExecutionAlreadyExists' : 'InvalidArn';
      throw err;
    }
  };
  await outbox.runOnce(pool, { 'start-execution': outbox.startExecutionHandler(sfn) }, { now: clock(0) });
  const statuses = Object.fromEntries((await rowsOf(pool)).map((row) => [row.idpk, row.status]));
  assert.deepEqual(statuses, { [existing]: 'published', [invalid]: 'failed' });
});

test('el handler del connector distingue 400 permanente de 503 transitorio', async (t) => {
  const pool = await fixture(t);
  await inTransaction(pool, async (client) => {
    await outbox.enqueue(client, { type: 'negotiation-report', cycleId: 'cycle-A', routingKey: 'central', data: { budgetBalance: 1, energyBalance: 2 }, aggregateKey: 'report-A', now: start });
    await outbox.enqueue(client, { type: 'offer', cycleId: 'cycle-A', data: { offerId: 'x', quantity: 1, pricePerEnergy: 1 }, aggregateKey: 'offer-x', now: start });
  });
  const bodies = [];
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push({ url, body });
    return body.type === 'offer'
      ? new Response('{"error":"campo invalido"}', { status: 400 })
      : new Response('{"error":"Channel closed"}', { status: 503 });
  };
  await outbox.runOnce(pool, { amqp: outbox.connectorHandler('http://connector:3001', { fetchFn }) }, { now: clock(0) });
  assert.equal(bodies[0].url, 'http://connector:3001/publish');
  assert.equal(bodies[0].body.routingKey, 'central');
  assert.equal(bodies[1].body.routingKey, null);
  const statuses = Object.fromEntries((await rowsOf(pool)).map((row) => [row.payload.type, row.status]));
  assert.deepEqual(statuses, { 'negotiation-report': 'pending', offer: 'failed' });
});

test('getLag entrega la edad de la fila pendiente más antigua', async (t) => {
  const pool = await fixture(t);
  assert.deepEqual(await outbox.getLag(pool, at(0)), { pending: 0, failed: 0, oldestPendingAgeMs: 0 });
  await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage()));
  await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage({ aggregateKey: 'otra', now: at(10_000) })));
  assert.deepEqual(await outbox.getLag(pool, at(30_000)), { pending: 2, failed: 0, oldestPendingAgeMs: 30_000 });
});

test('getLag cuenta las fallidas y no considera publicadas, fallidas ni expiradas para la edad', async (t) => {
  const pool = await fixture(t);
  for (const [key, ms] of [['publicada', 0], ['fallida', 1_000], ['expirada', 2_000], ['pendiente', 20_000]]) {
    await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage({ aggregateKey: key, now: at(ms) })));
  }
  await pool.query(`UPDATE outbox SET status = CASE aggregate_key
    WHEN 'publicada' THEN 'published' WHEN 'fallida' THEN 'failed' WHEN 'expirada' THEN 'expired' ELSE status END`);
  assert.deepEqual(await outbox.getLag(pool, at(30_000)), { pending: 1, failed: 1, oldestPendingAgeMs: 10_000 });
});

test('startLagReporter mide al arrancar y deja de medir con stop', async (t) => {
  const pool = await fixture(t);
  await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage()));
  const samples = [];
  let resolveFirst;
  const first = new Promise((r) => { resolveFirst = r; });
  const reporter = outbox.startLagReporter(pool, {
    record: (lag) => { samples.push(lag); resolveFirst(); },
    intervalMs: 60_000,
    now: clock(5_000),
    onError: (err) => assert.fail(err.message)
  });
  await first;
  reporter.stop();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(samples, [{ pending: 1, failed: 0, oldestPendingAgeMs: 5_000 }]);
});

test('startLagReporter informa el error y sigue vivo si la consulta falla', async (t) => {
  const pool = await fixture(t);
  const errors = [];
  let resolveError;
  const failed = new Promise((r) => { resolveError = r; });
  await pool.query('DROP TABLE outbox');
  const reporter = outbox.startLagReporter(pool, {
    record: () => assert.fail('no debe registrar sin tabla'),
    intervalMs: 60_000,
    onError: (err) => { errors.push(err.message); resolveError(); }
  });
  await failed;
  reporter.stop();
  assert.match(errors[0], /outbox/);
});

const DAY = 24 * 60 * 60_000;

async function insertAged(pool, status, ageDays) {
  const { seq } = await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage({ aggregateKey: randomUUID() })));
  await pool.query('UPDATE outbox SET status = $2, published_at = $3 WHERE seq = $1', [seq, status, new Date(+start - ageDays * DAY)]);
  return String(seq);
}

test('pruneOutbox borra solo las published de más de 14 días', async (t) => {
  const pool = await fixture(t);
  const old = await insertAged(pool, 'published', 15);
  const recent = await insertAged(pool, 'published', 13);
  const pending = await insertAged(pool, 'pending', 30);
  const failed = await insertAged(pool, 'failed', 30);
  const expired = await insertAged(pool, 'expired', 30);
  assert.equal(await outbox.pruneOutbox(pool, start), 1);
  const ids = (await rowsOf(pool)).map((r) => String(r.seq)).sort();
  assert.deepEqual(ids, [recent, pending, failed, expired].sort());
  assert.ok(!ids.includes(old));
});

test('startOutboxPruner poda al arrancar y stop detiene el intervalo', async (t) => {
  const pool = await fixture(t);
  await insertAged(pool, 'published', 15);
  const pruner = outbox.startOutboxPruner(pool, { intervalMs: 20, now: clock(0), onError: assert.fail });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await rowsOf(pool)).length, 0);
  pruner.stop();
  await new Promise((r) => setTimeout(r, 50));
  await insertAged(pool, 'published', 15);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await rowsOf(pool)).length, 1);
});

test('startOutboxPruner informa el error si la consulta falla', async (t) => {
  const pool = await fixture(t);
  const errors = [];
  let resolveError;
  const failed = new Promise((r) => { resolveError = r; });
  await pool.query('DROP TABLE outbox');
  const pruner = outbox.startOutboxPruner(pool, {
    intervalMs: 60_000,
    onError: (err) => { errors.push(err.message); resolveError(); }
  });
  await failed;
  pruner.stop();
  assert.match(errors[0], /outbox/);
});

test('el relay despierta con NOTIFY al hacer commit y se detiene limpio', async (t) => {
  const pool = await fixture(t);
  const published = [];
  let resolvePublished;
  const done = new Promise((r) => { resolvePublished = r; });
  const relay = outbox.startRelay(pool, { amqp: async (row) => { published.push(row.payload.msgId); resolvePublished(); } }, { enabled: true, intervalMs: 60_000, now: clock(0) });
  await new Promise((r) => setTimeout(r, 100));
  const queued = await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage()));
  await done;
  await relay.stop();
  assert.deepEqual(published, [queued.msgId]);
});

test('con enabled false el relay no publica nada', async (t) => {
  const pool = await fixture(t);
  await inTransaction(pool, (client) => outbox.enqueue(client, offerMessage()));
  const relay = outbox.startRelay(pool, { amqp: async () => assert.fail('no debe publicar') }, { enabled: false });
  await new Promise((r) => setTimeout(r, 50));
  await relay.stop();
  assert.equal((await rowsOf(pool))[0].status, 'pending');
});
