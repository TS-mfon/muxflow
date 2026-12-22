import { describe, expect, it } from "vitest";
import {
  MuxFlowError,
  UINT64_MAX,
  formatBaseUnits,
  parseDecimalToBaseUnits,
} from "@muxflow/core";
import { CustomerRegistry } from "@muxflow/customer-registry";
import { AddressFactory } from "@muxflow/address-factory";
import { verifyDatabaseIntegrity } from "@muxflow/recovery";
import { PaymentEngine } from "@muxflow/payment-engine";
import { VERIFIED_TESTNET_ASSETS } from "@muxflow/stellar";
import { buildMalformedEvent, buildSacTransferEvent } from "@muxflow/simulator";
import {
  bootstrapTestRuntime,
  createTestCustomers,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

const SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";
const USDC = VERIFIED_TESTNET_ASSETS.USDC!;

async function setup(database: Parameters<typeof bootstrapTestRuntime>[0]) {
  const env = testEnv("postgres://unused");
  const runtime = await bootstrapTestRuntime(database, env);
  const registry = new CustomerRegistry({ database, runtime });
  const customers = await createTestCustomers(registry, 3);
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
  return { env, runtime, registry, customers, engine };
}

function makeEvent(
  runtime: Awaited<ReturnType<typeof bootstrapTestRuntime>>,
  input: {
    eventId: string;
    ledger: number;
    muxedId: bigint;
    amount?: bigint;
    contractId?: string;
    destinationContractId?: string;
    asset?: string;
    muxed?: boolean;
    txHash?: string;
  },
) {
  return buildSacTransferEvent({
    eventId: input.eventId,
    contractId: input.contractId ?? runtime.asset.contractId,
    fromAddress: SOURCE,
    toContractId: input.destinationContractId ?? runtime.destinationContractId,
    asset: input.asset ?? runtime.asset.sep0011Asset,
    amount: input.amount ?? 1_000_000n,
    muxed: input.muxed,
    muxedId: input.muxedId,
    ledger: input.ledger,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    txHash: input.txHash,
  });
}

async function counts(database: Parameters<typeof bootstrapTestRuntime>[0]) {
  const result = await database.query<{
    payments: number;
    ledger: number;
    chain_events: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM payments) AS payments,
       (SELECT count(*)::int FROM ledger_entries) AS ledger,
       (SELECT count(*)::int FROM chain_events) AS chain_events`,
  );
  return result.rows[0]!;
}

describe("financial integrity invariants", () => {
  it("I1/I13: database rejects duplicate muxed IDs and destination reassignment", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers } = await setup(database);
      const destination = customers[0]!.destination;
      const duplicateAddress = new AddressFactory({
        networkId: destination.networkId,
        contractId: destination.contractId,
      }).generate(BigInt(destination.muxedId) + 10n).depositAddress;
      await expect(
        database.query(
          `INSERT INTO deposit_destinations
             (tenant_id, customer_id, network_id, contract_id, muxed_id, deposit_address)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            runtime.tenantId,
            customers[1]!.id,
            destination.networkId,
            destination.contractId,
            destination.muxedId,
            duplicateAddress,
          ],
        ),
      ).rejects.toThrow(/duplicate key|unique/i);

      await expect(
        database.query(
          "UPDATE deposit_destinations SET muxed_id = $1 WHERE id = $2",
          [customers[1]!.destination.muxedId, destination.id],
        ),
      ).rejects.toThrow(/immutable/);

      await expect(
        database.query(
          "UPDATE deposit_destinations SET customer_id = $1 WHERE id = $2",
          [customers[1]!.id, destination.id],
        ),
      ).rejects.toThrow(/immutable/);
    });
  });

  it("I2/I9: sequential and concurrent duplicate deliveries never double-credit", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine } = await setup(database);
      const event = makeEvent(runtime, {
        eventId: "inv-dup-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
      });
      const verification = { status: "SUCCESS" as const, ledger: 1001 };

      const first = await engine.processEvent(event, verification);
      expect(first.status).toBe("processed");
      for (let index = 0; index < 5; index += 1) {
        const result = await engine.processEvent(event, verification);
        expect(result.status).toBe("duplicate");
      }
      expect(await counts(database)).toMatchObject({ payments: 1, ledger: 1 });

      const concurrentEvent = makeEvent(runtime, {
        eventId: "inv-dup-concurrent",
        ledger: 1002,
        muxedId: BigInt(customers[1]!.destination.muxedId),
      });
      const results = await Promise.all(
        Array.from({ length: 12 }, () => engine.processEvent(concurrentEvent, { status: "SUCCESS", ledger: 1002 })),
      );
      expect(results.filter((result) => result.status === "processed")).toHaveLength(1);
      expect(results.filter((result) => result.status === "duplicate")).toHaveLength(11);
      expect(await counts(database)).toMatchObject({ payments: 2, ledger: 2 });

      const integrity = await verifyDatabaseIntegrity(database);
      expect(integrity.ok).toBe(true);
    });
  });

  it("I3/I4/I5/I8: unmatched, wrong-asset, wrong-destination and failed transfers never credit", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine } = await setup(database);

      const unmatched = makeEvent(runtime, {
        eventId: "inv-unmatched",
        ledger: 1001,
        muxedId: 123456789n,
      });
      const unmatchedResult = await engine.processEvent(unmatched, { status: "SUCCESS", ledger: 1001 });
      expect(unmatchedResult.status).toBe("unmatched");
      expect(unmatchedResult.ledgerEntry).toBeNull();

      const wrongAsset = makeEvent(runtime, {
        eventId: "inv-wrong-asset",
        ledger: 1002,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        contractId: VERIFIED_TESTNET_ASSETS.XLM!.contractId,
        asset: VERIFIED_TESTNET_ASSETS.XLM!.sep0011Asset,
      });
      expect((await engine.processEvent(wrongAsset, { status: "SUCCESS", ledger: 1002 })).status).toBe("rejected");

      const wrongDestination = makeEvent(runtime, {
        eventId: "inv-wrong-destination",
        ledger: 1003,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        destinationContractId: VERIFIED_TESTNET_ASSETS.XLM!.contractId,
      });
      expect((await engine.processEvent(wrongDestination, { status: "SUCCESS", ledger: 1003 })).status).toBe("rejected");

      const failedTx = makeEvent(runtime, {
        eventId: "inv-failed-tx",
        ledger: 1004,
        muxedId: BigInt(customers[0]!.destination.muxedId),
      });
      expect((await engine.processEvent(failedTx, { status: "FAILED", ledger: 1004 })).status).toBe("rejected");

      const notFoundTx = makeEvent(runtime, {
        eventId: "inv-notfound-tx",
        ledger: 1005,
        muxedId: BigInt(customers[0]!.destination.muxedId),
      });
      expect((await engine.processEvent(notFoundTx, { status: "NOT_FOUND" })).status).toBe("rejected");

      const nonMuxed = makeEvent(runtime, {
        eventId: "inv-nonmuxed",
        ledger: 1006,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        muxed: false,
      });
      expect((await engine.processEvent(nonMuxed, { status: "SUCCESS", ledger: 1006 })).status).toBe("ignored");

      const malformed = buildMalformedEvent({
        eventId: "inv-malformed",
        contractId: runtime.asset.contractId,
        ledger: 1007,
        ledgerClosedAt: "2026-01-01T00:00:00Z",
      });
      expect((await engine.processEvent(malformed, { status: "SUCCESS", ledger: 1007 })).status).toBe("rejected");

      const result = await counts(database);
      expect(result.ledger).toBe(0);
      expect(result.payments).toBe(1);
      const credited = await database.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM ledger_entries",
      );
      expect(credited.rows[0]?.count).toBe(0);

      const integrity = await verifyDatabaseIntegrity(database);
      expect(integrity.ok).toBe(true);
    });
  });

  it("I6: confirmed payment amounts are immutable at the database layer", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine } = await setup(database);
      const event = makeEvent(runtime, {
        eventId: "inv-immutable-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        amount: 5_000_000n,
      });
      const processed = await engine.processEvent(event, { status: "SUCCESS", ledger: 1001 });
      expect(processed.status).toBe("processed");

      await expect(
        database.query("UPDATE payments SET amount_raw = amount_raw + 1 WHERE id = $1", [processed.payment!.id]),
      ).rejects.toThrow(/immutable/);
      await expect(
        database.query("UPDATE payments SET payment_status = 'rejected' WHERE id = $1", [processed.payment!.id]),
      ).rejects.toThrow(/immutable/);

      const row = await database.query<{ amount_raw: string; payment_status: string }>(
        "SELECT amount_raw, payment_status FROM payments WHERE id = $1",
        [processed.payment!.id],
      );
      expect(row.rows[0]).toEqual({ amount_raw: "5000000", payment_status: "confirmed" });
    });
  });

  it("I7/I10/I11/I14: every credit is sourced, unique and sums exactly per customer", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine } = await setup(database);
      const amounts = [
        1n,
        9_999_999n,
        90_071_992_547_409_93n,
      ];
      let ledger = 2000;
      for (const [customerIndex, customer] of customers.entries()) {
        for (const amount of amounts) {
          const event = makeEvent(runtime, {
            eventId: `inv-sum-${customerIndex}-${amount}`,
            ledger,
            muxedId: BigInt(customer.destination.muxedId),
            amount,
          });
          const result = await engine.processEvent(event, { status: "SUCCESS", ledger });
          expect(result.status).toBe("processed");
          ledger += 1;
        }
      }

      const orphan = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM ledger_entries le
         LEFT JOIN payments p ON p.id = le.payment_id
         LEFT JOIN chain_events ce ON ce.id = le.chain_event_id
         WHERE p.id IS NULL OR ce.id IS NULL OR le.source_identity IS NULL`,
      );
      expect(orphan.rows[0]?.count).toBe(0);

      const perCustomer = await database.query<{ customer_id: string; total: string; credits: number }>(
        `SELECT customer_id, SUM(amount_raw)::text AS total, count(*)::int AS credits
         FROM ledger_entries WHERE entry_type = 'credit' GROUP BY customer_id ORDER BY customer_id`,
      );
      const expectedTotal = amounts.reduce((sum, amount) => sum + amount, 0n).toString();
      expect(perCustomer.rows).toHaveLength(customers.length);
      for (const row of perCustomer.rows) {
        expect(row.total).toBe(expectedTotal);
        expect(row.credits).toBe(amounts.length);
      }

      const uniqueSource = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM (
           SELECT source_identity FROM ledger_entries GROUP BY source_identity HAVING count(*) > 1
         ) duplicates`,
      );
      expect(uniqueSource.rows[0]?.count).toBe(0);

      const integrity = await verifyDatabaseIntegrity(database);
      expect(integrity.ok).toBe(true);
    });
  });

  it("I15: integer arithmetic stays exact beyond JavaScript's safe integer range", async () => {
    expect(parseDecimalToBaseUnits("0.0000001", 7)).toBe(1n);
    expect(parseDecimalToBaseUnits("900719925.4740993", 7)).toBe(9_007_199_254_740_993n);
    expect(formatBaseUnits(9_007_199_254_740_993n, 7)).toBe("900719925.4740993");
    expect(parseDecimalToBaseUnits("900719925474099.3", 7)).toBe(9_007_199_254_740_993_000_000n);
    expect(formatBaseUnits(9_007_199_254_740_993_000_000n, 7)).toBe("900719925474099.3000000");
    expect(parseDecimalToBaseUnits("1.0000000", 7)).toBe(10_000_000n);
    expect(formatBaseUnits(10_000_000n, 7)).toBe("1.0000000");

    await withTestDatabase(async (database) => {
      const { runtime, customers, engine } = await setup(database);
      const preciseAmount = 9_007_199_254_740_993n;
      const event = makeEvent(runtime, {
        eventId: "inv-precision-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        amount: preciseAmount,
      });
      const processed = await engine.processEvent(event, { status: "SUCCESS", ledger: 1001 });
      expect(processed.payment?.amountRaw).toBe(preciseAmount.toString());
      const row = await database.query<{ amount_raw: string }>(
        "SELECT amount_raw::text FROM payments WHERE id = $1",
        [processed.payment!.id],
      );
      expect(row.rows[0]?.amount_raw).toBe(preciseAmount.toString());
    });
  });

  it("allocates uint64 IDs above Number.MAX_SAFE_INTEGER and rejects exhaustion", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, registry, customers } = await setup(database);
      const destination = customers[0]!.destination;
      const bigId = 9_007_199_254_740_993n;
      await database.query(
        `UPDATE muxed_id_counters SET next_id = $1
         WHERE network_id = $2 AND contract_id = $3`,
        [bigId.toString(), destination.networkId, destination.contractId],
      );

      const created = await registry.createCustomer({ externalId: "beyond_safe_integer" });
      expect(created.destination.muxedId).toBe(bigId.toString());
      expect(created.destination.depositAddress.startsWith("W")).toBe(true);
      expect(created.destination.muxedId).not.toBe(String(Number(bigId)));

      await database.query(
        `UPDATE muxed_id_counters SET next_id = $1
         WHERE network_id = $2 AND contract_id = $3`,
        [(UINT64_MAX + 1n).toString(), destination.networkId, destination.contractId],
      );
      await expect(
        registry.createCustomer({ externalId: "exhausted_space" }),
      ).rejects.toMatchObject({ code: "ID_SPACE_EXHAUSTED" });
    });
  });

  it("rejects invalid contract, network and muxed-ID inputs before touching storage", async () => {
    await withTestDatabase(async (database) => {
      const { registry } = await setup(database);
      await expect(
        registry.createCustomer({ externalId: "bad_contract", contractId: "not-a-contract" }),
      ).rejects.toBeInstanceOf(MuxFlowError);
      await expect(
        registry.createCustomer({ externalId: "wrong_network", networkId: "mainnet" }),
      ).rejects.toMatchObject({ code: "WRONG_NETWORK" });

      const before = await database.query<{ count: number }>("SELECT count(*)::int AS count FROM customers");
      await expect(
        registry.createCustomer({ externalId: "bad_contract", contractId: "not-a-contract" }),
      ).rejects.toMatchObject({ code: "INVALID_CONTRACT_ID" });
      const after = await database.query<{ count: number }>("SELECT count(*)::int AS count FROM customers");
      expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
    });
  });
});
