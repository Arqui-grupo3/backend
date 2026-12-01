import { generateKeyPairSync, KeyObject, sign } from 'node:crypto';
import { createVerificarHandler } from '../lambdas/buyer/verificar';
import { createRevisarPlazoHandler } from '../lambdas/buyer/revisar-plazo';
import { createAceptarHandler } from '../lambdas/buyer/aceptar';
import { createReconciliarHandler } from '../lambdas/buyer/reconciliar';
import { createResultadoHandler } from '../lambdas/buyer/resultado';
import { signSagaResult, WalletPermanentError, WalletRetryableError } from '../lambdas/buyer/shared';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const NOW_SEC = Math.floor(NOW / 1000);

function mockResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const lowerHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k: string) => lowerHeaders[k.toLowerCase()] ?? null } as Headers,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
    json: async () => body
  } as unknown as Response;
}

const BASE_INPUT = {
  idpk: '11111111-1111-4111-8111-111111111111',
  bidIdpk: '22222222-2222-4222-8222-222222222222',
  cycleId: 'cycle-2026-12-01T12:00:00Z',
  offerId: 'offer-ree-1',
  sellerCityId: 'AAA',
  quantity: 100,
  pricePerEnergy: 150.5,
  swapId: 'sw-1',
  swapToken: 'token',
  expiresAt: '2026-12-01T12:01:00.000Z',
  closesAt: '2026-12-01T12:05:00.000Z',
  acceptIdpk: '33333333-3333-4333-8333-333333333333',
  startedAt: '2026-12-01T11:59:30.000Z'
};

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function makeKeys(): { privateKey: KeyObject; jwk: Record<string, unknown> } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  return {
    privateKey,
    jwk: { ...jwk, kid: 'kid-1', alg: 'ES256', use: 'sig' }
  };
}

function makeClaims(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    iss: 'wallet.energyshark',
    sub: 'sw-1',
    proposer: 'AAA',
    memo: 'offer-ree-1',
    give: { asset: 'KWH', amount: 100 },
    take: { asset: 'CR', amount: 15050 },
    exp: NOW_SEC + 60,
    nbf: NOW_SEC - 10,
    ...overrides
  };
}

function makeToken(privateKey: KeyObject, claims: Record<string, any>): string {
  const header = base64urlJson({ alg: 'ES256', kid: 'kid-1', typ: 'JWT' });
  const payload = base64urlJson(claims);
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363'
  }).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function jwksFetch(jwk: Record<string, unknown>): typeof fetch {
  return (async (url: string) => {
    if (String(url).endsWith('/.well-known/jwks.json')) return mockResponse(200, { keys: [jwk] });
    return mockResponse(404, {});
  }) as typeof fetch;
}

describe('Verificar handler', () => {
  test('acepta un token válido y devuelve deadline y monto', async () => {
    const { privateKey, jwk } = makeKeys();
    const token = makeToken(privateKey, makeClaims());
    const handler = createVerificarHandler({
      walletBaseUrl: 'https://wallet.test',
      fetchImpl: jwksFetch(jwk),
      now: () => NOW
    });

    const res = await handler({ ...BASE_INPUT, swapToken: token });
    expect(res.valid).toBe(true);
    expect(res.reason).toBeNull();
    expect(res.deadline).toBe('2026-12-01T12:01:00.000Z');
    expect(res.amount).toBe(15050);
  });

  test('rechaza firma inválida sin llamar al accept', async () => {
    const first = makeKeys();
    const second = makeKeys();
    const token = makeToken(second.privateKey, makeClaims());
    const handler = createVerificarHandler({
      walletBaseUrl: 'https://wallet.test',
      fetchImpl: jwksFetch(first.jwk),
      now: () => NOW
    });

    const res = await handler({ ...BASE_INPUT, swapToken: token });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('INVALID_SWAP_TOKEN');
  });

  test('rechaza claims que no corresponden al bid', async () => {
    const { privateKey, jwk } = makeKeys();
    const token = makeToken(privateKey, makeClaims({ memo: 'otra-oferta' }));
    const handler = createVerificarHandler({
      walletBaseUrl: 'https://wallet.test',
      fetchImpl: jwksFetch(jwk),
      now: () => NOW
    });

    const res = await handler({ ...BASE_INPUT, swapToken: token });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('INVALID_SWAP_TOKEN');
  });

  test('rechaza un token vencido', async () => {
    const { privateKey, jwk } = makeKeys();
    const token = makeToken(privateKey, makeClaims({ exp: NOW_SEC - 5 }));
    const handler = createVerificarHandler({
      walletBaseUrl: 'https://wallet.test',
      fetchImpl: jwksFetch(jwk),
      now: () => NOW
    });

    const res = await handler({ ...BASE_INPUT, swapToken: token });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('INVALID_SWAP_TOKEN');
  });

  test('rechaza input incompleto como INVALID_SAGA_INPUT sin consultar JWKS', async () => {
    let fetched = 0;
    const handler = createVerificarHandler({
      walletBaseUrl: 'https://wallet.test',
      fetchImpl: (async () => {
        fetched += 1;
        return mockResponse(200, { keys: [] });
      }) as typeof fetch,
      now: () => NOW
    });

    const incomplete: Record<string, unknown> = { ...BASE_INPUT };
    delete incomplete.acceptIdpk;
    const res = await handler(incomplete);
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('INVALID_SAGA_INPUT');
    expect(fetched).toBe(0);
  });
});

describe('RevisarPlazo handler', () => {
  const handler = createRevisarPlazoHandler({ now: () => NOW, expectedLatencyMs: 2_000 });

  test('acepta cuando quedan al menos 5 s más la latencia esperada', async () => {
    const res = await handler({ ...BASE_INPUT });
    expect(res.ok).toBe(true);
    expect(res.deadline).toBe('2026-12-01T12:01:00.000Z');
    expect(res.acceptTimeoutSeconds).toBe(30);
  });

  test('rechaza con SWAP_EXPIRED si expira antes de lo exigido', async () => {
    const res = await handler({
      ...BASE_INPUT,
      expiresAt: '2026-12-01T12:00:06.000Z',
      closesAt: '2026-12-01T12:05:00.000Z'
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('SWAP_EXPIRED');
  });

  test('rechaza con MARKET_CLOSED si el cierre es el límite', async () => {
    const res = await handler({
      ...BASE_INPUT,
      expiresAt: '2026-12-01T12:01:00.000Z',
      closesAt: '2026-12-01T12:00:05.000Z'
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('MARKET_CLOSED');
  });

  test('acota acceptTimeoutSeconds al tiempo restante de closesAt', async () => {
    const res = await handler({
      ...BASE_INPUT,
      expiresAt: '2026-12-01T12:04:00.000Z',
      closesAt: '2026-12-01T12:00:10.000Z'
    });
    expect(res.ok).toBe(true);
    expect(res.acceptTimeoutSeconds).toBe(10);
  });

  test('rechaza con SWAP_EXPIRED si verification.deadline (exp del JWT) vence antes de expiresAt', async () => {
    const res = await handler({
      ...BASE_INPUT,
      expiresAt: '2026-12-01T12:01:00.000Z',
      closesAt: '2026-12-01T12:05:00.000Z',
      verification: { deadline: '2026-12-01T12:00:04.000Z' }
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('SWAP_EXPIRED');
  });
});

describe('Aceptar handler', () => {
  test('guarda el taskToken bajo idpk:<acceptIdpk> antes del POST y espera en 202', async () => {
    const order: string[] = [];
    let headers: Record<string, string> = {};
    let url = '';
    const handler = createAceptarHandler({
      walletBaseUrl: 'https://wallet.test',
      walletApiKeyArn: 'arn:wallet',
      getSecret: async () => 'api-key',
      tokenStore: {
        saveBeforeCall: async (record) => {
          order.push(`save:${record.keyType}:${record.key}:${record.state}`);
          return { alreadyResolved: false };
        }
      },
      fetchImpl: (async (calledUrl: string, init?: RequestInit) => {
        order.push('fetch');
        url = calledUrl;
        headers = (init?.headers || {}) as Record<string, string>;
        return mockResponse(202, { accepted: true });
      }) as typeof fetch,
      sfnClient: { send: async () => undefined }
    });

    const res = await handler({
      taskToken: 'tok-1',
      executionName: BASE_INPUT.idpk,
      input: {
        idpk: BASE_INPUT.idpk,
        bidIdpk: BASE_INPUT.bidIdpk,
        cycleId: BASE_INPUT.cycleId,
        offerId: BASE_INPUT.offerId,
        swapId: BASE_INPUT.swapId,
        acceptIdpk: BASE_INPUT.acceptIdpk
      }
    });

    expect(res).toEqual({ waiting: true });
    expect(order).toEqual([
      `save:idpk:${BASE_INPUT.acceptIdpk}:Aceptar`,
      'fetch'
    ]);
    expect(url).toBe('https://wallet.test/swaps/sw-1/accept');
    expect(headers['Idempotency-Key']).toBe(BASE_INPUT.acceptIdpk);
  });

  test('en 200 settled resuelve con SendTaskSuccess', async () => {
    const sent: string[] = [];
    const handler = createAceptarHandler({
      walletBaseUrl: 'https://wallet.test',
      walletApiKeyArn: 'arn:wallet',
      getSecret: async () => 'api-key',
      tokenStore: { saveBeforeCall: async () => ({ alreadyResolved: false }) },
      fetchImpl: (async () => mockResponse(200, { swapId: 'sw-1', status: 'settled' })) as typeof fetch,
      sfnClient: {
        send: async (cmd) => {
          sent.push((cmd as any).input.output);
        }
      }
    });

    const res = await handler({
      taskToken: 'tok-200',
      input: {
        idpk: BASE_INPUT.idpk,
        bidIdpk: BASE_INPUT.bidIdpk,
        cycleId: BASE_INPUT.cycleId,
        swapId: BASE_INPUT.swapId,
        acceptIdpk: BASE_INPUT.acceptIdpk
      }
    });
    expect(res).toEqual({ waiting: false, immediate: true });
    expect(JSON.parse(sent[0]).eventType).toBe('swap-settled');
  });

  test('en 200 rejected resuelve con el motivo de la wallet', async () => {
    const sent: string[] = [];
    const handler = createAceptarHandler({
      walletBaseUrl: 'https://wallet.test',
      walletApiKeyArn: 'arn:wallet',
      getSecret: async () => 'api-key',
      tokenStore: { saveBeforeCall: async () => ({ alreadyResolved: false }) },
      fetchImpl: (async () => mockResponse(200, { status: 'rejected', reason: 'SWAP_NOT_PROPOSED' })) as typeof fetch,
      sfnClient: {
        send: async (cmd) => {
          sent.push((cmd as any).input.output);
        }
      }
    });

    await handler({
      taskToken: 'tok-200r',
      input: {
        idpk: BASE_INPUT.idpk,
        bidIdpk: BASE_INPUT.bidIdpk,
        cycleId: BASE_INPUT.cycleId,
        swapId: BASE_INPUT.swapId,
        acceptIdpk: BASE_INPUT.acceptIdpk
      }
    });
    const output = JSON.parse(sent[0]);
    expect(output.eventType).toBe('swap-rejected');
    expect(output.reason).toBe('SWAP_NOT_PROPOSED');
  });

  test('en 429 y 5xx lanza WalletRetryableError para que Step Functions reintente', async () => {
    const make = (status: number, body: unknown, headers: Record<string, string> = {}) => createAceptarHandler({
      walletBaseUrl: 'https://wallet.test',
      walletApiKeyArn: 'arn:wallet',
      getSecret: async () => 'api-key',
      tokenStore: { saveBeforeCall: async () => ({ alreadyResolved: false }) },
      sleep: async () => undefined,
      fetchImpl: (async () => mockResponse(status, body, headers)) as typeof fetch
    });

    const event = {
      taskToken: 'tok',
      input: {
        idpk: BASE_INPUT.idpk,
        bidIdpk: BASE_INPUT.bidIdpk,
        cycleId: BASE_INPUT.cycleId,
        swapId: BASE_INPUT.swapId,
        acceptIdpk: BASE_INPUT.acceptIdpk
      }
    };
    await expect(make(429, { reason: 'RATE_LIMITED' }, { 'Retry-After': '1' })(event))
      .rejects.toBeInstanceOf(WalletRetryableError);
    await expect(make(504, { error: 'timeout' })(event)).rejects.toBeInstanceOf(WalletRetryableError);
  });

  test('en 422 propaga el motivo permanente como Cause', async () => {
    const handler = createAceptarHandler({
      walletBaseUrl: 'https://wallet.test',
      walletApiKeyArn: 'arn:wallet',
      getSecret: async () => 'api-key',
      tokenStore: { saveBeforeCall: async () => ({ alreadyResolved: false }) },
      fetchImpl: (async () => mockResponse(422, { reason: 'INSUFFICIENT_ASSET' })) as typeof fetch
    });

    await expect(handler({
      taskToken: 'tok-422',
      input: {
        idpk: BASE_INPUT.idpk,
        bidIdpk: BASE_INPUT.bidIdpk,
        cycleId: BASE_INPUT.cycleId,
        swapId: BASE_INPUT.swapId,
        acceptIdpk: BASE_INPUT.acceptIdpk
      }
    })).rejects.toMatchObject({ name: 'WalletPermanentError', message: 'INSUFFICIENT_ASSET' });
  });

  test('si el evento llegó antes que el token, se completa con el resultado guardado', async () => {
    const sent: string[] = [];
    let fetched = 0;
    const handler = createAceptarHandler({
      walletBaseUrl: 'https://wallet.test',
      walletApiKeyArn: 'arn:wallet',
      getSecret: async () => 'api-key',
      tokenStore: {
        saveBeforeCall: async () => ({
          alreadyResolved: true,
          result: { eventType: 'swap-rejected', status: 'rejected', reason: 'INSUFFICIENT_ASSET' }
        })
      },
      fetchImpl: (async () => {
        fetched += 1;
        return mockResponse(202, {});
      }) as typeof fetch,
      sfnClient: {
        send: async (cmd) => {
          sent.push((cmd as any).input.output);
        }
      }
    });

    const res = await handler({
      taskToken: 'tok-race',
      input: {
        idpk: BASE_INPUT.idpk,
        bidIdpk: BASE_INPUT.bidIdpk,
        cycleId: BASE_INPUT.cycleId,
        swapId: BASE_INPUT.swapId,
        acceptIdpk: BASE_INPUT.acceptIdpk
      }
    });
    expect(res).toEqual({ waiting: false, immediate: true });
    expect(fetched).toBe(0);
    expect(JSON.parse(sent[0]).reason).toBe('INSUFFICIENT_ASSET');
  });
});

describe('Reconciliar handler', () => {
  const make = (status: number, body: unknown) => createReconciliarHandler({
    walletBaseUrl: 'https://wallet.test',
    walletApiKeyArn: 'arn:wallet',
    getSecret: async () => 'api-key',
    fetchImpl: (async () => mockResponse(status, body)) as typeof fetch,
    now: () => NOW
  });

  test('settled termina en Liquidado', async () => {
    const res = await make(200, { status: 'settled' })({ state: BASE_INPUT });
    expect(res).toMatchObject({ status: 'settled', reason: null, swapId: 'sw-1' });
  });

  test('proposed se rechaza con SWAP_NOT_PROPOSED', async () => {
    const res = await make(200, { status: 'proposed' })({ state: BASE_INPUT });
    expect(res).toMatchObject({ status: 'proposed', reason: 'SWAP_NOT_PROPOSED' });
  });

  test('404 se trata como not_found', async () => {
    const res = await make(404, { reason: 'NOT_FOUND' })({ state: BASE_INPUT });
    expect(res).toMatchObject({ status: 'not_found', reason: 'SWAP_NOT_FOUND' });
  });

  test('sin swapId no consulta la wallet', async () => {
    let fetched = 0;
    const handler = createReconciliarHandler({
      walletBaseUrl: 'https://wallet.test',
      walletApiKeyArn: 'arn:wallet',
      getSecret: async () => 'api-key',
      fetchImpl: (async () => {
        fetched += 1;
        return mockResponse(200, {});
      }) as typeof fetch
    });
    const res = await handler({ state: { ...BASE_INPUT, swapId: '' } });
    expect(res).toMatchObject({ status: 'not_found', reason: 'SWAP_NOT_ACCEPTED' });
    expect(fetched).toBe(0);
  });
});

describe('Resultado handler', () => {
  test('firma el payload role=buyer con idpk=bidIdpk y deriva el motivo', async () => {
    const secret = 'super-hmac-secret';
    let url = '';
    let headers: Record<string, string> = {};
    let body = '';
    const handler = createResultadoHandler({
      masterBaseUrl: 'https://www.fasantamaria.me',
      internalHmacSecretArn: 'arn:hmac',
      getSecret: async () => secret,
      now: () => NOW,
      fetchImpl: (async (calledUrl: string, init?: RequestInit) => {
        url = calledUrl;
        headers = (init?.headers || {}) as Record<string, string>;
        body = String(init?.body || '');
        return mockResponse(200, { ok: true });
      }) as typeof fetch
    });

    const res = await handler({
      outcome: 'rejected',
      executionName: BASE_INPUT.idpk,
      state: {
        ...BASE_INPUT,
        reconciliation: { swapId: 'sw-1', status: 'proposed', reason: 'SWAP_NOT_PROPOSED' },
        error: { Error: 'States.Timeout' }
      }
    });

    expect(res).toMatchObject({ ok: true, outcome: 'rejected', masterStatus: 200 });
    expect(url).toBe(`https://www.fasantamaria.me/internal/sagas/${BASE_INPUT.bidIdpk}/resultado`);
    expect(JSON.parse(body)).toMatchObject({
      role: 'buyer',
      outcome: 'rejected',
      reason: 'SWAP_NOT_PROPOSED',
      swapId: 'sw-1',
      acceptIdpk: BASE_INPUT.acceptIdpk,
      cycleId: BASE_INPUT.cycleId,
      offerId: BASE_INPUT.offerId
    });
    expect(headers['X-Saga-Signature']).toBe(
      signSagaResult(secret, NOW_SEC, BASE_INPUT.bidIdpk, body)
    );
  });

  test('sin bidIdpk no inventa una llave y falla de forma permanente', async () => {
    const handler = createResultadoHandler({
      masterBaseUrl: 'https://www.fasantamaria.me',
      internalHmacSecretArn: 'arn:hmac',
      getSecret: async () => 'secret',
      fetchImpl: (async () => mockResponse(200, {})) as typeof fetch
    });
    await expect(handler({ outcome: 'rejected', state: { idpk: '' } }))
      .rejects.toBeInstanceOf(WalletPermanentError);
  });

  test('extrae errorMessage cuando Step Functions entrega state.error.Cause como JSON', async () => {
    let sentBody = '';
    const handler = createResultadoHandler({
      masterBaseUrl: 'https://www.fasantamaria.me',
      internalHmacSecretArn: 'arn:hmac',
      getSecret: async () => 'secret',
      now: () => NOW,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        sentBody = String(init?.body || '');
        return mockResponse(200, { ok: true });
      }) as typeof fetch
    });

    await handler({
      outcome: 'rejected',
      executionName: BASE_INPUT.idpk,
      state: {
        ...BASE_INPUT,
        error: {
          Error: 'WalletPermanentError',
          Cause: JSON.stringify({ errorType: 'WalletPermanentError', errorMessage: 'INSUFFICIENT_ASSET', trace: [] })
        }
      }
    });

    expect(JSON.parse(sentBody).reason).toBe('INSUFFICIENT_ASSET');
  });
});
