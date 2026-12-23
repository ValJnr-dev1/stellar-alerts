import { Command } from 'commander';
import chalk from 'chalk';
import {
  CassetteRecorder,
  DEFAULT_HORIZON_URLS,
  DEFAULT_SOROBAN_RPC_URLS,
  createHttpCassetteSource,
  readCassetteFile,
  writeCassetteFile,
} from '../lib/cassette-recorder.js';
import {
  CassetteReplayer,
  DEFAULT_REPLAY_ENDPOINT,
  parseSpeed,
} from '../lib/cassette-replayer.js';

export interface RecordCommandOptions {
  fromLedger?: string;
  toLedger?: string;
  ledgerRange?: string;
  out?: string;
  network?: string;
  horizonUrl?: string;
  sorobanRpcUrl?: string;
  scrubMemos?: boolean;
  anonymizeAddresses?: boolean;
  compress?: boolean;
  json?: boolean;
}

export interface ReplayCommandOptions {
  in?: string;
  target?: string;
  speed?: string;
  endpoint?: string;
  token?: string;
  json?: boolean;
}

function parseLedgerNumber(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer ledger sequence`);
  }
  return parsed;
}

export function resolveLedgerRange(
  options: Pick<RecordCommandOptions, 'fromLedger' | 'toLedger' | 'ledgerRange'>,
): { startLedger: number; endLedger: number } {
  if (options.ledgerRange) {
    const match = /^\s*(\d+)\s*(?:-|\.\.|:)\s*(\d+)\s*$/.exec(options.ledgerRange);
    if (!match) {
      throw new Error('--ledger-range must look like 5000000-5000010');
    }
    const startLedger = parseLedgerNumber(match[1]!, 'start ledger');
    const endLedger = parseLedgerNumber(match[2]!, 'end ledger');
    if (startLedger > endLedger) {
      throw new Error('--ledger-range start must be <= end');
    }
    return { startLedger, endLedger };
  }
  if (!options.fromLedger || !options.toLedger) {
    throw new Error('Provide --from-ledger and --to-ledger (or --ledger-range START-END)');
  }
  const startLedger = parseLedgerNumber(options.fromLedger, '--from-ledger');
  const endLedger = parseLedgerNumber(options.toLedger, '--to-ledger');
  if (startLedger > endLedger) {
    throw new Error('--from-ledger must be <= --to-ledger');
  }
  return { startLedger, endLedger };
}

export async function runRecordCommand(
  options: RecordCommandOptions,
  context: { fetchImpl?: typeof fetch; onProgress?: (message: string) => void } = {},
) {
  const { startLedger, endLedger } = resolveLedgerRange(options);
  const network = (options.network ?? 'testnet').toLowerCase();
  const horizonUrl =
    options.horizonUrl ??
    DEFAULT_HORIZON_URLS[network] ??
    DEFAULT_HORIZON_URLS.testnet!;
  const sorobanRpcUrl =
    options.sorobanRpcUrl ??
    DEFAULT_SOROBAN_RPC_URLS[network] ??
    DEFAULT_SOROBAN_RPC_URLS.testnet!;

  const source = createHttpCassetteSource({
    horizonUrl,
    sorobanRpcUrl,
    fetchImpl: context.fetchImpl,
  });
  const recorder = new CassetteRecorder(source);
  const cassette = await recorder.record({
    startLedger,
    endLedger,
    network,
    scrubMemos: options.scrubMemos,
    anonymizeAddresses: options.anonymizeAddresses,
    onProgress: context.onProgress ?? (() => {}),
  });

  const out = options.out ?? 'fixture.json';
  writeCassetteFile(out, cassette, { compress: options.compress });
  return { cassette, out };
}

export async function runReplayCommand(
  options: ReplayCommandOptions,
  context: { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
) {
  if (!options.in) throw new Error('Provide --in <fixture.json>');
  if (!options.target) throw new Error('Provide --target <http://localhost:3001>');
  const speed = parseSpeed(options.speed);
  const cassette = readCassetteFile(options.in);

  const replayer = new CassetteReplayer({
    target: options.target,
    speed,
    endpoint: options.endpoint ?? DEFAULT_REPLAY_ENDPOINT,
    token: options.token,
    fetchImpl: context.fetchImpl,
    sleep: context.sleep,
  });
  const result = await replayer.replay(cassette);
  return { cassette, result, speed };
}

export function registerRecordCommands(program: Command): void {
  program
    .command('record')
    .description('Record a Horizon/Soroban ledger range into a deterministic offline fixture cassette')
    .option('--from-ledger <n>', 'First ledger sequence to record')
    .option('--to-ledger <n>', 'Last ledger sequence to record (inclusive)')
    .option('--ledger-range <start-end>', 'Alternative ledger range syntax, for example 5000000-5000010')
    .option('-o, --out <path>', 'Output cassette path (.json or .json.gz)', 'fixture.json')
    .option('-n, --network <network>', 'Network: testnet or mainnet', 'testnet')
    .option('--horizon-url <url>', 'Override Horizon base URL')
    .option('--soroban-rpc-url <url>', 'Override Soroban RPC URL')
    .option('--scrub-memos', 'Deterministically hash memo fields before writing', false)
    .option('--anonymize-addresses', 'Deterministically anonymize Stellar addresses and contract IDs', false)
    .option('--compress', 'Gzip-compress the cassette output', false)
    .option('--json', 'Print a machine-readable summary', false)
    .action(async (options: RecordCommandOptions) => {
      try {
        const { cassette, out } = await runRecordCommand(options, {
          onProgress: (message) => {
            if (!options.json) console.error(chalk.gray(message));
          },
        });
        const summary = {
          out,
          network: cassette.network,
          startLedger: cassette.startLedger,
          endLedger: cassette.endLedger,
          ledgers: cassette.ledgers.length,
          transactions: cassette.ledgers.reduce((total, ledger) => total + ledger.transactions.length, 0),
          operations: cassette.ledgers.reduce((total, ledger) => total + ledger.operations.length, 0),
          events: cassette.ledgers.reduce((total, ledger) => total + ledger.events.length, 0),
        };
        if (options.json) {
          console.log(JSON.stringify(summary, null, 2));
        } else {
          console.log(
            chalk.green(
              `✅ Recorded ${summary.ledgers} ledger(s): ${summary.transactions} transaction(s), ${summary.operations} operation(s), ${summary.events} Soroban event(s) -> ${out}`,
            ),
          );
        }
      } catch (error) {
        if (options.json) {
          console.error(JSON.stringify({ success: false, error: (error as Error).message }));
        } else {
          console.error(chalk.red(`❌ ${(error as Error).message}`));
        }
        process.exit(1);
      }
    });

  program
    .command('replay')
    .description('Replay a recorded ledger cassette into a local ingestion target')
    .option('-i, --in <path>', 'Input cassette path (.json or .json.gz)')
    .option('--target <url>', 'Local ingestion base URL, for example http://localhost:3001')
    .option('--speed <speed>', 'Playback speed multiplier, for example 10x (default 1x)', '1x')
    .option('--endpoint <path>', 'Replay endpoint path on the target', DEFAULT_REPLAY_ENDPOINT)
    .option('-t, --token <token>', 'Optional API bearer token')
    .option('--json', 'Print a machine-readable summary', false)
    .action(async (options: ReplayCommandOptions) => {
      try {
        const { result, speed } = await runReplayCommand(options);
        if (options.json) {
          console.log(JSON.stringify({ ...result, speed }, null, 2));
        } else {
          console.log(
            chalk.green(
              `✅ Replayed ${result.replayed}/${result.total} ledger(s) to ${options.target} at ${speed}x (${result.totalDelayMs}ms paced delay)`,
            ),
          );
        }
      } catch (error) {
        if (options.json) {
          console.error(JSON.stringify({ success: false, error: (error as Error).message }));
        } else {
          console.error(chalk.red(`❌ ${(error as Error).message}`));
        }
        process.exit(1);
      }
    });
}

export { registerRecordCommands as registerRecordCommand };
