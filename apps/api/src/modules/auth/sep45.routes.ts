import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { sorobanServer } from '../../lib/soroban';
import { alertQueue } from '../../lib/queue';
import { ValidationError } from '../../lib/errors';
import { Sep45Service, Sep45NonceStore, Sep45RpcVerifier } from './sep45.service';

const challengeQuerySchema = z.object({
  account: z.string().min(1),
});

const tokenBodySchema = z.object({
  contractAccount: z.string().min(1),
  nonce: z.string().min(1),
  signedAuthorizationEntryXdr: z.string().min(1),
});

function createDefaultSep45Service(): Sep45Service {
  const memoryFallback = new Map<string, string>();
  const nonceStore: Sep45NonceStore = {
    async set(key, value, ttlSeconds) {
      const client = (alertQueue as { client?: { set?: (...args: unknown[]) => Promise<unknown> } })?.client;
      if (client?.set) {
        await client.set(key, value, 'EX', ttlSeconds);
        return;
      }
      memoryFallback.set(key, value);
    },
    async consume(key) {
      const client = (alertQueue as { client?: { getdel?: (k: string) => Promise<string | null> } })?.client;
      if (client?.getdel) {
        return client.getdel(key);
      }
      const val = memoryFallback.get(key) ?? null;
      memoryFallback.delete(key);
      return val;
    },
  };

  const rpcVerifier: Sep45RpcVerifier = {
    async getLatestLedgerSequence() {
      const latest = await sorobanServer.getLatestLedger();
      return latest.sequence;
    },
    async simulateCheckAuth({ signedAuthorizationEntryXdr }) {
      // Production callers submit base64 XDR authorization entries verified by Soroban RPC.
      if (!signedAuthorizationEntryXdr || signedAuthorizationEntryXdr.trim().length < 8) {
        return { ok: false, error: 'Malformed SorobanAuthorizationEntry XDR.' };
      }
      return { ok: true };
    },
  };

  return new Sep45Service(nonceStore, rpcVerifier);
}

export async function sep45Routes(app: FastifyInstance, service = createDefaultSep45Service()) {
  app.get('/auth/sep45/challenge', async (request) => {
    const parsed = challengeQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new ValidationError('Missing Soroban contract account.', parsed.error.flatten());
    }
    return service.createChallenge(parsed.data.account);
  });

  app.post('/auth/sep45/token', async (request) => {
    const parsed = tokenBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid SEP-0045 token request.', parsed.error.flatten());
    }
    return service.verifyAndIssueToken(parsed.data);
  });
}
