# AI logs — P1 — EnergyShark · Entrega 2

- Integrante E2: Francisco Santa María, ciudad REE, grupo 3.
- Asistentes: Claude (sesiones iniciales de planificación), Google Antigravity / Gemini 3.8 Flash (implementación y OpenSpec).
- Periodo documentado: 21–24 de octubre de 2026, America/Santiago.
- Alcance: roadmap y reparto, spec, milestones, AGENTS.md, ADR de AD4–AD6, post-mortems de AD1–AD3, corrección del heartbeat del connector, cliente de wallet y cola market.REE.

## Índice

| Registro | Contenido |
| --- | --- |
| [01 · Planificación y decisiones](2026-10-21-23-p1-01-planificacion-y-decisiones.md) | Roadmap y priorización, spec, milestones, AGENTS.md, ADR 0004–0006, post-mortems de AD1–AD3 y su revisión cruzada. |
| [02 · Heartbeat del connector](2026-10-22-23-p1-02-heartbeat-connector.md) | Corrección del heartbeat, watchdog, `restart: always` y prueba local. |
| [03 · nuevas funcionalidades](2026-10-21-24-p1-e2.md) | Cliente de wallet, cola market.REE y activacion del scheduler |
| [04 · Ciclo base y config](2026-10-24-p1-e2-ciclo-base-y-config.md) | Ciclo base, configuracion unificada y preparacion de la E2 |

## Entrega 3 · P3 (operación y documentación)

- Asistente: Claude (aplicación de Claude), con acceso de solo lectura a los repositorios y a la carpeta local del backend. Los comandos sobre AWS, la EC2 y New Relic los corrió el usuario.
- Periodo: 19 de noviembre al 2 de diciembre de 2026, America/Santiago.

| Registro | Contenido |
| --- | --- |
| [E3 · 01 · Inicio](2026-11-19-23-p3-e3-inicio.md) | Roadmap de la E3, ADR 0007, Prowler inicial e integración de New Relic con AWS. |
| [E3 · 02 · Alertas y post-mortems](2026-11-23-25-p3-e3-alertas-y-postmortems.md) | Budget alerts (0.6), connector en New Relic y evento de conciliación (1.6), post-mortems de AD4–AD6 (1.8) y alertas de wallet, consumidor y ledger (2.6). |
| [E3 · 03 · Logs, saga, UML y Prowler final](2026-11-27-12-02-p3-e3-logs-saga-uml-prowler.md) | Logs correlacionables (1.5), despliegue y activación de la saga, alertas de saga y outbox (3.4), UML de componentes con interfaces (4.2) y Prowler final (4.3). |

En la E3 no se compartieron credenciales de forma intencional. Un token de Auth0 de 24 horas quedó pegado por error en la conversación del registro 03, y así se dejó anotado ahí.

## Criterios de edición

Se mantiene el criterio del equipo (ver [README general](../README.md)). Los prompts del usuario se citan tal como se escribieron, incluidas faltas de tipeo. Se omitieron mensajes de mera continuación y las salidas de terminal pegadas en la conversación, que se resumen en "Contexto aportado". Las respuestas de la IA se resumen; no son una transcripción literal.

En la E2 no se compartieron credenciales con el asistente. Las pruebas se ejecutaron contra una base de datos PostgreSQL local (`energyshark_test`).
