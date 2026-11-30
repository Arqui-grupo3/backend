-- Inicio de las sagas por el outbox (E3, tarea 2.2).
-- saga_enabled: interruptor por versión de config (se congela por ciclo). Apagado por defecto.
ALTER TABLE strategy_config ADD COLUMN IF NOT EXISTS saga_enabled BOOLEAN NOT NULL DEFAULT false;
-- via_saga: el bid lo gestiona la saga (Proponer/Avisar), no el flujo E2.
ALTER TABLE seller_bids ADD COLUMN IF NOT EXISTS via_saga BOOLEAN NOT NULL DEFAULT false;
