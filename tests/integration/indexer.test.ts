import { describe, expect, it } from "vitest";
import type { CustomerWithDestination } from "@muxflow/core";
import { CustomerRegistry } from "@muxflow/customer-registry";
import {
  Indexer,
  type RpcEventSource,
  type RpcEventsPage,
  type RpcEventsRequestLike,
  type RpcHealthLike,
  type RpcLatestLedgerLike,
  type RpcNetworkLike,
  type RpcTransactionLike,
} from "@muxflow/indexer";
import { getCheckpoint } from "@muxflow/database";
import { VERIFIED_TESTNET_ASSETS } from "@muxflow/stellar";
import { buildSacTransferEvent, buildMalformedEvent } from "@muxflow/simulator";
import {
  bootstrapTestRuntime,
  createTestCustomers,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

const USDC = VERIFIED_TESTNET_ASSETS.USDC!;
const SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6O165VUF3TOCOVSWM";
const VALID_SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";

interface FakePage {
  cursor: string;
  events: ReturnType<typeof buildSacTransferEvent>[];
  latestLedger?: number;
  oldestLedger?: number;
}

class FakeRpcSource implements RpcEventSource {
  pages: FakePage[];
  transactions = new Map<string, RpcTransactionLike>();
  transactionRequests: string[] = [];
  requests: RpcEventsRequestLike[] = [];
  failCursors = new Set<string>();
  failStartLedgerOnce = false;
  latestLedger = 2000;
  oldestLedger = 1;
  passphrase = "Test SDF Network ; September 2015";
  protocolVersion = 30;
  healthStatus = "healthy";
  private pageByCursor = new Map<string, number>();

  constructor(pages: FakePage[]) {
    this.pages = pages;
    pages.forEach((page, index) => this.pageByCursor.set(page.cursor, index));
  }

  async getHealth(): Promise<RpcHealthLike> {
    return {
      status: this.healthStatus,
      latestLedger: this.latestLedger,
      oldestLedger: this.oldestLedger,
      ledgerRetentionWindow: 120_960,
    };
  }

  async getNetwork(): Promise<RpcNetworkLike> {
    return { passphrase: this.passphrase, protocolVersion: this.protocolVersion };
  }

  async getLatestLedger(): Promise<RpcLatestLedgerLike> {
    return { sequence: this.latestLedger, closeTime: "2026-01-01T00:00:00Z" };
  }

  async getEvents(request: RpcEventsRequestLike): Promise<RpcEventsPage> {
    this.requests.push(request);
    if (request.cursor && this.failCursors.has(request.cursor)) {
      throw new Error(`simulated RPC outage at cursor ${request.cursor}`);
    }
    if (this.failStartLedgerOnce && request.startLedger !== undefined) {
      this.failStartLedgerOnce = false;
      throw new Error("simulated transient RPC failure");
    }
    let index = 0;
    if (request.cursor) {
      const current = this.pageByCursor.get(request.cursor);
      index = current === undefined ? this.pages.length : current + 1;
    }
    const page = this.pages[index];
    if (!page) {
      return {
        events: [],
        cursor: request.cursor ?? "empty",
        latestLedger: this.latestLedger,
        oldestLedger: this.oldestLedger,
      };
    }
    return {
      events: page.events,
      cursor: page.cursor,
      latestLedger: page.latestLedger ?? this.latestLedger,
      oldestLedger: page.oldestLedger ?? this.oldestLedger,
    };
  }

  async getTransaction(hash: string): Promise<RpcTransactionLike> {
    this.transactionRequests.push(hash);
    return this.transactions.get(hash) ?? { status: "SUCCESS", ledger: 1000 };
  }
}

function eventFor(input: {
  customer?: CustomerWithDestination;
  muxedId?: bigint;
  eventId: string;
  ledger: number;
  amount?: bigint;
  txHash?: string;
  contractId?: string;
  asset?: string;
  destinationContractId?: string;
  muxed?: boolean;
}) {
  return buildSacTransferEvent({
    eventId: input.eventId,
    contractId: input.contractId ?? USDC.contractId,
    fromAddress: VALID_SOURCE,
    toContractId: input.destinationContractId ?? USDC.contractId,
    asset: input.asset ?? USDC.sep0011Asset,
    amount: input.amount ?? 1_000_000n,
    muxed: input.muxed,
    muxedId: input.muxedId ?? BigInt(input.customer!.destination.muxedId),
    ledger: input.ledger,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    txHash: input.txHash,
  });
}

async function setup(database: Parameters<typeof bootstrapTestRuntime>[0]) {
  const env = testEnv("postgres://unused");
  const runtime = await bootstrapTestRuntime(database, env);
  const registry = new CustomerRegistry({ database, runtime });
  const customers = await createTestCustomers(registry, 5);
  const makeIndexer = (rpc: FakeRpcSource, overrides: Record<string, unknown> = {}) =>
    new Indexer({
      database,
      rpc,
      config: {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        expectedPassphrase: runtime.network.passphrase,
        minimumProtocolVersion: 30,
        assetContractId: runtime.asset.contractId,
        destinationContractId: runtime.destinationContractId,
        assetId: runtime.asset.id,
        assetCode: runtime.asset.code,
        assetDecimals: runtime.asset.decimals,
        expectedAsset: runtime.asset.sep0011Asset,
        pageLimit: 10,
        maxPagesPerPoll: 100,
        maxRetries: 0,
        retryBaseDelayMs: 1,
        ...overrides,
      },
    });
  return { env, runtime, registry, customers, makeIndexer };
}

describe("indexer integration", () => {
  it("A2.1/A2.2/A2.20 paginates events and attributes every valid payment", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, makeIndexer } = await setup(database);
      const page1 = customers.slice(0, 3).map((customer, index) =>
        eventFor({
          customer,
          eventId: `page1-${index}`,
          ledger: 1000 + index,
          txHash: `${String(index).padStart(64, "a")}`,
        }),
      );
      const page2 = customers.slice(3).map((customer, index) =>
        eventFor({
          customer,
          eventId: `page2-${index}`,
          ledger: 1010 + index,
          txHash: `${String(index).padStart(64, "b")}`,
        }),
      );
      const rpc = new FakeRpcSource([
        { cursor: "c1", events: page1, latestLedger: 1020 },
        { cursor: "c2", events: page2, latestLedger: 1020 },
      ]);
      rpc.latestLedger = 1020;
      const indexer = makeIndexer(rpc);
      const summary = await indexer.pollOnce();
      expect(summary.pages).toBe(3);
      expect(summary.processed).toBe(5);
      expect(summary.lastCommittedLedger).toBe(1020);
      expect(summary.rpcCursor).toBe("c2");
      const payments = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM payments WHERE attribution_status = 'attributed'`,
      );
      expect(payments.rows[0]?.count).toBe(5);
      const checkpoint = await getCheckpoint(database, {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        contractId: runtime.asset.contractId,
      });
      expect(checkpoint?.rpc_cursor).toBe("c2");
      expect(Number(checkpoint?.last_committed_ledger)).toBe(1020);
    });
  });

  it("A2.8/A2.9/A2.19 deduplicates repeated and out-of-order events across pages", async () => {
    await withTestDatabase(async (database) => {
      const { customers, makeIndexer } = await setup(database);
      const first = eventFor({ customer: customers[0], eventId: "dup-1", ledger: 1001 });
      const second = eventFor({ customer: customers[1], eventId: "dup-2", ledger: 1002 });
      const rpc = new FakeRpcSource([
        { cursor: "c1", events: [second, first, first] },
        { cursor: "c2", events: [first, second] },
      ]);
      const summary = await makeIndexer(rpc).pollOnce();
      expect(summary.eventsObserved).toBe(4);
      expect(summary.processed).toBe(2);
      expect(summary.duplicates).toBe(2);
      const payments = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM payments`,
      );
      const ledger = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ledger_entries`,
      );
      expect(payments.rows[0]?.count).toBe(2);
      expect(ledger.rows[0]?.count).toBe(2);
    });
  });

  it("A2.10/A2.12/A2.11 resumes from the committed checkpoint after an RPC failure mid-pagination", async () => {
    await withTestDatabase(async (database) => {
      const { customers, makeIndexer } = await setup(database);
      const first = eventFor({ customer: customers[0], eventId: "resume-1", ledger: 1001 });
      const second = eventFor({ customer: customers[1], eventId: "resume-2", ledger: 1002 });
      const rpc = new FakeRpcSource([
        { cursor: "c1", events: [first] },
        { cursor: "c2", events: [second] },
      ]);
      rpc.failCursors.add("c1");
      await expect(makeIndexer(rpc).pollOnce()).rejects.toThrow();

      const afterFailure = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM payments`,
      );
      expect(afterFailure.rows[0]?.count).toBe(1);

      rpc.failCursors.clear();
      const requestsBeforeRestart = rpc.requests.length;
      const restarted = makeIndexer(rpc);
      const summary = await restarted.pollOnce();
      expect(summary.processed).toBe(1);
      expect(rpc.requests[requestsBeforeRestart]?.cursor).toBe("c1");
      const payments = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM payments`,
      );
      expect(payments.rows[0]?.count).toBe(2);
    });
  });

  it("A2.13 handles an empty page without looping and advances the checkpoint", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, makeIndexer } = await setup(database);
      const rpc = new FakeRpcSource([]);
      rpc.latestLedger = 5000;
      const summary = await makeIndexer(rpc).pollOnce();
      expect(summary.pages).toBe(1);
      expect(summary.eventsObserved).toBe(0);
      expect(summary.lastCommittedLedger).toBe(5000);
      const checkpoint = await getCheckpoint(database, {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        contractId: runtime.asset.contractId,
      });
      expect(Number(checkpoint?.last_committed_ledger)).toBe(5000);
    });
  });

  it("A2.14 detects an unrecoverable RPC history gap and marks the checkpoint", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, makeIndexer } = await setup(database);
      const first = eventFor({ customer: customers[0], eventId: "gap-1", ledger: 100 });
      const rpc = new FakeRpcSource([{ cursor: "c1", events: [first] }]);
      await makeIndexer(rpc).pollOnce();

      rpc.oldestLedger = 5000;
      rpc.latestLedger = 6000;
      rpc.pages = [];
      await expect(makeIndexer(rpc).pollOnce()).rejects.toMatchObject({
        code: "UNRECOVERABLE_RPC_GAP",
      });
      const checkpoint = await getCheckpoint(database, {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        contractId: runtime.asset.contractId,
      });
      expect(checkpoint?.gap_detected_at).not.toBeNull();
    });
  });

  it("A2.15 rejects an RPC connected to the wrong network", async () => {
    await withTestDatabase(async (database) => {
      const { makeIndexer } = await setup(database);
      const rpc = new FakeRpcSource([]);
      rpc.passphrase = "Public Global Stellar Network ; September 2015";
      await expect(makeIndexer(rpc).verifyCompatibility()).rejects.toMatchObject({
        code: "RPC_NETWORK_MISMATCH",
      });
    });
  });

  it("A2.16/A2.17/A2.18 processes multiple events per transaction and rejects failed transactions", async () => {
    await withTestDatabase(async (database) => {
      const { customers, makeIndexer } = await setup(database);
      const txHash = "c".repeat(64);
      const ok1 = eventFor({
        customer: customers[0],
        eventId: "multi-1",
        ledger: 1001,
        txHash,
      });
      const ok2 = eventFor({
        customer: customers[1],
        eventId: "multi-2",
        ledger: 1001,
        txHash,
      });
      const failedHash = "d".repeat(64);
      const failed = eventFor({
        customer: customers[2],
        eventId: "failed-1",
        ledger: 1002,
        txHash: failedHash,
      });
      const rpc = new FakeRpcSource([{ cursor: "c1", events: [ok1, ok2, failed] }]);
      rpc.transactions.set(txHash, { status: "SUCCESS", ledger: 1001 });
      rpc.transactions.set(failedHash, { status: "FAILED", ledger: 1002 });
      const summary = await makeIndexer(rpc).pollOnce();
      expect(summary.processed).toBe(2);
      expect(summary.rejected).toBe(1);
      const payments = await database.query<{ customer_id: string }>(
        `SELECT customer_id FROM payments ORDER BY customer_id`,
      );
      expect(payments.rows.map((row) => row.customer_id).sort()).toEqual(
        [customers[0]!.id, customers[1]!.id].sort(),
      );
    });
  });

  it("A2.3/A2.4/A2.5/A2.6/A2.7 handles non-muxed, wrong-asset, malformed, and missing-ID events safely", async () => {
    await withTestDatabase(async (database) => {
      const { customers, makeIndexer } = await setup(database);
      const nonMuxed = eventFor({
        customer: customers[0],
        eventId: "ignored-1",
        ledger: 1001,
        muxed: false,
      });
      const wrongAsset = eventFor({
        muxedId: 99n,
        eventId: "wrong-1",
        ledger: 1002,
        contractId: VERIFIED_TESTNET_ASSETS.XLM!.contractId,
        asset: VERIFIED_TESTNET_ASSETS.XLM!.sep0011Asset,
      });
      const malformed = buildMalformedEvent({
        eventId: "malformed-1",
        contractId: USDC.contractId,
        ledger: 1003,
        ledgerClosedAt: "2026-01-01T00:00:00Z",
      });
      const rpc = new FakeRpcSource([{ cursor: "c1", events: [nonMuxed, wrongAsset, malformed] }]);
      const summary = await makeIndexer(rpc).pollOnce();
      expect(summary.ignored).toBe(1);
      expect(summary.rejected).toBe(2);
      const payments = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM payments`,
      );
      expect(payments.rows[0]?.count).toBe(0);
    });
  });

  it("retries a transient RPC failure before committing", async () => {
    await withTestDatabase(async (database) => {
      const { customers, makeIndexer } = await setup(database);
      const first = eventFor({ customer: customers[0], eventId: "retry-1", ledger: 1001 });
      const rpc = new FakeRpcSource([{ cursor: "c1", events: [first] }]);
      rpc.failStartLedgerOnce = true;
      const indexer = makeIndexer(rpc, { maxRetries: 2, retryBaseDelayMs: 1 });
      const summary = await indexer.pollOnce();
      expect(summary.processed).toBe(1);
      expect(rpc.requests.length).toBeGreaterThanOrEqual(2);
    });
  });

  it("A2.3/A2.4/A2.5 decodes before transaction verification and only verifies accepted payment events", async () => {
    await withTestDatabase(async (database) => {
      const { customers, makeIndexer } = await setup(database);
      const valid = eventFor({
        customer: customers[0],
        eventId: "verify-only-valid",
        ledger: 1001,
        txHash: "1".repeat(64),
      });
      const nonMuxed = eventFor({
        customer: customers[1],
        eventId: "verify-only-nonmux",
        ledger: 1002,
        muxed: false,
        txHash: "2".repeat(64),
      });
      const malformed = buildMalformedEvent({
        eventId: "verify-only-malformed",
        contractId: USDC.contractId,
        ledger: 1003,
        ledgerClosedAt: "2026-01-01T00:00:00Z",
      });
      malformed.txHash = "3".repeat(64);
      const rpc = new FakeRpcSource([{ cursor: "c1", events: [nonMuxed, malformed, valid] }]);
      const summary = await makeIndexer(rpc).pollOnce();
      expect(summary.processed).toBe(1);
      expect(rpc.transactionRequests).toEqual(["1".repeat(64)]);
    });
  });

  it("A2.11 cold-starts from retained RPC history when no start ledger is configured", async () => {
    await withTestDatabase(async (database) => {
      const { makeIndexer } = await setup(database);
      const rpc = new FakeRpcSource([]);
      rpc.oldestLedger = 500;
      rpc.latestLedger = 1000;
      await makeIndexer(rpc).pollOnce();
      expect(rpc.requests[0]?.startLedger).toBe(500);
    });
  });
});
