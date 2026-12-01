import { createPublicKey, verify } from 'node:crypto';
import {
  BuyerSagaInput,
  logBuyerEvent,
  moneyCents,
  round2,
  validateBuyerSagaInput,
  WalletRetryableError
} from './shared';

export interface VerificarResult {
  valid: boolean;
  reason: string | null;
  detail: string | null;
  swapId: string | null;
  deadline: string | null;
  amount: number | null;
  executionName: string | null;
}

export interface VerificarDeps {
  walletBaseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Vigencia de la caché JWKS (5 min por defecto). */
  jwksCacheMs?: number;
  /** Reintento de JWKS cuando el `kid` no está en la caché (5 s por defecto). */
  jwksMissingRetryMs?: number;
}

interface Jwk {
  kid?: string;
  kty?: string;
  crv?: string;
  alg?: string;
  use?: string;
  [key: string]: unknown;
}

class InvalidSwapToken extends Error {}

/**
 * `Verificar` de la saga del comprador: porta `master/buyer/token.js` al
 * contexto Lambda (ADR 0007). Nunca llama a `POST /swaps`: solo consulta el
 * JWKS público de la wallet y valida la firma y el contenido del token.
 */
export function createVerificarHandler(deps: VerificarDeps = {}) {
  const now = deps.now ?? (() => Date.now());
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const walletBaseUrl = (deps.walletBaseUrl ?? process.env.WALLET_BASE_URL ?? '').replace(/\/+$/, '');
  const jwksCacheMs = deps.jwksCacheMs ?? 300_000;
  const jwksMissingRetryMs = deps.jwksMissingRetryMs ?? 5_000;

  let keys: Jwk[] = [];
  let refreshedAt = -Infinity;

  const invalid: (message: string) => never = (message: string) => {
    throw new InvalidSwapToken(message);
  };

  async function resolveJwk(kid: string): Promise<Jwk> {
    const nowMs = now();
    let jwk = keys.find((k) => k.kid === kid);
    if (nowMs - refreshedAt >= jwksCacheMs || (!jwk && nowMs - refreshedAt >= jwksMissingRetryMs)) {
      const jwksUrl = new URL('/.well-known/jwks.json', walletBaseUrl).href;
      let response: Response;
      try {
        response = await fetchImpl(jwksUrl, { signal: AbortSignal.timeout(5_000) });
      } catch (err) {
        const error = err as Error;
        throw new WalletRetryableError(`Error consultando JWKS: ${error.message}`, { status: 0 });
      }
      if (!response.ok) {
        throw new WalletRetryableError(`JWKS: HTTP ${response.status}`, { status: response.status });
      }
      const body = (await response.json()) as { keys?: Jwk[] };
      if (!Array.isArray(body?.keys)) {
        throw new WalletRetryableError('JWKS sin keys', { status: 0 });
      }
      keys = body.keys;
      refreshedAt = nowMs;
      jwk = keys.find((k) => k.kid === kid);
    }
    if (!jwk) invalid('Llave JWT no válida');
    return jwk;
  }

  return async function handler(
    rawInput: Partial<BuyerSagaInput> | null | undefined
  ): Promise<VerificarResult> {
    const executionName = typeof rawInput?.executionName === 'string' ? rawInput.executionName : null;
    const swapId = typeof rawInput?.swapId === 'string' ? rawInput.swapId : null;
    const base = (valid: boolean, reason: string | null, detail: string | null): VerificarResult => ({
      valid,
      reason,
      detail,
      swapId,
      deadline: null,
      amount: null,
      executionName
    });

    const inputCheck = validateBuyerSagaInput(rawInput);
    if (!inputCheck.valid) {
      logBuyerEvent('buyer_verificar_invalid_input', {
        cycleId: rawInput?.cycleId ?? null,
        swapId,
        idpk: rawInput?.bidIdpk ?? rawInput?.idpk ?? null,
        executionName,
        detail: inputCheck.detail
      });
      return base(false, inputCheck.reason, inputCheck.detail);
    }

    const input = rawInput as BuyerSagaInput;
    const context = {
      cycleId: input.cycleId,
      swapId: input.swapId,
      idpk: input.bidIdpk,
      executionName
    };

    try {
      const token = input.swapToken;
      if (typeof token !== 'string' || token.length > 20_000) invalid('Token inválido');
      const parts = token.split('.');
      if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) invalid('JWT inválido');

      let header: Record<string, unknown>;
      let claims: Record<string, any>;
      try {
        header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
        claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      } catch {
        return invalid('JWT inválido');
      }
      if (!header || !claims || typeof header !== 'object' || typeof claims !== 'object') invalid('JWT inválido');
      if (
        header.alg !== 'ES256' ||
        typeof header.kid !== 'string' ||
        header.crit ||
        header.b64 === false
      ) {
        invalid('Cabecera JWT no permitida');
      }

      const jwk = await resolveJwk(header.kid as string);
      if (
        !jwk ||
        jwk.kty !== 'EC' ||
        jwk.crv !== 'P-256' ||
        (jwk.alg && jwk.alg !== 'ES256') ||
        (jwk.use && jwk.use !== 'sig')
      ) {
        invalid('Llave JWT no válida');
      }

      let signatureValid = false;
      try {
        signatureValid = verify(
          'sha256',
          Buffer.from(`${parts[0]}.${parts[1]}`),
          { key: createPublicKey({ key: jwk as never, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
          Buffer.from(parts[2], 'base64url')
        );
      } catch {
        return invalid('Firma JWT inválida');
      }
      if (!signatureValid) invalid('Firma JWT inválida');

      const nowMs = now();
      const amount = round2(input.quantity * input.pricePerEnergy);
      const takeCents = moneyCents(claims.take?.amount);
      const expectedCents = moneyCents(amount);
      const expiresMs = Date.parse(input.expiresAt);
      const closesMs = Date.parse(input.closesAt);

      if (
        claims.iss !== 'wallet.energyshark' ||
        claims.sub !== input.swapId ||
        claims.proposer !== input.sellerCityId ||
        claims.memo !== input.offerId ||
        claims.give?.asset !== 'KWH' ||
        claims.give?.amount !== input.quantity ||
        claims.take?.asset !== 'CR' ||
        takeCents === null ||
        takeCents !== expectedCents ||
        !Number.isFinite(claims.exp) ||
        claims.exp * 1000 <= nowMs ||
        (claims.nbf !== undefined &&
          (!Number.isFinite(claims.nbf) || claims.nbf * 1000 > nowMs))
      ) {
        invalid('El swap no corresponde al bid o está vencido');
      }

      const deadlineMs = Math.min(claims.exp * 1000, expiresMs, closesMs);
      if (deadlineMs <= nowMs) invalid('El swap está vencido');

      logBuyerEvent('buyer_verificar_ok', {
        ...context,
        deadline: new Date(deadlineMs).toISOString(),
        amount
      });

      return {
        valid: true,
        reason: null,
        detail: null,
        swapId: input.swapId,
        deadline: new Date(deadlineMs).toISOString(),
        amount,
        executionName
      };
    } catch (err) {
      if (err instanceof InvalidSwapToken) {
        logBuyerEvent('buyer_verificar_invalid_token', {
          ...context,
          detail: err.message
        });
        return base(false, 'INVALID_SWAP_TOKEN', err.message);
      }
      throw err;
    }
  };
}

export const handler = createVerificarHandler();
