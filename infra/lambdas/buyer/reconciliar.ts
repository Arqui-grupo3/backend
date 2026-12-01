import {
  callWallet,
  getSecretString,
  logBuyerEvent,
  WalletPermanentError
} from './shared';

export interface ReconciliarResult {
  swapId: string | null;
  status: 'settled' | 'proposed' | 'expired' | 'cancelled' | 'rejected' | 'not_found';
  rawStatus: string | null;
  reason: string | null;
}

export interface ReconciliarDeps {
  getSecret?: (arn: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  walletBaseUrl?: string;
  walletApiKeyArn?: string;
}

export interface ReconciliarEvent {
  executionName?: string;
  state?: Record<string, any>;
  [key: string]: any;
}

function normalizeSwapStatus(raw: unknown): ReconciliarResult['status'] {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (s === 'settled') return 'settled';
  if (s === 'proposed' || s === 'pending') return 'proposed';
  if (s === 'expired') return 'expired';
  if (s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s === 'rejected') return 'rejected';
  return 'not_found';
}

function reasonForStatus(status: ReconciliarResult['status'], walletReason: string | null): string | null {
  if (status === 'settled') return null;
  if (status === 'proposed') return 'SWAP_NOT_PROPOSED';
  if (status === 'expired') return 'SWAP_EXPIRED';
  if (status === 'cancelled') return 'SWAP_CANCELLED';
  if (status === 'rejected') return walletReason || 'SWAP_REJECTED';
  return 'SWAP_NOT_FOUND';
}

/**
 * `Reconciliar` del comprador: cuando la espera de `Aceptar` vence, consulta
 * `GET /swaps/{swapId}` y decide si el swap se liquidó o hay que rechazarlo.
 * No reintenta el accept (decisión de 2.3; se revisa en 4.1).
 */
export function createReconciliarHandler(deps: ReconciliarDeps = {}) {
  return async function handler(rawInput: ReconciliarEvent): Promise<ReconciliarResult> {
    const state = (rawInput?.state && typeof rawInput.state === 'object' ? rawInput.state : rawInput) as Record<string, any>;
    const executionName = rawInput?.executionName ?? state.executionName ?? null;
    const idpk = state.bidIdpk ?? state.idpk ?? null;
    const swapId = state.acceptance?.swapId ?? state.swapId ?? null;
    const cycleId = state.cycleId ?? null;
    const context = { cycleId, swapId, idpk, executionName };

    if (typeof swapId !== 'string' || swapId === '') {
      logBuyerEvent('buyer_reconciliar_sin_swap_id', context);
      return { swapId: null, status: 'not_found', rawStatus: null, reason: 'SWAP_NOT_ACCEPTED' };
    }

    const getSecret = deps.getSecret ?? getSecretString;
    const walletBaseUrl = deps.walletBaseUrl ?? process.env.WALLET_BASE_URL ?? '';
    const walletApiKeyArn = deps.walletApiKeyArn ?? process.env.WALLET_API_KEY_ARN ?? '';
    const apiKey = await getSecret(walletApiKeyArn);

    try {
      const res = await callWallet({
        baseUrl: walletBaseUrl,
        apiKey,
        method: 'GET',
        path: `/swaps/${encodeURIComponent(swapId)}`,
        fetchImpl: deps.fetchImpl,
        sleep: deps.sleep,
        now: deps.now
      });
      const rawStatus = typeof res.body?.status === 'string' ? res.body.status : null;
      const status = normalizeSwapStatus(rawStatus);
      const walletReason = typeof res.body?.reason === 'string' ? res.body.reason : null;
      const reason = reasonForStatus(status, walletReason);

      logBuyerEvent('buyer_reconciliar_result', { ...context, status, rawStatus, reason });
      return { swapId, status, rawStatus, reason };
    } catch (err) {
      if (err instanceof WalletPermanentError && err.status === 404) {
        logBuyerEvent('buyer_reconciliar_not_found', context);
        return { swapId, status: 'not_found', rawStatus: null, reason: 'SWAP_NOT_FOUND' };
      }
      if (err instanceof WalletPermanentError) {
        logBuyerEvent('buyer_reconciliar_permanent_error', {
          ...context,
          status: err.status,
          reason: err.reason
        });
        return { swapId, status: 'rejected', rawStatus: err.reason, reason: err.reason };
      }
      throw err;
    }
  };
}

export const handler = createReconciliarHandler();
