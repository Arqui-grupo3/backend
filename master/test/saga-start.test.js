const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { migrate } = require('../ledger');
const seller = require('../seller');
const config = require('../config');

if (!process.env.TEST_DATABASE_URL) throw Error('Define TEST_DATABASE_URL de pruebas');

const REJECTED_MESSAGES_DDL = `
  CREATE TABLE IF NOT EXISTS rejected_messages (
    id UUID PRIMARY KEY,
    idpk TEXT,
    msg_id TEXT,
    type TEXT,
    category TEXT NOT NULL CHECK (category IN ('DUPLICADO', 'DESCARTE', 'NACK')),
    reason TEXT NOT NULL,
    payload JSONB,
    received_at TIMESTAMPTZ NOT NULL,
    seq BIGSERIAL,
    raw_body TEXT,
    routing_key TEXT,
    detail TEXT,
    code INTEGER,
    response_status TEXT NOT NULL DEFAULT 'none',
    response_payload JSONB
  );
  CREATE INDEX IF NOT EXISTS idx_rejected_messages_idpk ON rejected_messages (idpk);
`;

const ARN = 'arn:aws:states:us-east-2:000000000000:stateMachine:EnergyShark-SellerSwapSaga';

async function fixture(t, { sagaEnabled = true, arn = ARN, relay = 'true' } = {}) {
  const schema = 'saga_start_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  const saved = { a: process.env.SELLER_SAGA_STATE_MACHINE_ARN, r: process.env.OUTBOX_RELAY_ENABLED };
  t.after(async () => {
    for (const [k, v] of [['SELLER_SAGA_STATE_MACHINE_ARN', saved.a], ['OUTBOX_RELAY_ENABLED', saved.r]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });
  await pool.query(`CREATE TABLE events(id UUID PRIMARY KEY,idpk TEXT UNIQUE NOT NULL,msg_id UUID,type TEXT NOT NULL,cycle_id TEXT,package_body JSONB,received_at TIMESTAMPTZ NOT NULL,seq BIGSERIAL);
    CREATE TABLE api_audit(id UUID PRIMARY KEY,idpk TEXT,msg_id UUID,type TEXT,cycle_id TEXT,reason TEXT,details JSONB,received_at TIMESTAMPTZ,seq BIGSERIAL);`);
  await migrate(pool);
  await pool.query(REJECTED_MESSAGES_DDL);
  if (arn) process.env.SELLER_SAGA_STATE_MACHINE_ARN = arn; else delete process.env.SELLER_SAGA_STATE_MACHINE_ARN;
  process.env.OUTBOX_RELAY_ENABLED = relay;
  if (sagaEnabled) await config.updateConfig(pool, { sagaEnabled: true });
  await config.freezeForCycle(pool, 'cycle-1');
  await seller.createSellerOffer(pool, { offerId: 'REE-cycle-1-offer', cycleId: 'cycle-1', totalQuantity: 1000, pricePerEnergy: 300 });
  return pool;
}

const bid = (quantity = 400, offerId = 'REE-cycle-1-offer') => ({
  idpk: randomUUID(), msgId: randomUUID(), type: 'bid', cycleId: 'cycle-1', cityId: 'HGW', data: { offerId, quantity }
});
const fakeFetch = () => { const fn = async (u, init) => { fn.sent.push(JSON.parse(init.body)); return { ok: true, json: async () => ({}), text: async () => '' }; }; fn.sent = []; return fn; };
const starts = async (pool) => (await pool.query(`SELECT * FROM outbox WHERE kind = 'start-execution'`)).rows;

test('modo saga: encola start-execution con name = idpk y no propone a la wallet', async (t) => {
  const pool = await fixture(t);
  let proposals = 0;
  const incoming = bid();
  const d = await seller.processIncomingBid(pool, incoming, { walletClient: { proposeSwap: async () => { proposals++; return {}; } }, fetchFn: fakeFetch() });
  assert.equal(d.accepted, true);
  assert.equal(proposals, 0);
  const rows = await starts(pool);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].idpk, incoming.idpk);
  assert.equal(rows[0].payload.name, incoming.idpk);
  assert.equal(rows[0].payload.stateMachineArn, ARN);
  const stored = (await pool.query('SELECT swap_idpk, via_saga FROM seller_bids WHERE idpk = $1', [incoming.idpk])).rows[0];
  assert.equal(stored.via_saga, true);
  assert.equal(rows[0].payload.input.swapIdpk, stored.swap_idpk);
  assert.equal(rows[0].payload.input.bidMsgId, incoming.msgId);
  assert.equal(rows[0].payload.input.quantity, 400);
});

test('modo saga: bid repetido deja una sola fila', async (t) => {
  const pool = await fixture(t);
  const incoming = bid();
  await seller.processIncomingBid(pool, incoming, { fetchFn: fakeFetch() });
  await seller.processIncomingBid(pool, incoming, { fetchFn: fakeFetch() });
  assert.equal((await starts(pool)).length, 1);
});

test('modo saga: bid rechazado no encola', async (t) => {
  const pool = await fixture(t);
  const d = await seller.processIncomingBid(pool, bid(5000), { fetchFn: fakeFetch() });
  assert.equal(d.accepted, false);
  assert.equal((await starts(pool)).length, 0);
});

for (const [name, opts] of [
  ['flag apagado', { sagaEnabled: false }],
  ['sin ARN', { arn: null }],
  ['relay apagado', { relay: 'false' }]
]) {
  test(`${name}: usa el flujo E2 (propone a la wallet, sin start-execution)`, async (t) => {
    const pool = await fixture(t, opts);
    let proposals = 0;
    const incoming = bid();
    await seller.processIncomingBid(pool, incoming, { walletClient: { proposeSwap: async () => { proposals++; return { status: 'accepted' }; } }, fetchFn: fakeFetch() });
    assert.equal(proposals, 1);
    assert.equal((await starts(pool)).length, 0);
    assert.equal((await pool.query('SELECT via_saga FROM seller_bids WHERE idpk = $1', [incoming.idpk])).rows[0].via_saga, false);
  });
}

test('handleSwapProposed no publica bid-accepted si via_saga; sí si no', async (t) => {
  for (const sagaEnabled of [true, false]) {
    const pool = await fixture(t, { sagaEnabled });
    const incoming = bid();
    const d = await seller.processIncomingBid(pool, incoming, { walletClient: { proposeSwap: async () => ({ status: 'accepted' }) }, fetchFn: fakeFetch() });
    const fetchFn = fakeFetch();
    await seller.handleSwapProposed(pool, { data: { idpk: d.swapIdpk, swapId: 'swap-1', token: 'tok', expiresAt: new Date().toISOString() } }, { fetchFn });
    const accepted = fetchFn.sent.filter((e) => e.type === 'bid-accepted');
    assert.equal(accepted.length, sagaEnabled ? 0 : 1);
    assert.equal((await pool.query('SELECT status FROM seller_bids WHERE idpk = $1', [incoming.idpk])).rows[0].status, 'proposed');
  }
});

test('sagaEnabled: default false, persiste y rechaza no booleanos', async (t) => {
  const pool = await fixture(t, { sagaEnabled: false });
  assert.equal((await config.getCurrent(pool)).sagaEnabled, false);
  assert.throws(() => config.validatePatch({ sagaEnabled: 'si' }), /sagaEnabled/);
  const { current } = await config.updateConfig(pool, { sagaEnabled: true });
  assert.equal(current.sagaEnabled, true);
  // el ciclo ya congelado no cambia a mitad de ciclo
  assert.equal((await config.getForCycle(pool, 'cycle-1')).sagaEnabled, false);
});

for (const [outboxStatus, expectedRejection, expectedBidRejected] of [
  ['expired', 'SAGA_START_EXPIRED', 'MARKET_CLOSED'],
  ['failed', 'SAGA_START_FAILED', 'QUANTITY_UNAVAILABLE']
]) {
  test(`releaseOrphanSagaBids libera reserva cuando start-execution queda ${outboxStatus}`, async (t) => {
    const pool = await fixture(t);
    const incoming = bid(400);
    await seller.processIncomingBid(pool, incoming, { fetchFn: fakeFetch() });
    assert.equal((await seller.getSellerOffer(pool, 'REE-cycle-1-offer')).available, 600);

    await pool.query(
      `UPDATE outbox SET status = $2 WHERE kind = 'start-execution' AND idpk = $1`,
      [incoming.idpk, outboxStatus]
    );

    const fetchFn = fakeFetch();
    const released = await seller.releaseOrphanSagaBids(pool, { fetchFn });
    assert.equal(released.length, 1);
    assert.equal(released[0].idpk, incoming.idpk);
    assert.equal(released[0].reason, expectedRejection);
    assert.equal(released[0].available, 1000);

    const row = (await pool.query('SELECT status, rejection_reason FROM seller_bids WHERE idpk = $1', [incoming.idpk])).rows[0];
    assert.equal(row.status, 'released');
    assert.equal(row.rejection_reason, expectedRejection);
    assert.equal((await seller.getSellerOffer(pool, 'REE-cycle-1-offer')).available, 1000);

    const updates = (await pool.query(
      `SELECT payload FROM outbox WHERE kind = 'amqp' AND payload->>'type' = 'offer-updated' ORDER BY seq`
    )).rows;
    assert.equal(updates.at(-1).payload.data.remaining, 1000);

    const rejected = fetchFn.sent.filter((m) => m.type === 'bid-rejected');
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason, expectedBidRejected);
    if (expectedBidRejected === 'QUANTITY_UNAVAILABLE') {
      assert.equal(rejected[0].data.available, 1000);
    }

    // Idempotente: una segunda corrida no vuelve a liberar ni encolar
    const second = await seller.releaseOrphanSagaBids(pool, { fetchFn: fakeFetch() });
    assert.equal(second.length, 0);
  });
}

test('releaseOrphanSagaBids no toca filas pending o published', async (t) => {
  const pool = await fixture(t);
  const pendingBid = bid(300);
  const publishedBid = bid(200);
  await seller.processIncomingBid(pool, pendingBid, { fetchFn: fakeFetch() });
  await seller.processIncomingBid(pool, publishedBid, { fetchFn: fakeFetch() });
  await pool.query(
    `UPDATE outbox SET status = 'published' WHERE kind = 'start-execution' AND idpk = $1`,
    [publishedBid.idpk]
  );

  const released = await seller.releaseOrphanSagaBids(pool, { fetchFn: fakeFetch() });
  assert.equal(released.length, 0);
  assert.equal((await seller.getSellerOffer(pool, 'REE-cycle-1-offer')).available, 500);
});
