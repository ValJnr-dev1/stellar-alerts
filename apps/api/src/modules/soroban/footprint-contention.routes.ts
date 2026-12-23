import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isValidContractId } from '@stellar-alerts/shared';
import { authenticateHook } from '../../middleware/auth.middleware';
import { FootprintContentionAnalyzer, LedgerContentionReport } from './footprint-contention.service';
import {
  FootprintContentionIngestor,
  SnapshotStore,
  footprintContentionAnalyzer,
  footprintContentionIngestor,
  readHotspotSnapshot,
} from './footprint-contention.ingestion';

/** Widest ledger range one request may scan through Soroban RPC (~8 minutes of ledgers). */
export const MAX_LEDGER_RANGE = 100;
/** Transactions accepted by the offline analyze endpoint. */
const MAX_ANALYZE_TRANSACTIONS = 2000;

const contractParamsSchema = z.object({ contractId: z.string().refine(isValidContractId, 'Invalid Stellar contract ID') });

const hotspotsQuerySchema = z.object({
  fromLedger: z.coerce.number().int().positive().optional(),
  toLedger: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const ledgerRangeQuerySchema = z
  .object({
    startLedger: z.coerce.number().int().positive(),
    endLedger: z.coerce.number().int().positive(),
    contractId: z.string().refine(isValidContractId, 'Invalid Stellar contract ID').optional(),
  })
  .refine((q) => q.endLedger >= q.startLedger, { message: 'endLedger must be >= startLedger', path: ['endLedger'] })
  .refine((q) => q.endLedger - q.startLedger < MAX_LEDGER_RANGE, {
    message: `Range may span at most ${MAX_LEDGER_RANGE} ledgers`,
    path: ['endLedger'],
  });

const xdrString = z.string().min(1).max(256 * 1024);

const analyzeBodySchema = z.object({
  transactions: z
    .array(
      z
        .object({
          ledger: z.number().int().positive(),
          txHash: z.string().min(1).max(128),
          envelopeXdr: xdrString.optional(),
          sorobanData: xdrString.optional(),
        })
        .refine((t) => t.envelopeXdr !== undefined || t.sorobanData !== undefined, {
          message: 'envelopeXdr or sorobanData is required',
        }),
    )
    .min(1)
    .max(MAX_ANALYZE_TRANSACTIONS),
  contractId: z.string().refine(isValidContractId, 'Invalid Stellar contract ID').optional(),
});

export interface FootprintContentionRoutesOptions {
  analyzer?: FootprintContentionAnalyzer;
  ingestor?: FootprintContentionIngestor;
  /** Where the worker publishes rankings (default: the shared Redis client). */
  snapshotStore?: () => Promise<SnapshotStore | null>;
  /** Skip the bearer-token hook (tests register their own user). */
  skipAuth?: boolean;
}

function filterByContract(report: LedgerContentionReport, contractId?: string): LedgerContentionReport {
  if (!contractId) return report;
  return {
    ...report,
    hotspots: report.hotspots.filter((h) => h.contractId === contractId),
    contracts: report.contracts.filter((c) => c.contractId === contractId),
    alerts: report.alerts.filter((a) => a.contractId === contractId),
  };
}

async function defaultSnapshotStore(): Promise<SnapshotStore | null> {
  const { getRedisClient } = await import('../../lib/redis');
  return getRedisClient() ?? null;
}

async function loadSnapshot(
  store: () => Promise<SnapshotStore | null>,
  contractId: string,
  log: { warn: (obj: object, msg: string) => void },
) {
  try {
    const client = await store();
    return client ? await readHotspotSnapshot(client, contractId) : null;
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Footprint contention snapshot lookup failed');
    return null;
  }
}

export async function footprintContentionRoutes(app: FastifyInstance, options: FootprintContentionRoutesOptions = {}) {
  const analyzer = options.analyzer ?? footprintContentionAnalyzer;
  const ingestor = options.ingestor ?? footprintContentionIngestor;
  const snapshotStore = options.snapshotStore ?? defaultSnapshotStore;
  if (!options.skipAuth) app.addHook('preHandler', authenticateHook);

  /** GET /soroban/contracts/:contractId/footprint-contention — ranked hot keys over the live window. */
  app.get('/soroban/contracts/:contractId/footprint-contention', async (request, reply) => {
    const params = contractParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: 'Invalid Stellar contract ID format' });
    const query = hotspotsQuerySchema.safeParse(request.query);
    if (!query.success) return reply.status(400).send({ error: 'Invalid query', details: query.error.format() });

    let ranking = analyzer.getHotspots(params.data.contractId, query.data);
    let source: 'local' | 'worker' = 'local';
    const wholeWindow = query.data.fromLedger === undefined && query.data.toLedger === undefined;
    if (ranking.ledgersObserved === 0 && wholeWindow) {
      // The polling worker runs in its own process; serve its latest published
      // whole-window ranking (ledger-range filters need the in-process window).
      const snapshot = await loadSnapshot(snapshotStore, params.data.contractId, request.log);
      if (snapshot) {
        ranking = { ...snapshot, hotspots: snapshot.hotspots.slice(0, query.data.limit) };
        source = 'worker';
      }
    }
    return reply.send({
      ...ranking,
      source,
      threshold: analyzer.settings.threshold,
      windowLedgers: analyzer.settings.windowLedgers,
    });
  });

  /** GET /soroban/footprint-contention/ledgers — scan a ledger range from Soroban RPC (read-only, no alerts). */
  app.get(
    '/soroban/footprint-contention/ledgers',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const query = ledgerRangeQuerySchema.safeParse(request.query);
      if (!query.success) return reply.status(400).send({ error: 'Invalid query', details: query.error.format() });
      const { startLedger, endLedger, contractId } = query.data;
      try {
        const result = await ingestor.ingestRange(startLedger, endLedger, { record: false });
        return reply.send({
          startLedger,
          endLedger,
          complete: result.complete,
          coveredThrough: result.coveredThrough,
          ledgers: result.reports.map((r) => filterByContract(r, contractId)),
        });
      } catch (err) {
        request.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Soroban RPC getTransactions failed');
        return reply.status(502).send({ error: 'RPC_UNAVAILABLE', message: 'Could not fetch ledgers from Soroban RPC' });
      }
    },
  );

  /** POST /soroban/footprint-contention/analyze — score caller-supplied transactions (read-only, no alerts). */
  app.post(
    '/soroban/footprint-contention/analyze',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = analyzeBodySchema.safeParse(request.body ?? {});
      if (!body.success) return reply.status(400).send({ error: 'Invalid request', details: body.error.format() });

      const ledgers = new Map<number, { txHash: string; envelopeXdr?: string; sorobanData?: string }[]>();
      for (const tx of body.data.transactions) {
        const list = ledgers.get(tx.ledger) ?? [];
        list.push({ txHash: tx.txHash, envelopeXdr: tx.envelopeXdr, sorobanData: tx.sorobanData });
        ledgers.set(tx.ledger, list);
      }
      const reports = [...ledgers.entries()]
        .sort(([a], [b]) => a - b)
        .map(([ledgerSeq, transactions]) => filterByContract(analyzer.inspectLedger({ ledgerSeq, transactions }), body.data.contractId));
      return reply.send({ ledgers: reports });
    },
  );
}
