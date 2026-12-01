const { randomUUID } = require('node:crypto');
const outbox = require('../outbox');
const config = require('../config');

const CONNECTOR_URL = process.env.CONNECTOR_URL || 'http://connector:3001';
const OWN_CITY = process.env.CITY_ID || 'REE';

function fail(message, statusCode = 422) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

const BID_REJECTED_CODES = {
  QUANTITY_UNAVAILABLE: 409,
  OFFER_WITHDRAWN: 410,
  BID_TOO_SMALL: 422,
  MARKET_CLOSED: 410,
  SELF_TRADE: 422
};
const CLOSE_MARGIN_MS = 2_000;
const MIN_SWAP_TTL_MS = 5_000;

const toDate = (value) => {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms) : null;
};

function round2(val) {
  return Math.round(val * 100) / 100;
}

/**
 * Calcula un precio fijo competitivo frente al bot MET con cota inferior de no pérdida.
 * - MET parte vendiendo a 0.9 * imbalancePrice.
 * - Fijamos 0.85 * imbalancePrice para ser más baratos que MET.
 * - Cota inferior de seguridad: jamás menor a 1.05 * generationCost.
 */
function calculateSellerPrice({ generationCost, imbalancePrice, metDiscountFactor = 0.85, profitMargin = 1.05 }) {
  if (typeof generationCost !== 'number' || !Number.isFinite(generationCost) || generationCost <= 0) {
    fail('generationCost debe ser número positivo');
  }
  const floorPrice = round2(generationCost * profitMargin);
  let price = floorPrice;

  if (typeof imbalancePrice === 'number' && Number.isFinite(imbalancePrice) && imbalancePrice > 0) {
    const competitivePrice = round2(imbalancePrice * metDiscountFactor);
    price = Math.max(competitivePrice, floorPrice);
  }

  return round2(price);
}

/**
 * Helper para despachar mensajes formales AMQP vía HTTP POST hacia connector.
 */
async function dispatchToConnector(connectorUrl, payload, { fetchFn = globalThis.fetch, timeoutMs = 8000 } = {}) {
  if (!connectorUrl || typeof fetchFn !== 'function') return null;
  const res = await fetchFn(`${connectorUrl.replace(/\/$/, '')}/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Connector respondió ${res.status}: ${text}`);
  }
  return res.json().catch(() => ({}));
}

async function withTransaction(pool, work) {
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

async function enqueueOfferUpdated(client, offerId, now = new Date()) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [offerId]);
  const offer = await getSellerOffer(client, offerId);
  if (offer.status !== 'active') return null;
  return outbox.enqueue(client, {
    type: 'offer-updated',
    cycleId: offer.cycleId,
    data: { offerId, remaining: offer.available, pricePerEnergy: Number(offer.pricePerEnergy) },
    aggregateKey: offerId,
    deadlineAt: offer.closesAt,
    now
  });
}

async function enqueueOfferWithdrawn(client, offerId, now = new Date()) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [offerId]);
  const offer = await getSellerOffer(client, offerId);
  return outbox.enqueue(client, {
    type: 'offer-withdrawn',
    cycleId: offer.cycleId,
    data: { offerId },
    aggregateKey: offerId,
    deadlineAt: offer.closesAt,
    now
  });
}

/**
 * Publica la oferta del vendedor hacia el feed de mercado AMQP (market.offer.REE).
 */
async function publishSellerOffer(pool, {
  cycleId,
  sellable,
  generationCost,
  imbalancePrice,
  offerId,
  cityId = OWN_CITY,
  minBid = null,
  lastOfferAt = null,
  lastBidAt = null,
  closesAt = null,
  walletAvailable = true,
  priceFactor = 0.85,
  maxQuantity = null,
  priceDecayMinutes = 0,
  now = () => Date.now()
} = {}) {
  if (!Number.isInteger(sellable) || sellable <= 0) return null;
  if (!cycleId || typeof cycleId !== 'string') fail('cycleId requerido');
  // Sin cliente de la wallet no se puede proponer ningún swap: ofrecer sería
  // aceptar bids que nunca se van a liquidar.
  if (!walletAvailable) {
    console.warn(`[seller] Sin cliente de la wallet: no se publica oferta para ${cycleId}`);
    return null;
  }
  const lastOffer = toDate(lastOfferAt);
  if (lastOffer && now() >= lastOffer.getTime()) {
    console.warn(`[seller] Pasó lastOfferAt de ${cycleId}: no se publica oferta`);
    return null;
  }

  // Configuración del ciclo (ADR 0006): tope de cantidad y factor de precio.
  const quantity = Number.isInteger(maxQuantity) ? Math.min(sellable, maxQuantity) : sellable;
  if (quantity <= 0) return null;
  const pricePerEnergy = calculateSellerPrice({ generationCost, imbalancePrice, metDiscountFactor: priceFactor });
  // Piso de la bajada: el mismo de calculateSellerPrice (1.05 × costo = recompra).
  const floorPrice = round2(generationCost * 1.05);
  const decayMinutes = Number.isInteger(priceDecayMinutes) && priceDecayMinutes > 0 ? priceDecayMinutes : 0;
  const finalOfferId = offerId || `${cityId}-${cycleId}-offer`;

  await withTransaction(pool, async (client) => {
    await createSellerOffer(client, {
      offerId: finalOfferId,
      cycleId,
      totalQuantity: quantity,
      pricePerEnergy,
      cityId,
      minBid,
      lastBidAt,
      closesAt,
      floorPrice,
      decayMinutes,
      lastOfferAt,
      publishedAt: new Date(now())
    });
    await outbox.enqueue(client, {
      type: 'offer',
      cycleId,
      data: { offerId: finalOfferId, quantity, pricePerEnergy },
      aggregateKey: finalOfferId,
      deadlineAt: toDate(closesAt),
      now: new Date(now())
    });
  });

  return {
    offerId: finalOfferId,
    cycleId,
    quantity,
    pricePerEnergy
  };
}

/**
 * Despacha un mensaje bid-rejected hacia la ciudad compradora reportando available.
 */
async function sendBidRejected({
  bidEvent,
  reason = 'QUANTITY_UNAVAILABLE',
  available,
  connectorUrl = CONNECTOR_URL,
  fetchFn = globalThis.fetch
} = {}) {
  if (!bidEvent || !bidEvent.cityId || !bidEvent.msgId || !connectorUrl) return null;
  if (!Object.hasOwn(BID_REJECTED_CODES, reason)) fail(`Razón de bid-rejected desconocida: ${reason}`);
  const data = {
    target: bidEvent.msgId,
    offerId: bidEvent.data?.offerId,
    requested: bidEvent.data?.quantity
  };
  if (reason === 'QUANTITY_UNAVAILABLE') data.available = Math.max(0, available ?? 0);
  const envelope = {
    type: 'bid-rejected',
    cycleId: bidEvent.cycleId,
    reason,
    code: BID_REJECTED_CODES[reason],
    routingKey: `city.${bidEvent.cityId}`,
    data
  };

  try {
    return await dispatchToConnector(connectorUrl, envelope, { fetchFn });
  } catch (err) {
    console.error(`[seller] Error enviando bid-rejected a ${bidEvent.cityId}:`, err.message);
    return null;
  }
}

/**
 * Extrae el código de ciudad de un userId con formato city.<CITY>.
 */
function cityFromUserId(userId) {
  const match = typeof userId === 'string' ? userId.match(/^city\.([A-Z]{3})$/) : null;
  return match ? match[1] : null;
}

/**
 * Despacha un sobre nack hacia la ciudad compradora reportando el rechazo de protocolo.
 */
async function sendBidNack({
  bidEvent,
  reason = 'IDENTITY_MISMATCH',
  code = 403,
  message = 'user_id no corresponde al cityId indicado',
  connectorUrl = CONNECTOR_URL,
  fetchFn = globalThis.fetch
} = {}) {
  if (!bidEvent || !bidEvent.cityId || !bidEvent.msgId || !connectorUrl) return null;
  const envelope = {
    type: 'nack',
    cycleId: bidEvent.cycleId,
    reason,
    code,
    routingKey: `city.${bidEvent.cityId}`,
    data: {
      target: bidEvent.msgId,
      message
    }
  };

  try {
    return await dispatchToConnector(connectorUrl, envelope, { fetchFn });
  } catch (err) {
    console.error(`[seller] Error enviando nack a ${bidEvent.cityId}:`, err.message);
    return null;
  }
}

/**
 * Interruptor de emergencia: retira las ofertas activas (las marca withdrawn y
 * publica offer-withdrawn). Los bids que lleguen después se rechazan con
 * OFFER_WITHDRAWN. Los swaps ya propuestos siguen su curso en la wallet.
 */
async function withdrawActiveOffers(pool) {
  return withTransaction(pool, async (client) => {
    const res = await client.query(
      `UPDATE seller_offers SET status = 'withdrawn', updated_at = now()
       WHERE status = 'active'
       RETURNING offer_id AS "offerId", cycle_id AS "cycleId"`
    );
    for (const offer of res.rows) await enqueueOfferWithdrawn(client, offer.offerId);
    return res.rows;
  });
}

/**
 * Registra o actualiza la oferta vendible del ciclo actual para nuestra ciudad.
 */
async function createSellerOffer(pool, { offerId, cycleId, totalQuantity, pricePerEnergy, cityId = 'REE', minBid = null, lastBidAt = null, closesAt = null,
  floorPrice = null, decayMinutes = 0, lastOfferAt = null, publishedAt = null }) {
  if (!offerId || typeof offerId !== 'string') fail('offerId requerido');
  if (!cycleId || typeof cycleId !== 'string') fail('cycleId requerido');
  if (!Number.isInteger(totalQuantity) || totalQuantity <= 0) fail('totalQuantity debe ser entero positivo');
  if (typeof pricePerEnergy !== 'number' || !Number.isFinite(pricePerEnergy) || pricePerEnergy <= 0) {
    fail('pricePerEnergy debe ser número positivo');
  }

  const { rows } = await pool.query(
    `INSERT INTO seller_offers (offer_id, cycle_id, city_id, total_quantity, price_per_energy, status, min_bid, last_bid_at, closes_at,
                                start_price, floor_price, decay_minutes, last_offer_at, published_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $5, $9, $10, $11, $12, now())
     ON CONFLICT (offer_id) DO UPDATE SET
       total_quantity = EXCLUDED.total_quantity,
       price_per_energy = EXCLUDED.price_per_energy,
       status = 'active',
       min_bid = COALESCE(EXCLUDED.min_bid, seller_offers.min_bid),
       last_bid_at = COALESCE(EXCLUDED.last_bid_at, seller_offers.last_bid_at),
       closes_at = COALESCE(EXCLUDED.closes_at, seller_offers.closes_at),
       start_price = EXCLUDED.start_price,
       floor_price = EXCLUDED.floor_price,
       decay_minutes = EXCLUDED.decay_minutes,
       last_offer_at = COALESCE(EXCLUDED.last_offer_at, seller_offers.last_offer_at),
       published_at = COALESCE(EXCLUDED.published_at, seller_offers.published_at),
       updated_at = now()
     RETURNING offer_id AS "offerId", cycle_id AS "cycleId", city_id AS "cityId",
               total_quantity AS "totalQuantity", price_per_energy::text AS "pricePerEnergy",
               status`,
    [offerId, cycleId, cityId, totalQuantity, round2(pricePerEnergy),
      Number.isInteger(minBid) && minBid > 0 ? minBid : null, toDate(lastBidAt), toDate(closesAt),
      Number.isFinite(floorPrice) && floorPrice > 0 ? round2(Math.min(floorPrice, pricePerEnergy)) : null,
      Number.isInteger(decayMinutes) && decayMinutes > 0 ? decayMinutes : 0,
      toDate(lastOfferAt), toDate(publishedAt)]
  );
  return rows[0];
}

/**
 * Obtiene la oferta del vendedor junto a su inventario disponible en tiempo real.
 */
async function getSellerOffer(pool, offerId) {
  const { rows } = await pool.query(
    `SELECT o.offer_id AS "offerId", o.cycle_id AS "cycleId", o.city_id AS "cityId",
            o.total_quantity AS "totalQuantity", o.price_per_energy::text AS "pricePerEnergy",
            o.status, o.closes_at AS "closesAt",
            (o.total_quantity - COALESCE(SUM(b.requested_quantity) FILTER (WHERE b.status IN ('reserved', 'proposed', 'settled')), 0))::int AS available
     FROM seller_offers o
     LEFT JOIN seller_bids b ON b.offer_id = o.offer_id
     WHERE o.offer_id = $1
     GROUP BY o.offer_id`,
    [offerId]
  );
  if (!rows.length) return null;
  return rows[0];
}

/**
 * Procesa un bid entrante de manera estrictamente serializada por oferta usando advisory lock.
 * Gestiona idempotencia por idpk (RF05) y reserva inventario antes de llamar a la wallet.
 */
async function processIncomingBid(pool, bidEvent, {
  walletClient,
  requireWallet = false,
  expiresAtOffsetMs = 45_000,
  now = () => Date.now(),
  connectorUrl = CONNECTOR_URL,
  fetchFn = globalThis.fetch
} = {}) {
  if (!bidEvent || typeof bidEvent !== 'object') fail('Evento bid inválido');
  const idpk = bidEvent.idpk;
  if (!idpk || typeof idpk !== 'string') fail('bid requiere idpk');

  const data = bidEvent.data || {};
  const offerId = data.offerId;
  const quantity = data.quantity;
  const buyerCityId = bidEvent.cityId;
  const cycleId = bidEvent.cycleId;
  const userId = bidEvent.userId;

  if (!offerId || typeof offerId !== 'string') fail('bid requiere data.offerId');
  if (!Number.isInteger(quantity) || quantity <= 0) fail('bid requiere data.quantity entero positivo');

  // Rechazos que no dependen del estado de la oferta (no se reserva nada).
  const rejectEarly = async (reason) => {
    await sendBidRejected({ bidEvent, reason, available: 0, connectorUrl, fetchFn }).catch(() => null);
    return { accepted: false, duplicate: false, reason, available: 0 };
  };
  if (buyerCityId === OWN_CITY) return rejectEarly('SELF_TRADE');
  // Sin cliente de la wallet el swap nunca se propondría y la cantidad quedaría
  // reservada para siempre.
  if (requireWallet && !(walletClient && typeof walletClient.proposeSwap === 'function')) {
    return rejectEarly('OFFER_WITHDRAWN');
  }

  // Validación defensiva de identidad (RF05 / AGENTS.md):
  // Si viene provisto userId, debe coincidir estrictamente con city.<cityId>
  if (userId) {
    const senderCity = cityFromUserId(userId);
    if (!senderCity || senderCity !== buyerCityId) {
      const detail = `user_id ${userId} no corresponde al cityId ${buyerCityId || '(ausente)'}.`;
      await pool.query(
        `INSERT INTO rejected_messages
         (id, idpk, msg_id, type, category, reason, code, payload, received_at, routing_key, detail, response_status)
         VALUES ($1, $2, $3, $4, 'NACK', 'IDENTITY_MISMATCH', 403, $5, $6, $7, $8, 'sent')`,
        [
          randomUUID(),
          idpk,
          bidEvent.msgId || null,
          'bid',
          JSON.stringify(bidEvent),
          bidEvent.receivedAt || new Date().toISOString(),
          `city.${buyerCityId}`,
          detail
        ]
      );

      await sendBidNack({
        bidEvent,
        reason: 'IDENTITY_MISMATCH',
        code: 403,
        message: detail,
        connectorUrl,
        fetchFn
      }).catch(() => null);

      return {
        accepted: false,
        duplicate: false,
        nack: true,
        reason: 'IDENTITY_MISMATCH',
        code: 403,
        detail
      };
    }
  }

  // Modo saga (E3, 2.2): flag congelado del ciclo + máquina configurada + relay del outbox encendido.
  // Se resuelve antes de abrir la tx para no alargar el lock de la oferta.
  const sagaArn = process.env.SELLER_SAGA_STATE_MACHINE_ARN;
  let sagaMode = false;
  if (sagaArn && process.env.OUTBOX_RELAY_ENABLED === 'true') {
    const cycleConfig = await config.getForCycle(pool, cycleId).catch(() => null);
    sagaMode = cycleConfig?.sagaEnabled === true;
  }

  const client = await pool.connect();
  let decision = null;

  try {
    await client.query('BEGIN');

    // 1. Candado exclusivo a nivel de base de datos indexado por offerId
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [offerId]);

    // 2. Idempotencia (RF05): Si ya recibimos este bid, retornamos su respuesta previa
    const existing = await client.query(
      `SELECT idpk, offer_id AS "offerId", requested_quantity AS "requestedQuantity",
              status, rejection_reason AS "rejectionReason", swap_idpk AS "swapIdpk"
       FROM seller_bids
       WHERE idpk = $1`,
      [idpk]
    );

    if (existing.rowCount > 0) {
      const prev = existing.rows[0];
      const isAccepted = prev.status !== 'rejected';

      // RF05: Registrar intento duplicado en la tabla de auditoría rejected_messages
      await client.query(
        `INSERT INTO rejected_messages
         (id, idpk, msg_id, type, category, reason, payload, received_at, detail)
         VALUES ($1, $2, $3, $4, 'DUPLICADO', 'DUPLICATE_IDPK', $5, $6, $7)`,
        [
          randomUUID(),
          idpk,
          bidEvent.msgId || null,
          'bid',
          JSON.stringify(bidEvent),
          bidEvent.receivedAt || new Date().toISOString(),
          `Bid duplicado recibido (idpk=${idpk}). Estado previo: ${prev.status}`
        ]
      );

      await client.query('COMMIT');
      return {
        duplicate: true,
        accepted: isAccepted,
        reason: prev.rejectionReason || null,
        swapIdpk: prev.swapIdpk || null,
        status: prev.status
      };
    }

    // 3. Verificar estado de la oferta y calcular inventario disponible
    const offerRes = await client.query(
      `SELECT o.total_quantity, o.price_per_energy, o.status, o.min_bid, o.last_bid_at, o.closes_at,
              (o.total_quantity - COALESCE(SUM(b.requested_quantity) FILTER (WHERE b.status IN ('reserved', 'proposed', 'settled')), 0))::int AS available
       FROM seller_offers o
       LEFT JOIN seller_bids b ON b.offer_id = o.offer_id
       WHERE o.offer_id = $1
       GROUP BY o.total_quantity, o.price_per_energy, o.status, o.min_bid, o.last_bid_at, o.closes_at`,
      [offerId]
    );

    // Oferta inexistente: no se guarda el bid (seller_bids exige una oferta existente).
    // Lanzar aquí respondería 500 y el connector reencolaría el bid sin fin.
    if (!offerRes.rowCount) {
      await client.query('COMMIT');
      await sendBidRejected({ bidEvent, reason: 'OFFER_WITHDRAWN', connectorUrl, fetchFn }).catch(() => null);
      return { accepted: false, reason: 'OFFER_WITHDRAWN', available: 0, duplicate: false };
    }

    // El bid no trae precio: el precio es el de la oferta y es final (protocolo v3).
    const pricePerEnergy = Number(offerRes.rows[0].price_per_energy);

    const offer = offerRes.rows[0];
    const lastBidAt = toDate(offer.last_bid_at);
    const closesAt = toDate(offer.closes_at);
    let reason = null;
    if (offer.status === 'closed' || (lastBidAt && now() >= lastBidAt.getTime())) reason = 'MARKET_CLOSED';
    else if (offer.status === 'withdrawn') reason = 'OFFER_WITHDRAWN';
    else if (offer.status !== 'active') reason = 'QUANTITY_UNAVAILABLE';
    else if (Number.isInteger(offer.min_bid) && quantity < offer.min_bid) reason = 'BID_TOO_SMALL';

    if (reason) {
      await client.query(
        `INSERT INTO seller_bids (idpk, offer_id, cycle_id, buyer_city_id, buyer_user_id, requested_quantity, price_per_energy, status, rejection_reason, raw_payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'rejected', $8, $9)`,
        [idpk, offerId, cycleId, buyerCityId, bidEvent.userId || null, quantity, round2(pricePerEnergy), reason, JSON.stringify(bidEvent)]
      );
      await client.query('COMMIT');
      const available = reason === 'QUANTITY_UNAVAILABLE' ? 0 : offer.available;
      await sendBidRejected({ bidEvent, reason, available, connectorUrl, fetchFn }).catch(() => null);
      return { accepted: false, reason, available, duplicate: false };
    }

    // El swap tiene que vencer antes del cierre del mercado (máximo 60 s según la wallet).
    let expiresAtMs = now() + Math.min(expiresAtOffsetMs, 60_000);
    if (closesAt) expiresAtMs = Math.min(expiresAtMs, closesAt.getTime() - CLOSE_MARGIN_MS);
    if (expiresAtMs - now() < MIN_SWAP_TTL_MS) {
      await client.query(
        `INSERT INTO seller_bids (idpk, offer_id, cycle_id, buyer_city_id, buyer_user_id, requested_quantity, price_per_energy, status, rejection_reason, raw_payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'rejected', 'MARKET_CLOSED', $8)`,
        [idpk, offerId, cycleId, buyerCityId, bidEvent.userId || null, quantity, round2(pricePerEnergy), JSON.stringify(bidEvent)]
      );
      await client.query('COMMIT');
      await sendBidRejected({ bidEvent, reason: 'MARKET_CLOSED', connectorUrl, fetchFn }).catch(() => null);
      return { accepted: false, reason: 'MARKET_CLOSED', available: offer.available, duplicate: false };
    }

    const { available } = offer;

    // 4. ¿Alcanza el stock para este bid?
    if (quantity <= available) {
      const swapIdpk = randomUUID();
      await client.query(
        `INSERT INTO seller_bids (idpk, offer_id, cycle_id, buyer_city_id, buyer_user_id, requested_quantity, price_per_energy, status, swap_idpk, raw_payload, via_saga)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'reserved', $8, $9, $10)`,
        [idpk, offerId, cycleId, buyerCityId, bidEvent.userId || null, quantity, round2(pricePerEnergy), swapIdpk, JSON.stringify(bidEvent), sagaMode]
      );
      await enqueueOfferUpdated(client, offerId, new Date(now()));
      if (sagaMode) {
        // Misma tx que la reserva: o quedan ambas o ninguna. name de la ejecución = idpk del bid.
        await outbox.enqueue(client, {
          kind: 'start-execution',
          idpk,
          cycleId,
          stateMachineArn: sagaArn,
          deadlineAt: closesAt || undefined,
          now: new Date(now()),
          input: {
            idpk,
            swapIdpk,
            cancelIdpk: randomUUID(),
            cycleId,
            offerId,
            buyerCityId,
            bidMsgId: bidEvent.msgId,
            quantity,
            pricePerEnergy: round2(pricePerEnergy),
            expiresAt: new Date(expiresAtMs).toISOString(),
            closesAt: closesAt ? closesAt.toISOString() : undefined,
            startedAt: new Date(now()).toISOString()
          }
        });
      }
      await client.query('COMMIT');

      decision = {
        accepted: true,
        duplicate: false,
        swapIdpk,
        quantity,
        pricePerEnergy: round2(pricePerEnergy),
        available: available - quantity,
        offerId,
        buyerCityId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        viaSaga: sagaMode
      };
    } else {
      // Stock insuficiente: rechazar con QUANTITY_UNAVAILABLE e informar remanente
      await client.query(
        `INSERT INTO seller_bids (idpk, offer_id, cycle_id, buyer_city_id, buyer_user_id, requested_quantity, price_per_energy, status, rejection_reason, raw_payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'rejected', 'QUANTITY_UNAVAILABLE', $8)`,
        [idpk, offerId, cycleId, buyerCityId, bidEvent.userId || null, quantity, round2(pricePerEnergy), JSON.stringify(bidEvent)]
      );
      await client.query('COMMIT');

      // Notificar al comprador con bid-rejected informando available
      await sendBidRejected({ bidEvent, available, connectorUrl, fetchFn }).catch(() => null);

      return {
        accepted: false,
        duplicate: false,
        reason: 'QUANTITY_UNAVAILABLE',
        available
      };
    }
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // 5. Fuera de la transacción y del lock: si fue aceptado y contamos con cliente de wallet, proponemos el swap
  if (decision && decision.accepted && !decision.viaSaga && walletClient && typeof walletClient.proposeSwap === 'function') {
    try {
      const swapResult = await walletClient.proposeSwap({
        give: { asset: 'KWH', amount: decision.quantity },
        take: { asset: 'CR', amount: round2(decision.quantity * decision.pricePerEnergy) },
        expiresAt: decision.expiresAt,
        // El comprador verifica que el memo del token sea el offerId.
        memo: offerId
      }, { idpk: decision.swapIdpk });
      // El 202 solo significa "recibido": el bid pasa a 'proposed' y se envía
      // bid-accepted cuando llega el evento swap-proposed (handleSwapProposed).
      decision.walletStatus = swapResult?.status || null;
      // 'failed' = la wallet rechazó la petición en forma definitiva (401/404/422):
      // el swap no existe, así que la cantidad se libera y se avisa al comprador.
      // 'pending' (sin respuesta definitiva) mantiene la reserva: puede haberse procesado.
      if (decision.walletStatus === 'failed') {
        await releaseAndReject(pool, { idpk, bidEvent, connectorUrl, fetchFn });
        decision.accepted = false;
        decision.reason = 'QUANTITY_UNAVAILABLE';
      }
    } catch (walletErr) {
      console.error(`[seller] Error al proponer swap a wallet para bid ${idpk}:`, walletErr.message);
      const isTimeout = walletErr.name === 'TimeoutError' || /timed?\s*out/i.test(walletErr.message || '');
      if (!isTimeout) {
        await releaseAndReject(pool, { idpk, bidEvent, connectorUrl, fetchFn });
        decision.accepted = false;
        decision.reason = 'QUANTITY_UNAVAILABLE';
      }
    }
  }

  if (decision && decision.accepted && decision.available === 0) {
    await withTransaction(pool, (txClient) => enqueueOfferWithdrawn(txClient, offerId, new Date(now())));
  }

  return decision;
}

/**
 * Libera la reserva de un bid cuyo swap no llegó a existir y avisa al comprador
 * con QUANTITY_UNAVAILABLE y el disponible actual, para que pueda reintentar.
 */
async function releaseAndReject(pool, { idpk, bidEvent, connectorUrl = CONNECTOR_URL, fetchFn = globalThis.fetch }) {
  const offer = await withTransaction(pool, async (client) => {
    const { rows } = await client.query(
      `UPDATE seller_bids SET status = 'released', rejection_reason = 'WALLET_REJECTED', updated_at = now()
       WHERE idpk = $1 AND status = 'reserved'
       RETURNING offer_id AS "offerId"`,
      [idpk]
    );
    if (!rows.length) return null;
    await enqueueOfferUpdated(client, rows[0].offerId);
    return getSellerOffer(client, rows[0].offerId);
  });
  if (!offer) return null;
  await sendBidRejected({ bidEvent, reason: 'QUANTITY_UNAVAILABLE', available: offer.available, connectorUrl, fetchFn }).catch(() => null);
  return offer;
}

/**
 * Al llegar swap-proposed (la wallet ya retiene los kWh), marca el bid como
 * 'proposed', guarda el swapId y envía bid-accepted al comprador con el token si viene provisto.
 * El evento se aparea por data.idpk o swapIdpk.
 */
async function handleSwapProposed(pool, eventOrOpts, { connectorUrl = CONNECTOR_URL, fetchFn = globalThis.fetch } = {}) {
  const data = eventOrOpts?.data || eventOrOpts || {};
  const swapId = data.swapId;
  const swapIdpk = data.idpk || data.swapIdpk;
  const token = data.token;
  if (!swapIdpk && !swapId) fail('swapIdpk o swapId requerido');

  const { rows } = await pool.query(
    `UPDATE seller_bids
     SET status = 'proposed', swap_id = COALESCE($2, swap_id), updated_at = now()
     WHERE (($1::text IS NOT NULL AND swap_idpk::text = lower($1)) OR ($2::text IS NOT NULL AND swap_id = $2))
       AND status IN ('reserved', 'proposed')
     RETURNING idpk, offer_id AS "offerId", cycle_id AS "cycleId", buyer_city_id AS "buyerCityId",
               requested_quantity AS "quantity", requested_quantity AS "requestedQuantity",
               price_per_energy::float8 AS "pricePerEnergy", status, swap_id AS "swapId", raw_payload AS "rawPayload", via_saga AS "viaSaga"`,
    [swapIdpk || null, swapId || null]
  );
  const bid = rows[0];
  if (!bid) return null;

  // Con saga, el estado Avisar publica bid-accepted: aquí no se duplica.
  if (token && !bid.viaSaga) {
    const bidMsgId = bid.rawPayload?.msgId;
    if (bidMsgId) {
      const envelope = {
        type: 'bid-accepted',
        cycleId: bid.cycleId,
        routingKey: `city.${bid.buyerCityId}`,
        data: {
          target: bidMsgId,
          offerId: bid.offerId,
          quantity: bid.quantity,
          pricePerEnergy: bid.pricePerEnergy,
          amount: round2(bid.quantity * bid.pricePerEnergy),
          swapId: swapId,
          swapToken: token,
          expiresAt: data.expiresAt
        }
      };
      try {
        await dispatchToConnector(connectorUrl, envelope, { fetchFn });
      } catch (err) {
        console.error(`[seller] Error enviando bid-accepted a ${bid.buyerCityId}:`, err.message);
      }
      return envelope;
    }
  }

  return bid;
}

/**
 * La wallet rechazó NUESTRA propuesta (swap-rejected con operation 'propose', por
 * ejemplo INSUFFICIENT_ASSET): el swap no existe, el comprador nunca recibió
 * bid-accepted. Se libera la cantidad y se le avisa con bid-rejected.
 */
async function handleProposalRejected(pool, { swapIdpk, swapId }, { connectorUrl = CONNECTOR_URL, fetchFn = globalThis.fetch } = {}) {
  if (!swapIdpk && !swapId) return null;
  const released = await withTransaction(pool, async (client) => {
    const { rows } = await client.query(
      `UPDATE seller_bids
       SET status = 'released', rejection_reason = 'PROPOSAL_REJECTED', updated_at = now()
       WHERE (($1::text IS NOT NULL AND swap_idpk::text = lower($1)) OR ($2::text IS NOT NULL AND swap_id = $2))
          AND status IN ('reserved', 'proposed')
       RETURNING offer_id AS "offerId", raw_payload AS "rawPayload"`,
      [swapIdpk || null, swapId || null]
    );
    const bid = rows[0];
    if (!bid) return null;
    await enqueueOfferUpdated(client, bid.offerId);
    return { bid, offer: await getSellerOffer(client, bid.offerId) };
  });
  if (!released) return null;
  await sendBidRejected({ bidEvent: released.bid.rawPayload, reason: 'QUANTITY_UNAVAILABLE', available: released.offer.available, connectorUrl, fetchFn }).catch(() => null);
  return released.bid;
}

/**
 * Transiciona el bid a 'settled' cuando la wallet notifica swap-settled.
 */
async function handleSwapSettled(pool, { swapIdpk, swapId }) {
  if (!swapIdpk && !swapId) fail('swapIdpk o swapId requerido');
  const res = await pool.query(
    `UPDATE seller_bids
     SET status = 'settled', swap_id = COALESCE($1, swap_id), updated_at = now()
     WHERE (swap_idpk = $2 OR ($1::text IS NOT NULL AND swap_id = $1))
       AND status IN ('reserved', 'proposed')
     RETURNING idpk, offer_id AS "offerId", requested_quantity AS "requestedQuantity", status`,
    [swapId || null, swapIdpk || null]
  );
  return res.rows[0] || null;
}

/**
 * Transiciona el bid a 'released' ante swap-expired o swap-rejected, liberando el inventario.
 */
async function handleSwapReleased(pool, { swapIdpk, swapId, reason = 'SWAP_EXPIRED' }) {
  if (!swapIdpk && !swapId) fail('swapIdpk o swapId requerido');
  const res = await pool.query(
    `UPDATE seller_bids
     SET status = 'released', rejection_reason = $1, updated_at = now()
     WHERE (swap_idpk = $2 OR ($3::text IS NOT NULL AND swap_id = $3))
       AND status IN ('reserved', 'proposed')
     RETURNING idpk, offer_id AS "offerId", requested_quantity AS "requestedQuantity", status`,
    [reason, swapIdpk || null, swapId || null]
  );
  return res.rows[0] || null;
}

/**
 * Libera la cantidad de un swap que terminó sin liquidarse (vencido, cancelado o
 * con el accept del comprador rechazado) y, si la oferta sigue activa, publica
 * offer-updated con el remanente corregido para que los compradores lo vean.
 */
async function releaseSwap(pool, { swapIdpk = null, swapId = null, reason }) {
  return withTransaction(pool, async (client) => {
    const released = await handleSwapReleased(client, { swapIdpk, swapId, reason });
    if (released) await enqueueOfferUpdated(client, released.offerId);
    return released;
  });
}

/**
 * Bajada de precio durante el ciclo (ADR 0006). Cada minuto desde que se publicó,
 * el precio baja en línea recta desde start_price hasta floor_price, al que llega
 * en decay_minutes. No baja después de lastOfferAt (ya no se aceptan offer-updated)
 * ni de una oferta retirada o agotada. Cada baja se publica con offer-updated.
 *
 * Se toma el mismo lock que processIncomingBid para que un bid no se reserve con
 * un precio que ya se reemplazó. El UPDATE solo baja (price > nuevo), así que dos
 * instancias o dos ticks seguidos no publican dos veces el mismo escalón.
 */
function decayedPrice({ startPrice, floorPrice, decayMinutes, publishedAt, at }) {
  if (!(decayMinutes > 0) || !(startPrice > floorPrice)) return null;
  const steps = Math.floor((at - publishedAt) / 60_000);
  if (steps <= 0) return null;
  const frac = Math.min(1, steps / decayMinutes);
  return Math.max(floorPrice, round2(startPrice - (startPrice - floorPrice) * frac));
}

async function decayOfferPrices(pool, { now = () => Date.now() } = {}) {
  const { rows } = await pool.query(
    `SELECT offer_id AS "offerId", cycle_id AS "cycleId", price_per_energy::float8 AS price,
            start_price::float8 AS "startPrice", floor_price::float8 AS "floorPrice",
            decay_minutes AS "decayMinutes", published_at AS "publishedAt", last_offer_at AS "lastOfferAt"
     FROM seller_offers
     WHERE status = 'active' AND decay_minutes > 0 AND published_at IS NOT NULL
       AND start_price IS NOT NULL AND floor_price IS NOT NULL AND price_per_energy > floor_price`
  );
  const changed = [];
  for (const o of rows) {
    const at = now();
    if (o.lastOfferAt && at >= new Date(o.lastOfferAt).getTime()) continue;
    const target = decayedPrice({ ...o, publishedAt: new Date(o.publishedAt).getTime(), at });
    if (target === null || target >= o.price) continue;

    const client = await pool.connect();
    let updated = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [o.offerId]);
      const res = await client.query(
        `UPDATE seller_offers SET price_per_energy = $2, updated_at = now()
         WHERE offer_id = $1 AND status = 'active' AND price_per_energy > $2`,
        [o.offerId, target]
      );
      updated = res.rowCount > 0;
      if (updated && (await getSellerOffer(client, o.offerId)).available > 0) {
        await enqueueOfferUpdated(client, o.offerId, new Date(at));
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    if (!updated) continue;
    changed.push({ offerId: o.offerId, pricePerEnergy: target });
  }
  return changed;
}

/**
 * Libera reservas de vendedor cuya fila `start-execution` en el outbox quedó
 * `expired` o `failed` (la saga nunca arrancó). En la misma transacción suelta
 * el inventario y encola `offer-updated` con el `remaining` real, evitando
 * reservas huérfanas al cierre (ADR 0007 / tarea 3.3).
 */
async function releaseOrphanSagaBids(pool, {
  connectorUrl = CONNECTOR_URL,
  fetchFn = globalThis.fetch,
  now = () => Date.now()
} = {}) {
  const { rows: orphans } = await pool.query(
    `SELECT b.idpk, b.offer_id AS "offerId", o.status AS "outboxStatus"
     FROM seller_bids b
     JOIN outbox o ON o.kind = 'start-execution' AND o.idpk::text = b.idpk::text
     WHERE b.via_saga = true
       AND b.status = 'reserved'
       AND o.status IN ('expired', 'failed')
     ORDER BY b.created_at ASC`
  );

  const released = [];
  for (const row of orphans) {
    const isExpired = row.outboxStatus === 'expired';
    const rejectionReason = isExpired ? 'SAGA_START_EXPIRED' : 'SAGA_START_FAILED';
    const bidRejectedReason = isExpired ? 'MARKET_CLOSED' : 'QUANTITY_UNAVAILABLE';

    const result = await withTransaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [row.offerId]);
      const { rows } = await client.query(
        `UPDATE seller_bids
         SET status = 'released', rejection_reason = $2, updated_at = now()
         WHERE idpk = $1 AND status = 'reserved'
         RETURNING idpk, offer_id AS "offerId", raw_payload AS "rawPayload"`,
        [row.idpk, rejectionReason]
      );
      if (!rows.length) return null;
      await enqueueOfferUpdated(client, row.offerId, new Date(now()));
      const offer = await getSellerOffer(client, row.offerId);
      return { bid: rows[0], offer };
    });

    if (!result) continue;
    const available = result.offer ? result.offer.available : 0;
    if (result.bid.rawPayload) {
      await sendBidRejected({
        bidEvent: result.bid.rawPayload,
        reason: bidRejectedReason,
        available,
        connectorUrl,
        fetchFn
      }).catch(() => null);
    }
    released.push({
      idpk: result.bid.idpk,
      offerId: result.bid.offerId,
      reason: rejectionReason,
      available
    });
  }

  return released;
}

function startOrphanSagaReaper(pool, {
  enabled = true,
  intervalMs = 10_000,
  connectorUrl = CONNECTOR_URL,
  fetchFn = globalThis.fetch,
  now = () => Date.now(),
  onError = (err) => console.error('[seller] Error liberando reservas huérfanas de saga:', err.message)
} = {}) {
  if (!enabled) return { stop: () => {} };
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const released = await releaseOrphanSagaBids(pool, { connectorUrl, fetchFn, now });
      for (const item of released) {
        console.warn(`[seller] Reserva huérfana liberada: bid=${item.idpk} offer=${item.offerId} reason=${item.reason} available=${item.available}`);
      }
    } catch (err) {
      onError(err);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  tick();
  return { stop: () => clearInterval(timer) };
}

module.exports = {
  decayedPrice,
  decayOfferPrices,
  releaseSwap,
  releaseOrphanSagaBids,
  startOrphanSagaReaper,
  createSellerOffer,
  getSellerOffer,
  processIncomingBid,
  handleSwapProposed,
  handleProposalRejected,
  handleSwapSettled,
  handleSwapReleased,
  calculateSellerPrice,
  publishSellerOffer,
  sendBidRejected,
  sendBidNack,
  cityFromUserId,
  releaseAndReject,
  withdrawActiveOffers,
  dispatchToConnector
};
