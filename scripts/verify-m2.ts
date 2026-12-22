import fs from "node:fs";
import path from "node:path";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { parseEnv } from "@muxflow/core";
import { bootstrapRuntimeConfig, CustomerRegistry } from "@muxflow/customer-registry";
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
import { buildMalformedEvent, buildSacTransferEvent } from "@muxflow/simulator";
import {
  STELLAR_TESTNET_PASSPHRASE,
  VERIFIED_TESTNET_ASSETS,
  decodeSacTransferEvent,
} from "@muxflow/stellar";
import {
  MilestoneVerifier,
  assert,
  ensureTestEnvironment,
  repoRoot,
  withVerificationDatabase,
} from "./lib/verification.js";

ensureTestEnvironment();

const USDC = VERIFIED_TESTNET_ASSETS.USDC!;
const XLM = VERIFIED_TESTNET_ASSETS.XLM!;
const SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";

function envFor(databaseUrl: string) {
  return parseEnv({
    MUXFLOW_NETWORK: "testnet",
    MUXFLOW_NETWORK_PASSPHRASE: STELLAR_TESTNET_PASSPHRASE,
    MUXFLOW_RPC_URL: "http://127.0.0.1:1",
    MUXFLOW_ASSET_CODE: USDC.code,
    MUXFLOW_ASSET_ISSUER: USDC.issuer ?? "",
    MUXFLOW_ASSET_CONTRACT_ID: USDC.contractId,
    MUXFLOW_ASSET_DECIMALS: String(USDC.decimals),
    MUXFLOW_DESTINATION_CONTRACT_ID: USDC.contractId,
    MUXFLOW_DATABASE_URL: databaseUrl,
    MUXFLOW_LOG_LEVEL: "silent",
  });
}

class FakeRpcSource implements RpcEventSource {
  readonly requests: RpcEventsRequestLike[] = [];
  readonly transactions = new Map<string, RpcTransactionLike>();
  private requestIndex = 0;

  constructor(
    private readonly pages: Array<{ cursor: string; events: RpcEventsPage["events"] }>,
  ) {}

  async getHealth(): Promise<RpcHealthLike> {
    return {
      status: "healthy",
      latestLedger: 200,
      oldestLedger: 1,
      ledgerRetentionWindow: 120_960,
    };
  }

  async getNetwork(): Promise<RpcNetworkLike> {
    return { passphrase: STELLAR_TESTNET_PASSPHRASE, protocolVersion: 30 };
  }

  async getLatestLedger(): Promise<RpcLatestLedgerLike> {
    return { sequence: 200, closeTime: "2026-01-01T00:00:00Z" };
  }

  async getEvents(request: RpcEventsRequestLike): Promise<RpcEventsPage> {
    this.requests.push(request);
    const page = this.pages[this.requestIndex];
    this.requestIndex += 1;
    if (!page) {
      return {
        events: [],
        cursor: request.cursor ?? "end",
        latestLedger: 200,
        oldestLedger: 1,
      };
    }
    return {
      events: page.events,
      cursor: page.cursor,
      latestLedger: 200,
      oldestLedger: 1,
    };
  }

  async getTransaction(hash: string): Promise<RpcTransactionLike> {
    return this.transactions.get(hash) ?? { status: "SUCCESS", ledger: 100 };
  }
}

function decodeRecordedFixture(): void {
  const evidence = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "docs/evidence/m0-testnet-transfer.json"), "utf8"),
  ) as {
    transfer: { contractId: string; muxedId: string; amountStroops: string; transactionHash: string };
    event: {
      id: string;
      ledger: number;
      ledgerClosedAt: string;
      transactionHash: string;
      transactionIndex: number;
      operationIndex: number;
      topicXdr: string[];
      valueXdr: string;
    };
  };

  const decoded = decodeSacTransferEvent({
    networkId: "testnet",
    assetContractId: evidence.transfer.contractId,
    destinationContractId: evidence.transfer.contractId,
    expectedAsset: XLM.sep0011Asset,
    eventId: evidence.event.id,
    ledger: evidence.event.ledger,
    ledgerClosedAt: evidence.event.ledgerClosedAt,
    transactionHash: evidence.event.transactionHash,
    transactionIndex: evidence.event.transactionIndex,
    operationIndex: evidence.event.operationIndex,
    emittingContractId: evidence.transfer.contractId,
    topicsXdr: evidence.event.topicXdr,
    valueXdr: evidence.event.valueXdr,
  });
  assert(decoded.status === "accepted", `recorded live fixture was not accepted: ${decoded.status}`);
  assert(decoded.payment.muxedId === evidence.transfer.muxedId, "recorded muxed ID mismatch");
  assert(decoded.payment.amountRaw === evidence.transfer.amountStroops, "recorded amount mismatch");
  assert(
    decoded.payment.transactionHash === evidence.transfer.transactionHash,
    "recorded transaction hash mismatch",
  );
  assert(decoded.payment.asset === XLM.sep0011Asset, "recorded asset mismatch");
}

async function main(): Promise<void> {
  const verifier = new MilestoneVerifier("M2", "Stellar payment indexing and event decoding");
  const suite = await verifier.runTests([
    "packages/stellar/test/sac-events.test.ts",
    "tests/unit/event-decoder.test.ts",
    "tests/integration/indexer.test.ts",
    "tests/chaos/recovery.test.ts",
  ]);
  const suitePassed = suite.success && suite.failedTests === 0;
  const hasTitle = (text: string): boolean => suite.testTitles.some((title) => title.includes(text));
  const metrics: Record<string, unknown> = {};

  await verifier.check(
    "A2.1/A2.2",
    "Recorded live testnet SAC transfer fixture decodes to the exact contract, muxed ID, amount and transaction",
    () => {
      decodeRecordedFixture();
      assert(suitePassed, "event decoder or indexer test suite failed");
      assert(hasTitle("decodes the live testnet muxed transfer event"), "live fixture decoder test missing");
      assert(hasTitle("decodes a valid muxed SAC transfer"), "valid decoder test missing");
    },
  );

  await withVerificationDatabase(async (database, databaseUrl) => {
    const env = envFor(databaseUrl);
    const runtime = await bootstrapRuntimeConfig(database, env);
    const registry = new CustomerRegistry({ database, runtime });
    const customerA = await registry.createCustomer({ externalId: "m2_customer_a" });
    const customerB = await registry.createCustomer({ externalId: "m2_customer_b" });

    const valid = buildSacTransferEvent({
      eventId: "m2-valid",
      contractId: USDC.contractId,
      fromAddress: SOURCE,
      toContractId: USDC.contractId,
      asset: USDC.sep0011Asset,
      amount: 1_000_000n,
      muxedId: BigInt(customerA.destination.muxedId),
      ledger: 101,
      ledgerClosedAt: "2026-01-01T00:00:01Z",
      txHash: "a".repeat(64),
    });
    const nonMuxed = buildSacTransferEvent({
      eventId: "m2-nonmuxed",
      contractId: USDC.contractId,
      fromAddress: SOURCE,
      toContractId: USDC.contractId,
      asset: USDC.sep0011Asset,
      amount: 2_000_000n,
      muxed: false,
      ledger: 102,
      ledgerClosedAt: "2026-01-01T00:00:02Z",
      txHash: "b".repeat(64),
    });
    const wrongAsset = buildSacTransferEvent({
      eventId: "m2-wrong-asset",
      contractId: XLM.contractId,
      fromAddress: SOURCE,
      toContractId: USDC.contractId,
      asset: XLM.sep0011Asset,
      amount: 3_000_000n,
      muxedId: 42n,
      ledger: 103,
      ledgerClosedAt: "2026-01-01T00:00:03Z",
      txHash: "c".repeat(64),
    });
    const unrelated = buildSacTransferEvent({
      eventId: "m2-unrelated-fee",
      contractId: USDC.contractId,
      fromAddress: SOURCE,
      toContractId: USDC.contractId,
      asset: USDC.sep0011Asset,
      amount: 100n,
      muxedId: 1n,
      ledger: 104,
      ledgerClosedAt: "2026-01-01T00:00:04Z",
      txHash: "d".repeat(64),
    });
    unrelated.topic = [xdr.ScVal.scvSymbol("fee")];
    unrelated.value = nativeToScVal(100n, { type: "i128" });
    const malformed = buildMalformedEvent({
      eventId: "m2-malformed",
      contractId: USDC.contractId,
      ledger: 105,
      ledgerClosedAt: "2026-01-01T00:00:05Z",
    });
    const failed = buildSacTransferEvent({
      eventId: "m2-failed-tx",
      contractId: USDC.contractId,
      fromAddress: SOURCE,
      toContractId: USDC.contractId,
      asset: USDC.sep0011Asset,
      amount: 4_000_000n,
      muxedId: BigInt(customerB.destination.muxedId),
      ledger: 106,
      ledgerClosedAt: "2026-01-01T00:00:06Z",
      txHash: "f".repeat(64),
    });

    const rpc = new FakeRpcSource([
      { cursor: "c1", events: [valid, nonMuxed, wrongAsset, unrelated, malformed, failed] },
      { cursor: "c2", events: [valid] },
    ]);
    rpc.transactions.set("f".repeat(64), { status: "FAILED", ledger: 106 });

    const indexer = new Indexer({
      database,
      rpc,
      config: {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        expectedPassphrase: STELLAR_TESTNET_PASSPHRASE,
        minimumProtocolVersion: 30,
        assetContractId: USDC.contractId,
        destinationContractId: USDC.contractId,
        assetId: runtime.asset.id,
        assetCode: USDC.code,
        assetDecimals: USDC.decimals,
        expectedAsset: USDC.sep0011Asset,
        startLedger: 100,
        pageLimit: 10,
        maxPagesPerPoll: 10,
      },
    });
    const summary = await indexer.pollOnce();
    metrics.indexer_summary = summary;
    metrics.rpc_requests = rpc.requests.map((request) => ({
      cursor: request.cursor ?? null,
      startLedger: request.startLedger ?? null,
      filters: request.filters,
    }));

    const counts = await database.query<{
      payments: number;
      ledger_entries: number;
      chain_events: number;
      ignored: number;
      rejected: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM payments) AS payments,
         (SELECT count(*)::int FROM ledger_entries) AS ledger_entries,
         (SELECT count(*)::int FROM chain_events) AS chain_events,
         (SELECT count(*)::int FROM chain_events WHERE decode_status = 'ignored') AS ignored,
         (SELECT count(*)::int FROM chain_events WHERE decode_status = 'rejected') AS rejected`,
    );
    metrics.database_counts = counts.rows[0];

    await verifier.check(
      "A2.3/A2.4/A2.5/A2.6/A2.7",
      "Non-muxed, wrong-asset, unrelated, malformed and missing-ID events never become payments",
      () => {
        assert(suitePassed, "event decoder or indexer test suite failed");
        assert(hasTitle("ignores non-transfer SAC events"), "unrelated-event test missing");
        assert(hasTitle("rejects malformed XDR safely"), "malformed-event test missing");
        assert(hasTitle("rejects missing or non-u64 muxed IDs"), "missing-ID test missing");
        assert(summary.ignored === 2, `expected 2 ignored events, got ${summary.ignored}`);
        assert(summary.rejected === 3, `expected 3 rejected events, got ${summary.rejected}`);
        assert(counts.rows[0]?.payments === 1, "unexpected payment count");
        assert(counts.rows[0]?.ledger_entries === 1, "unexpected ledger entry count");
        assert(counts.rows[0]?.chain_events === 6, "unexpected chain event count");
      },
    );

    await verifier.check(
      "A2.8/A2.9/A2.19/A2.20",
      "Duplicate and out-of-order delivery is deduplicated while the valid event is processed once",
      () => {
        assert(suitePassed, "event decoder or indexer test suite failed");
        assert(hasTitle("deduplicates repeated and out-of-order events"), "dedupe test missing");
        assert(hasTitle("paginates events and attributes every valid payment"), "pagination test missing");
        assert(summary.processed === 1, `expected 1 processed event, got ${summary.processed}`);
        assert(summary.duplicates === 1, `expected 1 duplicate event, got ${summary.duplicates}`);
        assert(summary.eventsObserved === 7, `expected 7 observed events, got ${summary.eventsObserved}`);
        assert(rpc.requests[0]?.filters[0]?.contractIds?.[0] === USDC.contractId, "asset filter missing");
        assert(rpc.requests[0]?.startLedger === 100, "initial start ledger was not used");
        assert(rpc.requests[1]?.cursor === "c1", "second page did not use the RPC cursor");
      },
    );

    await verifier.check(
      "A2.10/A2.11/A2.12/A2.13/A2.14/A2.15/A2.16/A2.17/A2.18",
      "Retry, checkpoint recovery, empty pages, history-gap detection, network validation and transaction verification are covered",
      async () => {
        assert(suitePassed, "indexer integration or recovery test suite failed");
        assert(hasTitle("resumes from the committed checkpoint"), "restart recovery test missing");
        assert(hasTitle("detects an unrecoverable RPC history gap"), "history-gap test missing");
        assert(hasTitle("rejects an RPC connected to the wrong network"), "wrong-network test missing");
        assert(hasTitle("processes multiple events per transaction"), "multi-event test missing");
        assert(hasTitle("stops a stalled RPC pagination cursor"), "stalled-cursor test missing");
        const payment = await database.query<{
          customer_id: string;
          amount_raw: string;
          event_id: string;
        }>("SELECT customer_id, amount_raw::text AS amount_raw, event_id FROM payments");
        assert(payment.rows.length === 1, "expected exactly one payment");
        assert(payment.rows[0]?.customer_id === customerA.id, "payment attributed to the wrong customer");
        assert(payment.rows[0]?.amount_raw === "1000000", "payment amount mismatch");
        assert(payment.rows[0]?.event_id === "m2-valid", "payment event identity mismatch");
        assert(summary.lastCommittedLedger === 200, `checkpoint ended at ${summary.lastCommittedLedger}`);
        const checkpoint = await database.query<{ rpc_cursor: string | null }>(
          "SELECT rpc_cursor FROM checkpoints LIMIT 1",
        );
        assert(checkpoint.rows[0]?.rpc_cursor === "c2", "RPC cursor was not persisted");
      },
    );
  });

  metrics.suites = [suite];
  metrics.suite_files = [
    "packages/stellar/test/sac-events.test.ts",
    "tests/unit/event-decoder.test.ts",
    "tests/integration/indexer.test.ts",
    "tests/chaos/recovery.test.ts",
  ];
  await verifier.finish(metrics);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
