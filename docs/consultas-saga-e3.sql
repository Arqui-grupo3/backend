-- Consultas de medición de la saga orquestada (AD7 / ADR 0007 / tarea 4.1).
-- Solo lectura contra la base de producción:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/consultas-saga-e3.sql
--
-- Para acotar la ventana a la fecha/hora exacta en que se activó sagaEnabled:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -v corte="'2026-12-01 18:00:00-03'::timestamptz" \
--     -f docs/consultas-saga-e3.sql

\if :{?corte}
\else
  \set corte '''2026-12-01 00:00:00-03''::timestamptz'
\endif

-- ---------------------------------------------------------------------------
-- 0. Vista temporal base: una fila por saga iniciada en el outbox (vendedor).
-- ---------------------------------------------------------------------------
CREATE TEMP VIEW saga_vendedor_base AS
WITH swap_proposed_ev AS (
  SELECT
    lower(e.package_body->'data'->>'idpk') AS swap_idpk_norm,
    MIN(e.received_at)                     AS proposed_at
  FROM events e
  WHERE e.type = 'swap-proposed'
    AND e.package_body->'data'->>'idpk' IS NOT NULL
  GROUP BY 1
)
SELECT
  o.idpk                                                   AS bid_idpk,
  COALESCE(sr.cycle_id, b.cycle_id, o.cycle_id)            AS cycle_id,
  COALESCE(sr.offer_id, b.offer_id)                        AS offer_id,
  o.status                                                 AS outbox_status,
  o.created_at                                             AS outbox_created_at,
  o.published_at                                           AS outbox_published_at,
  b.status                                                 AS bid_status,
  b.rejection_reason                                       AS bid_rejection_reason,
  b.via_saga,
  b.created_at                                             AS bid_created_at,
  sr.status                                                AS saga_status,
  sr.reason                                                AS saga_reason,
  sr.started_at                                            AS saga_started_at,
  sr.finished_at                                           AS saga_finished_at,
  COALESCE(sr.closes_at, so.closes_at, o.deadline_at)      AS closes_at,
  sp.proposed_at,
  CASE
    WHEN sp.proposed_at IS NOT NULL AND b.created_at IS NOT NULL
    THEN EXTRACT(EPOCH FROM (sp.proposed_at - b.created_at))
    ELSE NULL
  END                                                      AS bid_to_proposed_sec,
  EXISTS (
    SELECT 1
    FROM outbox ou
    WHERE ou.kind = 'amqp'
      AND ou.payload->>'type' = 'offer-updated'
      AND ou.payload->'data'->>'offerId' = b.offer_id
      AND ou.created_at >= b.created_at
  )                                                        AS tiene_offer_updated
FROM outbox o
LEFT JOIN saga_runs sr
  ON sr.idpk = o.idpk
LEFT JOIN seller_bids b
  ON b.idpk::text = o.idpk
LEFT JOIN seller_offers so
  ON so.offer_id = b.offer_id
LEFT JOIN swap_proposed_ev sp
  ON sp.swap_idpk_norm = lower(b.swap_idpk::text)
WHERE o.kind = 'start-execution'
  AND o.created_at >= :corte;

-- ---------------------------------------------------------------------------
-- 1. Resumen agregado (valores directos para la tabla de ADR 0007).
-- ---------------------------------------------------------------------------
\echo '=== 1. RESUMEN AGREGADO (TABLA ADR 0007) ==='
SELECT
  COUNT(DISTINCT cycle_id)                                              AS ciclos_observados,
  COUNT(*) FILTER (WHERE outbox_status = 'published')                   AS sagas_iniciadas,
  COUNT(*) FILTER (WHERE saga_status = 'settled')                       AS sagas_liquidadas,
  COUNT(*) FILTER (WHERE saga_status = 'compensated')                   AS sagas_compensadas,
  COUNT(*) FILTER (WHERE saga_status = 'rejected')                      AS sagas_rechazadas,

  -- Meta 1 (fijada): 0 ejecuciones abiertas 60 s después de closesAt
  COUNT(*) FILTER (
    WHERE outbox_status = 'published'
      AND (saga_status IS NULL OR saga_status = 'running')
      AND closes_at IS NOT NULL
      AND closes_at + interval '60 seconds' <= now()
  )                                                                     AS abiertas_60s_post_cierre,

  -- Meta 2 (fijada): 0 reservas retenidas al cierre
  (
    SELECT COUNT(*)
    FROM seller_bids b
    JOIN seller_offers so ON so.offer_id = b.offer_id
    WHERE b.via_saga = true
      AND b.created_at >= :corte
      AND b.status IN ('reserved', 'proposed')
      AND so.closes_at IS NOT NULL
      AND so.closes_at <= now()
  )                                                                     AS reservas_retenidas_al_cierre,

  -- Meta 3: >= 95 % resueltas antes de closesAt
  ROUND(
    100.0 * COUNT(*) FILTER (
      WHERE outbox_status = 'published'
        AND saga_status IN ('settled', 'compensated', 'rejected')
        AND closes_at IS NOT NULL
        AND saga_finished_at <= closes_at
    ) / NULLIF(COUNT(*) FILTER (WHERE outbox_status = 'published'), 0),
    1
  )                                                                     AS pct_resueltas_antes_cierre,

  -- Meta 4: p95 <= 10 s de bid a bid-accepted (medido en Postgres hasta swap-proposed;
  -- contrastar con CloudWatch avisar_published abajo para el salto final AMQP)
  COUNT(bid_to_proposed_sec)                                            AS n_latencia,
  ROUND(
    PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY bid_to_proposed_sec)::numeric,
    2
  )                                                                     AS bid_a_proposed_p50_s,
  ROUND(
    PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY bid_to_proposed_sec)::numeric,
    2
  )                                                                     AS bid_a_proposed_p95_s,
  ROUND(MAX(bid_to_proposed_sec)::numeric, 2)                           AS bid_a_proposed_max_s,

  -- Meta 5: 100 % de sagas no liquidadas que compensan bien
  ROUND(
    100.0 * COUNT(*) FILTER (
      WHERE saga_status = 'compensated'
        AND bid_status = 'released'
        AND tiene_offer_updated
    ) / NULLIF(COUNT(*) FILTER (WHERE saga_status = 'compensated'), 0),
    1
  )                                                                     AS pct_compensadas_bien
FROM saga_vendedor_base;

-- ---------------------------------------------------------------------------
-- 2. Desglose por ciclo.
-- ---------------------------------------------------------------------------
\echo '=== 2. DESGLOSE POR CICLO ==='
SELECT
  cycle_id,
  COUNT(*) FILTER (WHERE outbox_status = 'published')                   AS iniciadas,
  COUNT(*) FILTER (WHERE saga_status = 'settled')                       AS liquidadas,
  COUNT(*) FILTER (WHERE saga_status = 'compensated')                   AS compensadas,
  COUNT(*) FILTER (
    WHERE outbox_status = 'published'
      AND (saga_status IS NULL OR saga_status = 'running')
      AND closes_at IS NOT NULL
      AND closes_at + interval '60 seconds' <= now()
  )                                                                     AS abiertas_60s,
  ROUND(
    100.0 * COUNT(*) FILTER (
      WHERE outbox_status = 'published'
        AND saga_status IN ('settled', 'compensated', 'rejected')
        AND closes_at IS NOT NULL
        AND saga_finished_at <= closes_at
    ) / NULLIF(COUNT(*) FILTER (WHERE outbox_status = 'published'), 0),
    1
  )                                                                     AS pct_en_plazo,
  ROUND(
    PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY bid_to_proposed_sec)::numeric,
    2
  )                                                                     AS p95_s
FROM saga_vendedor_base
GROUP BY cycle_id
ORDER BY cycle_id DESC;

-- ---------------------------------------------------------------------------
-- 3. Detalle de anomalías (ejecuciones abiertas, reservas retenidas o fallos de outbox).
-- ---------------------------------------------------------------------------
\echo '=== 3. ANOMALÍAS (DEBE SALIR VACÍO EN OPERACIÓN SANA) ==='
SELECT
  cycle_id,
  bid_idpk,
  offer_id,
  outbox_status,
  bid_status,
  saga_status,
  saga_reason,
  closes_at,
  saga_finished_at
FROM saga_vendedor_base
WHERE outbox_status IN ('failed', 'expired')
   OR (outbox_status = 'published' AND (saga_status IS NULL OR saga_status = 'running') AND closes_at + interval '60 seconds' <= now())
   OR (bid_status IN ('reserved', 'proposed') AND closes_at <= now())
ORDER BY outbox_created_at DESC
LIMIT 50;

-- ---------------------------------------------------------------------------
-- 4. Comandos AWS CLI de contraste (ejecutar desde una máquina con credenciales AWS)
-- ---------------------------------------------------------------------------
-- A) Verificar ejecuciones RUNNING en EnergyShark-SellerSwapSaga (debe ser 0 tras closesAt + 60s):
--   aws stepfunctions list-executions \
--     --region us-east-2 \
--     --state-machine-arn "$SELLER_SAGA_STATE_MACHINE_ARN" \
--     --status-filter RUNNING
--
-- B) Contar ejecuciones terminadas recientes por estado (SUCCEEDED / FAILED / TIMED_OUT / ABORTED):
--   for st in SUCCEEDED FAILED TIMED_OUT ABORTED; do
--     echo "=== $st ==="
--     aws stepfunctions list-executions \
--       --region us-east-2 \
--       --state-machine-arn "$SELLER_SAGA_STATE_MACHINE_ARN" \
--       --status-filter "$st" \
--       --max-results 50 \
--       --query 'executions[].{name:name,start:startDate,stop:stopDate}' \
--       --output table
--   done
--
-- C) CloudWatch Logs Insights sobre SellerAvisarFn (latencia exacta hasta avisar_published):
--   fields @timestamp, cycleId, idpk, swapId, executionName
--   | filter event = "avisar_published"
--   | sort @timestamp desc
--   | limit 50
