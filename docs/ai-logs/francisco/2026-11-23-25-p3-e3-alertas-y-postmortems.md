# AI log — Francisco — Budget alerts, New Relic, post-mortems y alertas (E3)

- Integrante: Francisco, equipo EnergyShark, ciudad REE. Rol P3 (operación y documentación) en la E3.
- Herramienta: Claude (aplicación de Claude).
- Accesos del asistente: repositorio `Arqui-grupo3/backend` en GitHub con permiso de solo lectura; carpeta local del backend conectada a la conversación; un Postgres de prueba propio. Sin acceso a la EC2, a la consola de AWS ni a New Relic: las configuraciones las hizo el usuario y pegó capturas.
- Periodo: 23 al 25 de noviembre de 2026; zona America/Santiago.
- Tareas del roadmap: 0.6 (budget alerts), 1.6 (connector en New Relic y evento de conciliación), 1.8 (post-mortems de AD4–AD6) y 2.6 (alertas de wallet lenta, consumidor y ledger desviado).
- Registro retrospectivo: prompts conservados; respuestas y flujos resumidos.

Continúa el registro [Inicio de la Entrega 3](2026-11-19-23-p3-e3-inicio.md). Se omitieron los mensajes de mera continuación y los que solo pedían un paso de la consola. Las capturas pegadas se resumen en el contexto de cada sección. Los prompts se citan tal como se escribieron.

---

## 1. Budget alerts para Step Functions y Lambda (0.6)

### Prompts relevantes

> quiero hacer las budget alerts en aws que cubran el step fuctions y lambda. guiame paso a paso como hacerlo

> con eso esta listo? como veo cuanto de los 100 dolares gratis me quedan?

### Contexto aportado

En el intento del 23 de noviembre (registro anterior), Step Functions y Lambda no aparecían en el filtro por servicio de AWS Budgets porque la cuenta todavía no los usaba.

### Trabajo asistido

- Se revisó el repo: en `main` solo estaba el CDK base, sin Lambdas ni máquinas de estados desplegadas, así que el filtro probablemente seguía sin mostrarlos.
- Dos caminos para el presupuesto `E3 - Step Functions y Lambda` (5 USD mensual, alertas al 50, 80 y 100 % real y al 100 % previsto): por la consola si el filtro ya los mostraba, o por CloudShell con `aws budgets create-budget`, que acepta los nombres de servicio (`AWS Step Functions`, `AWS Lambda`, `Amazon DynamoDB`, `AWS Secrets Manager`) aunque no tengan uso.
- Evidencia para el G02: la lista de presupuestos y el detalle con los filtros y las alertas; los destinatarios deben confirmar la suscripción por correo.
- Dónde ver los créditos del plan gratuito (**Facturación y pagos → Créditos**) y el aviso de que la cuenta se cierra al acabarse los créditos o a los 6 meses.

---

## 2. Connector en New Relic y evento de conciliación (1.6)

### Prompts relevantes

> subieron el adr 8, puedo continuar con los puntos 1.5 y 1.6 sin que hayan hecho los demas?

> quiero hacer el 1.6, que archivos modificaste? explicame detalladamente que hiciste

> cual es el evento de concilacion que tienes que agregar?

> actualize tu carpeta con lo mas reciente, revis que tus cambios de 1.6 esten bien y aplica el evento de concilacion

> y para que es el dashboard de newrelic?

> entonces quiero subir lo que llevo

### Contexto aportado

La carpeta local actualizada con los cambios de la instrumentación (escritos el 19 de noviembre) ya aplicados por el usuario, sin comentarios.

### Trabajo asistido

- **Dependencias:** la 1.5 y la 1.6 no dependen de la saga ni del outbox, así que no chocan con la regla de RDOC02 y RDOC03. Se recomendó partir por la 1.6 y hacer la 1.5 en dos partes para no generar conflictos con P1 y P2.
- **Explicación de los cambios del 19:**
  - `connector/telemetry.js` (eventos `QueueMessage`, `QueueDepth`, `BrokerConnection` y `QueuePublish`, y una transacción por mensaje consumido);
  - su uso en `connector/index.js`;
  - las transacciones `Wallet/<operación>` en `master/wallet/index.js`, para que las llamadas de los procesos de fondo aparezcan en External services;
  - Node 22 en el connector y la variable de New Relic en `docker-compose.prod.yml`.
- **Revisión:** la copia del usuario tenía la misma lógica, y nadie había tocado esos archivos en `main` desde el 19. Las pruebas pasan sobre el `main` actualizado.
- **Evento `Reconciliation`** en `master/reconciliation/index.js`: se manda uno por ciclo conciliado, con estado, saldo local, saldo de la wallet, delta, asientos absorbidos y si la wallet falló. Es la fuente de la alerta de ledger desviado.
  - Se corrigió de paso que `local_cr` guardaba el saldo anterior a absorber el `/statement`.
  - Dos pruebas nuevas en `master/test/reconciliation.test.js`. Quedaron 188 pruebas de `master` y 16 del connector pasando.
- **`docs/monitoreo.md`:** sección de conciliación y la alerta de ledger desviado. **`docs/newrelic-dashboard.json`:** un widget de conciliación.
- El dashboard se explicó como una sola pantalla para diagnosticar el incidente de la demo; es opcional y no suma puntos por sí solo.

### Errores del asistente

Un aviso automático pedía subir la rama local del asistente; se respondió que los push los hace el usuario y luego se borró esa rama local.

### Decisiones del usuario

Subió la 1.6 en su propio PR (#62), mergeado a `main`, y avisó a Pedro de la corrección en su código de conciliación.

---

## 3. Post-mortems de AD4 a AD6 (1.8)

### Prompts relevantes

> ahora quiero seguir con los post-mortems de los adr 4 a 6. los puedes crear tu?

> en que te basaste para la escritura de los postmortem?

### Trabajo asistido

- `docs/ADR/postmortem-AD4-AD6.md`, con el formato del post-mortem de AD1–AD3: qué prometía cada escenario, qué se decidió, qué pasó en producción, qué cambia con la E3 y qué se cambiaría.
- Las fuentes se separaron explícitamente:
  - el enunciado de la E3;
  - los ADR 0004–0006;
  - el informe de span (casi todas las cifras);
  - los post-mortems del transporte y de AD1–AD3;
  - el código de `main`;
  - lo revisado durante la E2.
- Las cifras que no estaban en ningún documento quedaron como 6 huecos `[dato: consulta …]`. Para llenarlos se agregó `docs/ADR/postmortem-AD4-AD6-consultas.sql`, con consultas de solo lectura para la EC2.

### Errores del asistente

- Se escribió que el ADR de AD4 estaba desfasado en el plazo del swap. Al revisar el código, el valor de 45 s respeta el tope de 60 s del ADR, y se eliminó.
- La afirmación de que MET fue casi el único comprador es una inferencia, no una medición. Quedó señalada para verificarla con la consulta de bids por estado.

### Decisiones del usuario

Subirlo en un PR de documentación separado del código y completar los huecos con la salida de las consultas.

---

## 4. Alertas de wallet lenta, consumidor y ledger desviado (2.6)

### Prompts relevantes

> mi equipo lleva esto, puedo seguir con el 2.6?

> ya ahora quiero hacer lo que te dije antes

> cual es para la primera?

> puedo seguir con el siguiente?

> ya puse todas las condiciones, ahora que?

> que pongo aqui?

### Contexto aportado

El avance del roadmap del equipo y capturas de New Relic: la condición de wallet lenta con su gráfico, la configuración de umbrales, la consulta sobre `QueueDepth` y el workflow de notificación.

### Trabajo asistido

- **Requisito previo:** la 2.6 dependía de que la 1.6 estuviera desplegada, porque dos de las alertas usan eventos nuevos. Se confirmó en `main` antes de empezar.
- **Condiciones, cada una con condición, umbral y tiempo de detección:**
  - **Wallet lenta:** p95 de `WalletCall` sobre el umbral durante 10 min, con el umbral justificado con el p95 medido en la E2.
  - **Consumidor desconectado:** `min(consumers)` de `QueueDepth` menor que 1 durante 5 min, con pérdida de señal a los 10 min.
  - **Feed de mercado atrasado:** más de 500 mensajes en `market.REE` durante 10 min.
  - **Sin mensajes de `city.REE`:** sin transacciones `/events` durante 25 min, rellenando los huecos con 0.
  - **Ledger desviado:** algún `Reconciliation` con `unexplained_delta` en un ciclo.
- Se comprobó que el broker del curso permite leer el largo de las colas: 1 consumidor y 0 mensajes en cada cola.
- **Workflow de correo:** el aviso de destino duplicado venía de un destino creado en la E2; se recomendó reutilizarlo o crear uno con los correos del grupo. No se eligió Mobile push.
- **Incidente encontrado:** el gráfico de la condición mostró el p95 de la wallet plano en ~10 s entre la 1:00 y las 9:00 del 25 de noviembre, compatible con timeouts. Se dejó una consulta para investigarlo y guardarlo como evidencia.

### Decisiones del usuario

Dejar las condiciones en la política existente, `Energyshar - operacion`, y no recibir alertas en el celular.
