# P1 · 4.1 Consultas de medición de la saga para ADR 0007 (2026-12-01)

## Qué se hizo
- `docs/consultas-saga-e3.sql`: script SQL de solo lectura (mismo patrón que `docs/informe-span-consultas.sql`, con parámetro configurable `\set corte`) que calcula por ciclo y agregado las 5 metas de ADR 0007:
  1. Ejecuciones abiertas 60 s después de `closesAt` (`abiertas_60s_post_cierre`).
  2. Reservas retenidas al cierre (`reservas_retenidas_al_cierre`).
  3. Porcentaje de sagas resueltas antes de `closesAt` (`pct_resueltas_antes_cierre`).
  4. Latencia `p50` / `p95` / `max` de `bid` a `swap-proposed` (`bid_a_proposed_p95_s`), más consulta CloudWatch Logs Insights sobre `avisar_published` para la latencia exacta hasta publicación AMQP de `bid-accepted`.
  5. Porcentaje de sagas no liquidadas que compensan bien (`pct_compensadas_bien`: `seller_bids.status = 'released'` y `offer-updated` en `outbox`).
- Incluye bloque de comandos AWS CLI (`aws stepfunctions list-executions` + CloudWatch Logs Insights) para contrastar Postgres contra Step Functions.

## Validación
- Ejecutado localmente con `psql -v ON_ERROR_STOP=1 -f docs/consultas-saga-e3.sql` sobre un schema temporal de `energyshark_test` migrado con `ledger.migrate` y poblado con 3 sagas sintéticas (`settled`, `compensated` con `released` + `offer-updated`, y 1 abierta tras `closes_at + 60 s`).
- Resultado verificado: `abiertas_60s_post_cierre = 1`, `reservas_retenidas_al_cierre = 1`, `pct_resueltas_antes_cierre = 66.7`, `bid_a_proposed_p95_s = 2.51`, `pct_compensadas_bien = 100.0`, y tabla de anomalías señalando únicamente la ejecución abierta.

## Pendiente tras 3.1
- Correr el script y los comandos AWS en producción una vez activado `sagaEnabled` y volcar los valores reales en `docs/ADR/ADR-saga_orquestada_del_swap.md`.
