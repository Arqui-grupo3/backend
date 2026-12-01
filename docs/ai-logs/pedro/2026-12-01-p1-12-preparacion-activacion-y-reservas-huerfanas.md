# P1 · 3.1 y 3.3 Preparación de activación y reservas huérfanas (2026-12-01)

## Qué se hizo
- **Preparación de 3.1 (G03):** se alineó la prueba de integración `master/test/sagas-internal.test.js` con el `outbox` (verificando `offer-updated` en la tabla en lugar de `fetch`) y con `TEST_DATABASE_URL`, dejando el CI en verde para pasar a `main`. También se dejó documentada la lista de pre-flight para AWS, EC2, secreto HMAC, IAM y Nginx previa al encendido de `sagaEnabled`.
- **Liberación de reservas huérfanas (3.3):** se agregó `releaseOrphanSagaBids` y `startOrphanSagaReaper` en `master/seller/index.js` (arrancado desde `master/index.js`) para liberar automáticamente bids de vendedor (`via_saga = true`) cuya fila `start-execution` en el `outbox` termine en `expired` o `failed`, encolando `offer-updated` con el remanente restaurado y avisando `bid-rejected` al comprador, sin tocar `master/outbox/`.

## Validación
- Suite de `master` (`sagas-internal.test.js`, `saga-start.test.js`, `seller.test.js`, `seller-protocol.test.js`) pasando en local y CI.

## Pendiente operacional
- Despliegue de `EnergyShark-Saga`, configuración de `.env` / secreto HMAC / política IAM en la EC2 y encendido controlado de `sagaEnabled` para cerrar G03 en producción.
