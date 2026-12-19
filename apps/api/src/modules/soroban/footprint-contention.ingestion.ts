import type { xdr } from 'stellar-sdk';
import { prisma } from '../../lib/prisma';
import { createLogger } from '../../lib/logger';
import { deliverUserAlert, escapeTelegramHtml } from '../stellar/alert-delivery';
import {
  ContentionAlertHandler,
  FootprintContentionAnalyzer,
  LedgerContentionReport,
  LedgerInput,
  buildFootprintContentionTelegramMessage,
  buildFootprintContentionWebhookPayload,
} from './footprint-contention.service';

/**
 * Thin ingestion + delivery layer for the footprint contention analyzer
 * (#1164): pages closed-ledger transactions out of Soroban RPC
 * `getTransactions`, groups them per ledger and feeds the pure analyzer, and
 * delivers its alerts to users watching the contract.
 */

const log = createLogger({ module: 'FootprintContention' });

export interface RpcTransactionInfo {
  ledger: number;
  txHash: string;
  /** Ledger close time, seconds since epoch. */
  createdAt: number;
  envelopeXdr: xdr.TransactionEnvelope;
}

export interface RpcTransactionsPage {
  transactions: RpcTransactionInfo[];
  cursor: string;
  latestLedger: number;
}

/**
 * The `getTransactions` JSON-RPC request. The SDK's typings put `cursor` and
 * `limit` at the top level, but the RPC reads them from `pagination`, and
 * rejects `startLedger` together with a cursor.
 */
export interface RpcGetTransactionsRequest {
  startLedger?: number;
  pagination?: { cursor?: string; limit?: number };
}

export interface FootprintRpcClient {
  getTransactions(request: RpcGetTransactionsRequest): Promise<RpcTransactionsPage>;
}

export async function getFootprintRpcClient(): Promise<FootprintRpcClient> {
  const { sorobanServer } = await import('../../lib/soroban');
  return sorobanServer as FootprintRpcClient;
}

export interface FetchLedgerRangeOptions {
  pageSize?: number;
  /** Stop after this many pages; the last, possibly partial, ledger is then dropped. */
  maxPages?: number;
}

export interface LedgerRangeResult {
  ledgers: LedgerInput[];
  /** False when the page cap was hit before `endLedger`. */
  complete: boolean;
  /** Highest ledger fully covered by `ledgers` (or startLedger - 1 when none). */
  coveredThrough: number;
  latestLedger: number | null;
}

/** Transactions of ledgers [startLedger, endLedger], grouped per ledger in order. */
export async function fetchLedgerRange(
  client: FootprintRpcClient,
  startLedger: number,
  endLedger: number,
  options: FetchLedgerRangeOptions = {},
): Promise<LedgerRangeResult> {
  const pageSize = options.pageSize ?? 200;
  const maxPages = options.maxPages ?? 50;
  const byLedger = new Map<number, LedgerInput & { transactions: LedgerInput['transactions'][number][] }>();
  let cursor: string | undefined;
  let latestLedger: number | null = null;
  let complete = false;
  let highestSeen = startLedger - 1;

  for (let page = 0; page < maxPages; page += 1) {
    const response = await client.getTransactions(
      cursor ? { pagination: { cursor, limit: pageSize } } : { startLedger, pagination: { limit: pageSize } },
    );
    latestLedger = response.latestLedger;
    let passedEnd = false;
    for (const tx of response.transactions) {
      if (tx.ledger < startLedger) continue;
      if (tx.ledger > endLedger) {
        passedEnd = true;
        break;
      }
      highestSeen = Math.max(highestSeen, tx.ledger);
      const group = byLedger.get(tx.ledger) ?? { ledgerSeq: tx.ledger, closedAt: tx.createdAt * 1000, transactions: [] };
      group.transactions.push({ txHash: tx.txHash, envelopeXdr: tx.envelopeXdr });
      byLedger.set(tx.ledger, group);
    }
    const exhausted = response.transactions.length < pageSize || !response.cursor || response.cursor === cursor;
    if (passedEnd || exhausted) {
      complete = true;
      break;
    }
    cursor = response.cursor;
  }

  let coveredThrough = complete ? Math.min(endLedger, latestLedger ?? endLedger) : highestSeen - 1;
  if (!complete) byLedger.delete(highestSeen);
  coveredThrough = Math.max(coveredThrough, startLedger - 1);
  const ledgers = [...byLedger.values()].sort((a, b) => a.ledgerSeq - b.ledgerSeq);
  return { ledgers, complete, coveredThrough, latestLedger };
}

/** Feeds ledgers from Soroban RPC into the analyzer, remembering how far it got. */
export class FootprintContentionIngestor {
  private lastLedger: number | null = null;

  constructor(
    private readonly analyzer: FootprintContentionAnalyzer,
    private readonly clientProvider: () => Promise<FootprintRpcClient> = getFootprintRpcClient,
  ) {}

  /**
   * Analyzes a historical range. `record: false` (the default) reports without
   * touching the rolling window or alerting.
   */
  async ingestRange(
    startLedger: number,
    endLedger: number,
    options: FetchLedgerRangeOptions & { record?: boolean } = {},
  ): Promise<{ reports: LedgerContentionReport[]; complete: boolean; coveredThrough: number }> {
    const client = await this.clientProvider();
    const range = await fetchLedgerRange(client, startLedger, endLedger, options);
    const reports = range.ledgers.map((ledger) =>
      options.record ? this.analyzer.analyzeLedger(ledger) : this.analyzer.inspectLedger(ledger),
    );
    return { reports, complete: range.complete, coveredThrough: range.coveredThrough };
  }

  /** Records and alerts on every ledger closed since the previous poll (or since `fromLedger`). */
  async pollOnce(fromLedger?: number): Promise<LedgerContentionReport[]> {
    const start = fromLedger ?? (this.lastLedger !== null ? this.lastLedger + 1 : null);
    if (start === null) throw new Error('pollOnce needs a starting ledger on its first run');
    const { reports, coveredThrough } = await this.ingestRange(start, Number.MAX_SAFE_INTEGER, { record: true });
    this.lastLedger = Math.max(coveredThrough, this.lastLedger ?? coveredThrough);
    return reports;
  }

  get lastProcessedLedger(): number | null {
    return this.lastLedger;
  }
}

/** Notifies users who watch the contract ID (registered as a monitored identifier). */
export const deliverFootprintContentionAlert: ContentionAlertHandler = async (alert) => {
  try {
    const wallets = await prisma.wallet.findMany({
      where: { publicKey: alert.contractId, deletedAt: null },
      select: { userId: true },
    });
    const payload = buildFootprintContentionWebhookPayload(alert);
    const text = buildFootprintContentionTelegramMessage(alert, escapeTelegramHtml);
    for (const userId of new Set(wallets.map((w) => w.userId))) {
      await deliverUserAlert(userId, payload, text);
    }
  } catch (err) {
    log.warn(
      { contractId: alert.contractId, err: err instanceof Error ? err.message : String(err) },
      'Footprint contention alert delivery failed',
    );
  }
};

export const footprintContentionAnalyzer = new FootprintContentionAnalyzer({
  handlers: [deliverFootprintContentionAlert],
});

export const footprintContentionIngestor = new FootprintContentionIngestor(footprintContentionAnalyzer);
