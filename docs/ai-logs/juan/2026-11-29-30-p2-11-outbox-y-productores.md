# AI log — P2 — Outbox: tabla, relay y productores (1.3 y 1.4)

- Integrante: P2, equipo EnergyShark, ciudad REE.
- Herramienta: Claude Code (Claude Opus 5.5), con acceso a los repos locales, Docker y GitHub CLI.
- Fuente: conversación «Explicación del ADR 8 de la entrega 3».
- Registro retrospectivo: prompts conservados; respuestas y salidas resumidas.

## Prompts relevantes

> 1.3 Tabla outbox y relay por polling (marca enviada solo con publisher confirm; sin doble publicación entre relays) [...] Ese me falta pa seguir con el 2.2

> Realiza la opcion 1, no hagas nada de los cambios de git, solo testea. Ademas muestrame el trozo de ADR

> Sigamos con 1.4 ahora

## Tabla y relay (1.3)

1. Tabla `outbox` escrita en la misma transacción que el cambio de estado. El relay toma filas con `FOR UPDATE SKIP LOCKED`, respeta el orden por agregado y marca `published` solo con el confirm del broker o la respuesta de Step Functions.
2. El connector pasó a responder 503 ante fallas del broker y 400 ante mensajes inválidos, para distinguir reintento de error permanente.
3. A pedido del integrante se quitaron los valores por defecto con `||`/`??` y las validaciones de datos que el sistema garantiza.
4. Se citaron los puntos del ADR que el código no cumplía al pie de la letra (`idpk` único, confirmación 200, backoff, 400 de AWS). El integrante eligió ajustar el ADR.

## Productores (1.4)

1. El `negotiation-report` se encola en la transacción que crea el intento; los 30 s de espera se cuentan desde la publicación.
2. `offer`, `offer-updated` y `offer-withdrawn` se encolan con el cambio de estado. El `offer-updated` de un bid aceptado sale al reservar, y si la wallet rechaza la propuesta se encola otro con el `remaining` restaurado.
3. Una prueba de punta a punta encontró un bug propio: tras `REPORT_TOO_EARLY` la espera de 30 s bloqueaba el reintento. Se corrigió y se agregó una prueba.
4. Se exportó `releaseAndReject`, que el código de la saga de P1 llamaba sin estar exportado.
5. `OUTBOX_RELAY_ENABLED` quedó fijo en `true` en el compose de producción, porque desde la 1.4 el reporte depende del relay.

## Resultado

- Commits de la 1.3 y la 1.4 en `develop` y luego en producción.
- Suite de master: 223 pruebas pasan; la prueba de punta a punta de `ledger.test.js` siguió intermitente.

Este registro es histórico.
