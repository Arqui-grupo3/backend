# Runbook de alertas

EnergyShark · ciudad REE · cubre RDOC04 (runbook) y la tarea 3.5 de la E3.

Una entrada por cada alerta de la policy `Energyshar - operacion` de New Relic,
con qué significa, dónde mirar y la primera acción. Las consultas y umbrales
de cada condición están en [`monitoreo.md` § 7](monitoreo.md#7-alertas).

| Alerta | Severidad | Entrada |
| --- | --- | --- |
| Connector | Crítica | [1](#1-connector-sin-entregar-mensajes) |
| Consumidor desconectado del broker | Crítica | [2](#2-consumidor-desconectado-del-broker) |
| Feed de mercado atrasado | Crítica | [3](#3-feed-de-mercado-atrasado) |
| Errores de la wallet | Crítica | [4](#4-errores-de-la-wallet) |
| Wallet lenta | Crítica | [5](#5-wallet-lenta) |
| Ledger desviado | Crítica | [6](#6-ledger-desviado) |
| Outbox con atraso | Advertencia y crítica | [7](#7-outbox-con-atraso) |
| Outbox con mensajes fallidos | Crítica | [8](#8-outbox-con-mensajes-fallidos) |
| Saga fallando | Crítica | [9](#9-saga-fallando) |
| Saga atascada | Crítica | [10](#10-saga-atascada) |

## Antes de cualquier entrada

1. **Abre el issue** desde el correo o desde el feed de la página (evento «Alerta»).
   Anota la hora de apertura y, si la alerta tiene facet, el recurso
   (cola, máquina de estado).
2. **Mira el ciclo en curso.** En los minutos 10 a 15 de cada ciclo se envía el
   `negotiation-report`. **No reinicies contenedores en esa ventana**: no reportar
   cuesta 50 000 CR.
3. **Busca los logs del momento** en New Relic **Logs**. Desde la 1.5, cada línea
   lleva `cycleId`, `idpk`, `swapId` y `executionName` (ver
   [`monitoreo.md` § 10](monitoreo.md#10-logs-correlacionables)):

   ```sql
   SELECT timestamp, component, scope, message FROM Log
   WHERE level = 'ERROR' SINCE 30 minutes ago LIMIT 100
   ```

4. **Entra a la EC2** si hace falta (`ssh` con la llave del grupo):

   ```bash
   cd ~/energyshark
   sudo docker compose -f docker-compose.prod.yml ps
   sudo docker compose -f docker-compose.prod.yml logs --tail 100 master
   sudo docker compose -f docker-compose.prod.yml logs --tail 100 connector
   ```

   Para la base:
   `sudo docker compose -f docker-compose.prod.yml exec db psql -U energyshark -d energyshark`.

**Interruptores de emergencia.** Los dos se cambian con `PUT /config` y un token de
Auth0 de la sesión, que se saca de DevTools → Network → `Authorization` (ver los
comandos al final):

- `marketEnabled: false` rige **de inmediato**: retira las ofertas activas y deja
  de tomar compromisos nuevos. Las operaciones pendientes terminan solas.
- `sagaEnabled: false` rige **desde el ciclo siguiente**: los swaps nuevos vuelven
  al flujo sin saga. Las ejecuciones en curso terminan solas.

---

## 1. Connector sin entregar mensajes

**Qué significa.** No llegó ninguna transacción `/events` a `master` en 25 min,
es decir, más de un ciclo sin mensajes de `city.REE`. Puede ser que el connector
esté caído, que esté desconectado del broker o que no pueda hablar con `master`.

**Dónde mirar.**
- **APM & Services → energyshark-connector:** si no hay transacciones *Non-web*, el connector no está consumiendo.
- La conexión con el broker:
  ```sql
  SELECT timestamp, state, detail FROM BrokerConnection SINCE 1 hour ago
  ```
- En la EC2, el estado y los logs del connector (`ps` y `logs connector`).

**Primera acción.**
1. Si el contenedor está caído o reiniciándose, revisa sus logs. Un error de credenciales del broker apunta a la URL del `.env`.
2. Si está arriba pero no entrega, reinícialo fuera de la ventana del reporte:
   `sudo docker compose -f docker-compose.prod.yml restart connector`.
3. Si el connector consume pero `master` responde con error, sigue con los logs de `master`.

## 2. Consumidor desconectado del broker

**Qué significa.** Alguna de nuestras colas (`city.REE.q` o `market.REE`) se quedó
sin consumidor durante 5 min. Los mensajes se acumulan en el broker, y los de
`market.REE` vencen en un ciclo.

**Dónde mirar.**
- Qué cola perdió su consumidor:
  ```sql
  SELECT latest(consumers), latest(messages) FROM QueueDepth FACET queue SINCE 30 minutes ago
  ```
- Los eventos `BrokerConnection` (`closed`, `error`, `connect-failed`) y su `detail`.
- Si la alerta es por **pérdida de señal**, el connector dejó de reportar del todo: sigue la entrada 1.

**Primera acción.** Reinicia el connector, fuera de la ventana del reporte. Si
vuelve a caer con `connect-failed`, revisa si el broker del curso está disponible
o si cambiaron las credenciales, y avisa al grupo.

## 3. Feed de mercado atrasado

**Qué significa.** `market.REE` tiene más de 500 mensajes durante 10 min: el
connector consume más lento de lo que llegan las ofertas. La cola tiene un largo
máximo de 5 000 y un TTL de un ciclo, así que lo que se atrasa se pierde y
operamos con un libro de ofertas viejo.

**Dónde mirar.**
- El tiempo de proceso y el resultado del feed:
  ```sql
  SELECT average(durationMs), count(*) FROM QueueMessage WHERE queue = 'market.REE' FACET outcome SINCE 30 minutes ago
  ```
- La latencia de `/market` en **APM → energyshark-master → Transactions**. Si es alta, el cuello de botella está en `master` o en la base.
- Los errores de `/market` en **APM → energyshark-master → Errors inbox**.

**Primera acción.** Si `master` responde lento, revisa la base (conexiones y
locks) y los errores de `master`. Si el connector está atascado, reinícialo. Una
acumulación breve al abrir el ciclo es normal; la alerta solo se dispara si dura
10 min.

## 4. Errores de la wallet

**Qué significa.** Más de 3 llamadas a la wallet con 5xx, 429 o sin respuesta en
5 min. Los reintentos usan la misma `Idempotency-Key`, así que reintentar no
duplica operaciones (ADR 0005).

**Dónde mirar.**
- Qué falla:
  ```sql
  SELECT count(*) FROM WalletCall WHERE status >= 500 OR status = 429 OR status = 0 FACET operation, status SINCE 30 minutes ago
  ```
- Para los **429**, si estamos pasando el límite (120 escrituras y 300 lecturas por minuto):
  ```sql
  SELECT count(*) FROM WalletCall FACET operation TIMESERIES 1 minute SINCE 30 minutes ago
  ```
- **External services → wallet.iic2173.org** en APM.

**Primera acción.**
- **Con 5xx o sin respuesta**, el problema es de la wallet: no reinicies nada y deja que los reintentos y la conciliación del cierre de ciclo lo resuelvan. Avisa en el canal del curso si dura más de un ciclo.
- **Con 429 sostenido**, buscamos la causa de nuestro lado, por ejemplo un loop de reintentos o demasiados bids. Si no baja, pon `marketEnabled: false` mientras se investiga.

## 5. Wallet lenta

**Qué significa.** El p95 de la latencia de `WalletCall` está sobre el umbral de
la condición durante 10 min. El umbral sale del p95 medido en la E2, con margen.
Con la wallet lenta, los swaps pueden vencer antes de proponerse o aceptarse.

**Dónde mirar.**
- Qué operación está lenta:
  ```sql
  SELECT percentile(durationMs, 50, 95) FROM WalletCall FACET operation TIMESERIES SINCE 1 hour ago
  ```
- Si un p95 cercano a 10 s se mantiene plano, son timeouts. Revisa la entrada 4.

**Primera acción.** No requiere reiniciar nada. Si dura más de un ciclo y los
swaps empiezan a compensarse por vencimiento (eventos `saga · compensated` en el
feed), considera bajar la exposición con `marketEnabled: false` y avisa al grupo.

## 6. Ledger desviado

**Qué significa.** Al cierre de un ciclo, el saldo local no calzó con
`GET /balance`, y el delta no se pudo explicar con los asientos de
`GET /statement` (`status = 'unexplained_delta'`). La wallet manda: el ledger
local está mal en ese monto.

**Dónde mirar.**
- El evento del cierre:
  ```sql
  SELECT cycleId, status, localCr, walletCr, deltaCr, absorbedEntries, walletError FROM Reconciliation
  WHERE status = 'unexplained_delta' SINCE 1 day ago
  ```
- Si **`walletError = true`**, no es un descuadre: la wallet no respondió al conciliar. Sigue la entrada 4.
- En la base, el detalle y la explicación registrada:
  ```sql
  SELECT cycle_id, local_cr, wallet_cr, delta_cr, explanation, reconciled_at
  FROM cycle_reconciliations WHERE status = 'unexplained_delta'
  ORDER BY reconciled_at DESC LIMIT 5;
  ```

**Primera acción.** **No edites el ledger:** las tablas de eventos son
append-only. Registra el ciclo y el delta en el canal del grupo. Busca el
movimiento que falta comparando los swaps del ciclo con `/statement`. La
corrección, si hace falta, se hace con un evento compensatorio.

## 7. Outbox con atraso

**Qué significa.** El mensaje pendiente más antiguo del outbox lleva más de 60 s
(advertencia) o 120 s (crítica) sin publicarse. Hay dos tipos de fila:
- `amqp`: mensajes al broker vía connector (ofertas, bids, acks);
- `start-execution`: el inicio de cada saga.

Mientras no se publican, la reserva del bid queda retenida.

**Dónde mirar.**
- Qué está pendiente y por qué:
  ```sql
  SELECT seq, kind, idpk, cycle_id, attempts, last_error, next_attempt_at, deadline_at, created_at
  FROM outbox WHERE status = 'pending' ORDER BY created_at LIMIT 20;
  ```
- **`last_error`** dice qué falla:
  - `connector respondió …`: el connector está caído (entrada 1).
  - `AccessDenied`: la EC2 perdió la política `EnergyShark-Ec2SagaConsumerPolicy`.
  - Un error de red: Step Functions no responde.
- Si `attempts` sigue en 0, el relay no está corriendo. Revisa que `OUTBOX_RELAY_ENABLED` sea `true` y busca `[outbox] Error del relay` en los logs de `master`.

**Primera acción.** Arregla la dependencia que falla. El relay reintenta solo con
backoff, y cuando la dependencia vuelve, el atraso baja a 0 en segundos. Las filas
cuyo `deadline_at` vence antes de publicarse pasan a `expired`, y sus reservas se
liberan solas.

## 8. Outbox con mensajes fallidos

**Qué significa.** Una o más filas del outbox quedaron en `failed`, un error
permanente que no se reintenta:
- en `amqp`, el connector rechazó el mensaje con 400;
- en `start-execution`, la máquina no existe, el ARN es inválido o el input es inválido.

Si la alerta es por **pérdida de señal**, `master` dejó de reportar `OutboxLag`:
revisa que esté arriba.

**Dónde mirar.**
```sql
SELECT seq, kind, idpk, cycle_id, attempts, last_error, created_at
FROM outbox WHERE status = 'failed' ORDER BY created_at DESC LIMIT 20;
```
- `StateMachineDoesNotExist` o `InvalidArn`: el `SELLER_SAGA_STATE_MACHINE_ARN` del `.env` no calza con la máquina desplegada.
- `connector rechazó el mensaje`: el envelope no pasa la validación. Es un bug, y hay que llevarlo a quien hizo ese mensaje.

**Primera acción.** Las reservas de las sagas que no se iniciaron las libera solo
el reaper de `master`, cada 10 s. Para comprobarlo:
`SELECT idpk, status FROM seller_bids WHERE via_saga AND status = 'reserved';`.
Si el error es de configuración (el ARN), corrige el `.env` y reinicia `master`.
Mientras tanto pon `sagaEnabled: false`, para que los ciclos siguientes no generen
más filas fallidas.

## 9. Saga fallando

**Qué significa.** Una ejecución de `EnergyShark-SellerSwapSaga` o
`EnergyShark-BuyerSwapSaga` terminó en **FAILED**: un error que no cubren los
`Retry` y `Catch` de la máquina. Una saga **compensada no** dispara esta alerta,
porque compensar es un resultado esperado y termina en *Succeeded*. Los datos
llegan por la integración de AWS, con 5 a 10 min de atraso.

**Dónde mirar.**
- **Step Functions → la máquina del facet → Ejecuciones**, filtradas por *Con errores*. El nombre de la ejecución es el `idpk` del bid. El historial de eventos muestra en qué estado falló y el error.
- En New Relic **Logs**, por ese `idpk` o `executionName`, para ver lo que hizo `master` con esa saga.
- El resultado registrado en la base:
  ```sql
  SELECT idpk, status, reason, swap_id, started_at, finished_at FROM saga_runs
  WHERE idpk = '<idpk>';
  SELECT idpk, status, swap_idpk FROM seller_bids WHERE idpk = '<idpk>';
  ```

**Primera acción.** Revisa que la reserva no haya quedado retenida: si
`seller_bids` sigue en `reserved` después de `closesAt`, avisa a P1. Si el swap
llegó a proponerse, consulta su estado real en la wallet (`GET /swaps/{id}`).
Si las fallas se repiten en el mismo estado, pon `sagaEnabled: false` y reporta
el error del historial.

## 10. Saga atascada

**Qué significa.** Una ejecución llegó al tope de 25 min sin terminar
(**TIMED_OUT**). Casi siempre es un paso con `waitForTaskToken` (`Proponer`,
`EsperarCierre` o `Aceptar`) que esperó un token que nadie devolvió. Ocurre si
`master` no recibió el evento de la wallet o no pudo reanudar la saga.

**Dónde mirar.**
- **Step Functions → Ejecuciones**, filtradas por *Tiempo de espera agotado*. Mira el último estado que alcanzó a entrar.
- Los logs del reanudador en New Relic:
  ```sql
  SELECT timestamp, event, idpk, swapId, pk FROM Log
  WHERE component = 'master-saga-resumer' SINCE 1 hour ago
  ```
  - Si no aparece ningún `saga_resume_sent_success` para ese swap, el evento de la wallet no llegó (entradas 1 y 2) o `master` no tiene `TASK_TOKENS_TABLE_NAME`.
  - Un `AccessDenied` en los logs de `master` apunta a la política IAM del rol `ec2-ecr-pull`.
- En **DynamoDB → `energyshark-saga-task-tokens`**, el ítem `idpk:<swapIdpk>` o `swapId:<id>`: si sigue en `waiting`, el token nunca se resolvió.

**Primera acción.** Corrige la causa (el connector, la variable o la política) y
reinicia `master` si cambiaste el `.env`. Comprueba que la reserva se haya
liberado (entrada 9). Si hay más de una saga atascada en el mismo ciclo, pon
`sagaEnabled: false` hasta encontrar la causa.

---

## Comandos de los interruptores

Desde WSL, con el token de Auth0 copiado de la página. Sin el prefijo `Bearer`,
y pegado **solo** cuando aparece `Token:`:

```bash
read -rs -p "Token: " TOKEN; echo
curl -sS -X PUT https://api.fasantamaria.me/config \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"sagaEnabled": false, "note": "Runbook: saga desactivada por <alerta>"}'
unset TOKEN
```

Para el interruptor de mercado se cambia el cuerpo por
`{"marketEnabled": false, "note": "…"}`. Para volver atrás, el mismo comando con
`true`. Cada cambio queda registrado con su `note` en `GET /config/history`.
