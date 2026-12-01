require('dotenv').config();
require('newrelic');
// Logs con cycleId, idpk y swapId del mensaje en curso (RNF01). Va antes que el resto.
const log = require('./log');
log.install({ component: 'master' });
const express = require('express');
const { createPublicKey, randomUUID, timingSafeEqual, verify } = require('crypto');
const { Pool } = require('pg');
const ledger = require('./ledger');
const reports = require('./reports');
const negotiations = require('./negotiations');
const market = require('./market');
const seller = require('./seller');
const buyer = require('./buyer/worker');
const buyerConfig = require('./buyer/config');
const strategyConfig = require('./config');
const experiment = require('./experiment');
const reconciliation = require('./reconciliation');
const admin = require('./admin');
const cycles = require('./cycles');
const sagas = require('./sagas');
const outbox = require('./outbox');
const outboxTelemetry = require('./outbox/telemetry');
const feed = require('./feed');
const { SFNClient } = require('@aws-sdk/client-sfn');
const { createWalletClient } = require('./wallet');

const REPORTS_ENABLED = process.env.REPORTS_ENABLED !== 'false';
const sagaResumer = sagas.createSagaResumer({
  tableName: process.env.TASK_TOKENS_TABLE_NAME,
  region: process.env.AWS_REGION
});

let wallet = null;
let walletWorker;
let buyerWorker;
let reportWorker;
let negotiationWorker;
let outboxRelay;
let outboxLagReporter;
let outboxPruner;
let orphanSagaReaper;
let feedHub;

const PORT = process.env.PORT || 3000;
const AUTH_REQUIRED = process.env.AUTH_REQUIRED === 'true';
const AUTH0_ISSUER = process.env.AUTH0_ISSUER;
const AUTH0_AUDIENCE = process.env.AUTH0_AUDIENCE;
const AUTH0_JWKS_URL = process.env.AUTH0_JWKS_URL || (AUTH0_ISSUER ? `${AUTH0_ISSUER.replace(/\/$/, '')}/.well-known/jwks.json` : null);
const FEED_TICKET_SECRET = process.env.FEED_TICKET_SECRET;
const ALERT_WEBHOOK_SECRET = process.env.ALERT_WEBHOOK_SECRET;
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const CONNECTOR_URL = process.env.CONNECTOR_URL || 'http://connector:3001';
const MAX_PAGE_LIMIT = 100;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const app = express();
app.use(express.json({
  limit: '1mb',
  verify: (req, _res, buf) => {
    req.rawBody = buf.toString('utf8');
  }
}));
app.use(log.middleware);
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', CORS_ORIGIN);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

let jwksCache = { expiresAt: 0, keys: new Map() };

function unauthorized(res, message = 'Autenticacion requerida') {
  return res.status(401).json({ error: message });
}

async function getSigningKey(kid) {
  if (!AUTH0_JWKS_URL) throw new Error('Falta AUTH0_JWKS_URL');
  if (Date.now() >= jwksCache.expiresAt) {
    const response = await fetch(AUTH0_JWKS_URL);
    if (!response.ok) throw new Error(`No se pudo obtener el JWKS (${response.status})`);
    const body = await response.json();
    jwksCache = {
      expiresAt: Date.now() + 15 * 60 * 1000,
      keys: new Map((body.keys || []).map((key) => [key.kid, key])),
    };
  }
  const jwk = jwksCache.keys.get(kid);
  if (!jwk) throw new Error('La llave del token no esta en el JWKS');
  return createPublicKey({ key: jwk, format: 'jwk' });
}

async function authenticate(req, res, next) {
  if (!AUTH_REQUIRED) return next();
  const header = req.get('authorization') || '';
  const match = header.match(/^Bearer\s+([^\s]+)$/i);
  if (!match) return unauthorized(res);

  try {
    const [encodedHeader, encodedPayload, encodedSignature] = match[1].split('.');
    if (!encodedHeader || !encodedPayload || !encodedSignature) return unauthorized(res, 'Token invalido');
    const tokenHeader = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    if (tokenHeader.alg !== 'RS256' || typeof tokenHeader.kid !== 'string') return unauthorized(res, 'Algoritmo de token no permitido');
    const audienceValid = Array.isArray(claims.aud)
      ? claims.aud.includes(AUTH0_AUDIENCE)
      : claims.aud === AUTH0_AUDIENCE;
    if (claims.iss !== AUTH0_ISSUER || !audienceValid || !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000) {
      return unauthorized(res, 'Claims del token invalidos');
    }
    const key = await getSigningKey(tokenHeader.kid);
    const valid = verify(
      'RSA-SHA256',
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      key,
      Buffer.from(encodedSignature, 'base64url')
    );
    if (!valid) return unauthorized(res, 'Firma del token invalida');
    req.auth = claims;
    return next();
  } catch (err) {
    console.error('[master] Error autenticando request:', err.message);
    return unauthorized(res, 'Token invalido');
  }
}

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: Number(process.env.PGPORT) || 5432,
  user: process.env.PGUSER || 'energyshark',
  password: process.env.PGPASSWORD || 'energyshark',
  database: process.env.PGDATABASE || 'energyshark',
});

pool.on('error', (err) => {
  console.error('[master] Error inesperado en el pool de Postgres:', err.message);
});

async function initDb() {
  const maxRetries = 30;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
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
      await pool.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS cycle_id TEXT;');
      await pool.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS msg_id UUID;');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_events_seq ON events (seq);');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_events_cycle_id ON events (cycle_id);');

      await pool.query(`
        CREATE TABLE IF NOT EXISTS api_audit (
          id UUID PRIMARY KEY,
          idpk TEXT,
          msg_id UUID,
          type TEXT NOT NULL,
          cycle_id TEXT,
          reason TEXT NOT NULL,
          details JSONB NOT NULL DEFAULT '{}'::jsonb,
          received_at TIMESTAMPTZ NOT NULL,
          seq BIGSERIAL
        );
      `);
      await pool.query('CREATE INDEX IF NOT EXISTS idx_api_audit_received_at ON api_audit (received_at DESC);');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_api_audit_reason ON api_audit (reason);');

      await pool.query(`
        CREATE TABLE IF NOT EXISTS rejected_messages (
          id UUID PRIMARY KEY,
          idpk TEXT,
          msg_id TEXT,
          type TEXT,
          category TEXT NOT NULL CHECK (category IN ('DUPLICADO', 'DESCARTE', 'NACK')),
          reason TEXT NOT NULL,
          payload JSONB,
          received_at TIMESTAMPTZ NOT NULL,
          seq BIGSERIAL
        );
      `);
      await pool.query('CREATE INDEX IF NOT EXISTS idx_rejected_messages_idpk ON rejected_messages (idpk);');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_rejected_messages_seq ON rejected_messages (seq DESC);');
      await pool.query('ALTER TABLE rejected_messages ADD COLUMN IF NOT EXISTS raw_body TEXT;');
      await pool.query('ALTER TABLE rejected_messages ADD COLUMN IF NOT EXISTS routing_key TEXT;');
      await pool.query('ALTER TABLE rejected_messages ADD COLUMN IF NOT EXISTS detail TEXT;');
      await pool.query('ALTER TABLE rejected_messages ADD COLUMN IF NOT EXISTS code INTEGER;');
      await pool.query(`ALTER TABLE rejected_messages ADD COLUMN IF NOT EXISTS response_status TEXT NOT NULL DEFAULT 'none'
        CHECK (response_status IN ('none', 'pending', 'published'));`);
      await pool.query('ALTER TABLE rejected_messages ADD COLUMN IF NOT EXISTS response_payload JSONB;');

      await ledger.migrate(pool);
      console.log('[master] Conectado a Postgres. Tablas listas.');
      return;
    } catch (err) {
      console.error(`[master] Postgres no disponible aun (intento ${attempt}/${maxRetries}): ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  console.error('[master] No se pudo conectar a Postgres tras varios intentos. Saliendo.');
  process.exit(1);
}

app.get('/health', async (req, res) => {
  try {
    const result = await pool.query('SELECT COUNT(*)::int AS count FROM events');
    const reporter = reportWorker?.health || { enabled: false };
    const negotiator = negotiationWorker?.health || { enabled: false };
    const reporterHealthy = !reporter.enabled || (!reporter.lastError && Date.now() - Date.parse(reporter.lastTick || reporter.startedAt) < 60000);
    const negotiatorHealthy = !negotiator.enabled || (!negotiator.lastError && Date.now() - Date.parse(negotiator.lastTick || negotiator.startedAt) < 60000);
    const buyerHealth = buyerWorker?.health || { enabled: false };
    const buyerHealthy = !buyerHealth.enabled || (!buyerHealth.lastError && Date.now() - Date.parse(buyerHealth.lastTick || buyerHealth.startedAt) < 60000);
    const healthy = reporterHealthy && negotiatorHealthy && buyerHealthy;
    res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'error', uptime: process.uptime(), count: result.rows[0].count, reporter, negotiator, buyer: buyerHealth });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

async function insertEvent(event) {
  const result = await ledger.recordEvent(pool, event);
  reportWorker?.wake();
  negotiationWorker?.wake();
  buyerWorker?.wake();
  return result;
}

async function forwardToConnector(path, body) {
  const response = await fetch(`${CONNECTOR_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || `connector respondió ${response.status}`);
    error.statusCode = response.status;
    throw error;
  }
  return result;
}
app.post('/market', async (req, res) => {
     try {
       const result = await market.recordMarketMessage(pool, req.body);
       buyerWorker?.wake();
       res.status(result.duplicate ? 200 : 201).json(result);
     } catch (err) {
       if (err.statusCode !== 422) console.error('[master] Error al guardar mensaje de mercado:', err.message);
       res.status(err.statusCode || 500).json({ error: err.statusCode === 422 ? err.message : 'Error interno al guardar el mensaje de mercado' });
     }
   });

app.get('/buyer/config', authenticate, async (req, res) => {
  try { res.json(await buyerConfig.getConfig(pool)); }
  catch (error) { res.status(500).json({ error: error.message }); }
});
// Alias de /config (ADR 0006): spanSeconds y enabled (= marketEnabled) quedan en la misma
// configuración versionada que usa el vendedor. Apagar aquí apaga también al vendedor.
app.put('/buyer/config', authenticate, async (req, res) => {
  try {
    const { previous, ...config } = await buyerConfig.setConfig(pool, req.body);
    let withdrawn = [];
    if (previous.enabled && !config.enabled) {
      withdrawn = await seller.withdrawActiveOffers(pool, { connectorUrl: CONNECTOR_URL });
    }
    buyerWorker?.wake();
    console.log(`[config] Nueva versión ${config.version} vía /buyer/config`, JSON.stringify(req.body));
    res.json({ ...config, withdrawnOffers: withdrawn.map((o) => o.offerId) });
  } catch (error) { res.status(error.statusCode || 500).json({ error: error.statusCode === 422 ? error.message : 'Error interno' }); }
});

app.post('/seller/offer', async (req, res) => {
  try {
    const offer = await seller.createSellerOffer(pool, req.body);
    res.status(201).json(offer);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

app.get('/seller/offer/:offerId', async (req, res) => {
  try {
    const offer = await seller.getSellerOffer(pool, req.params.offerId);
    if (!offer) return res.status(404).json({ error: 'Oferta no encontrada' });
    res.json(offer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
app.post('/events', async (req, res) => {
  const body = req.body;

  if (!body || typeof body !== 'object') {
    return res.status(400).json({ error: 'Body invalido, se esperaba JSON' });
  }

  const { idpk, type, receivedAt } = body;

  if (!idpk || !type) {
    return res.status(400).json({ error: 'Faltan campos requeridos: idpk, type' });
  }

  const receivedAtValue = receivedAt || new Date().toISOString();

  if (type === 'bid') {
    try {
      const decision = await seller.processIncomingBid(pool, { ...body, receivedAt: receivedAtValue }, { walletClient: wallet, requireWallet: true });
      return res.status(200).json({ idpk, type: 'bid', decision });
    } catch (err) {
      console.error('[master] Error al procesar bid:', err.message);
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  }

  try {
    const result = await insertEvent({ ...body, receivedAt: receivedAtValue });

    if (!result.inserted) {
      await pool.query(
        `INSERT INTO rejected_messages
         (id, idpk, msg_id, type, category, reason, payload, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [randomUUID(), idpk, typeof body.msgId === 'string' ? body.msgId : null,
          type, 'DUPLICADO', 'DUPLICATE_IDPK', JSON.stringify(body), receivedAtValue]
      );
      return res.status(200).json({ message: 'Evento ya registrado (idpk duplicado)', idpk, duplicate: true });
    }

    if (type === 'status-statement') {
      const energy = body.data?.energy || {};
      const market = body.data?.market || {};
      const capacity = energy.generationCapacity || 0;
      const consumption = energy.consumption || 0;
      const generationCost = energy.generationCost || 0;
      const sellable = Number.isInteger(energy.sellable) ? energy.sellable : Math.floor(Math.max(0, capacity - consumption));
      let cycleConfig = null;
      try {
        cycleConfig = await strategyConfig.freezeForCycle(pool, body.cycleId);
      } catch (err) {
        console.error(`[config] No se pudo congelar la configuración de ${body.cycleId}:`, err.message);
      }
      if (cycleConfig && !cycleConfig.marketEnabled) {
        console.warn(`[config] Mercado apagado: no se publica oferta en ${body.cycleId}`);
      }
      if (sellable > 0 && cycleConfig?.marketEnabled) {
        let imbalancePrice = market.imbalancePrice;
        if (!Number.isFinite(imbalancePrice)) {
          console.warn(`[seller] status-statement sin market.imbalancePrice en ${body.cycleId}; se usa 3 × costo propio`);
          imbalancePrice = generationCost * 3;
        }
        seller.publishSellerOffer(pool, {
          cycleId: body.cycleId,
          sellable,
          generationCost,
          imbalancePrice,
          minBid: market.minBid,
          lastOfferAt: market.lastOfferAt,
          lastBidAt: market.lastBidAt,
          closesAt: market.closesAt,
          walletAvailable: Boolean(wallet),
          priceFactor: cycleConfig.priceFactor,
          maxQuantity: cycleConfig.maxQuantity,
          priceDecayMinutes: cycleConfig.priceDecayMinutes,
          connectorUrl: CONNECTOR_URL
        }).catch((err) => console.error('[seller] Error publicando oferta tras status-statement:', err.message));
      }
    }

    if (sagas.WALLET_RESUME_EVENTS.has(type)) {
      await sagaResumer.resumeFromWalletEvent(body)
        .catch((e) => console.error('[sagas] Error reanudando saga desde evento wallet:', e.message));
    }

    if (type === 'swap-proposed') {
      await seller.handleSwapProposed(pool, body, { connectorUrl: CONNECTOR_URL }).catch((e) => console.error('[seller] swap-proposed handler error:', e.message));
    } else if (type === 'swap-settled') {
      const swapId = body.data?.swapId;
      await seller.handleSwapSettled(pool, { swapId }).catch((e) => console.error('[seller] swap-settled handler error:', e.message));
    } else if (type === 'swap-expired' || type === 'swap-cancelled') {
      const swapId = body.data?.swapId;
      const swapIdpk = UUID_PATTERN.test(body.data?.idpk || '') ? body.data.idpk : null;
      await seller.releaseSwap(pool, { swapId, swapIdpk, reason: type }, { connectorUrl: CONNECTOR_URL }).catch((e) => console.error('[seller] swap-released handler error:', e.message));
    } else if (type === 'swap-rejected' && body.data?.operation === 'accept') {
      const swapId = body.data?.swapId;
      if (swapId) {
        console.warn(`[seller] El comprador no pudo aceptar ${swapId}: ${body.reason || body.data?.message || 'swap-rejected'}`);
        await seller.releaseSwap(pool, { swapId, reason: 'ACCEPT_REJECTED' }, { connectorUrl: CONNECTOR_URL }).catch((e) => console.error('[seller] swap-rejected (accept) handler error:', e.message));
      }
    } else if (type === 'swap-rejected' && body.data?.operation === 'propose') {
      const swapId = body.data?.swapId;
      const swapIdpk = UUID_PATTERN.test(body.data?.idpk || '') ? body.data.idpk : null;
      await seller.handleProposalRejected(pool, { swapId, swapIdpk }, { connectorUrl: CONNECTOR_URL }).catch((e) => console.error('[seller] swap-rejected handler error:', e.message));
    } else if (type === 'imbalance-settlement') {
      const cycleId = body.cycleId;
      if (cycleId) {
        reconciliation.reconcileCycle({ pool, walletClient: wallet, cycleId })
          .catch((e) => console.error('[reconciliation] Error en auto-conciliación al cierre:', e.message));
      }
    }

    console.log(`[master] Evento almacenado. id=${result.id} idpk=${idpk}`);
    res.status(201).json({ id: result.id, ledgerApplied: result.ledgerApplied });
  } catch (err) {
    console.error('[master] Error al guardar evento:', err.message);
    res.status(err.statusCode || 500).json({ error: err.statusCode === 422 ? err.message : 'Error interno al guardar el evento' });
  }
});

app.get('/config', authenticate, async (req, res) => {
  try {
    res.json(await strategyConfig.getCurrent(pool));
  } catch (err) {
    console.error('[config] Error leyendo configuración:', err.message);
    res.status(500).json({ error: 'Error interno' });
  }
});

app.get('/config/history', authenticate, async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), MAX_PAGE_LIMIT);
  try {
    res.json({ items: await strategyConfig.getHistory(pool, limit) });
  } catch (err) {
    console.error('[config] Error leyendo historial:', err.message);
    res.status(500).json({ error: 'Error interno' });
  }
});

app.get('/config/cycles/:cycleId', authenticate, async (req, res) => {
  try {
    const cfg = await strategyConfig.getForCycle(pool, req.params.cycleId);
    if (!cfg) return res.status(404).json({ error: 'Ciclo sin configuración congelada' });
    res.json(cfg);
  } catch (err) {
    console.error('[config] Error leyendo configuración del ciclo:', err.message);
    res.status(500).json({ error: 'Error interno' });
  }
});

// RF06: experimento de span. Datos por ciclo, agregado por span y contrafactual del libro.
app.get('/experiment/span', authenticate, async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), MAX_PAGE_LIMIT);
  try {
    const since = experiment.parseSince(req.query.since);
    const onlyDeficit = req.query.onlyDeficit !== 'false';
    const [summary, cycles, book] = await Promise.all([
      experiment.getSummary(pool, { since }),
      experiment.getCycles(pool, { since, limit, onlyDeficit }),
      experiment.getBookCounterfactual(pool, { since }),
    ]);
    res.json({ since, summary, cycles, book });
  } catch (err) {
    if (err.statusCode === 422) return res.status(422).json({ error: err.message });
    console.error('[experiment] Error leyendo el experimento de span:', err.message);
    res.status(500).json({ error: 'Error interno' });
  }
});

app.put('/config', authenticate, async (req, res) => {
  try {
    const result = await strategyConfig.updateConfig(pool, req.body, { updatedBy: req.auth?.sub || null });
    let withdrawn = [];
    if (result.previous.marketEnabled && !result.current.marketEnabled) {
      withdrawn = await seller.withdrawActiveOffers(pool, { connectorUrl: CONNECTOR_URL });
    }
    buyerWorker?.wake();
    console.log(`[config] Nueva versión ${result.current.version}`, JSON.stringify(req.body));
    res.json({ ...result.current, withdrawnOffers: withdrawn.map((o) => o.offerId) });
  } catch (err) {
    if (err.statusCode === 422) return res.status(422).json({ error: err.message });
    console.error('[config] Error actualizando configuración:', err.message);
    res.status(500).json({ error: 'Error interno' });
  }
});

app.post('/audit', async (req, res) => {
  const body = req.body;
  const discardReasons = new Set(['INVALID_JSON', 'INVALID_ENVELOPE', 'MISSING_MSGID', 'UNEXPECTED_ROUTING_KEY', 'INVALID_RESPONSE']);
  const nackCodes = { MALFORMED_MESSAGE: 422, UNKNOWN_TYPE: 400, IDPK_EQUALS_MSGID: 422, IDENTITY_MISMATCH: 403 };
  
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || !['DESCARTE', 'NACK'].includes(body.category) || typeof body.reason !== 'string'
      || typeof body.rawBody !== 'string' || typeof body.detail !== 'string' || !body.detail.trim()
      || (body.routingKey !== undefined && typeof body.routingKey !== 'string')) {
    return res.status(400).json({ error: 'Registro de auditoria invalido' });
  }
  if (body.category === 'DESCARTE' && !discardReasons.has(body.reason)) {
    return res.status(400).json({ error: 'Motivo de descarte invalido' });
  }
  if (body.category === 'NACK' && (!Object.hasOwn(nackCodes, body.reason) || body.code !== nackCodes[body.reason]
      || !body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)
      || !Object.hasOwn(body.payload, 'msgId'))) {
    return res.status(400).json({ error: 'Registro NACK requiere reason/code validos y el mensaje rechazado con msgId' });
  }
  
  const receivedAt = body.receivedAt ?? new Date().toISOString();
  if (typeof receivedAt !== 'string' || !Number.isFinite(Date.parse(receivedAt))) {
    return res.status(400).json({ error: 'receivedAt debe ser una fecha valida' });
  }
  
  const payload = body.payload ?? null;
  const id = randomUUID();
  try {
    await pool.query(
      `INSERT INTO rejected_messages
       (id, idpk, msg_id, type, category, reason, payload, received_at, raw_body, routing_key, detail, code, response_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [id, typeof payload?.idpk === 'string' ? payload.idpk : null,
        typeof payload?.msgId === 'string' ? payload.msgId : null,
        typeof payload?.type === 'string' ? payload.type : null,
        body.category, body.reason, JSON.stringify(payload), receivedAt,
        body.rawBody, body.routingKey ?? null, body.detail,
        body.category === 'NACK' ? body.code : null, body.category === 'NACK' ? 'pending' : 'none']
    );
    res.status(201).json({ id });
  } catch (err) {
    console.error('[master] Error al guardar auditoria:', err.message);
    res.status(500).json({ error: 'Error interno al guardar la auditoria' });
  }
});

app.patch('/audit/:id/response', async (req, res) => {
  const response = req.body?.response;
  const isUuid = value => typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
  const nackCodes = { MALFORMED_MESSAGE: 422, UNKNOWN_TYPE: 400, IDPK_EQUALS_MSGID: 422, IDENTITY_MISMATCH: 403 };
  
  if (!isUuid(req.params.id) || !response || response.type !== 'nack' || response.cityId !== 'REE'
      || !isUuid(response.msgId) || !isUuid(response.idpk) || response.msgId.toLowerCase() === response.idpk.toLowerCase()
      || typeof response.reason !== 'string' || !Object.hasOwn(nackCodes, response.reason)
      || response.code !== nackCodes[response.reason] || !response.data
      || !Object.hasOwn(response.data, 'target') || typeof response.data.message !== 'string'
      || !response.data.message.trim()) {
    return res.status(400).json({ error: 'Respuesta NACK invalida' });
  }
  try {
    const result = await pool.query(
      `UPDATE rejected_messages SET response_status = 'published', response_payload = $2::jsonb
       WHERE id = $1 AND category = 'NACK' AND reason = $3 AND code = $4
         AND payload->'msgId' = $5::jsonb AND detail = $6
         AND (response_status = 'pending' OR response_payload = $2::jsonb)
       RETURNING id`,
      [req.params.id, JSON.stringify(response), response.reason, response.code,
        JSON.stringify(response.data.target), response.data.message]
    );
    if (result.rowCount === 0) {
      const exists = await pool.query('SELECT id FROM rejected_messages WHERE id = $1', [req.params.id]);
      return res.status(exists.rowCount ? 409 : 404).json({ error: 'Registro no encontrado o respuesta no corresponde al NACK registrado' });
    }
    res.json({ id: req.params.id, responseStatus: 'published' });
  } catch (err) {
    console.error('[master] Error al registrar publicacion NACK:', err.message);
    res.status(500).json({ error: 'Error interno al registrar la publicacion NACK' });
  }
});

app.get('/audit', authenticate, async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), MAX_PAGE_LIMIT);
  const offset = (page - 1) * limit;

  const filters = { category: 'category', idpk: 'idpk', msgId: 'msg_id', type: 'type', reason: 'reason', responseStatus: 'response_status' };
  const clauses = [];
  const values = [];
  
  for (const [key, column] of Object.entries(filters)) {
    const value = req.query[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      return res.status(400).json({ error: `${key} debe ser un texto` });
    }
    values.push(value);
    clauses.push(`${column} = $${values.length}`);
  }
  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  try {
    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total FROM rejected_messages ${whereSql}`, values
    );
    const total = countResult.rows[0].total;
    const result = await pool.query(
      `SELECT id, idpk, msg_id AS "msgId", type, category, reason, code, detail,
              payload, raw_body AS "rawBody", routing_key AS "routingKey", received_at AS "receivedAt",
              response_status AS "responseStatus", response_payload AS "responsePayload"
       FROM rejected_messages
       ${whereSql}
       ORDER BY seq DESC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, limit, offset]
    );
    res.json({ page, limit, total, totalPages: Math.max(Math.ceil(total / limit), 1), data: result.rows });
  } catch (err) {
    console.error('[master] Error al consultar /audit:', err.message);
    res.status(500).json({ error: 'Error interno al consultar la auditoria' });
  }
});

app.get('/cycles/:cycleId/report', authenticate, async (req, res) => {
  try {
    const report = await reports.getReport(pool, req.params.cycleId);
    if (!report) return res.status(404).json({ error: 'Ciclo sin reporte programado' });
    res.json(report);
  } catch (err) {
    console.error('[master] Error al consultar reporte:', err.message);
    res.status(500).json({ error: 'Error al consultar reporte' });
  }
});

app.get('/cycles/:cycleId/ledger', authenticate, async (req, res) => {
  try {
    const state = await ledger.getCycleState(pool, req.params.cycleId);
    if (!state) return res.status(404).json({ error: 'Ciclo sin operaciones de ledger' });
    res.json({ ...state, scope: 'status-transfers-and-demands', historicalBaseline: 'zero-at-ledger-installation' });
  } catch (err) {
    console.error('[master] Error al consultar ledger:', err.message);
    res.status(500).json({ error: 'Error al consultar ledger' });
  }
});

app.get('/cycles/:cycleId/reconciliation', authenticate, async (req, res) => {
  try {
    const rec = await reconciliation.getReconciliation(pool, req.params.cycleId);
    if (!rec) return res.status(404).json({ error: 'Ciclo sin conciliacion registrada' });
    res.json(rec);
  } catch (err) {
    console.error('[master] Error al consultar conciliacion:', err.message);
    res.status(500).json({ error: 'Error al consultar conciliacion' });
  }
});

app.get('/cycles', authenticate, async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), MAX_PAGE_LIMIT);
  try {
    const result = await pool.query(
      `SELECT cycle_id AS "cycleId",
              COUNT(*)::int AS "operationCount",
              MIN(received_at) AS "startedAt",
              MAX(received_at) AS "lastOperationAt",
              (ARRAY_AGG(type ORDER BY seq DESC))[1] AS "lastOperationType",
              COALESCE(JSONB_AGG(package_body) FILTER (WHERE type = 'status-statement'), '[]') AS "statusStatements",
              COALESCE(JSONB_AGG(package_body) FILTER (WHERE type = 'transfer'), '[]') AS transfers,
              COALESCE(JSONB_AGG(package_body) FILTER (WHERE type = 'demand-statement'), '[]') AS "demandStatements",
              COALESCE(JSONB_AGG(package_body) FILTER (WHERE type = 'negotiation-proposal'), '[]') AS negotiations,
              COALESCE(JSONB_AGG(package_body) FILTER (WHERE type = 'negotiation-report'), '[]') AS "negotiationReports",
              (ARRAY_AGG(package_body ORDER BY seq DESC) FILTER (WHERE type = 'negotiation-report'))[1] AS "finalBalances"
       FROM events
       WHERE cycle_id IS NOT NULL
       GROUP BY cycle_id
       ORDER BY MAX(seq) DESC
       LIMIT $1 OFFSET $2`,
      [limit, (page - 1) * limit]
    );
    return res.json({ page, limit, data: result.rows });
  } catch (err) {
    console.error('[master] Error al consultar /cycles:', err.message);
    return res.status(500).json({ error: 'Error interno al consultar ciclos' });
  }
});

app.get('/cycles/:cycleId', authenticate, async (req, res) => {
  try {
    const detail = await cycles.getCycleDetail(pool, req.params.cycleId);
    if (!detail) return res.status(404).json({ error: 'Ciclo no encontrado' });
    return res.json(detail);
  } catch (err) {
    console.error('[master] Error al consultar ciclo:', err.message);
    return res.status(500).json({ error: 'Error interno al consultar ciclo' });
  }
});

app.get('/market/live', authenticate, async (req, res) => {
  try {
    const live = await market.getLiveMarket(pool);
    return res.json(live);
  } catch (err) {
    console.error('[master] Error al consultar /market/live:', err.message);
    return res.status(500).json({ error: 'Error interno al consultar mercado en vivo' });
  }
});

app.get('/admin/config', authenticate, async (req, res) => {
  try {
    const config = await admin.getStrategyConfig(pool);
    return res.json(config);
  } catch (err) {
    console.error('[master] Error al consultar /admin/config:', err.message);
    return res.status(500).json({ error: 'Error interno al consultar configuracion' });
  }
});

app.put('/admin/config', authenticate, async (req, res) => {
  try {
    const updated = await admin.updateStrategyConfig(pool, req.body || {});
    return res.json(updated);
  } catch (err) {
    console.error('[master] Error al actualizar /admin/config:', err.message);
    return res.status(400).json({ error: err.message });
  }
});

app.get('/admin/swaps', authenticate, async (req, res) => {
  try {
    const swaps = await admin.getActiveSwaps(pool);
    return res.json(swaps);
  } catch (err) {
    console.error('[master] Error al consultar /admin/swaps:', err.message);
    return res.status(500).json({ error: 'Error interno al consultar swaps' });
  }
});

app.get('/experiment/span', authenticate, async (req, res) => {
  try {
    const experiment = await admin.getSpanExperimentData(pool);
    return res.json(experiment);
  } catch (err) {
    console.error('[master] Error al consultar /experiment/span:', err.message);
    return res.status(500).json({ error: 'Error interno al consultar experimento de span' });
  }
});

app.post('/negotiations', authenticate, async (req, res) => {
  const { cycleId, direction, quantity, pricePerEnergy } = req.body || {};
  try {
    const job = await negotiations.createProposal(pool, { cycleId, direction, quantity, pricePerEnergy });
    negotiationWorker?.wake();
  buyerWorker?.wake();
    return res.status(201).json(job);
  } catch (err) {
    console.error('[master] Error al crear propuesta:', err.message);
    return res.status(400).json({ error: err.message });
  }
});

app.get('/history', authenticate, async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), MAX_PAGE_LIMIT);

  const allowedColumns = {
    id: 'id', idpk: 'idpk', msgId: 'msg_id', type: 'type', cycleId: 'cycle_id', receivedAt: 'received_at',
  };
  const reserved = new Set(['page', 'limit']);

  const whereClauses = [];
  const values = [];

  for (const [key, value] of Object.entries(req.query)) {
    if (reserved.has(key)) continue;
    const column = allowedColumns[key];
    if (!column) {
      return res.status(400).json({ error: `Parametro de filtro no soportado: ${key}` });
    }

    if (column === 'received_at' && /^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
      values.push(`${value}%`);
      whereClauses.push(`received_at::text LIKE $${values.length}`);
    } else {
      values.push(String(value));
      whereClauses.push(`${column}::text = $${values.length}`);
    }
  }

  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';

  try {
    const countResult = await pool.query(`SELECT COUNT(*)::int AS total FROM events ${whereSql}`, values);
    const total = countResult.rows[0].total;
    const totalPages = Math.max(Math.ceil(total / limit), 1);
    const offset = (page - 1) * limit;

    const dataResult = await pool.query(
      `SELECT id, idpk, msg_id AS "msgId", type, cycle_id AS "cycleId",
              package_body AS data, received_at AS "receivedAt",
              CASE WHEN ROW_NUMBER() OVER (PARTITION BY cycle_id ORDER BY seq DESC) = 1
                   THEN true ELSE false END AS "lastOperation"
       FROM events
       ${whereSql}
       ORDER BY seq ASC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, limit, offset]
    );

    res.json({ page, limit, total, totalPages, data: dataResult.rows });
  } catch (err) {
    console.error('[master] Error al consultar /history:', err.message);
    res.status(500).json({ error: 'Error interno al consultar el historial' });
  }
});

app.get('/history/:id', authenticate, async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return res.status(400).json({ error: 'El id debe ser un UUID valido' });
  }
  try {
    const result = await pool.query(
      `SELECT id, idpk, msg_id AS "msgId", type, cycle_id AS "cycleId",
              package_body AS data, received_at AS "receivedAt"
       FROM events WHERE id = $1`,
      [req.params.id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Registro no encontrado' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('[master] Error al consultar /history/:id:', err.message);
    res.status(500).json({ error: 'Error interno al consultar el registro' });
  }
});

app.get('/distance-table', authenticate, async (req, res) => {
  try {
    const table = await market.getLatestDistanceTable(pool);
    if (!table) {
      return res.status(404).json({ error: 'No hay una distance-table vigente registrada' });
    }
    const { id, idpk, type, data, receivedAt } = table;
    res.json({ id, idpk, type, data, receivedAt });
  } catch (err) {
    console.error('[master] Error al consultar /distance-table:', err.message);
    res.status(500).json({ error: 'Error interno al consultar la distance-table vigente' });
  }
});

app.get('/connectivity', authenticate, async (req, res) => {
  try {
    const table = await market.getLatestDistanceTable(pool);
    res.json(table ? {
      id: table.id,
      cycleId: table.cycleId,
      data: table.data,
      receivedAt: table.receivedAt,
    } : null);
  } catch (err) {
    console.error('[master] Error al consultar /connectivity:', err.message);
    res.status(500).json({ error: 'Error interno al consultar conectividad' });
  }
});

app.post('/admin/feed-ticket', authenticate, (req, res) => {
  res.json({ ticket: feed.issueTicket(FEED_TICKET_SECRET, req.auth?.sub), expiresInMs: feed.TICKET_TTL_MS });
});

app.get('/admin/feed', async (req, res) => {
  if (!feed.verifyTicket(FEED_TICKET_SECRET, req.query.ticket)) {
    return res.status(401).json({ error: 'Ticket invalido o vencido' });
  }
  const raw = req.get('last-event-id') ?? req.query.lastEventId;
  const lastEventId = raw === undefined ? null : Number(raw);
  if (lastEventId !== null && !Number.isSafeInteger(lastEventId)) {
    return res.status(400).json({ error: 'Last-Event-ID invalido' });
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 3000\n\n');
  try {
    const unsubscribe = await feedHub.subscribe(res, lastEventId);
    req.on('close', unsubscribe);
  } catch (err) {
    console.error('[feed] Error al suscribir un cliente:', err.message);
    res.end();
  }
});

app.post('/internal/alerts', async (req, res) => {
  const given = Buffer.from(req.get('x-alert-secret') ?? '');
  const expected = Buffer.from(ALERT_WEBHOOK_SECRET);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  const { title, priority, state, url } = req.body;
  try {
    await pool.query("SELECT feed_publish('alert', $1, NULL, $2, $3)", [state, url, { title, priority, state, url }]);
    res.status(204).end();
  } catch (err) {
    console.error('[feed] Error registrando alerta:', err.message);
    res.status(500).json({ error: 'Error interno al registrar la alerta' });
  }
});

app.post('/internal/sagas/:idpk/resultado', async (req, res) => {
  const idpk = req.params.idpk;
  const check = sagas.verifySagaHmac({
    secret: process.env.INTERNAL_SAGA_HMAC_SECRET || '',
    timestampHeader: req.get('x-saga-timestamp'),
    signatureHeader: req.get('x-saga-signature'),
    idpk,
    rawBody: req.rawBody ?? JSON.stringify(req.body || {})
  });
  if (!check.ok) {
    return res.status(401).json({ error: check.error });
  }
  try {
    const result = await sagas.recordSagaResult(pool, {
      idpk,
      body: req.body || {},
      connectorUrl: CONNECTOR_URL
    });
    res.status(200).json(result);
  } catch (err) {
    if (err.statusCode === 422) return res.status(422).json({ error: err.message });
    console.error('[sagas] Error registrando resultado de saga:', err.message);
    res.status(500).json({ error: 'Error interno al registrar resultado de saga' });
  }
});

app.get('/negotiations', authenticate, async (req, res) => {
  try {
    const data = await negotiations.getNegotiations(pool, {
      cycleId: req.query.cycleId,
      limit: req.query.limit,
    });
    res.json({ data });
  } catch (err) {
    console.error('[master] Error al consultar /negotiations:', err.message);
    res.status(500).json({ error: 'Error interno al consultar negociaciones' });
  }
});

initDb().then(async () => {
  reportWorker = reports.startWorker(pool, { enabled: REPORTS_ENABLED });

  negotiationWorker = negotiations.startWorker(pool, async envelope => {
    const response = await fetch(`${CONNECTOR_URL}/publish`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(envelope), signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Publicacion de negociacion: HTTP ${response.status}`);
    const published = await response.json();
    if (published.msgId !== envelope.msgId || published.idpk !== envelope.idpk) throw new Error('Connector no preservo IDs de la negociacion');
  }, { enabled: true });
  outboxRelay = outbox.startRelay(pool, {
    amqp: outbox.connectorHandler(CONNECTOR_URL),
    'start-execution': outbox.startExecutionHandler(new SFNClient({}))
  }, { enabled: process.env.OUTBOX_RELAY_ENABLED === 'true' });
  outboxLagReporter = outbox.startLagReporter(pool, {
    record: outboxTelemetry.recordLag,
    onError: (err) => console.error('[outbox] Error midiendo el atraso:', err.message)
  });
  outboxPruner = outbox.startOutboxPruner(pool, { onError: (err) => console.error('[outbox] Error podando:', err.message) });
  orphanSagaReaper = seller.startOrphanSagaReaper(pool, {
    enabled: process.env.OUTBOX_RELAY_ENABLED === 'true',
    connectorUrl: CONNECTOR_URL,
    onError: (err) => console.error('[seller] Error liberando reservas huérfanas de saga:', err.message)
  });
  feedHub = feed.createFeedHub(pool, { onError: (err) => console.error('[feed] Error:', err.message) });
  await feedHub.start();
     if (process.env.WALLET_BASE_URL && process.env.WALLET_API_KEY) {
     wallet = createWalletClient({ pool, baseUrl: process.env.WALLET_BASE_URL, apiKey: process.env.WALLET_API_KEY });
     walletWorker = wallet.startRetryWorker();
     buyerWorker = buyer.startWorker(pool, { wallet, walletBaseUrl: process.env.WALLET_BASE_URL,
       onTick: () => walletWorker.wake(), publishOptions: { connectorUrl: CONNECTOR_URL } });
   } else {
     console.warn('[master] Falta WALLET_BASE_URL o WALLET_API_KEY: cliente de la wallet deshabilitado');
   }

  setInterval(() => {
    seller.decayOfferPrices(pool, { connectorUrl: CONNECTOR_URL })
      .then((changed) => changed.forEach((c) => console.log(`[seller] Precio de ${c.offerId} baja a ${c.pricePerEnergy}`)))
      .catch((err) => console.error('[seller] Error bajando precio:', err.message));
  }, 5000).unref();

  app.listen(PORT, () => {
    console.log(`[master] Escuchando en http://localhost:${PORT}`);
  });
});

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return res.status(422).json({ reason: 'MALFORMED_MESSAGE' });
  }
  console.error('[master]', err.message);
  res.status(500).json({ error: 'Error interno' });
});