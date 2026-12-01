const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Pool } = require('pg');
const {
  createSellerOffer,
  getSellerOffer,
  processIncomingBid,
  handleSwapProposed,
  handleSwapSettled,
  handleSwapReleased,
  calculateSellerPrice,
  publishSellerOffer,
  sendBidRejected,
  sendBidNack,
  cityFromUserId,
  releaseAndReject,
  withdrawActiveOffers
} = require('../seller');

const queued = async (pool) => (await pool.query('SELECT payload FROM outbox ORDER BY seq')).rows.map((row) => row.payload);

const hasDb = Boolean(process.env.TEST_DATABASE_URL);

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

async function fixture(t) {
  const schema = 'seller_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await pool.query(readFileSync(join(__dirname, '../migrations/008-seller.sql'), 'utf8'));
  await pool.query(REJECTED_MESSAGES_DDL);
  await pool.query(readFileSync(join(__dirname, '../migrations/009-seller-market-rules.sql'), 'utf8'));
  await pool.query(readFileSync(join(__dirname, '../migrations/010-strategy-config.sql'), 'utf8'));
  await pool.query(readFileSync(join(__dirname, '../migrations/013-seller-price-decay.sql'), 'utf8'));
  await pool.query(readFileSync(join(__dirname, '../migrations/016-outbox.sql'), 'utf8'));
  await pool.query(readFileSync(join(__dirname, '../migrations/017-saga-start.sql'), 'utf8'));
  return pool;
}

test('seller: creación de oferta y consulta de disponibilidad', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  const offer = await createSellerOffer(pool, {
    offerId: 'REE-ciclo-1-offer',
    cycleId: 'cycle-1',
    totalQuantity: 100,
    pricePerEnergy: 250.5
  });

  assert.equal(offer.offerId, 'REE-ciclo-1-offer');
  assert.equal(offer.totalQuantity, 100);
  assert.equal(offer.pricePerEnergy, '250.50');

  const state = await getSellerOffer(pool, 'REE-ciclo-1-offer');
  assert.equal(state.available, 100);
});

test('seller: atención serializada de dos bids concurrentes compitiendo por stock', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  const offerId = 'REE-oferta-concurrente';

  await createSellerOffer(pool, {
    offerId,
    cycleId: 'cycle-concurrency',
    totalQuantity: 50,
    pricePerEnergy: 300
  });

  const bid1 = {
    idpk: randomUUID(),
    cycleId: 'cycle-concurrency',
    cityId: 'HGW',
    data: { offerId, quantity: 35, pricePerEnergy: 300 }
  };

  const bid2 = {
    idpk: randomUUID(),
    cycleId: 'cycle-concurrency',
    cityId: 'WIN',
    data: { offerId, quantity: 25, pricePerEnergy: 300 }
  };

  // Simular dos peticiones casi simultáneas compitiendo por el stock de 50
  const [res1, res2] = await Promise.all([
    processIncomingBid(pool, bid1, { connectorUrl: null }),
    processIncomingBid(pool, bid2, { connectorUrl: null })
  ]);

  const accepted = [res1, res2].filter((r) => r.accepted);
  const rejected = [res1, res2].filter((r) => !r.accepted);

  assert.equal(accepted.length, 1, 'Exactamente un bid debe ser aceptado');
  assert.equal(rejected.length, 1, 'Exactamente un bid debe ser rechazado por falta de stock');
  assert.equal(rejected[0].reason, 'QUANTITY_UNAVAILABLE');

  const updatedState = await getSellerOffer(pool, offerId);
  assert.equal(
    updatedState.available,
    50 - accepted[0].quantity,
    'El disponible debe ser exactamente 50 menos la cantidad del bid ganador'
  );
});

test('seller: idempotencia de bids duplicados (RF05)', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  const offerId = 'REE-oferta-idempotencia';

  await createSellerOffer(pool, {
    offerId,
    cycleId: 'cycle-idempotency',
    totalQuantity: 60,
    pricePerEnergy: 280
  });

  const bid = {
    idpk: randomUUID(),
    cycleId: 'cycle-idempotency',
    cityId: 'STG',
    data: { offerId, quantity: 20, pricePerEnergy: 280 }
  };

  const firstCall = await processIncomingBid(pool, bid, { connectorUrl: null });
  assert.equal(firstCall.accepted, true);
  assert.equal(firstCall.duplicate, false);

  // Reintento idéntico con el mismo idpk
  const secondCall = await processIncomingBid(pool, bid, { connectorUrl: null });
  assert.equal(secondCall.duplicate, true);
  assert.equal(secondCall.accepted, true);

  const state = await getSellerOffer(pool, offerId);
  assert.equal(state.available, 40, 'No debe descontar stock dos veces por un bid duplicado');

  // RF05: Verificar que el reintento duplicado quedó registrado en rejected_messages
  const auditRes = await pool.query('SELECT * FROM rejected_messages WHERE idpk = $1', [bid.idpk]);
  assert.equal(auditRes.rowCount, 1, 'El bid duplicado debe registrarse en rejected_messages');
  assert.equal(auditRes.rows[0].category, 'DUPLICADO');
  assert.equal(auditRes.rows[0].reason, 'DUPLICATE_IDPK');
  assert.equal(auditRes.rows[0].type, 'bid');
});

test('seller: liberación de inventario tras expiración de swap (Anomalía 3)', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  const offerId = 'REE-oferta-liberacion';

  await createSellerOffer(pool, {
    offerId,
    cycleId: 'cycle-release',
    totalQuantity: 40,
    pricePerEnergy: 200
  });

  const bid = {
    idpk: randomUUID(),
    cycleId: 'cycle-release',
    cityId: 'VAL',
    data: { offerId, quantity: 40, pricePerEnergy: 200 }
  };

  const result = await processIncomingBid(pool, bid, { connectorUrl: null });
  assert.equal(result.accepted, true);

  let state = await getSellerOffer(pool, offerId);
  assert.equal(state.available, 0, 'Todo el stock debe quedar reservado');

  // Llega evento de swap expirado (el comprador nunca aceptó)
  const released = await handleSwapReleased(pool, {
    swapIdpk: result.swapIdpk,
    reason: 'swap-expired'
  });

  assert.equal(released.status, 'released');

  state = await getSellerOffer(pool, offerId);
  assert.equal(state.available, 40, 'El stock debe volver a 40 tras liberarse');

  // Nuevo comprador ahora puede adquirir la energía liberada
  const newBid = {
    idpk: randomUUID(),
    cycleId: 'cycle-release',
    cityId: 'CONC',
    data: { offerId, quantity: 30, pricePerEnergy: 200 }
  };

  const newResult = await processIncomingBid(pool, newBid, { connectorUrl: null });
  assert.equal(newResult.accepted, true);
  assert.equal(newResult.available, 10);
});

test('seller: validaciones de entrada sin base de datos', async () => {
  await assert.rejects(
    () => createSellerOffer(null, { offerId: '', cycleId: 'c1', totalQuantity: 10, pricePerEnergy: 100 }),
    /offerId requerido/
  );
  await assert.rejects(
    () => createSellerOffer(null, { offerId: 'o1', cycleId: 'c1', totalQuantity: -5, pricePerEnergy: 100 }),
    /totalQuantity debe ser entero positivo/
  );
  await assert.rejects(
    () => createSellerOffer(null, { offerId: 'o1', cycleId: 'c1', totalQuantity: 10, pricePerEnergy: -20 }),
    /pricePerEnergy debe ser número positivo/
  );
  await assert.rejects(
    () => processIncomingBid(null, null),
    /Evento bid inválido/
  );
  await assert.rejects(
    () => processIncomingBid(null, { idpk: '' }),
    /bid requiere idpk/
  );
  await assert.rejects(
    () => processIncomingBid(null, { idpk: 'id-1', data: { offerId: 'o1', quantity: 0, pricePerEnergy: 100 } }),
    /bid requiere data.quantity entero positivo/
  );
});

test('seller: cálculo de precio competitivo frente a MET con cota inferior', () => {
  // Caso 1: imbalancePrice alto, precio se ubica en 0.85 * imbalance (más barato que MET que parte en 0.9)
  const price1 = calculateSellerPrice({ generationCost: 100, imbalancePrice: 400 });
  assert.equal(price1, 340, 'Debe fijarse en 0.85 * 400 = 340');

  // Caso 2: imbalancePrice bajo o nulo, aplica piso duro de no pérdida 1.05 * generationCost
  const price2 = calculateSellerPrice({ generationCost: 100, imbalancePrice: 100 });
  assert.equal(price2, 105, 'Debe aplicar piso de 1.05 * 100 = 105 para no vender a pérdida');

  const price3 = calculateSellerPrice({ generationCost: 200, imbalancePrice: null });
  assert.equal(price3, 210, 'Sin imbalancePrice, debe aplicar 1.05 * 200 = 210');

  assert.throws(() => calculateSellerPrice({ generationCost: -5 }), /generationCost debe ser número positivo/);
});

test('seller: sobre de bid-rejected para conector AMQP', async () => {
  const published = [];
  const mockFetch = async (url, opts) => {
    published.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, json: async () => ({ status: 'ok' }) };
  };

  // 1. sendBidRejected
  await sendBidRejected({
    bidEvent: { msgId: 'msg-bid-1', cityId: 'HGW', cycleId: 'cycle-10' },
    available: 14,
    connectorUrl: 'http://mock-connector:3001',
    fetchFn: mockFetch
  });

  assert.equal(published.length, 1);
  assert.equal(published[0].url, 'http://mock-connector:3001/publish');
  assert.equal(published[0].body.type, 'bid-rejected');
  assert.equal(published[0].body.code, 409);
  assert.equal(published[0].body.reason, 'QUANTITY_UNAVAILABLE');
  assert.equal(published[0].body.routingKey, 'city.HGW');
  assert.equal(published[0].body.data.target, 'msg-bid-1');
  assert.equal(published[0].body.data.available, 14);
});

test('seller: flujo integrado de oferta, rechazo y actualización de remanente', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  const published = [];
  const mockFetch = async (url, opts) => {
    published.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ status: 'ok' }) };
  };

  // 1. Publicar oferta inicial de ciclo (50 kWh)
  const offer = await publishSellerOffer(pool, {
    cycleId: 'cycle-integrated',
    sellable: 50,
    generationCost: 100,
    imbalancePrice: 400,
    offerId: 'REE-oferta-integ',
    connectorUrl: 'http://mock-connector:3001',
    fetchFn: mockFetch
  });

  assert.equal(offer.quantity, 50);
  assert.equal(offer.pricePerEnergy, 340);
  let messages = await queued(pool);
  assert.equal(messages[0].type, 'offer');
  assert.equal(messages[0].data.quantity, 50);

  // 2. Bid que excede la cantidad disponible (pide 60 kWh)
  const excessBid = {
    msgId: randomUUID(),
    idpk: randomUUID(),
    cycleId: 'cycle-integrated',
    cityId: 'WIN',
    data: { offerId: 'REE-oferta-integ', quantity: 60, pricePerEnergy: 340 }
  };

  const rejResult = await processIncomingBid(pool, excessBid, {
    connectorUrl: 'http://mock-connector:3001',
    fetchFn: mockFetch
  });

  assert.equal(rejResult.accepted, false);
  assert.equal(rejResult.reason, 'QUANTITY_UNAVAILABLE');
  assert.equal(published[0].type, 'bid-rejected');
  assert.equal(published[0].data.available, 50);

  // 3. Bid que cabe (pide 30 kWh)
  const validBid = {
    msgId: randomUUID(),
    idpk: randomUUID(),
    cycleId: 'cycle-integrated',
    cityId: 'HGW',
    data: { offerId: 'REE-oferta-integ', quantity: 30, pricePerEnergy: 340 }
  };

  const accResult = await processIncomingBid(pool, validBid, {
    connectorUrl: 'http://mock-connector:3001',
    fetchFn: mockFetch
  });

  assert.equal(accResult.accepted, true);
  assert.equal(accResult.available, 20);
  messages = await queued(pool);
  assert.equal(messages[1].type, 'offer-updated');
  assert.equal(messages[1].data.remaining, 20);
});

test('seller: la reserva y su offer-updated quedan en la misma transacción', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  await createSellerOffer(pool, { offerId: 'REE-tx-offer', cycleId: 'cycle-tx', totalQuantity: 40, pricePerEnergy: 300 });
  await pool.query(`CREATE FUNCTION fallar_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'outbox caído'; END $$;
    CREATE TRIGGER fallar_outbox BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION fallar_outbox();`);
  const bid = { msgId: randomUUID(), idpk: randomUUID(), cycleId: 'cycle-tx', cityId: 'HGW', data: { offerId: 'REE-tx-offer', quantity: 10 } };
  await assert.rejects(processIncomingBid(pool, bid, { connectorUrl: 'http://mock-connector:3001', fetchFn: async () => ({ ok: true, json: async () => ({}) }) }), /outbox caído/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM seller_bids')).rows[0].n, 0);
  assert.equal((await getSellerOffer(pool, 'REE-tx-offer')).available, 40);
});

test('seller: si la wallet rechaza la propuesta, sale un offer-updated con el remaining restaurado', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  const fetchFn = async () => ({ ok: true, json: async () => ({}) });
  await createSellerOffer(pool, { offerId: 'REE-wallet-offer', cycleId: 'cycle-w', totalQuantity: 40, pricePerEnergy: 300 });
  const bid = { msgId: randomUUID(), idpk: randomUUID(), cycleId: 'cycle-w', cityId: 'HGW', data: { offerId: 'REE-wallet-offer', quantity: 10 } };
  const decision = await processIncomingBid(pool, bid, {
    walletClient: { proposeSwap: async () => ({ status: 'failed' }) },
    connectorUrl: 'http://mock-connector:3001',
    fetchFn
  });
  assert.equal(decision.accepted, false);
  const remaining = (await queued(pool)).filter((m) => m.type === 'offer-updated').map((m) => m.data.remaining);
  assert.deepEqual(remaining, [30, 40]);
});

test('seller: agotar la oferta encola offer-updated en 0 y después offer-withdrawn', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  await createSellerOffer(pool, { offerId: 'REE-agotada', cycleId: 'cycle-z', totalQuantity: 10, pricePerEnergy: 300 });
  const bid = { msgId: randomUUID(), idpk: randomUUID(), cycleId: 'cycle-z', cityId: 'HGW', data: { offerId: 'REE-agotada', quantity: 10 } };
  await processIncomingBid(pool, bid, { connectorUrl: 'http://mock-connector:3001', fetchFn: async () => ({ ok: true, json: async () => ({}) }) });
  const messages = await queued(pool);
  assert.deepEqual(messages.map((m) => [m.type, m.data.remaining]), [['offer-updated', 0], ['offer-withdrawn', undefined]]);
  const rows = (await pool.query('SELECT aggregate_key FROM outbox')).rows;
  assert.ok(rows.every((row) => row.aggregate_key === 'REE-agotada'));
});

test('seller: releaseAndReject y withdrawActiveOffers escriben sus mensajes en el outbox', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  const fetchFn = async () => ({ ok: true, json: async () => ({}) });
  await createSellerOffer(pool, { offerId: 'REE-rel', cycleId: 'cycle-r', totalQuantity: 20, pricePerEnergy: 300 });
  const bid = { msgId: randomUUID(), idpk: randomUUID(), cycleId: 'cycle-r', cityId: 'HGW', data: { offerId: 'REE-rel', quantity: 5 } };
  await processIncomingBid(pool, bid, { connectorUrl: 'http://mock-connector:3001', fetchFn });
  const offer = await releaseAndReject(pool, { idpk: bid.idpk, bidEvent: bid, connectorUrl: 'http://mock-connector:3001', fetchFn });
  assert.equal(offer.available, 20);
  const withdrawn = await withdrawActiveOffers(pool);
  assert.deepEqual(withdrawn.map((o) => o.offerId), ['REE-rel']);
  assert.deepEqual((await queued(pool)).map((m) => m.type), ['offer-updated', 'offer-updated', 'offer-withdrawn']);
});

test('seller: detección de IDENTITY_MISMATCH, emisión de NACK 403 y registro en rejected_messages', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  const published = [];
  const mockFetch = async (url, opts) => {
    published.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ status: 'ok' }) };
  };

  const offerId = 'REE-oferta-identity-mismatch';
  await createSellerOffer(pool, {
    offerId,
    cycleId: 'cycle-id-mismatch',
    totalQuantity: 100,
    pricePerEnergy: 300
  });

  // Bid que declara cityId: 'COR' pero viene autenticado con userId: 'city.VAL' (suplantación)
  const fakeBid = {
    msgId: randomUUID(),
    idpk: randomUUID(),
    cycleId: 'cycle-id-mismatch',
    cityId: 'COR',
    userId: 'city.VAL',
    data: { offerId, quantity: 20, pricePerEnergy: 300 }
  };

  const decision = await processIncomingBid(pool, fakeBid, {
    connectorUrl: 'http://mock-connector:3001',
    fetchFn: mockFetch
  });

  // 1. Decisión de rechazo estricta por identidad
  assert.equal(decision.accepted, false);
  assert.equal(decision.nack, true);
  assert.equal(decision.reason, 'IDENTITY_MISMATCH');
  assert.equal(decision.code, 403);

  // 2. Sobre NACK despachado al conector hacia la cola city.COR
  assert.equal(published.length, 1);
  assert.equal(published[0].type, 'nack');
  assert.equal(published[0].reason, 'IDENTITY_MISMATCH');
  assert.equal(published[0].code, 403);
  assert.equal(published[0].routingKey, 'city.COR');
  assert.equal(published[0].data.target, fakeBid.msgId);

  // 3. Registro persistido en la tabla de auditoría rejected_messages
  const auditRes = await pool.query('SELECT * FROM rejected_messages WHERE idpk = $1', [fakeBid.idpk]);
  assert.equal(auditRes.rowCount, 1);
  assert.equal(auditRes.rows[0].category, 'NACK');
  assert.equal(auditRes.rows[0].reason, 'IDENTITY_MISMATCH');
  assert.equal(auditRes.rows[0].code, 403);

  // 4. Inventario de la oferta permanece 100% intacto
  const offerState = await getSellerOffer(pool, offerId);
  assert.equal(offerState.available, 100, 'El inventario disponible no debe alterarse por un bid con IDENTITY_MISMATCH');
});

test('seller: invarianza de inventario ante ráfagas de duplicados y NACKs (RF05)', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  const offerId = 'REE-oferta-invarianza';
  await createSellerOffer(pool, {
    offerId,
    cycleId: 'cycle-inv',
    totalQuantity: 80,
    pricePerEnergy: 250
  });

  // 1. Bid legítimo inicial de 30 kWh
  const validBid = {
    msgId: randomUUID(),
    idpk: randomUUID(),
    cycleId: 'cycle-inv',
    cityId: 'HGW',
    userId: 'city.HGW',
    data: { offerId, quantity: 30, pricePerEnergy: 250 }
  };
  const firstRes = await processIncomingBid(pool, validBid, { connectorUrl: null });
  assert.equal(firstRes.accepted, true);
  assert.equal(firstRes.available, 50);

  // 2. Ráfaga de 4 reintentos duplicados con el mismo idpk
  for (let i = 0; i < 4; i++) {
    const dupRes = await processIncomingBid(pool, validBid, { connectorUrl: null });
    assert.equal(dupRes.duplicate, true);
    assert.equal(dupRes.accepted, true);
  }

  // 3. Ráfaga de 3 bids inválidos con IDENTITY_MISMATCH
  for (let i = 0; i < 3; i++) {
    const fake = {
      msgId: randomUUID(),
      idpk: randomUUID(),
      cycleId: 'cycle-inv',
      cityId: 'VAL',
      userId: 'city.COR', // No coincide
      data: { offerId, quantity: 15, pricePerEnergy: 250 }
    };
    const nackRes = await processIncomingBid(pool, fake, { connectorUrl: null });
    assert.equal(nackRes.nack, true);
    assert.equal(nackRes.reason, 'IDENTITY_MISMATCH');
  }

  // 4. Verificación de auditoría: 4 filas de duplicados y 3 filas de NACK
  const dupAudit = await pool.query("SELECT COUNT(*)::int AS total FROM rejected_messages WHERE category = 'DUPLICADO' AND reason = 'DUPLICATE_IDPK'");
  const nackAudit = await pool.query("SELECT COUNT(*)::int AS total FROM rejected_messages WHERE category = 'NACK' AND reason = 'IDENTITY_MISMATCH'");
  assert.equal(dupAudit.rows[0].total, 4, 'Deben registrarse exactamente 4 intentos duplicados');
  assert.equal(nackAudit.rows[0].total, 3, 'Deben registrarse exactamente 3 intentos con IDENTITY_MISMATCH');

  // 5. El inventario disponible permanece exactamente en 50 kWh (invarianza)
  const finalState = await getSellerOffer(pool, offerId);
  assert.equal(finalState.available, 50, 'El stock remanente debe mantenerse estrictamente en 50 kWh');
});

test('seller: sobres NACK y helper cityFromUserId', async () => {
  assert.equal(cityFromUserId('city.REE'), 'REE');
  assert.equal(cityFromUserId('city.VAL'), 'VAL');
  assert.equal(cityFromUserId('central'), null);
  assert.equal(cityFromUserId(''), null);
  assert.equal(cityFromUserId(null), null);
  assert.equal(cityFromUserId(undefined), null);

  const sent = [];
  const mockFetch = async (url, opts) => {
    sent.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ status: 'ok' }) };
  };

  const bidEvent = {
    msgId: 'msg-test-123',
    cityId: 'VAL',
    cycleId: 'cycle-test'
  };

  await sendBidNack({
    bidEvent,
    reason: 'IDENTITY_MISMATCH',
    code: 403,
    message: 'user_id no corresponde',
    connectorUrl: 'http://mock-connector:3001',
    fetchFn: mockFetch
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'nack');
  assert.equal(sent[0].routingKey, 'city.VAL');
  assert.equal(sent[0].reason, 'IDENTITY_MISMATCH');
  assert.equal(sent[0].code, 403);
  assert.equal(sent[0].data.target, 'msg-test-123');
  assert.equal(sent[0].data.message, 'user_id no corresponde');
});

test('seller: recuperación de propuesta tras timeout en llamada a wallet mediante swap-proposed (Anomalía 4)', { skip: !hasDb }, async (t) => {
  const pool = await fixture(t);
  const offerId = 'REE-oferta-timeout-recovery';

  await createSellerOffer(pool, {
    offerId,
    cycleId: 'cycle-timeout-recovery',
    totalQuantity: 50,
    pricePerEnergy: 260
  });

  const bid = {
    msgId: randomUUID(),
    idpk: randomUUID(),
    cycleId: 'cycle-timeout-recovery',
    cityId: 'VAL',
    userId: 'city.VAL',
    data: { offerId, quantity: 20, pricePerEnergy: 260 }
  };

  // Simular llamada a proposeSwap que sufre timeout de red
  const mockFailingWallet = {
    proposeSwap: async () => {
      throw new Error('TimeoutError: operation timed out');
    }
  };

  const decision = await processIncomingBid(pool, bid, {
    walletClient: mockFailingWallet,
    connectorUrl: null
  });

  // 1. La decisión fue aceptada y reservada, pero swapId es null por el timeout
  assert.equal(decision.accepted, true);
  assert.equal(decision.status, undefined); // No pasó a proposed en esa llamada
  assert.ok(decision.swapIdpk);

  const reservedBid = await pool.query('SELECT status, swap_id FROM seller_bids WHERE idpk = $1', [bid.idpk]);
  assert.equal(reservedBid.rows[0].status, 'reserved');
  assert.equal(reservedBid.rows[0].swap_id, null);

  // 2. Posteriormente llega el evento swap-proposed de la central vía RabbitMQ
  // confirmando que la wallet sí creó el swap ('swp-recovered-77')
  const recovered = await handleSwapProposed(pool, {
    swapId: 'swp-recovered-77',
    swapIdpk: decision.swapIdpk
  });

  assert.ok(recovered);
  assert.equal(recovered.status, 'proposed');
  assert.equal(recovered.swapId, 'swp-recovered-77');

  const proposedBid = await pool.query('SELECT status, swap_id FROM seller_bids WHERE idpk = $1', [bid.idpk]);
  assert.equal(proposedBid.rows[0].status, 'proposed');
  assert.equal(proposedBid.rows[0].swap_id, 'swp-recovered-77');

  // 3. Finalmente llega swap-settled (que trae el swapId pero no nuestro idpk)
  const settled = await handleSwapSettled(pool, {
    swapId: 'swp-recovered-77',
    swapIdpk: randomUUID() // idpk del accept del comprador
  });

  assert.ok(settled);
  assert.equal(settled.status, 'settled');

  const settledBid = await pool.query('SELECT status FROM seller_bids WHERE idpk = $1', [bid.idpk]);
  assert.equal(settledBid.rows[0].status, 'settled');

  // Stock remanente se mantiene en 30 kWh (50 - 20)
  const finalState = await getSellerOffer(pool, offerId);
  assert.equal(finalState.available, 30);
});


