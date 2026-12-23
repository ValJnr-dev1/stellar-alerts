import { describe, it, expect } from 'vitest';
import * as StellarSdk from 'stellar-sdk';
import {
  declarativeConfigSchema,
  interpolateEnv,
  parseDeclarativeConfig,
  DeclarativeConfigError,
} from './declarative-config';

const walletKey = StellarSdk.Keypair.random().publicKey();

describe('declarative stellar-alerts.yaml schema (#1173)', () => {
  it('interpolates ${VAR} and ${VAR:-default} recursively', () => {
    const result = interpolateEnv(
      {
        webhooks: [{ url: '${WEBHOOK_URL}', payloadTemplate: '{"env":"${ENV:-prod}"}' }],
      },
      { env: { WEBHOOK_URL: 'https://hooks.example.com/stellar' } },
    );
    expect(result).toEqual({
      webhooks: [{ url: 'https://hooks.example.com/stellar', payloadTemplate: '{"env":"prod"}' }],
    });
  });

  it('rejects a missing environment variable', () => {
    expect(() =>
      parseDeclarativeConfig(
        { version: 1, webhooks: [{ url: '${MISSING_WEBHOOK_URL}' }] },
        { env: {} },
      ),
    ).toThrow(DeclarativeConfigError);
  });

  it('accepts a valid config after interpolation', () => {
    const config = parseDeclarativeConfig(
      {
        version: 1,
        wallets: [{ publicKey: walletKey, label: 'Treasury', tags: ['ops'] }],
        rules: [
          {
            name: 'Large payment',
            walletPublicKey: walletKey,
            assets: ['USDC'],
            minAmount: '1000',
            channels: ['email'],
            isActive: true,
          },
        ],
        webhooks: [{ url: '${WEBHOOK_URL}', payloadTemplate: '{"event":"{{ event }}"}' }],
      },
      { env: { WEBHOOK_URL: 'https://hooks.example.com/a' } },
    );

    expect(config.version).toBe(1);
    expect(config.wallets).toHaveLength(1);
    expect(config.rules[0]).toMatchObject({ name: 'Large payment', minAmount: '1000' });
    expect(config.webhooks[0]?.url).toBe('https://hooks.example.com/a');
  });

  it('rejects unknown keys strictly', () => {
    expect(
      declarativeConfigSchema.safeParse({
        version: 1,
        walletz: [],
      }).success,
    ).toBe(false);
    expect(
      declarativeConfigSchema.safeParse({
        version: 1,
        wallets: [{ publicKey: walletKey, unknownField: true }],
      }).success,
    ).toBe(false);
  });

  it('rejects duplicate wallet, rule, and webhook identities', () => {
    expect(() =>
      parseDeclarativeConfig({
        version: 1,
        wallets: [{ publicKey: walletKey }, { publicKey: walletKey }],
      }),
    ).toThrow(/Duplicate wallet/);

    expect(() =>
      parseDeclarativeConfig({
        version: 1,
        rules: [{ name: 'same' }, { name: 'same' }],
      }),
    ).toThrow(/Duplicate rule/);

    expect(() =>
      parseDeclarativeConfig({
        version: 1,
        webhooks: [
          { url: 'https://hooks.example.com/x' },
          { url: 'https://hooks.example.com/x' },
        ],
      }),
    ).toThrow(/Duplicate webhook/);
  });

  it('rejects invalid URLs and malformed Stellar keys', () => {
    expect(() =>
      parseDeclarativeConfig({
        version: 1,
        webhooks: [{ url: 'not-a-url' }],
      }),
    ).toThrow(DeclarativeConfigError);

    expect(() =>
      parseDeclarativeConfig({
        version: 1,
        wallets: [{ publicKey: 'GNOTAREALSTELLARKEY' }],
      }),
    ).toThrow(DeclarativeConfigError);
  });
});
