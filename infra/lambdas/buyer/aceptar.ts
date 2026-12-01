import { SendTaskSuccessCommand, SFNClient } from '@aws-sdk/client-sfn';
import { resolveDefaultTokenStore } from '../seller/token-store';
import {
  callWallet,
  getSecretString,
  logBuyerEvent,
  TaskTokenStore,
  WalletPermanentError
} from './shared';

export interface AceptarInput {
  idpk: string;
  bidIdpk: string;
  cycleId: string;
  offerId?: string;
  swapId: string;
  acceptIdpk: string;
}

export interface AceptarEvent {
  taskToken: string;
  executionName?: string;
  input: AceptarInput;
}

export interface AceptarDeps {
  tokenStore?: TaskTokenStore;
  getSecret?: (arn: string) => Promise<string>;
  sfnClient?: { send: (cmd: SendTaskSuccessCommand) => Promise<unknown> };
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  walletBaseUrl?: string;
  walletApiKeyArn?: string;
}

export interface AceptarResult {
  waiting: boolean;
  immediate?: boolean;
}

let defaultSfnClient: SFNClient | null = null;

function mapImmediatePayload(payload: Record<string, unknown>, swapId: string): Record<string, unknown> {
  const status = typeof payload.status === 'string' ? payload.status.toLowerCase() : '';
  if (status === 'settled') {
    return {
      eventType: 'swap-settled',
      swapId: typeof payload.swapId === 'string' ? payload.swapId : swapId,
      status: 'settled',
      reason: null
    };
  }
  return {
    eventType: 'swap-rejected',
    swapId: typeof payload.swapId === 'string' ? payload.swapId : swapId,
    status: status || 'rejected',
    reason: typeof payload.reason === 'string' && payload.reason ? payload.reason : 'SWAP_NOT_ACCEPTED'
  };
}

/**
 * `Aceptar` de ADR 0007: guarda el `taskToken` bajo `idpk:<acceptIdpk>` antes
 * de llamar a la wallet, usa `acceptIdpk` como `Idempotency-Key` y resuelve la
 * carrera "evento antes que token" con el resultado guardado por `resume.js`.
 */
export function createAceptarHandler(deps: AceptarDeps = {}) {
  return async function handler(event: AceptarEvent): Promise<AceptarResult> {
    const { taskToken, executionName, input } = event;
    const tokenStore = deps.tokenStore ?? resolveDefaultTokenStore();
    const getSecret = deps.getSecret ?? getSecretString;
    const walletBaseUrl = deps.walletBaseUrl ?? process.env.WALLET_BASE_URL ?? '';
    const walletApiKeyArn = deps.walletApiKeyArn ?? process.env.WALLET_API_KEY_ARN ?? '';
    const sfn = deps.sfnClient ?? (defaultSfnClient ??= new SFNClient({}));

    const context = {
      cycleId: input.cycleId,
      swapId: input.swapId,
      idpk: input.bidIdpk,
      acceptIdpk: input.acceptIdpk,
      executionName: executionName ?? null
    };

    // ADR 0007: el task token se guarda ANTES de llamar a la wallet.
    const saved = await tokenStore.saveBeforeCall({
      key: input.acceptIdpk,
      keyType: 'idpk',
      taskToken,
      state: 'Aceptar',
      idpk: input.bidIdpk,
      cycleId: input.cycleId,
      swapId: input.swapId,
      executionName
    });

    if (saved.alreadyResolved && saved.result) {
      logBuyerEvent('buyer_aceptar_already_resolved', context);
      await sfn.send(
        new SendTaskSuccessCommand({
          taskToken,
          output: JSON.stringify(saved.result)
        })
      );
      return { waiting: false, immediate: true };
    }

    const apiKey = await getSecret(walletApiKeyArn);

    let res;
    try {
      res = await callWallet({
        baseUrl: walletBaseUrl,
        apiKey,
        method: 'POST',
        path: `/swaps/${encodeURIComponent(input.swapId)}/accept`,
        idpk: input.acceptIdpk,
        fetchImpl: deps.fetchImpl,
        sleep: deps.sleep,
        now: deps.now
      });
    } catch (err) {
      if (err instanceof WalletPermanentError) {
        // Step Functions solo conserva Error y Cause: la Cause queda con el
        // motivo de la wallet (INSUFFICIENT_ASSET, SWAP_NOT_PROPOSED, ...).
        logBuyerEvent('buyer_aceptar_permanent_error', {
          ...context,
          status: err.status,
          reason: err.reason
        });
        throw new WalletPermanentError(err.reason || err.message, {
          status: err.status,
          reason: err.reason,
          body: err.body
        });
      }
      throw err;
    }

    logBuyerEvent('buyer_aceptar_wallet_response', {
      ...context,
      status: res.status,
      outcome: res.outcome
    });

    // HTTP 200: la wallet ya conocía la Idempotency-Key y devuelve el estado actual.
    if (res.outcome === 'immediate') {
      const resolved = mapImmediatePayload(res.body || {}, input.swapId);
      await sfn.send(
        new SendTaskSuccessCommand({
          taskToken,
          output: JSON.stringify(resolved)
        })
      );
      return { waiting: false, immediate: true };
    }

    // HTTP 202: esperar swap-settled / swap-rejected o el timeout del estado.
    return { waiting: true };
  };
}

export const handler = createAceptarHandler();
