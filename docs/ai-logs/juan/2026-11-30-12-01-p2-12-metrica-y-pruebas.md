# AI log — P2 — Métrica de atraso, conflicto develop/main y pruebas intermitentes

- Integrante: P2, equipo EnergyShark, ciudad REE.
- Herramienta: Claude Code (Claude Opus 5.5), con acceso a los repos locales, Docker y GitHub CLI.
- Fuente: conversación «Explicación del ADR 8 de la entrega 3».
- Registro retrospectivo: prompts conservados; respuestas y salidas resumidas.

## Prompts relevantes

> Dime como resolverlos

> Fallo la prueba del master, puedes revisar porque?

> (...) como realizar la metrica de la fila antigua del outbox en estado pendiente

> Ese cambio de limite de espera, va en contra de algun ADR?


## Prueba intermitente de ledger

1. Primer caso: el CI esperaba 2 publicaciones y hubo 3. La prueba reiniciaba master mientras el relay tenía bloqueada la fila, y el relay la volvió a publicar con el mismo `msgId`. Es la entrega «al menos una vez» del ADR 8; se ajustó la prueba para esperar la publicación antes de reiniciar.
2. Segundo caso: la espera de 3 s se agotaba con la máquina cargada. Se revisó que no contradijera ningún ADR (el objetivo de 2 s se mide en producción, no en CI) y se subió a 9 s.

## Métrica de atraso (2.5)

1. `getLag` entrega pendientes, fallidas y la edad de la pendiente más antigua. `startLagReporter` la muestrea cada 15 s.
2. `outbox/telemetry.js` envía las métricas `Custom/Outbox/*` y el evento `OutboxLag` a New Relic, para la alerta de P3.

## Resultado

- 2.5 mergeada en `develop` (#71) y en producción.
- Suite de master sin fallas tras los ajustes.

Este registro es histórico.
