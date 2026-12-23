import { MuxFlowError, type MuxFlowErrorCode } from "@muxflow/core";
import {
  advanceCheckpoint,
  ensureCheckpoint,
  getCheckpoint,
  markCheckpointGap,
  updateCheckpointHealth,
  type Database,
  type CheckpointRow,
} from "@muxflow/database";
import type { RpcEventLike } from "@muxflow/event-decoder";
import {
  PaymentEngine,
  type PaymentEngineConfig,
  type TransactionVerification,
} from "@muxflow/payment-engine";
import type {
  RpcEventSource,
  RpcEventsPage,
  RpcHealthLike,
  RpcNetworkLike,
} from "./rpc-source.js";

export * from "./rpc-source.js";

export interface IndexerLogger {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
}

export interface IndexerConfig {
  tenantId: string;
  networkId: string;
  expectedPassphrase: string;
  minimumProtocolVersion: number;
  assetContractId: string;
  destinationContractId: string;
  assetId: string;
  assetCode: string;
  assetDecimals: number;
  expectedAsset: string;
  startLedger?: number | null;
  pageLimit?: number;
  maxPagesPerPoll?: number;
  pollIntervalMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  transactionVerifier?: (
    transactionHash: string,
  ) => Promise<{ status: "SUCCESS" | "FAILED" | "NOT_FOUND"; ledger?: number }>;
  paymentEngine?: PaymentEngine;
  paymentEngineConfig?: PaymentEngineConfig;
  logger?: IndexerLogger;
}

export interface IndexerCompatibility {
  passphrase: string;
  protocolVersion: number;
  status: string;
  latestLedger: number;
  oldestLedger: number;
  ledgerRetentionWindow: number;
}

export interface IndexerPollSummary {
  pages: number;
  eventsObserved: number;
  processed: number;
  duplicates: number;
  unmatched: number;
  ignored: number;
  rejected: number;
  lastCommittedLedger: number;
  rpcCursor: string | null;
  latestLedger: number;
  oldestLedger: number;
}

export interface IndexerReplaySummary {
  pages: number;
  eventsObserved: number;
  processed: number;
  duplicates: number;
  unmatched: number;
  ignored: number;
  rejected: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function eventContractId(event: RpcEventLike): string {
  if (!event.contractId) return "";
  if (typeof event.contractId === "string") return event.contractId;
  return event.contractId.contractId();
}

function compareEvents(left: RpcEventLike, right: RpcEventLike): number {
  if (left.ledger !== right.ledger) return left.ledger - right.ledger;
  if (left.transactionIndex !== right.transactionIndex) {
    return left.transactionIndex - right.transactionIndex;
  }
  if (left.operationIndex !== right.operationIndex) {
    return left.operationIndex - right.operationIndex;
  }
  return left.id.localeCompare(right.id);
}

function dedupeAndSortEvents(events: RpcEventLike[]): RpcEventLike[] {
  const seen = new Set<string>();
  const unique: RpcEventLike[] = [];
  for (const event of events) {
    const key = `${eventContractId(event)}:${event.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(event);
  }
  return unique.sort(compareEvents);
}

export class Indexer {
  readonly database: Database;
  readonly config: IndexerConfig;
  readonly rpc: RpcEventSource;
  readonly paymentEngine: PaymentEngine;
  private compatibility: IndexerCompatibility | null = null;
  private running = false;
  private loopPromise: Promise<void> | null = null;

  constructor(options: {
    database: Database;
    config: IndexerConfig;
    rpc: RpcEventSource;
  }) {
    this.database = options.database;
    this.config = options.config;
    this.rpc = options.rpc;
    this.paymentEngine =
      options.config.paymentEngine ??
      new PaymentEngine({
        database: options.database,
        config: options.config.paymentEngineConfig ?? {
          tenantId: options.config.tenantId,
          networkId: options.config.networkId,
          assetId: options.config.assetId,
          assetCode: options.config.assetCode,
          assetContractId: options.config.assetContractId,
          destinationContractId: options.config.destinationContractId,
          assetDecimals: options.config.assetDecimals,
          expectedAsset: options.config.expectedAsset,
        },
      });
  }

  async verifyCompatibility(): Promise<IndexerCompatibility> {
    const [health, network, latest] = await Promise.all([
      this.rpc.getHealth(),
      this.rpc.getNetwork(),
      this.rpc.getLatestLedger(),
    ]);
    if (health.status !== "healthy") {
      throw new MuxFlowError("RPC_UNAVAILABLE", `RPC is not healthy: ${health.status}`);
    }
    if (network.passphrase !== this.config.expectedPassphrase) {
      throw new MuxFlowError(
        "RPC_NETWORK_MISMATCH",
        "configured network passphrase does not match the RPC network",
        {
          details: {
            expectedPassphrase: this.config.expectedPassphrase,
            actualPassphrase: network.passphrase,
          },
        },
      );
    }
    if (
      !Number.isFinite(network.protocolVersion) ||
      network.protocolVersion < this.config.minimumProtocolVersion
    ) {
      throw new MuxFlowError(
        "RPC_PROTOCOL_UNSUPPORTED",
        `RPC protocol version ${network.protocolVersion} is below ${this.config.minimumProtocolVersion}`,
      );
    }
    this.compatibility = {
      passphrase: network.passphrase,
      protocolVersion: network.protocolVersion,
      status: health.status,
      latestLedger: Math.max(health.latestLedger, latest.sequence),
      oldestLedger: health.oldestLedger,
      ledgerRetentionWindow: health.ledgerRetentionWindow,
    };
    return this.compatibility;
  }

  private async ensureCompatibility(): Promise<IndexerCompatibility> {
    if (!this.compatibility) return this.verifyCompatibility();
    return this.compatibility;
  }

  private async retry<T>(
    operation: () => Promise<T>,
    label: string,
  ): Promise<T> {
    const maxRetries = this.config.maxRetries ?? 3;
    const baseDelay = this.config.retryBaseDelayMs ?? 250;
    const maxDelay = this.config.retryMaxDelayMs ?? 5_000;
    let attempt = 0;
    let lastError: unknown;
    while (attempt <= maxRetries) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (error instanceof MuxFlowError) {
          const nonRetryable: MuxFlowErrorCode[] = [
            "RPC_NETWORK_MISMATCH",
            "RPC_PROTOCOL_UNSUPPORTED",
            "UNRECOVERABLE_RPC_GAP",
            "INVALID_CONFIG",
          ];
          if (nonRetryable.includes(error.code)) throw error;
        }
        if (attempt === maxRetries) break;
        const delay = Math.min(maxDelay, baseDelay * 2 ** attempt);
        if (delay > 0) await sleep(delay);
        attempt += 1;
      }
    }
    throw new MuxFlowError("RPC_UNAVAILABLE", `RPC ${label} failed after retries`, {
      cause: lastError,
    });
  }

  private async getEventsWithRetry(request: Parameters<RpcEventSource["getEvents"]>[0]): Promise<RpcEventsPage> {
    return this.retry(() => this.rpc.getEvents(request), "getEvents");
  }

  private async verifyTransaction(hash: string): Promise<{
    status: "SUCCESS" | "FAILED" | "NOT_FOUND";
    ledger?: number;
  }> {
    const verify = this.config.transactionVerifier ?? ((txHash: string) => this.rpc.getTransaction(txHash));
    return this.retry(() => verify(hash), "getTransaction");
  }

  private async verifyTransactionHashes(
    hashes: string[],
    concurrency = 10,
  ): Promise<Map<string, { status: "SUCCESS" | "FAILED" | "NOT_FOUND"; ledger?: number }>> {
    const unique = [...new Set(hashes)];
    const results = new Map<string, { status: "SUCCESS" | "FAILED" | "NOT_FOUND"; ledger?: number }>();
    let index = 0;
    const workers = Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
      while (index < unique.length) {
        const current = unique[index];
        index += 1;
        if (!current) continue;
        results.set(current, await this.verifyTransaction(current));
      }
    });
    await Promise.all(workers);
    return results;
  }

  private async prepareEventBatch(events: RpcEventLike[]): Promise<Array<{
    event: RpcEventLike;
    verification: TransactionVerification;
  }>> {
    const decodedByKey = new Map<string, ReturnType<PaymentEngine["decoder"]["decode"]>>();
    const acceptedTransactionHashes = new Set<string>();

    for (const event of events) {
      const key = `${eventContractId(event)}:${event.id}`;
      const decoded = this.paymentEngine.decoder.decode(event);
      decodedByKey.set(key, decoded);
      if (decoded.status === "accepted") {
        acceptedTransactionHashes.add(event.txHash);
      }
    }

    const verificationByHash =
      acceptedTransactionHashes.size > 0
        ? await this.verifyTransactionHashes([...acceptedTransactionHashes])
        : new Map<string, { status: "SUCCESS" | "FAILED" | "NOT_FOUND"; ledger?: number }>();
    const verifiedAt = new Date().toISOString();

    return events.map((event) => {
      const decoded = decodedByKey.get(`${eventContractId(event)}:${event.id}`);
      const verification: TransactionVerification =
        decoded?.status === "accepted"
          ? {
              ...(verificationByHash.get(event.txHash) ?? { status: "NOT_FOUND" as const }),
              verifiedAt,
            }
          : { status: "unverified", verifiedAt };
      return { event, verification };
    });
  }

  private async ensureCheckpointRow(): Promise<CheckpointRow> {
    return ensureCheckpoint(this.database, {
      tenantId: this.config.tenantId,
      networkId: this.config.networkId,
      contractId: this.config.assetContractId,
    });
  }

  private async checkForGap(
    checkpoint: CheckpointRow,
    oldestLedger: number,
    latestLedger: number,
  ): Promise<void> {
    const lastCommitted = Number(checkpoint.last_committed_ledger);
    if (lastCommitted > 0 && lastCommitted < oldestLedger) {
      const details = {
        message: "durable checkpoint is older than the RPC's retained history",
        lastCommittedLedger: lastCommitted,
        oldestLedger,
        latestLedger,
      };
      await markCheckpointGap(this.database, {
        tenantId: this.config.tenantId,
        networkId: this.config.networkId,
        contractId: this.config.assetContractId,
        details,
      });
      throw new MuxFlowError(
        "UNRECOVERABLE_RPC_GAP",
        "RPC history no longer covers the durable checkpoint; configure an archive-capable RPC",
        { details },
      );
    }
  }

  async pollOnce(): Promise<IndexerPollSummary> {
    const alreadyVerified = this.compatibility !== null;
    const compatibility = await this.ensureCompatibility();
    let latestLedger = compatibility.latestLedger;
    let oldestLedger = compatibility.oldestLedger;
    if (alreadyVerified) {
      const health = await this.rpc.getHealth();
      if (health.status !== "healthy") {
        throw new MuxFlowError("RPC_UNAVAILABLE", `RPC is not healthy: ${health.status}`);
      }
      const latest = await this.rpc.getLatestLedger();
      latestLedger = Math.max(health.latestLedger, latest.sequence);
      oldestLedger = health.oldestLedger;
    }

    let checkpoint = await this.ensureCheckpointRow();
    await this.checkForGap(checkpoint, oldestLedger, latestLedger);

    const pageLimit = Math.min(Math.max(this.config.pageLimit ?? 100, 1), 10_000);
    const maxPages = Math.max(this.config.maxPagesPerPoll ?? 100, 1);
    let cursor = checkpoint.rpc_cursor;
    let startLedger =
      checkpoint.rpc_cursor === null
        ? Math.max(
            1,
            Number(checkpoint.last_committed_ledger) > 0
              ? Number(checkpoint.last_committed_ledger) + 1
              : this.config.startLedger ?? oldestLedger,
          )
        : undefined;

    if (cursor === null && startLedger !== undefined && startLedger < oldestLedger) {
      const details = {
        message: "configured start ledger is older than the RPC's retained history",
        startLedger,
        oldestLedger,
        latestLedger,
      };
      await markCheckpointGap(this.database, {
        tenantId: this.config.tenantId,
        networkId: this.config.networkId,
        contractId: this.config.assetContractId,
        details,
      });
      throw new MuxFlowError(
        "UNRECOVERABLE_RPC_GAP",
        "configured start ledger is no longer available from this RPC",
        { details },
      );
    }

    const summary: IndexerPollSummary = {
      pages: 0,
      eventsObserved: 0,
      processed: 0,
      duplicates: 0,
      unmatched: 0,
      ignored: 0,
      rejected: 0,
      lastCommittedLedger: Number(checkpoint.last_committed_ledger),
      rpcCursor: checkpoint.rpc_cursor,
      latestLedger,
      oldestLedger,
    };

    for (let page = 0; page < maxPages; page += 1) {
      const requestCursor = cursor ?? null;
      const request =
        cursor !== null && cursor !== undefined
          ? {
              filters: [{ type: "contract" as const, contractIds: [this.config.assetContractId] }],
              cursor,
              limit: pageLimit,
            }
          : {
              filters: [{ type: "contract" as const, contractIds: [this.config.assetContractId] }],
              startLedger: startLedger!,
              limit: pageLimit,
            };

      const response = await this.getEventsWithRetry(request);
      summary.pages += 1;
      summary.latestLedger = response.latestLedger;
      summary.oldestLedger = response.oldestLedger;
      await this.checkForGap(checkpoint, response.oldestLedger, response.latestLedger);
      if (response.latestLedger < summary.lastCommittedLedger) {
        throw new MuxFlowError(
          "RPC_UNAVAILABLE",
          "RPC returned stale ledger information behind the durable checkpoint",
          {
            details: {
              rpcLatestLedger: response.latestLedger,
              lastCommittedLedger: summary.lastCommittedLedger,
            },
          },
        );
      }

      const events = dedupeAndSortEvents(response.events);
      summary.eventsObserved += events.length;

      if (events.length > 0) {
        const batch = await this.prepareEventBatch(events);
        const results = await this.paymentEngine.processBatch(batch);
        for (const result of results) {
          if (result.status === "processed") summary.processed += 1;
          else if (result.status === "duplicate") summary.duplicates += 1;
          else if (result.status === "unmatched") summary.unmatched += 1;
          else if (result.status === "ignored") summary.ignored += 1;
          else summary.rejected += 1;
        }
      }

      const lastEvent = events.at(-1);
      const nextCommittedLedger = lastEvent
        ? Math.max(summary.lastCommittedLedger, lastEvent.ledger)
        : Math.max(summary.lastCommittedLedger, response.latestLedger);
      const nextEventId = lastEvent ? lastEvent.id : checkpoint.last_committed_event_id;

      const updated = await advanceCheckpoint(this.database, {
        tenantId: this.config.tenantId,
        networkId: this.config.networkId,
        contractId: this.config.assetContractId,
        rpcCursor: response.cursor,
        lastCommittedLedger: nextCommittedLedger,
        lastCommittedEventId: nextEventId,
      });
      checkpoint = updated ?? (await this.ensureCheckpointRow());
      summary.lastCommittedLedger = Number(checkpoint.last_committed_ledger);
      summary.rpcCursor = checkpoint.rpc_cursor;

      if (events.length === 0) break;
      if (requestCursor !== null && response.cursor === requestCursor) {
        throw new MuxFlowError("RPC_CURSOR_STALLED", "RPC pagination cursor did not advance", {
          details: { cursor: response.cursor },
        });
      }
      cursor = response.cursor;
      startLedger = undefined;
    }

    await updateCheckpointHealth(this.database, {
      tenantId: this.config.tenantId,
      networkId: this.config.networkId,
      contractId: this.config.assetContractId,
      lastSeenLedger: summary.latestLedger,
      lastError: null,
    });

    return summary;
  }

  async replayRange(input: {
    startLedger: number;
    endLedger?: number;
    limit?: number;
    maxPages?: number;
  }): Promise<IndexerReplaySummary> {
    await this.ensureCompatibility();
    const limit = Math.min(Math.max(input.limit ?? this.config.pageLimit ?? 100, 1), 10_000);
    const maxPages = Math.max(input.maxPages ?? 1000, 1);
    let startLedger: number | undefined = input.startLedger;
    let cursor: string | undefined;
    const summary: IndexerReplaySummary = {
      pages: 0,
      eventsObserved: 0,
      processed: 0,
      duplicates: 0,
      unmatched: 0,
      ignored: 0,
      rejected: 0,
    };

    for (let page = 0; page < maxPages; page += 1) {
      const request = cursor
        ? {
            filters: [{ type: "contract" as const, contractIds: [this.config.assetContractId] }],
            cursor,
            limit,
          }
        : {
            filters: [{ type: "contract" as const, contractIds: [this.config.assetContractId] }],
            startLedger: startLedger!,
            ...(input.endLedger !== undefined ? { endLedger: input.endLedger } : {}),
            limit,
          };
      const response = await this.getEventsWithRetry(request);
      summary.pages += 1;
      const events = dedupeAndSortEvents(response.events).filter(
        (event) => input.endLedger === undefined || event.ledger <= input.endLedger,
      );
      summary.eventsObserved += events.length;
      if (events.length > 0) {
        const batch = await this.prepareEventBatch(events);
        const results = await this.paymentEngine.processBatch(batch);
        for (const result of results) {
          if (result.status === "processed") summary.processed += 1;
          else if (result.status === "duplicate") summary.duplicates += 1;
          else if (result.status === "unmatched") summary.unmatched += 1;
          else if (result.status === "ignored") summary.ignored += 1;
          else summary.rejected += 1;
        }
      }
      if (events.length === 0) break;
      if (input.endLedger !== undefined && (events.at(-1)?.ledger ?? 0) >= input.endLedger) break;
      if (response.events.length < limit) break;
      if (response.cursor === cursor) {
        throw new MuxFlowError("RPC_CURSOR_STALLED", "RPC replay cursor did not advance");
      }
      cursor = response.cursor;
      startLedger = undefined;
    }
    return summary;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopPromise = (async () => {
      let failureCount = 0;
      while (this.running) {
        try {
          await this.pollOnce();
          failureCount = 0;
        } catch (error) {
          failureCount += 1;
          this.config.logger?.error({ error, failureCount }, "indexer poll failed");
        }
        const base = this.config.pollIntervalMs ?? 2_000;
        const delay = Math.min(base * 2 ** Math.min(failureCount, 5), 60_000);
        await sleep(delay);
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.loopPromise) await this.loopPromise;
    this.loopPromise = null;
  }
}
