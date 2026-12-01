import { logBuyerEvent } from './shared';

export const MIN_MARGIN_MS = 5_000;
export const DEFAULT_WALLET_EXPECTED_LATENCY_MS = 2_000;
export const MAX_ACCEPT_TIMEOUT_SECONDS = 30;

export interface RevisarPlazoInput {
  expiresAt?: string;
  closesAt?: string;
  verification?: { deadline?: string | null } | null;
  cycleId?: string;
  swapId?: string;
  idpk?: string;
  executionName?: string;
}

export interface RevisarPlazoResult {
  ok: boolean;
  reason: string | null;
  detail: string | null;
  deadline: string | null;
  acceptTimeoutSeconds: number;
  marginMs: number;
}

export interface RevisarPlazoDeps {
  now?: () => number;
  expectedLatencyMs?: number;
}

/**
 * `RevisarPlazo` de ADR 0007: exige al menos 5 s más la latencia esperada de la
 * wallet antes de `min(expiresAt, closesAt)` y acota la espera de `Aceptar` a
 * 30 s sin pasarse de `closesAt`.
 */
export function createRevisarPlazoHandler(deps: RevisarPlazoDeps = {}) {
  const now = deps.now ?? (() => Date.now());
  const configuredLatency = Number.isFinite(deps.expectedLatencyMs)
    ? Number(deps.expectedLatencyMs)
    : Number(process.env.WALLET_EXPECTED_LATENCY_MS);
  const expectedLatencyMs = Number.isFinite(configuredLatency) && configuredLatency >= 0
    ? configuredLatency
    : DEFAULT_WALLET_EXPECTED_LATENCY_MS;

  return async function handler(input: RevisarPlazoInput | null | undefined): Promise<RevisarPlazoResult> {
    const marginMs = MIN_MARGIN_MS + expectedLatencyMs;
    const context = {
      cycleId: input?.cycleId ?? null,
      swapId: input?.swapId ?? null,
      idpk: input?.idpk ?? null,
      executionName: input?.executionName ?? null
    };
    const reject = (reason: string, detail: string): RevisarPlazoResult => {
      logBuyerEvent('buyer_revisar_plazo_rechazado', { ...context, reason, detail, marginMs });
      return {
        ok: false,
        reason,
        detail,
        deadline: null,
        acceptTimeoutSeconds: 1,
        marginMs
      };
    };

    const expiresMs = Date.parse(String(input?.expiresAt ?? ''));
    const closesMs = Date.parse(String(input?.closesAt ?? ''));
    if (!Number.isFinite(expiresMs) || !Number.isFinite(closesMs)) {
      return reject('INVALID_SAGA_INPUT', 'expiresAt o closesAt inválidos');
    }
    const verifiedDeadlineMs = input?.verification?.deadline
      ? Date.parse(String(input.verification.deadline))
      : NaN;
    const swapDeadlineMs = Number.isFinite(verifiedDeadlineMs)
      ? Math.min(expiresMs, verifiedDeadlineMs)
      : expiresMs;

    const nowMs = now();
    const targetMs = Math.min(swapDeadlineMs, closesMs);
    const remainingMs = targetMs - nowMs;
    if (remainingMs < marginMs) {
      const reason = closesMs <= swapDeadlineMs ? 'MARKET_CLOSED' : 'SWAP_EXPIRED';
      return reject(reason, `Quedan ${remainingMs} ms y se requieren ${marginMs} ms`);
    }

    const remainingToCloseSec = Math.floor((closesMs - nowMs) / 1000);
    const acceptTimeoutSeconds = Math.max(1, Math.min(MAX_ACCEPT_TIMEOUT_SECONDS, remainingToCloseSec));
    const deadline = new Date(targetMs).toISOString();

    logBuyerEvent('buyer_revisar_plazo_ok', {
      ...context,
      deadline,
      marginMs,
      acceptTimeoutSeconds
    });

    return {
      ok: true,
      reason: null,
      detail: null,
      deadline,
      acceptTimeoutSeconds,
      marginMs
    };
  };
}

export const handler = createRevisarPlazoHandler();
