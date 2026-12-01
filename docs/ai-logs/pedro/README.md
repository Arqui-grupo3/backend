# AI logs — Pedro González — EnergyShark

- Integrante: Pedro González (P1 en E2 y E3 / P3 y P5 en E1), ciudad REE, grupo 3.
- Asistentes: Codex, OpenCode y Google Antigravity.
- Periodo documentado: Octubre – Diciembre de 2026, America/Santiago.
- Alcance: Ledger persistente, demand-statement, máquina de estados de venta con serialización transaccional por oferta (AD4 / RF03 / RF05), registro de auditoría de duplicados y rechazo NACK por IDENTITY_MISMATCH (RF05), robustez contable con auto-conciliación al cierre (AD5), soporte de endpoints para las vistas RF01, RF02, RF04 y RF06, y orquestación de sagas en AWS Step Functions + DynamoDB + outbox + consultas de medición (E3 / AD7).

## Índice

| Registro | Contenido |
| --- | --- |
| [01 · Ledger, persistencia y demandas](2026-10-07-p3-01-ledger-persistencia-y-demandas.md) | ADR AD2, migraciones 001 y 002, status-statement, transfer, demand-statement y contabilidad inmutable en PostgreSQL. |
| [02 · Negociaciones voluntarias y reportes durables](2026-10-07-p3-02-negociaciones-voluntarias-y-reportes.md) | ADR AD3, migraciones 003 y 004, flujo completo proposal -> confirmación -> pago en <=30s, reintento por idpk, errores PRICE_ABOVE_CAP / OVER_CAPACITY y suite de 28 tests. |
| [03 · Estado de la oferta y lock por offerId](2026-10-24-p1-03-estado-oferta-y-lock-bids.md) | Máquina de estados de venta, tablas `seller_offers` y `seller_bids`, serialización transaccional con `pg_advisory_xact_lock`, deduplicación RF05 y suite de 5 pruebas unitarias/integración. |
| [04 · Vendedor simple y publicador de mercado](2026-10-24-p1-04-vendedor-simple-publicador-mercado.md) | Publicación de ofertas competitivas frente a MET, emisión de `offer-updated`/`offer-withdrawn`, respuestas `bid-rejected` con `available` y suite de 8 pruebas integradas. |
| [05 · Registro de duplicados y NACK por IDENTITY_MISMATCH](2026-10-24-p1-05-registro-duplicados-y-nack-rf05.md) | Auditoría en `rejected_messages` de bids duplicados (`DUPLICATE_IDPK`), rechazo y sobre NACK 403 por `IDENTITY_MISMATCH`, e invarianza matemática del ledger (RF05). |
| [06 · Robustez de AD5 y Conciliación con la Wallet](2026-11-05-p1-06-robustez-ad5-reconciliacion-wallet.md) | Conciliación automática al cierre (`GET /balance`), absorción de `/statement`, recuperación reactiva de timeouts (Anomalía 4) e invarianza contable (AD5). |
| [07 · Vistas RF01, RF02, RF04 y RF06](2026-11-06-p1-07-vistas-rf01-rf02-rf04-rf06-api.md) | Endpoints de backend y modelos de datos para historial de ciclos (RF01), mercado en vivo con precio efectivo (RF02), panel de administración en caliente (RF04) y experimento de span (RF06). |
| [08 · Máquina de estados del vendedor en CDK (1.1)](2026-11-24-p1-08-maquina-vendedor-saga-e3.md) | Stack `EnergyShark-Saga` en CDK, máquina Step Functions Standard del vendedor y Lambdas base con permisos mínimos. |
| [09 · Tabla DynamoDB de task tokens (1.2)](2026-11-26-p1-09-tabla-task-tokens-dynamodb-e3.md) | Tabla `energyshark-saga-task-tokens` con TTL y guardado condicional de tokens previo a llamadas a la wallet. |
| [10 · Reanudación de sagas desde master y política EC2 (2.1)](2026-11-27-p1-10-master-saga-resume-y-permisos-ec2.md) | Consumidor `sagaResumer` en `POST /events` y política administrada `EnergyShark-Ec2SagaConsumerPolicy`. |
| [11 · Inicio de sagas por outbox y flag sagaEnabled (2.2)](2026-11-30-p1-11-inicio-saga-por-outbox.md) | Encolado atómico de `start-execution` junto a la reserva, flag `sagaEnabled` congelado por ciclo y ajuste IAM de callbacks. |
| [12 · Preparación de activación y reservas huérfanas (3.1 / 3.3)](2026-12-01-p1-12-preparacion-activacion-y-reservas-huerfanas.md) | Alineación de pruebas de CI con outbox, pre-flight para activación en producción y liberación automática de reservas si `start-execution` expira o falla. |
| [13 · Máquina de estados del comprador (2.3)](2026-12-01-p1-13-maquina-comprador.md) | Máquina `EnergyShark-BuyerSwapSaga` en Step Functions, Lambdas del comprador y rama `role='buyer'` en `recordSagaResult`. |
| [14 · Consultas de medición para ADR 0007 (4.1)](2026-12-01-p1-14-consultas-medicion-saga.md) | Script SQL de solo lectura `docs/consultas-saga-e3.sql` y comandos AWS CLI para medir las 5 metas de AD7. |

## Criterios de edición

Se conservaron las instrucciones, preguntas y decisiones técnicas del usuario. Se omitieron mensajes de mera confirmación o saludos. Los prompts del usuario se reproducen en bloques de cita y las acciones y salidas de herramientas se resumen para mantener legibilidad y trazabilidad.

Se registraron las alternativas de diseño descartadas, el diagnóstico de restricciones (claves foráneas en PostgreSQL, convenciones de signo en demandas y ordenamiento transaccional) y la verificación empírica contra la base de datos real.
