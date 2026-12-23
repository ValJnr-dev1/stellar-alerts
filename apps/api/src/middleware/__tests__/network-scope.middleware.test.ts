import Fastify from 'fastify';
import { describe, it, expect, beforeAll } from 'vitest';
import {
  DEFAULT_STELLAR_NETWORK,
  STELLAR_NETWORK_HEADER,
  createNetworkScope,
  parseStellarNetworkHeader,
  registerNetworkScope,
  resolveNetworkScope,
} from '../network-scope.middleware';
import { AppError } from '../../lib/errors';

async function buildTestApp() {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      });
    }
    return reply.status(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Internal error' } });
  });
  await registerNetworkScope(app);

  app.get('/scope', async (request) => ({
    stellarNetwork: request.stellarNetwork,
    networkScope: request.networkScope,
  }));

  await app.ready();
  return app;
}

describe('Network scope middleware (X-Stellar-Network)', () => {
  let app: Awaited<ReturnType<typeof buildTestApp>>;

  beforeAll(async () => {
    app = await buildTestApp();
  });

  describe('parseStellarNetworkHeader', () => {
    it('falls back to the default public network when the header is absent', () => {
      expect(DEFAULT_STELLAR_NETWORK).toBe('public');
      expect(parseStellarNetworkHeader(undefined)).toBe('public');
      expect(parseStellarNetworkHeader(null)).toBe('public');
    });

    it('accepts testnet and public values, normalizing case and whitespace', () => {
      expect(parseStellarNetworkHeader('testnet')).toBe('testnet');
      expect(parseStellarNetworkHeader('public')).toBe('public');
      expect(parseStellarNetworkHeader('  TESTNET  ')).toBe('testnet');
      expect(parseStellarNetworkHeader('Public')).toBe('public');
    });

    it('accepts a single-element header array', () => {
      expect(parseStellarNetworkHeader(['testnet'])).toBe('testnet');
    });

    it.each([
      ['empty string', ''],
      ['whitespace only', '   '],
      ['unknown network', 'futurenet'],
      ['mainnet alias', 'mainnet'],
      ['command-like value', 'testnet; DROP TABLE wallets'],
      ['repeated headers', ['testnet', 'public']],
    ])('rejects %s with a 400 validation error', (_label, value) => {
      let thrown: unknown;
      try {
        parseStellarNetworkHeader(value as string | string[]);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(AppError);
      expect((thrown as AppError).statusCode).toBe(400);
      expect((thrown as AppError).code).toBe('INVALID_STELLAR_NETWORK');
    });
  });

  describe('createNetworkScope', () => {
    it('maps testnet to the testnet profile and simulation network', () => {
      const scope = createNetworkScope('testnet');
      expect(scope).toMatchObject({
        network: 'testnet',
        profile: 'testnet',
        simulationNetwork: 'TESTNET',
        isTestnet: true,
        isMainnet: false,
        explorerSegment: 'testnet',
        where: { network: 'testnet' },
      });
    });

    it('maps public to the mainnet profile and simulation network', () => {
      const scope = createNetworkScope('public');
      expect(scope).toMatchObject({
        network: 'public',
        profile: 'mainnet',
        simulationNetwork: 'PUBLIC',
        isTestnet: false,
        isMainnet: true,
        explorerSegment: 'public',
        where: { network: 'mainnet' },
      });
    });

    it('resolves a missing header to the public fallback scope', () => {
      expect(resolveNetworkScope(undefined)).toEqual(createNetworkScope('public'));
    });
  });

  describe('registerNetworkScope hook', () => {
    it('attaches the public scope by default when no header is sent', async () => {
      const res = await app.inject({ method: 'GET', url: '/scope' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.stellarNetwork).toBe('public');
      expect(body.networkScope).toEqual(createNetworkScope('public'));
      expect(res.headers[STELLAR_NETWORK_HEADER]).toBe('public');
    });

    it('attaches the testnet scope and echoes it on the response', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/scope',
        headers: { 'x-stellar-network': 'testnet' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.stellarNetwork).toBe('testnet');
      expect(body.networkScope).toEqual(createNetworkScope('testnet'));
      expect(res.headers[STELLAR_NETWORK_HEADER]).toBe('testnet');
    });

    it('rejects a malformed header with 400 before the route runs', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/scope',
        headers: { 'x-stellar-network': 'devnet' },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error.code).toBe('INVALID_STELLAR_NETWORK');
      expect(body.error.message).toContain('testnet');
      expect(body.error.message).toContain('public');
      expect(body.error.details).toEqual({ header: 'X-Stellar-Network', received: 'devnet' });
    });
  });
});
