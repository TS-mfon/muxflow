import { describe, expect, it } from "vitest";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { UINT64_MAX, type CustomerWithDestination } from "@muxflow/core";
import { CustomerRegistry } from "@muxflow/customer-registry";
import { PaymentEngine, type TransactionVerification } from "@muxflow/payment-engine";
import { VERIFIED_TESTNET_ASSETS } from "@muxflow/stellar";
import {
  buildMalformedEvent,
  buildSacTransferEvent,
} from "@muxflow/simulator";
import {
  bootstrapTestRuntime,
  createTestCustomers,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

const USDC = VERIFIED_TESTNET_ASSETS.USDC!;
const XLM = VERIFIED_TESTNET_ASSETS.XLM!;
const SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";

interface Harness {
  engine: PaymentEngine;
  customerA: CustomerWithDestination;
  customerB: CustomerWithDestination;
  runtime: Awaited<ReturnType<typeof bootstrapTestRuntime>>;
  eventId(prefix?: string): string;
  ledger: number;
}

async function createHarness(
  database: Parameters<typeof bootstrapTestRuntime>[0],
  options?: { withWebhook?: boolean },
): Promise<Harness> {
  const env = testEnv("postgres://unused");
  const runtime = await bootstrapTestRuntime(database, env);
  const registry = new CustomerRegistry({ database, runtime });
  const [customerA, customerB] = await createTestCustomers(registry, 2);
  let counter = 0;
  let ledger = 1000;
  const engine = new PaymentEngine({
    database,
    config: {
      tenantId: runtime.tenantId,
      networkId: runtime.network.id,
      assetId: runtime.asset.id,
      assetCode: runtime.asset.code,
      assetContractId: runtime.asset.contractId,
      destinationContractId: runtime.destinationContractId,
      assetDecimals: runtime.asset.decimals,
      expectedAsset: runtime.asset.sep0011Asset,
    },
  });
  return {
    engine,
    customerA: customerA!,
    customerB: customerB!,
    runtime,
    eventId(prefix = "evt") {
      counter += 1;
      return `${prefix}-${counter}`;
    },
    get ledger() {
      ledger += 1;
      return ledger;
    },
  };
}

function validEventFor(input: {
  customer?: CustomerWithDestination;
  muxedId?: bigint;
  amount: bigint;
  eventId: string;
  ledger: number;
  txHash?: string;
  assetContractId?: string;
  destinationContractId?: string;
  expectedAsset?: string;
}) {
  return buildSacTransferEvent({
    eventId: input.eventId,
    contractId: input.assetContractId ?? USDC.contractId,
    fromAddress: SOURCE,
    toContractId: input.destinationContractId ?? USDC.contractId,
    asset: input.expectedAsset ?? USDC.sep0011Asset,
    amount: input.amount,
    muxedId: input.muxedId ?? BigInt(input.customer!.destination.muxedId),
    ledger: input.ledger,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    txHash: input.txHash,
  });
}

const SUCCESS: TransactionVerification = { status: "SUCCESS" };

describe("payment engine integration", () => {
  it("A3.1/A3.2 attributes payments to the exact customer and posts one ledger credit", async () => {
    await withTestDatabase(async (database) => {
      const h = await createHarness(database);
      const eventA = validEventFor({
        customer: h.customerA,
        amount: 25_000_000n,
        eventId: h.eventId(),
        ledger: h.ledger,
      });
      const eventB = validEventFor({
        customer: h.customerB,
        amount: 7_500_000n,
        eventId: h.eventId(),
        ledger: h.ledger,
      });
      const resultA = await h.engine.processEvent(eventA, SUCCESS);
      const resultB = await h.engine.processEvent(eventB, SUCCESS);
      expect(resultA.status).toBe("processed");
      expect(resultB.status).toBe("processed");
      expect(resultA.payment?.customerId).toBe(h.customerA.id);
      expect(resultA.payment?.amountRaw).toBe("25000000");
      expect(resultA.ledgerEntry?.amountRaw).toBe("25000000");
      expect(resultB.payment?.customerId).toBe(h.customerB.id);
      expect(resultB.payment?.amountRaw).toBe("7500000");
      expect(resultB.ledgerEntry?.amountRaw).toBe("7500000");

      const ledger = await database.query<{ customer_id: string; total: string }>(
        `SELECT customer_id, SUM(amount_raw)::text AS total FROM ledger_entries
         WHERE entry_type = 'credit' GROUP BY customer_id`,
      );
      const totals = new Map(ledger.rows.map((row) => [row.customer_id, row.total]));
      expect(totals.get(h.customerA.id)).toBe("25000000");
      expect(totals.get(h.customerB.id)).toBe("7500000");
    });
  });

  it("A3.3 leaves unknown muxed IDs unmatched with no customer credit", async () => {
    await withTestDatabase(async (database) => {
      const h = await createHarness(database);
      const event = validEventFor({
        muxedId: UINT64_MAX,
        amount: 12_345n,
        eventId: h.eventId(),
        ledger: h.ledger,
      });
      const result = await h.engine.processEvent(event, SUCCESS);
      expect(result.status).toBe("unmatched");
      expect(result.payment?.attributionStatus).toBe("unmatched");
      expect(result.payment?.customerId).toBeNull();
      expect(result.ledgerEntry).toBeNull();
      const ledger = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ledger_entries`,
      );
      expect(ledger.rows[0]?.count).toBe(0);
    });
  });

  it("A3.4/A3.19 ignores duplicate event delivery without a second credit", async () => {
    await withTestDatabase(async (database) => {
      const h = await createHarness(database);
      const event = validEventFor({
        customer: h.customerA,
        amount: 1_000_000n,
        eventId: h.eventId(),
        ledger: h.ledger,
      });
      const first = await h.engine.processEvent(event, SUCCESS);
      const second = await h.engine.processEvent(event, SUCCESS);
      expect(first.status).toBe("processed");
      expect(second.status).toBe("duplicate");
      expect(second.inserted).toBe(false);
      expect(second.payment?.id).toBe(first.payment?.id);

      const payments = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM payments`,
      );
      const ledger = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ledger_entries`,
      );
      expect(payments.rows[0]?.count).toBe(1);
      expect(ledger.rows[0]?.count).toBe(1);
    });
  });

  it("A3.5/A3.7/A3.8 records multiple and partial payments exactly", async () => {
    await withTestDatabase(async (database) => {
      const h = await createHarness(database);
      const amounts = [1n, 25_000_000n, 99_999_999n];
      for (const amount of amounts) {
        const result = await h.engine.processEvent(
          validEventFor({
            customer: h.customerA,
            amount,
            eventId: h.eventId(),
            ledger: h.ledger,
          }),
          SUCCESS,
        );
        expect(result.status).toBe("processed");
        expect(result.payment?.amountRaw).toBe(amount.toString());
      }
      const page = await h.engine.listPayments({ customerId: h.customerA.id });
      expect(page.items).toHaveLength(3);
      const total = page.items.reduce((sum, payment) => sum + BigInt(payment.amountRaw), 0n);
      expect(total).toBe(amounts.reduce((sum, amount) => sum + amount, 0n));
      const ledger = await database.query<{ total: string }>(
        `SELECT SUM(amount_raw)::text AS total FROM ledger_entries WHERE customer_id = $1`,
        [h.customerA.id],
      );
      expect(ledger.rows[0]?.total).toBe(total.toString());
    });
  });

  it("A3.6 processes two transfer events in the same transaction independently", async () => {
    await withTestDatabase(async (database) => {
      const h = await createHarness(database);
      const txHash = "b".repeat(64);
      const first = validEventFor({
        customer: h.customerA,
        amount: 500_000n,
        eventId: h.eventId("same-tx"),
        ledger: h.ledger,
        txHash,
      });
      const second = validEventFor({
        customer: h.customerB,
        amount: 600_000n,
        eventId: h.eventId("same-tx"),
        ledger: h.ledger,
        txHash,
      });
      const results = await h.engine.processBatch([
        { event: second, verification: SUCCESS },
        { event: first, verification: SUCCESS },
      ]);
      expect(results.map((result) => result.status)).toEqual(["processed", "processed"]);
      expect(new Set(results.map((result) => result.payment?.customerId))).toEqual(
        new Set([h.customerA.id, h.customerB.id]),
      );
      const payments = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM payments WHERE transaction_hash = $1`,
        [txHash],
      );
      expect(payments.rows[0]?.count).toBe(2);
    });
  });

  it("A2.3/A2.4/A2.6/A2.7/A2.16/A2.18 rejects invalid or unsupported events", async () => {
    await withTestDatabase(async (database) => {
      const h = await createHarness(database);

      const nonMuxed = buildSacTransferEvent({
        eventId: h.eventId("nonmux"),
        contractId: USDC.contractId,
        fromAddress: SOURCE,
        toContractId: USDC.contractId,
        asset: USDC.sep0011Asset,
        amount: 1_000n,
        muxed: false,
        ledger: h.ledger,
        ledgerClosedAt: "2026-01-01T00:00:00Z",
      });
      expect((await h.engine.processEvent(nonMuxed, SUCCESS)).status).toBe("ignored");

      const wrongAsset = validEventFor({
        muxedId: 42n,
        amount: 1_000n,
        eventId: h.eventId("wrongasset"),
        ledger: h.ledger,
        assetContractId: XLM.contractId,
        destinationContractId: USDC.contractId,
        expectedAsset: XLM.sep0011Asset,
      });
      expect((await h.engine.processEvent(wrongAsset, SUCCESS)).status).toBe("rejected");

      const missingMuxed = validEventFor({
        muxedId: 1n,
        amount: 1_000n,
        eventId: h.eventId("missingmux"),
        ledger: h.ledger,
      });
      missingMuxed.value = xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("amount"),
          val: nativeToScVal(1_000n, { type: "i128" }),
        }),
      ]);
      const missingMuxedResult = await h.engine.processEvent(missingMuxed, SUCCESS);
      expect(missingMuxedResult.status).toBe("rejected");
      expect(missingMuxedResult.reason).toBe("MISSING_MUXED_ID");

      const malformed = buildMalformedEvent({
        eventId: h.eventId("malformed"),
        contractId: USDC.contractId,
        ledger: h.ledger,
        ledgerClosedAt: "2026-01-01T00:00:00Z",
      });
      expect((await h.engine.processEvent(malformed, SUCCESS)).status).toBe("rejected");

      const failedTx = validEventFor({
        customer: h.customerA,
        amount: 1_000n,
        eventId: h.eventId("failedtx"),
        ledger: h.ledger,
      });
      const failedResult = await h.engine.processEvent(failedTx, { status: "FAILED" });
      expect(failedResult.status).toBe("rejected");
      expect(failedResult.payment).toBeNull();

      const notFoundTx = validEventFor({
        customer: h.customerA,
        amount: 1_000n,
        eventId: h.eventId("notfound"),
        ledger: h.ledger,
      });
      const notFoundResult = await h.engine.processEvent(notFoundTx, { status: "NOT_FOUND" });
      expect(notFoundResult.status).toBe("rejected");
      expect(notFoundResult.payment).toBeNull();

      const payments = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM payments`,
      );
      const ledger = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ledger_entries`,
      );
      expect(payments.rows[0]?.count).toBe(0);
      expect(ledger.rows[0]?.count).toBe(0);
    });
  });

  it("A2.18 never credits a failed transaction even when the same event is replayed later", async () => {
    await withTestDatabase(async (database) => {
      const h = await createHarness(database);
      const failedTx = validEventFor({
        customer: h.customerA,
        amount: 1_000n,
        eventId: h.eventId("failed-replay"),
        ledger: h.ledger,
      });
      const first = await h.engine.processEvent(failedTx, { status: "FAILED" });
      expect(first.status).toBe("rejected");
      expect(first.payment).toBeNull();

      const replay = await h.engine.processEvent(failedTx, { status: "SUCCESS" });
      expect(replay.status).toBe("rejected");
      expect(replay.reason).toBe("FAILED_TRANSACTION");
      expect(replay.payment).toBeNull();

      const payments = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM payments`,
      );
      const ledger = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ledger_entries`,
      );
      expect(payments.rows[0]?.count).toBe(0);
      expect(ledger.rows[0]?.count).toBe(0);
    });
  });

  it("sorts a batch deterministically and paginates payment history", async () => {
    await withTestDatabase(async (database) => {
      const h = await createHarness(database);
      const batch = Array.from({ length: 25 }, (_, index) =>
        validEventFor({
          customer: h.customerA,
          amount: BigInt(100 + index),
          eventId: `batch-${String(index).padStart(3, "0")}`,
          ledger: 2000 + index,
          txHash: `${String(index).padStart(64, "0")}`,
        }),
      );
      const results = await h.engine.processBatch(
        [...batch].reverse().map((event) => ({ event, verification: SUCCESS })),
      );
      expect(results.every((result) => result.status === "processed")).toBe(true);

      const seen = new Set<string>();
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page = await h.engine.listPayments({ customerId: h.customerA.id, limit: 7, cursor });
        pages += 1;
        for (const payment of page.items) seen.add(payment.id);
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen.size).toBe(25);
      expect(pages).toBe(4);
    });
  });
});
