import {
  DEFAULT_HTTP_TIMEOUT_MS,
  getSecretString,
  signSagaResult,
  WalletPermanentError,
  WalletRetryableError
} from '../seller/shared';
import { logBuyerEvent } from './shared';

export interface BuyerResultadoInput {
  outcome: 'settled' | 'rejected';
  executionName?: string | null;
  state?: Record<string, any>;
}

export interface BuyerResultadoDeps {
  getSecret?: (arn: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  masterBaseUrl?: string;
  internalHmacSecretArn?: string;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}

function extractErrorCause(cause: unknown): string | null {
  if (typeof cause !== 'string' || cause.trim() === '') return null;
  try {
    const parsed = JSON.parse(cause) as { errorMessage?: unknown };
    if (typeof parsed?.errorMessage === 'string' && parsed.errorMessage.trim() !== '') {
      return parsed.errorMessage.trim();
    }
  } catch {
    // Cause no es JSON (p. ej. texto plano de Step Functions): se conserva tal cual.
  }
  return cause;
}

/**
 * Notifica el resultado terminal de la saga del comprador a
 * `POST /internal/sagas/:idpk/resultado` con `role: "buyer"` (ADR 0007).
 */
export function createResultadoHandler(deps: BuyerResultadoDeps = {}) {
  return async function handler(
    rawInput: BuyerResultadoInput
  ): Promise<{ ok: boolean; outcome: string; masterStatus: number }> {
    const state = rawInput?.state && typeof rawInput.state === 'object' ? rawInput.state : {};
    const outcome = rawInput.outcome;
    const idpk = firstString(state.bidIdpk, state.idpk, rawInput.executionName);
    const executionName = firstString(rawInput.executionName, state.executionName, idpk);
    const swapId = firstString(state.acceptance?.swapId, state.reconciliation?.swapId, state.swapId);
    const acceptIdpk = firstString(state.acceptIdpk, state.acceptance?.acceptIdpk);
    const cycleId = firstString(state.cycleId);
    const offerId = firstString(state.offerId);
    const startedAt = firstString(state.startedAt);
    const closesAt = firstString(state.closesAt);
    const reason = firstString(
      state.reconciliation?.reason,
      state.acceptance?.reason,
      state.deadlineCheck?.reason,
      state.verification?.reason,
      extractErrorCause(state.error?.Cause),
      state.error?.Error
    );

    const context = { cycleId, swapId, idpk, acceptIdpk, executionName };

    if (!idpk) {
      throw new WalletPermanentError('Falta idpk del bid para notificar el resultado', {
        status: 422,
        reason: 'MISSING_BID_IDPK'
      });
    }

    const getSecret = deps.getSecret ?? getSecretString;
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    const now = deps.now ?? (() => Date.now());
    const masterBaseUrl = (deps.masterBaseUrl ?? process.env.MASTER_BASE_URL ?? '').replace(/\/+$/, '');
    const secretArn = deps.internalHmacSecretArn ?? process.env.INTERNAL_HMAC_SECRET_ARN ?? '';

    if (!masterBaseUrl) {
      throw new WalletPermanentError('Falta MASTER_BASE_URL', {
        status: 422,
        reason: 'MISSING_MASTER_BASE_URL'
      });
    }

    const secret = await getSecret(secretArn);
    const timestampSec = Math.floor(now() / 1000);
    const payload = {
      role: 'buyer',
      outcome,
      reason: reason ?? null,
      swapId,
      acceptIdpk,
      cycleId,
      offerId,
      startedAt,
      closesAt,
      executionName
    };
    const rawBody = JSON.stringify(payload);
    const signature = signSagaResult(secret, timestampSec, idpk, rawBody);

    let response: Response;
    try {
      response = await fetchImpl(`${masterBaseUrl}/internal/sagas/${encodeURIComponent(idpk)}/resultado`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Saga-Timestamp': String(timestampSec),
          'X-Saga-Signature': signature
        },
        body: rawBody,
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS)
      });
    } catch (err) {
      const error = err as Error;
      throw new WalletRetryableError(
        `Error de red/timeout notificando resultado de la saga del comprador: ${error.message}`,
        { status: 0 }
      );
    }

    if (response.status >= 500 || response.status === 429) {
      throw new WalletRetryableError(
        `master respondió HTTP ${response.status} en /internal/sagas/resultado`,
        { status: response.status }
      );
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new WalletPermanentError(`master rechazó resultado con HTTP ${response.status}: ${text}`, {
        status: response.status,
        reason: `MASTER_HTTP_${response.status}`
      });
    }

    logBuyerEvent('buyer_resultado_notificado', {
      ...context,
      outcome,
      reason: reason ?? null
    });

    return { ok: true, outcome, masterStatus: response.status };
  };
}

export const handler = createResultadoHandler();
