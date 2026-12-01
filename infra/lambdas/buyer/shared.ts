import { logEvent } from '../seller/shared';

export {
  callWallet,
  getSecretString,
  round2,
  signSagaResult,
  WalletPermanentError,
  WalletRetryableError
} from '../seller/shared';
export type { TaskTokenRecord, TaskTokenSaveResult, TaskTokenStore } from '../seller/shared';

/**
 * Log correlacionado de la saga del comprador. `logEvent` del vendedor deja
 * `component` como 'seller-saga'; aquí se sobrescribe para separar los logs.
 */
export function logBuyerEvent(event: string, fields: Record<string, unknown> = {}): void {
  logEvent(event, { component: 'buyer-saga', ...fields });
}

/** Contrato de entrada de `EnergyShark-BuyerSwapSaga` (ADR 0007, tarea 2.3). */
export interface BuyerSagaInput {
  /** `bid-accepted` que nombra la ejecución; lo produce 3.1. */
  idpk: string;
  /** `buyer_bids.idpk`, la fila que se actualiza al terminar. */
  bidIdpk: string;
  cycleId: string;
  offerId: string;
  sellerCityId: string;
  quantity: number;
  pricePerEnergy: number;
  swapId: string;
  swapToken: string;
  expiresAt: string;
  closesAt: string;
  /** UUID estable elegido por el productor: se reutiliza como Idempotency-Key. */
  acceptIdpk: string;
  startedAt?: string;
  executionName?: string;
}

export interface BuyerSagaInputValidation {
  valid: boolean;
  reason: string | null;
  detail: string | null;
}

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const REQUIRED_STRINGS: Array<keyof BuyerSagaInput> = [
  'idpk',
  'bidIdpk',
  'cycleId',
  'offerId',
  'sellerCityId',
  'swapId',
  'swapToken',
  'acceptIdpk'
];

/** Valida el contrato de entrada sin llamar a la wallet ni a master. */
export function validateBuyerSagaInput(input: Partial<BuyerSagaInput> | null | undefined): BuyerSagaInputValidation {
  const invalid = (detail: string): BuyerSagaInputValidation => ({
    valid: false,
    reason: 'INVALID_SAGA_INPUT',
    detail
  });

  if (!input || typeof input !== 'object') return invalid('Input de la saga ausente');

  for (const field of REQUIRED_STRINGS) {
    const value = input[field];
    if (typeof value !== 'string' || value.trim() === '') return invalid(`Campo ${field} ausente o vacío`);
  }
  if (!UUID_PATTERN.test(String(input.acceptIdpk))) return invalid('acceptIdpk no es un UUID válido');

  if (!Number.isSafeInteger(input.quantity) || (input.quantity as number) <= 0) {
    return invalid('quantity debe ser un entero positivo');
  }
  if (typeof input.pricePerEnergy !== 'number' || !Number.isFinite(input.pricePerEnergy) || input.pricePerEnergy <= 0) {
    return invalid('pricePerEnergy debe ser un número positivo');
  }
  if (!Number.isFinite(Date.parse(String(input.expiresAt)))) return invalid('expiresAt inválido');
  if (!Number.isFinite(Date.parse(String(input.closesAt)))) return invalid('closesAt inválido');
  if (input.startedAt !== undefined && input.startedAt !== null && !Number.isFinite(Date.parse(String(input.startedAt)))) {
    return invalid('startedAt inválido');
  }

  return { valid: true, reason: null, detail: null };
}

/** Compara montos en centavos para evitar errores de coma flotante. */
export function moneyCents(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}
