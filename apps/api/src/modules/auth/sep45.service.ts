import crypto from 'crypto';
import { StrKey } from 'stellar-sdk';
import { prisma } from '../../lib/prisma';
import { generateAccessToken } from '../../utils/jwt';
import { AuthenticationError, ValidationError } from '../../lib/errors';

export interface Sep45Challenge {
  contractAccount: string;
  homeDomain: string;
  webAuthDomain: string;
  nonce: string;
  expirationLedger: number;
  authorizationEntry: {
    contractId: string;
    functionName: '__check_auth';
    args: {
      home_domain: string;
      web_auth_domain: string;
      nonce: string;
      expiration_ledger: number;
    };
  };
}

export interface Sep45NonceStore {
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  consume(key: string): Promise<string | null>;
}

export interface Sep45RpcVerifier {
  getLatestLedgerSequence(): Promise<number>;
  simulateCheckAuth(params: {
    contractAccount: string;
    signedAuthorizationEntryXdr: string;
    challenge: Sep45Challenge;
  }): Promise<{ ok: boolean; error?: string }>;
}

const CHALLENGE_TTL_SECONDS = 300;
const CHALLENGE_LEDGER_WINDOW = 60;

export class Sep45Service {
  constructor(
    private readonly nonceStore: Sep45NonceStore,
    private readonly rpcVerifier: Sep45RpcVerifier,
    private readonly homeDomain = process.env.SEP45_HOME_DOMAIN || 'stellar-alerts.local',
    private readonly webAuthDomain = process.env.SEP45_WEB_AUTH_DOMAIN || 'stellar-alerts.local'
  ) {}

  validateContractAccount(account: string): void {
    if (!StrKey.isValidContract(account)) {
      throw new ValidationError(
        'Invalid Soroban contract address (expected valid CRC16-XMODEM C... StrKey).',
        { account },
        'INVALID_CONTRACT_ACCOUNT'
      );
    }
  }

  async createChallenge(contractAccount: string): Promise<Sep45Challenge> {
    this.validateContractAccount(contractAccount);

    const latestLedger = await this.rpcVerifier.getLatestLedgerSequence();
    const expirationLedger = latestLedger + CHALLENGE_LEDGER_WINDOW;
    const nonce = crypto.randomBytes(24).toString('hex');

    const challenge: Sep45Challenge = {
      contractAccount,
      homeDomain: this.homeDomain,
      webAuthDomain: this.webAuthDomain,
      nonce,
      expirationLedger,
      authorizationEntry: {
        contractId: contractAccount,
        functionName: '__check_auth',
        args: {
          home_domain: this.homeDomain,
          web_auth_domain: this.webAuthDomain,
          nonce,
          expiration_ledger: expirationLedger,
        },
      },
    };

    await this.nonceStore.set(
      `sep45:nonce:${nonce}`,
      JSON.stringify(challenge),
      CHALLENGE_TTL_SECONDS
    );

    return challenge;
  }

  async verifyAndIssueToken(params: {
    contractAccount: string;
    nonce: string;
    signedAuthorizationEntryXdr: string;
  }) {
    this.validateContractAccount(params.contractAccount);

    const raw = await this.nonceStore.consume(`sep45:nonce:${params.nonce}`);
    if (!raw) {
      throw new AuthenticationError(
        'SEP-0045 challenge nonce is invalid, expired, or already consumed.',
        'SEP45_NONCE_INVALID'
      );
    }

    const challenge = JSON.parse(raw) as Sep45Challenge;
    if (
      challenge.contractAccount !== params.contractAccount ||
      challenge.homeDomain !== this.homeDomain ||
      challenge.webAuthDomain !== this.webAuthDomain
    ) {
      throw new AuthenticationError(
        'SEP-0045 challenge binding mismatch.',
        'SEP45_BINDING_MISMATCH'
      );
    }

    const latestLedger = await this.rpcVerifier.getLatestLedgerSequence();
    if (latestLedger > challenge.expirationLedger) {
      throw new AuthenticationError(
        'SEP-0045 challenge ledger expiration elapsed.',
        'SEP45_CHALLENGE_EXPIRED'
      );
    }

    const simulation = await this.rpcVerifier.simulateCheckAuth({
      contractAccount: params.contractAccount,
      signedAuthorizationEntryXdr: params.signedAuthorizationEntryXdr,
      challenge,
    });

    if (!simulation.ok) {
      throw new AuthenticationError(
        simulation.error || 'Soroban __check_auth simulation failed.',
        'SEP45_SIMULATION_FAILED'
      );
    }

    const syntheticEmail = `${params.contractAccount.toLowerCase()}@soroban.sep45.local`;
    let user = await prisma.user.findUnique({ where: { email: syntheticEmail } });
    if (!user) {
      user = await prisma.user.create({
        data: {
          email: syntheticEmail,
          workspaces: {
            create: {
              name: 'Personal',
              slug: `personal-${params.contractAccount.slice(0, 10).toLowerCase()}-${crypto.randomBytes(3).toString('hex')}`,
            },
          },
        },
      });
    }

    const workspace = await prisma.workspace.findFirst({
      where: { ownerId: user.id },
      orderBy: { createdAt: 'asc' },
    });

    const accessToken = generateAccessToken({
      id: user.id,
      email: user.email,
    });

    return {
      accessToken,
      user: {
        id: user.id,
        email: user.email,
        contractAccount: params.contractAccount,
        workspaceId: workspace?.id ?? null,
      },
    };
  }
}
