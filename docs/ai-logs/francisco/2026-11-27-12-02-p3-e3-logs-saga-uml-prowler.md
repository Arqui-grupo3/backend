# AI log — Francisco — Logs correlacionables, alertas de saga y outbox, UML y Prowler final (E3)

- Integrante: Francisco, equipo EnergyShark, ciudad REE. Rol P3 (operación y documentación) en la E3.
- Herramienta: Claude (aplicación de Claude).
- Accesos del asistente: los repositorios `Arqui-grupo3/backend` y `Arqui-grupo3/frontend` en GitHub con permiso de solo lectura; la carpeta local del backend conectada a la conversación; un Postgres de prueba propio. Sin acceso a la EC2, a la consola de AWS ni a New Relic: los comandos los corrió el usuario y pegó salidas y capturas.
- Periodo: 27 de noviembre al 2 de diciembre de 2026; zona America/Santiago.
- Tareas del roadmap: 1.5 (logs correlacionables), 3.4 (alertas de saga y de outbox), 4.2 (diagrama UML de componentes) y 4.3 (reporte final de Prowler). Como requisito de la 3.4 y la 4.3, también el despliegue y la activación de la saga en la cuenta del grupo (apoyo a la 3.1 y la 3.6 de P1).
- Registro retrospectivo: prompts conservados; respuestas y flujos resumidos.

Continúa el registro [Budget alerts, New Relic, post-mortems y alertas](2026-11-23-25-p3-e3-alertas-y-postmortems.md). Se omitieron los mensajes de mera continuación y los que solo pedían un paso de la consola. Las capturas y salidas pegadas se resumen en el contexto de cada sección. Los prompts se citan tal como se escribieron.

---

## 1. Logs correlacionables (1.5)

### Prompts relevantes

> actualize tu carpeta, quiero haccer el punto 1.5. explicame paso a paso que hay que hacer

### Contexto aportado

Entre la primera y la segunda versión, P1 mergeó en `develop` la reanudación de sagas (PR #67, `master/sagas/resume.js`), que escribe sus logs como líneas JSON.

### Trabajo asistido

- **Diseño:** un módulo `log.js` en `master` y en el connector que reemplaza `console.log/info/warn/error` al arrancar. El contexto del mensaje (`cycleId`, `idpk`, `type`, `swapId`, `swapIdpk`, `offerId`, `executionName`) viaja con `AsyncLocalStorage` a través de los `await`, sin pasarlo a mano.
  - En la salida del contenedor, la línea termina en `| cycleId=… idpk=… swapId=…`.
  - Con el agente de New Relic cargado, cada línea se envía a Logs con `recordLogEvent` y esos campos como atributos.
- **Dónde se pone el contexto:** un middleware de Express para `/events`, `/market` y `/internal/sagas/:idpk`, los reintentos de la wallet en `master`, y cada mensaje consumido y cada `/publish` en el connector. Los cambios en `master/index.js` son 4 líneas, fuera de las zonas que tocaba P1.
- **Segunda versión, tras el PR #67:** si la línea ya es JSON, el contexto se agrega dentro del JSON sin pisar sus campos, y esos campos también se envían como atributos.
- **Pruebas:** 6 en cada paquete, que cubren aislamiento en paralelo, middleware, líneas JSON y fallos del agente. Pasan 201 de `master` (4 omitidas) y 22 del connector. Además se probó con Express y Postgres reales, y con el `createSagaResumer` real.
- **Documentación:** sección 10 de `docs/monitoreo.md`, con los campos, las consultas de Logs, el camino de un log a `saga_runs.execution_name` y a la ejecución en Step Functions, y el filtro de suscripción manual para enviar los logs de las Lambdas a New Relic.
- **Archivos:** `master/log.js`, `master/index.js`, `master/wallet/index.js`, `master/test/log.test.js`, `connector/log.js`, `connector/index.js`, `connector/Dockerfile`, `connector/test/log.test.js` y `docs/monitoreo.md`.

### Decisiones del usuario

Subir la 1.5 en su propio PR (ya mergeado) y dejar documentado lo que todavía no lleva contexto: el worker del comprador, el temporizador de rebaja de precio y la Lambda `reservar`, que no escribe `executionName`.

---

## 2. Despliegue y activación de la saga, y alertas de saga y outbox (3.4)

### Prompts relevantes

> Webhook de New Relic (para P3) … un compañero me mando esto, puedo avanzar en alguna de mis tareas con esto?

> tengo que hacer esto, dame instrucciones

> quiero activar yo el sagaenabled

> sigamos con el 3.4, con las demas alertas

### Contexto aportado

- Las instrucciones de P2 para el webhook de New Relic hacia `POST /internal/alerts`.
- Capturas de New Relic: integración de AWS, dashboard de Step Functions y lista de condiciones.
- Capturas de AWS: máquinas de estado, pilas de CloudFormation e IAM.
- Las salidas de CloudShell y de la terminal de WSL.
- La respuesta de P1: sin credenciales de AWS, solo había dejado el CDK en `main`.

### Trabajo asistido

- **Webhook al feed:** se revisó en `main` que `/internal/alerts` valida `X-Alert-Secret` y publica en el feed. Se guió la configuración del destino, del header y del payload en el workflow. Antes de configurarlo se comprobó con un `curl` sin secreto, esperando un 401 de `master`. Para leer el secreto sin exponer el resto del `.env` se usó `grep … | cut`.
- **Diagnóstico:** las métricas de Step Functions estaban en 0 porque la pila `EnergyShark-Saga` no estaba desplegada en la cuenta del grupo. Solo existían `EnergyShark-Base` y `CDKToolkit`.
- **Revisión previa al deploy:**
  - Se sintetizó la pila y corrieron las 66 pruebas del CDK.
  - Se detectó que, sin `WALLET_BASE_URL`, el CDK apuntaba las Lambdas a `https://wallet.energyshark.cl`.
  - Se comprobó, sin mostrar los valores, que los secretos de la base ya tenían valores reales.
  - Se identificó el rol de la EC2: `ec2-ecr-pull`.
- **Despliegue (lo corrió el usuario):**
  1. `cdk deploy`.
  2. Carga del secreto HMAC.
  3. Asociación de `EnergyShark-Ec2SagaConsumerPolicy` al rol.
  4. Variables nuevas en el `.env` de la EC2, pegando el secreto con `read -rs` para no mostrarlo, y reinicio de `master`.
- **Activación:** antes de activar se verificó el secreto HMAC comparando su hash en Secrets Manager y en el contenedor. Después se activó con `PUT /config {"sagaEnabled": true}` usando el token de Auth0 de la sesión. Respuesta: configuración versión 6 con `sagaEnabled: true`.
- **Alertas (en la policy `Energyshar - operacion`):**

  | Alerta | Consulta | Umbral |
  | --- | --- | --- |
  | Outbox con atraso | `OutboxLag.oldestPendingAgeMs` | Advertencia sobre 60 s durante 2 min; crítica sobre 120 s durante 5 min |
  | Outbox con mensajes fallidos | `OutboxLag.failed` | Mayor que 0; pérdida de señal a los 10 min |
  | Saga fallando | `AwsStatesStateMachineSample`, `provider.executionsFailed.Maximum` | Mayor que 0 |
  | Saga atascada | `AwsStatesStateMachineSample`, `provider.executionsTimedOut.Maximum` | Mayor que 0 |

  - Los nombres de las métricas salieron de la consulta del dashboard de New Relic. Con API polling no están en `aws.states.*`.
  - Las dos de saga usan *event timer* y relleno con 0.
- **Revisión de la lista de condiciones:**
  - "Errores de la wallet" quedó en otra policy (`Energyshark . operacion`), fuera del filtro del workflow. Se propuso incluir esa policy en el workflow.
  - La condición "Connector" figuraba con `above 1` cuando debería ser `below 1`.
- **Alternativa ofrecida y no usada:** un evento `SagaHealth` desde `master` para detectar sagas atascadas antes del tope de 25 min y del atraso del sondeo de AWS.

### Errores del asistente

- Se recomendó desplegar con `--exclusively`. El deploy falló en la validación (`No export named EnergyShark-Base:ExportsOutputRef…`) y CloudFormation hizo rollback, porque la base desplegada no tenía los exports que la saga necesita. Se borró la pila fallida y se desplegó sin esa opción. La base solo recibió los exports nuevos.
- La primera consulta propuesta para las alertas de saga usaba `aws.states.*` en `Metric`, que con API polling no existe. Se corrigió con los nombres reales del evento `AwsStatesStateMachineSample`.

### Decisiones del usuario

- Desplegar y activar la saga él mismo, porque P1 no tenía credenciales, avisándole al grupo.
- Configurar las alertas desde la interfaz de New Relic en vez de agregar `SagaHealth`.
- Usar `Energyshar - operacion` como policy de todas las alertas.
- Al pegar el token de Auth0 en el prompt de `read`, el token quedó expuesto en la conversación. Vence en 24 horas y no se reutilizó.

---

## 3. Diagrama UML (4.2)

### Prompts relevantes

> quiero que me ayudes a rehacer el uml con la saga nueva, y nombrando las interfaces

### Trabajo asistido

- **Material:** se revisaron el diagrama de la E2 (draw.io, conectores sin nombre), `infra/lib/saga-stack.ts`, las Lambdas, `master/outbox`, `master/sagas`, el feed (`018-feed.sql`) y la conexión SSE del frontend.
- **Cinco diagramas:**
  1. Componentes del nodo.
  2. Saga serverless.
  3. Máquina del vendedor.
  4. Máquina del comprador.
  5. Secuencia de un swap liquidado: outbox, saga, reanudación con task token, callback HMAC y feed.
- **Interfaces:** 21, nombradas con notación UML 2 de bola y socket. Por ejemplo `IHttpsWww`, `IApiNodo`, `IFeedSSE`, `ICallbackSaga`, `IWebhookAlertas`, `IIngestaEventos`, `IPublicacion`, `IListenNotify`, `IStartExecution`, `ITaskCallback`, `IPasoSaga`, `ITaskTokens`, `ISecretos`, `IWalletREST` e `IAMQPS`.
- **`docs/arquitectura.md`:** tabla de interfaces con quién la provee, quién la requiere y su contrato (rutas, headers y operaciones).
- **Comprobaciones contra el código:** los canales `pg_notify('outbox')` y `feed`, que `master` usa el JWKS de la wallet en `buyer/token.js`, qué hace la Lambda `Reservar` y los timeouts y reintentos de cada estado.
- **Hallazgo:** la máquina del comprador está desplegada, pero ningún componente la inicia. Quedó anotado en los diagramas 2 y 4.

### Errores del asistente

- El primer intento con layout automático (PlantUML y Graphviz) quedó ilegible por el cruce de más de 40 conexiones. Los diagramas de componentes se rehicieron con un script de layout fijo, que queda en `docs/uml/fuente/`.
- Una versión intermedia tenía etiquetas superpuestas y una nota que tapaba una conexión. Se corrigieron revisando cada imagen.

### Decisiones del usuario

Avanzar el UML antes de que P1 desplegara la saga, porque el diseño ya estaba completo en `main`.

---

## 4. Reporte final de Prowler (4.3)

### Prompts relevantes

> quiero hacer el prowler reporte final del prowler, pasame los comandos para generarlo

### Contexto aportado

El reporte posterior (CSV y HTML) que el usuario corrió en CloudShell el 2 de diciembre con la saga ya activa, y las tres capturas de evidencia de su carpeta.

### Trabajo asistido

- **Comparación del CSV inicial y el posterior:**

  | | Inicial | Posterior |
  | --- | --- | --- |
  | Hallazgos | 309 | 764 |
  | Checks evaluados | 197 | 249 |
  | FAIL de severidad media o superior | 109 | 195 |

- **Reparaciones:** las tres quedaron en PASS: CloudTrail multirregión, cifrado de EBS por defecto y los 7 checks de la política de contraseñas.
- **Origen de los FAIL nuevos:** 54 son de la saga, 27 de la integración de New Relic, 9 del trail y su bucket, 8 del bootstrap de CDK y 1 de la pila base. Otros 96 ya estaban en el reporte inicial.
- **Crítico de la Lambda `Avisar`:** se reprodujo el bundle y se confirmó que es un falso positivo. Corresponde al código de `amqplib` dentro del sourcemap, no a una credencial.
- **`docs/prowler/README.md`:**
  - sección 3 con el reporte posterior y la tabla antes/después;
  - sección 4 con una decisión por cada hallazgo nuevo de la saga: falso positivo, no aplica, riesgo aceptado o pendiente;
  - evidencia renombrada a `1-cloudtrail.png`, `2-ebs.png` y `3-password-policy.png`.

### Errores del asistente

El README anterior, escrito con ayuda del asistente el 23 de noviembre, tenía tres errores que se corrigieron:

1. Decía "309 checks evaluados", y eran 309 hallazgos.
2. Afirmaba que el trail tenía la validación de archivos habilitada, y la captura muestra que no.
3. Daba por resuelto `cloudtrail_multi_region_enabled_logging_management_events`, que sigue en FAIL.

### Decisiones del usuario

- Cumplir el requisito con las tres reparaciones.
- No hacer los arreglos opcionales: validación de archivos del trail y protección contra eliminación de las pilas.
- Dejar como pendientes para P1, documentados en el README, los cambios en `saga-stack.ts`: logs de las máquinas de estado, `aws:SourceAccount` en los roles y `sourcesContent: false`.


## 5. Runbook (3.5)

### Prompts relevantes

> quiero que redactes el runbook

### Contexto aportado

- La captura de la lista de condiciones de New Relic, con 11 de 15 a la vista.
- Después, la configuración de la condición "Wallet lenta": p95 sobre 1500 ms durante 10 min, ventana de 5 min.

### Trabajo asistido

- **`docs/runbook.md`** (nuevo, redactado por el asistente a partir de las alertas configuradas por el usuario): una entrada por cada una de las 10 alertas de la policy `Energyshar - operacion`. Cada entrada tiene qué significa, dónde mirar (consultas de New Relic, logs correlacionables de la 1.5, SQL sobre la base, consola de Step Functions y DynamoDB) y la primera acción.
- **Pasos comunes:** revisar la ventana del `negotiation-report` antes de reiniciar contenedores, y los comandos de los interruptores `marketEnabled` (inmediato) y `sagaEnabled` (desde el ciclo siguiente).
- **Comprobaciones contra el código:**
  - columnas y estados del outbox (`pending`, `published`, `failed`, `expired`) y cuándo una fila queda `failed`;
  - los errores permanentes de Step Functions;
  - el reaper que libera las reservas cada 10 s;
  - los estados de `seller_bids` y `cycle_reconciliations`;
  - los atributos de `WalletCall`, `QueueMessage` y `BrokerConnection`;
  - el campo `walletError` de `Reconciliation`;
  - los nombres del servicio y de la base en el compose.
- **`docs/monitoreo.md` § 7:**
  - todas las condiciones con su consulta, umbral y enlace a su entrada del runbook;
  - el nombre real de la policy;
  - el webhook al feed;
  - el aviso de que una condición en otra policy no notifica.

### Errores del asistente

Se citaba una etiqueta de logs `[market]` que no existe en `master`. Se reemplazó por los errores de `/market` en APM.

### Decisiones del usuario

- Escribir el runbook sin esperar la captura completa de condiciones.
- Dejarlo en un archivo propio (`docs/runbook.md`), para enlazar cada entrada desde el campo **Runbook URL** de las condiciones.
- Quedan pendientes en New Relic: revisar el `above 1` de la condición "Connector" e incluir "Errores de la wallet" en el workflow.