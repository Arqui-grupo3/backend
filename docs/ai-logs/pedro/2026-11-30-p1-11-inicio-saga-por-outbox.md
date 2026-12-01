# P1 · 2.2 Inicio de las sagas por el outbox (2026-11-30)

## Qué se hizo
- `017-saga-start.sql`: `strategy_config.saga_enabled` (default `false`) y `seller_bids.via_saga` (default `false`).
- `config`: `sagaEnabled` en lectura, `PUT /config` (solo booleano) y congelado por ciclo.
- `processIncomingBid`: con flag del ciclo + `SELLER_SAGA_STATE_MACHINE_ARN` + `OUTBOX_RELAY_ENABLED=true`, la tx de la reserva encola `start-execution` (name = `idpk`, `deadlineAt` = `closes_at`) y no llama a `walletClient.proposeSwap`. Si no, flujo E2 intacto.
- `handleSwapProposed`: con `via_saga` no publica `bid-accepted` (lo hace `Avisar`).
- CDK: `states:StartExecution` acotado a las dos máquinas; `SendTaskSuccess/Failure` con `Resource: "*"` (no admiten recurso) en la política de la EC2 y en `Proponer`/`EsperarCierre`.
- `docker-compose.prod.yml`: `SELLER_SAGA_STATE_MACHINE_ARN`.

## Pruebas
- `master/test/saga-start.test.js` (nuevo), `infra/test/saga-stack.test.ts` actualizado.
- Suite master: 231 ok, 1 falla preexistente (`recordSagaResult ...`, también falla sin estos cambios). Infra: `tsc` y jest ok.

## Verificación pendiente tras `cdk deploy`
```
aws iam simulate-principal-policy --policy-source-arn <rol EC2> \
  --action-names states:StartExecution states:SendTaskSuccess states:SendTaskFailure \
  --resource-arns <arn máquina vendedor>
```
Repetir para los roles de `Proponer` y `EsperarCierre` con `SendTask*`.

## Notas
- Reserva huérfana si la fila `start-execution` queda `expired`/`failed`: pendiente para 3.3, antes de encender el flag.
- El flag sigue apagado hasta 3.1.
