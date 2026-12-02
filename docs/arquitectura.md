# Arquitectura de componentes

EnergyShark — ciudad **REE** (Re-Estize) · Grupo 3 · IIC2173

Este documento contiene el diagrama UML de componentes de la E3 (RDOC04), con sus
interfaces nombradas. Sale del código de `main`: `infra/lib/saga-stack.ts`,
`master/index.js`, `master/outbox/`, `master/sagas/` y
`master/migrations/018-feed.sql`.

**Notación.** Una **bola** es una interfaz que el componente provee, y un
**socket** (semicírculo) es una interfaz que el componente requiere. Cuando un
socket abraza una bola, el consumidor usa esa interfaz del proveedor (ensamble
UML 2).

![Diagrama UML de componentes del nodo REE e interfaces](./uml/componentes-nodo.png)

La versión vectorial está en [`uml/componentes-nodo.svg`](./uml/componentes-nodo.svg).

## Componentes

| Componente | Tecnología | Responsabilidad |
| --- | --- | --- |
| Frontend SPA | React, servido por CloudFront desde S3 | Vistas RF01–RF06 y el feed en vivo. Obtiene el token de Auth0 y lo adjunta en cada llamada. |
| API Gateway | AWS HTTP API · `api.fasantamaria.me` | CORS y validación del token antes de llegar a la EC2. |
| Authorizer JWT | Integrado en API Gateway | Valida firma, `iss` y `aud` contra el JWKS de Auth0. |
| nginx | Host de la EC2 · `www.fasantamaria.me` | Termina TLS y hace proxy hacia `master`. |
| master | Node 22 + Express | Única pieza que escribe en la base. API REST, ledger, lógica de vendedor y comprador, relay del outbox, hub del feed y reanudación de sagas. |
| connector | Node 22 + amqplib | Consume `city.REE.q` y `market.REE` y publica en el broker. No toca la base. |
| PostgreSQL 16 | Contenedor en la EC2 | Ledger append-only, outbox, `feed_events`, `saga_runs` y configuración por ciclo. |
| Saga serverless | Pila `EnergyShark-Saga` (CDK) | Orquesta cada swap (detalle abajo). |

Externos: **Auth0** (identidad), la **wallet** de la central (fuente de verdad de
CR y KWH), el **broker** RabbitMQ del curso y **New Relic** (APM, logs y alertas).

### Saga serverless

En el diagrama la saga aparece como un subsistema. Por dentro tiene:

| Pieza | Responsabilidad |
| --- | --- |
| `EnergyShark-SellerSwapSaga` | Máquina Standard del vendedor, con un tope de 25 min por ejecución. Estados: `Reservar`, `Proponer`, `Avisar`, `EsperarCierre`, `Reconciliar`, `Cancelar`, `Compensar` y `Liquidado`. |
| `EnergyShark-BuyerSwapSaga` | Máquina Standard del comprador, con el mismo tope. Estados: `Verificar`, `RevisarPlazo`, `Aceptar`, `Reconciliar`, `Liquidado` y `Rechazado`. |
| 12 Lambdas (Node 22, arm64) | Una por estado de tarea. `Proponer`, `EsperarCierre` y `Aceptar` esperan el evento de la wallet con `waitForTaskToken`. |
| DynamoDB `energyshark-saga-task-tokens` | Guarda el task token de cada paso que espera a la wallet. La clave es `idpk:<uuid>` o `swapId:<id>`, con TTL. |
| Secrets Manager | `energyshark/wallet-api-key`, `energyshark/broker-url` y `energyshark/internal-hmac-secret`. Las Lambdas los leen en tiempo de ejecución. |

Las Lambdas usan por dentro la wallet (`IWalletREST`, `IWalletJWKS`) y el broker
(`IAMQPS`). En el diagrama, la saga solo se dibuja con las interfaces que comparte
con el nodo.

Hoy `master` solo inicia la máquina del vendedor (`SELLER_SAGA_STATE_MACHINE_ARN`).
La del comprador está desplegada, pero ningún componente la inicia todavía.

## Interfaces

| Interfaz | Provee | La requieren | Contrato |
| --- | --- | --- | --- |
| `IIdentidadOIDC` | Auth0 | Frontend SPA | Login OIDC y emisión del access token. |
| `IJwksAuth0` | Auth0 | Authorizer JWT | Llaves públicas para validar la firma del token. |
| `IApiPublica` | API Gateway | Frontend SPA | REST en `https://api.fasantamaria.me`, con `Authorization: Bearer`. |
| `IHttpsWww` | nginx | API Gateway, Frontend SPA, saga (Lambdas `Resultado`), New Relic | HTTPS en `www.fasantamaria.me`: el proxy autenticado, el feed SSE, el callback de la saga y el webhook de alertas. |
| `IApiNodo` | master | nginx | Rutas REST del nodo: `/cycles`, `/config`, `/admin/*`, `/market/live`, `/history`, `/negotiations`… |
| `IFeedSSE` | master | nginx (desde la SPA) | `GET /admin/feed?ticket=…`, Server-Sent Events con `Last-Event-ID`. El ticket se pide en `POST /admin/feed-ticket`. |
| `ICallbackSaga` | master | nginx (desde la saga) | `POST /internal/sagas/:idpk/resultado`, firmado con HMAC-SHA256 (`X-Saga-Timestamp`, `X-Saga-Signature`), con una ventana de 300 s. |
| `IWebhookAlertas` | master | nginx (desde New Relic) | `POST /internal/alerts` con el header `X-Alert-Secret`. Publica la alerta en el feed. |
| `IIngestaEventos` | master | connector | `POST /events` (mensajes de `city.REE.q`) y `POST /market` (feed de `market.REE`). |
| `IPublicacion` | connector | master (relay del outbox, `kind = amqp`) | `POST /publish` con el envelope v3, preservando `msgId` e `idpk`. |
| `ISql` | PostgreSQL | master | Conexión SQL (pool `pg`). |
| `IListenNotify` | PostgreSQL | master | Canales `outbox` (despierta al relay) y `feed` (despierta al hub del feed). |
| `IStartExecution` | Saga (Step Functions) | master (relay del outbox, `kind = start-execution`) | `states:StartExecution`, con el nombre de la ejecución igual al `idpk` del bid. |
| `ITaskCallback` | Saga (Step Functions) | master | `states:SendTaskSuccess` y `states:SendTaskFailure` con el task token, cuando llega el evento de la wallet. |
| `ITaskTokens` | Saga (DynamoDB) | master | `UpdateItem` que marca el token como `resolved`. El ítem es `{ pk, status, taskToken, resultJson, expiresAtEpoch }`. |
| `IWalletREST` | Wallet | master | `POST /swaps`, `/accept` y `/cancel` con `Idempotency-Key`; `GET /swaps/{id}`, `/balance` y `/statement`. |
| `IWalletJWKS` | Wallet | master | `/.well-known/jwks.json` para validar el `swapToken` (ES256). |
| `IAMQPS` | Broker | connector | AMQPS en el puerto 5671: colas `city.REE.q` y `market.REE`, exchange `market`. |
| `ITelemetria` | New Relic | master, connector | Agente APM, eventos (`WalletCall`, `QueueDepth`, `OutboxLag`, `Reconciliation`…) y logs con `cycleId`, `idpk` y `swapId`. |

## Cómo regenerar el diagrama

El diagrama se genera con un script que fija a mano la posición de cada
componente y el recorrido de cada línea, para que no se crucen:

```bash
cd docs/uml/fuente
python3 componentes_nodo.py
```

El script escribe `componentes-nodo.svg`. El `.png` se exporta desde ese SVG con
cualquier navegador o con `rsvg-convert`.

El diagrama de componentes de la E2 sigue en [`diagramaUML.png`](./diagramaUML.png)
como referencia histórica.
