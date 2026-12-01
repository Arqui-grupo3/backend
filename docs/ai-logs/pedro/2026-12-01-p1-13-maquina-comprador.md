# P1 · 2.3 Máquina de estados del comprador (2026-12-01)

## Qué se hizo
- `infra/lambdas/buyer/`: `shared.ts`, `verificar.ts`, `revisar-plazo.ts`, `aceptar.ts`, `reconciliar.ts` y `resultado.ts`.
- `infra/lib/saga-stack.ts`: cinco Lambdas nuevas y la máquina `EnergyShark-BuyerSwapSaga` (Standard, 25 min, tracing) con `Verificar → RevisarPlazo → Aceptar (waitForTaskToken) → Liquidado | Rechazado` y `Reconciliar` cuando vence la espera. Export `EnergyShark-BuyerSagaStateMachineArn`.
- `master/sagas/index.js`: rama `role='buyer'` de `recordSagaResult`; `settled` deja `buyer_bids.status='settled'` y `rejected` deja `rejected` con el motivo en `last_result`, de forma idempotente por `idpk`.

## Decisiones
- **Alcance:** 2.3 entrega la máquina y sus Lambdas. El enganche real (`bid-accepted` → outbox → `StartExecution`), `buyer_bids.via_saga`, la migración y el encendido de `sagaEnabled` quedan en 3.1, como pide el roadmap.
- **Llave del task token:** `idpk:<acceptIdpk>`. `resume.js` mapea `swap-rejected` a `idpk:<data.idpk>`, donde `data.idpk` es la `Idempotency-Key` del accept, y `swap-settled` también resuelve por esa llave para el comprador.
- **Contrato de entrada:** `idpk` (el `bid-accepted`, nombre de la ejecución), `bidIdpk`, `cycleId`, `offerId`, `sellerCityId`, `quantity`, `pricePerEnergy`, `swapId`, `swapToken`, `expiresAt`, `closesAt`, `acceptIdpk`, `startedAt`. `acceptIdpk` lo elige el productor (3.1) una sola vez para que los reintentos reutilicen la misma llave.
- **Verificar** porta `master/buyer/token.js` al contexto Lambda; no se mueve el original para no tocar el flujo E2.
- **RevisarPlazo** exige 5 s + latencia esperada (2 000 ms por defecto) y acota `acceptTimeoutSeconds` a 30 s sin pasarse de `closesAt`.
- **Reconciliar** no reintenta el accept: mapea `proposed` a `SWAP_NOT_PROPOSED`, `expired`/`cancelled`/`rejected`/`not_found` a `Rechazado`.
- **IAM mínimo:** solo `BuyerAceptarFn` toca DynamoDB; la API key la leen `Aceptar` y `Reconciliar`; el secreto HMAC lo lee `Resultado`; `Resource: "*"` solo en `SendTask*`.

## Pruebas
- `infra/test/buyer-lambdas.test.ts`: token válido/inválido/vencido, input incompleto, plazos, `202`, `200`, `429`/`5xx`, `422`, carrera `alreadyResolved`, reconciliación y firma HMAC. JWT y JWKS se generan en el test.
- `infra/test/buyer-saga-stack.test.ts`: seis estados, `waitForTaskToken`, timeout dinámico, `Retry`/`Catch`, permisos mínimos y export.
- `master/test/sagas-internal.test.js`: `settled` y `rejected` de `role='buyer'` sobre `buyer_bids` + idempotencia.
- `infra`: `tsc --noEmit`, jest 53/53 y `cdk synth EnergyShark-Saga` ok.
- `master` con `TEST_DATABASE_URL`: 235 ok, 3 omitidos, 1 falla preexistente (`recordSagaResult registra saga_runs y libera reserva de seller_bids`, también falla sin estos cambios).

## Pendiente
- La máquina queda desplegada sin disparador hasta 3.1; no se define `BUYER_SAGA_STATE_MACHINE_ARN` en la EC2 todavía.
- Confirmar `WALLET_EXPECTED_LATENCY_MS` con las medidas de 4.1.
