const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const ledger = require('../ledger');
const seller = require('../seller');
const sagas = require('../sagas');

const PG_CONFIG = process.env.TEST_DATABASE_URL
  ? { connectionString: process.env.TEST_DATABASE_URL }
  : {
      host: process.env.PGHOST || 'localhost',
      port: Number(process.env.PGPORT || 5432),
      user: process.env.PGUSER || 'pedro',
      password: process.env.PGPASSWORD || '',
      database: process.env.PGDATABASE || 'energyshark_test',
    };

test('verifySagaHmac acepta firma valida y rechaza firmas invalidas o vencidas', () => {
  const secret = 'test-hmac-secret-123';
  const idpk = randomUUID();
  const rawBody = JSON.stringify({ role: 'seller', outcome: 'compensated' });
  const nowMs = 1_764_000_000_000;
  const ts = Math.floor(nowMs / 1000);
  const sig = sagas.signSagaPayload(secret, ts, idpk, rawBody);

  assert.equal(
    sagas.verifySagaHmac({ secret, timestampHeader: String(ts), signatureHeader: sig, idpk, rawBody, nowMs }).ok,
    true
  );

  // Firma alterada
  assert.equal(
    sagas.verifySagaHmac({ secret, timestampHeader: String(ts), signatureHeader: '0'.repeat(64), idpk, rawBody, nowMs }).ok,
    false
  );

  // Timestamp fuera de ventana (> 300s)
  assert.equal(
    sagas.verifySagaHmac({ secret, timestampHeader: String(ts - 600), signatureHeader: sig, idpk, rawBody, nowMs }).ok,
    false
  );
});

test('recordSagaResult registra saga_runs y libera reserva de seller_bids de forma idempotente', async (t) => {
  const schema = `test_sagas_${randomUUID().replace(/-/g, '')}`;
  const adminPool = new Pool(PG_CONFIG);
  let pool;

  try {
    await adminPool.query(`CREATE SCHEMA ${schema}`);
  } catch (err) {
    await adminPool.end();
    t.skip(`Postgres no disponible para test de integracion: ${err.message}`);
    return;
  }

  try {
    pool = new Pool({ ...PG_CONFIG, options: `-c search_path=${schema}` });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS events (
        id UUID PRIMARY KEY,
        idpk TEXT UNIQUE NOT NULL,
        msg_id UUID,
        type TEXT NOT NULL,
        cycle_id TEXT,
        package_body JSONB,
        received_at TIMESTAMPTZ NOT NULL,
        seq BIGSERIAL
      );
    `);
    await ledger.migrate(pool);

    const cycleId = `cycle-saga-${randomUUID().slice(0, 8)}`;
    const offerId = `offer-saga-${randomUUID().slice(0, 8)}`;
    const bidIdpk = randomUUID();
    const swapIdpk = randomUUID();
    const swapId = `swap-${randomUUID().slice(0, 8)}`;

    await seller.createSellerOffer(pool, {
      offerId,
      cycleId,
      totalQuantity: 200,
      pricePerEnergy: 120
    });

    await pool.query(
      `INSERT INTO seller_bids (idpk, offer_id, cycle_id, buyer_city_id, requested_quantity, price_per_energy, status, swap_idpk, swap_id)
       VALUES ($1, $2, $3, 'HGW', 80, 120, 'proposed', $4, $5)`,
      [bidIdpk, offerId, cycleId, swapIdpk, swapId]
    );

    const published = [];
    const fetchMock = async (_url, opts) => {
      published.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    };

    const res = await sagas.recordSagaResult(pool, {
      idpk: bidIdpk,
      body: {
        role: 'seller',
        outcome: 'compensated',
        reason: 'SWAP_EXPIRED',
        swapId,
        swapIdpk,
        cycleId,
        offerId
      },
      connectorUrl: 'http://connector.test',
      fetchFn: fetchMock
    });

    assert.equal(res.run.status, 'compensated');
    assert.equal(res.sellerAction, true);

    const bidAfter = await pool.query('SELECT status FROM seller_bids WHERE idpk = $1', [bidIdpk]);
    assert.equal(bidAfter.rows[0].status, 'released');
    const queued = await pool.query(
      `SELECT payload FROM outbox WHERE kind = 'amqp' AND payload->>'type' = 'offer-updated' ORDER BY seq`
    );
    assert.ok(queued.rows.some((r) => r.payload?.data?.remaining === 200));

    // Reintento idempotente del mismo callback no falla ni duplica saga_runs
    const res2 = await sagas.recordSagaResult(pool, {
      idpk: bidIdpk,
      body: {
        role: 'seller',
        outcome: 'compensated',
        reason: 'SWAP_EXPIRED',
        swapId,
        swapIdpk,
        cycleId,
        offerId
      },
      connectorUrl: 'http://connector.test',
      fetchFn: fetchMock
    });
    assert.equal(res2.run.status, 'compensated');
    const runsCount = await pool.query('SELECT COUNT(*)::int AS c FROM saga_runs WHERE idpk = $1', [bidIdpk]);
    assert.equal(runsCount.rows[0].c, 1);
  } finally {
    if (pool) await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await adminPool.end();
  }
});

test('recordSagaResult aplica el resultado buyer a buyer_bids de forma idempotente', async (t) => {
  const schema = `test_sagas_buyer_${randomUUID().replace(/-/g, '')}`;
  const adminPool = new Pool(PG_CONFIG);
  let pool;

  try {
    await adminPool.query(`CREATE SCHEMA ${schema}`);
  } catch (err) {
    await adminPool.end();
    t.skip(`Postgres no disponible para test de integracion: ${err.message}`);
    return;
  }

  try {
    pool = new Pool({ ...PG_CONFIG, options: `-c search_path=${schema}` });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS events (
        id UUID PRIMARY KEY,
        idpk TEXT UNIQUE NOT NULL,
        msg_id UUID,
        type TEXT NOT NULL,
        cycle_id TEXT,
        package_body JSONB,
        received_at TIMESTAMPTZ NOT NULL,
        seq BIGSERIAL
      );
    `);
    await ledger.migrate(pool);

    const cycleId = `cycle-buyer-${randomUUID().slice(0, 8)}`;
    const offerId = `offer-buyer-${randomUUID().slice(0, 8)}`;
    const settledBid = randomUUID();
    const rejectedBid = randomUUID();
    const settledSwap = `swap-${randomUUID().slice(0, 8)}`;
    const rejectedSwap = `swap-${randomUUID().slice(0, 8)}`;

    await pool.query(
      `INSERT INTO buyer_cycles (cycle_id, deficit_kwh, last_bid_at, closes_at)
       VALUES ($1, 100, now(), now() + interval '5 minutes')`,
      [cycleId]
    );
    for (const [bidIdpk, swapId] of [[settledBid, settledSwap], [rejectedBid, rejectedSwap]]) {
      await pool.query(
        `INSERT INTO buyer_bids (idpk, cycle_id, offer_id, seller_city_id, quantity, price_per_energy, status, swap_id, accept_idpk)
         VALUES ($1, $2, $3, 'AAA', 100, 120, 'accepted', $4, $5)`,
        [bidIdpk, cycleId, offerId, swapId, randomUUID()]
      );
    }

    const settled = await sagas.recordSagaResult(pool, {
      idpk: settledBid,
      body: { role: 'buyer', outcome: 'settled', swapId: settledSwap, cycleId, offerId }
    });
    assert.equal(settled.run.role, 'buyer');
    assert.equal(settled.run.status, 'settled');
    assert.equal(settled.buyerAction, true);

    const settledRow = await pool.query('SELECT status, swap_id FROM buyer_bids WHERE idpk = $1', [settledBid]);
    assert.equal(settledRow.rows[0].status, 'settled');
    assert.equal(settledRow.rows[0].swap_id, settledSwap);

    const rejected = await sagas.recordSagaResult(pool, {
      idpk: rejectedBid,
      body: { role: 'buyer', outcome: 'rejected', reason: 'INSUFFICIENT_ASSET', swapId: rejectedSwap, cycleId, offerId }
    });
    assert.equal(rejected.run.role, 'buyer');
    assert.equal(rejected.run.status, 'rejected');
    assert.equal(rejected.run.reason, 'INSUFFICIENT_ASSET');

    const rejectedRow = await pool.query('SELECT status, last_result FROM buyer_bids WHERE idpk = $1', [rejectedBid]);
    assert.equal(rejectedRow.rows[0].status, 'rejected');
    assert.equal(rejectedRow.rows[0].last_result.reason, 'INSUFFICIENT_ASSET');
    assert.equal(rejectedRow.rows[0].last_result.type, 'saga-rejected');

    // Reintento del mismo callback: no duplica saga_runs ni revierte el estado.
    const retry = await sagas.recordSagaResult(pool, {
      idpk: settledBid,
      body: { role: 'buyer', outcome: 'settled', swapId: settledSwap, cycleId, offerId }
    });
    assert.equal(retry.run.status, 'settled');
    const runs = await pool.query('SELECT COUNT(*)::int AS c FROM saga_runs WHERE cycle_id = $1', [cycleId]);
    assert.equal(runs.rows[0].c, 2);
  } finally {
    if (pool) await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await adminPool.end();
  }
});
