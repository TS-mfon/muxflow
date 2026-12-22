import { describe, expect, it } from "vitest";
import { CustomerRegistry } from "@muxflow/customer-registry";
import { PaymentEngine } from "@muxflow/payment-engine";
import { verifyDatabaseIntegrity } from "@muxflow/recovery";
import { buildSacTransferEvent, shuffleDeterministically } from "@muxflow/simulator";
import {
  bootstrapTestRuntime,
  createTestCustomers,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

const SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) break;
      results[index] = await worker(items[index]!, index);
    }
  });
  await Promise.all(runners);
  return results;
}

function makeEvent(
  runtime: Awaited<ReturnType<typeof bootstrapTestRuntime>>,
  input: { eventId: string; ledger: number; muxedId: bigint; amount: bigint },
) {
  return buildSacTransferEvent({
    eventId: input.eventId,
    contractId: runtime.asset.contractId,
    fromAddress: SOURCE,
    toContractId: runtime.destinationContractId,
    asset: runtime.asset.sep0011Asset,
    amount: input.amount,
    muxedId: input.muxedId,
    ledger: input.ledger,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
  });
}

describe("event processing load", () => {
  it("processes 10,000 repeated deliveries of one event with a single credit", async () => {
    await withTestDatabase(
      async (database) => {
        const env = testEnv("postgres://unused");
        const runtime = await bootstrapTestRuntime(database, env);
        const registry = new CustomerRegistry({ database, runtime });
        const [customer] = await createTestCustomers(registry, 1);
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
        const event = makeEvent(runtime, {
          eventId: "load-replay-1",
          ledger: 1001,
          muxedId: BigInt(customer!.destination.muxedId),
          amount: 5_000_000n,
        });
        const verification = { status: "SUCCESS" as const, ledger: 1001 };
        const first = await engine.processEvent(event, verification);
        expect(first.status).toBe("processed");

        const startedAt = Date.now();
        const replays = await mapWithConcurrency(
          Array.from({ length: 10_000 }, (_, index) => index),
          20,
          () => engine.processEvent(event, verification),
        );
        const elapsedMs = Date.now() - startedAt;
        expect(replays).toHaveLength(10_000);
        expect(replays.filter((result) => result.status === "duplicate")).toHaveLength(10_000);
        expect(replays.filter((result) => result.status === "processed")).toHaveLength(0);

        const counts = await database.query<{
          payments: number;
          ledger: number;
          chain_events: number;
        }>(
          `SELECT
             (SELECT count(*)::int FROM payments) AS payments,
             (SELECT count(*)::int FROM ledger_entries) AS ledger,
             (SELECT count(*)::int FROM chain_events) AS chain_events`,
        );
        expect(counts.rows[0]).toEqual({ payments: 1, ledger: 1, chain_events: 1 });
        expect((await verifyDatabaseIntegrity(database)).ok).toBe(true);
        process.stdout.write(
          `[load] processed 10000 duplicate deliveries in ${elapsedMs}ms\n`,
        );
      },
      { max: 40 },
    );
  }, 180_000);

  it("processes 10,000 shuffled events across 100 customers with exact totals", async () => {
    await withTestDatabase(
      async (database) => {
        const env = testEnv("postgres://unused");
        const runtime = await bootstrapTestRuntime(database, env);
        const registry = new CustomerRegistry({ database, runtime });
        const customers = await createTestCustomers(registry, 100);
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

        const buildStartedAt = Date.now();
        const expectedTotals = new Map<string, bigint>();
        const events = [];
        let ledger = 10_000;
        for (let round = 0; round < 100; round += 1) {
          for (const [index, customer] of customers.entries()) {
            const amount = BigInt(1 + round * 100 + index);
            expectedTotals.set(
              customer.id,
              (expectedTotals.get(customer.id) ?? 0n) + amount,
            );
            events.push(
              makeEvent(runtime, {
                eventId: `load-event-${round}-${index}`,
                ledger,
                muxedId: BigInt(customer.destination.muxedId),
                amount,
              }),
            );
            ledger += 1;
          }
        }
        const shuffled = shuffleDeterministically(events, 0xbadc0de);
        const buildMs = Date.now() - buildStartedAt;

        const processStartedAt = Date.now();
        const results = await mapWithConcurrency(shuffled, 16, (event) =>
          engine.processEvent(event, { status: "SUCCESS", ledger: event.ledger }),
        );
        const processMs = Date.now() - processStartedAt;

        expect(results).toHaveLength(10_000);
        expect(results.filter((result) => result.status === "processed")).toHaveLength(10_000);
        expect(results.filter((result) => result.status === "duplicate")).toHaveLength(0);

        const totals = await database.query<{ customer_id: string; total: string }>(
          `SELECT customer_id, SUM(amount_raw)::text AS total
           FROM ledger_entries GROUP BY customer_id`,
        );
        expect(totals.rows).toHaveLength(100);
        for (const row of totals.rows) {
          expect(row.total).toBe(expectedTotals.get(row.customer_id)!.toString());
        }

        const counts = await database.query<{ payments: number; ledger: number }>(
          `SELECT (SELECT count(*)::int FROM payments) AS payments,
                  (SELECT count(*)::int FROM ledger_entries) AS ledger`,
        );
        expect(counts.rows[0]).toEqual({ payments: 10_000, ledger: 10_000 });
        expect((await verifyDatabaseIntegrity(database)).ok).toBe(true);
        process.stdout.write(
          `[load] built 10000 fixtures in ${buildMs}ms, processed shuffled events in ${processMs}ms (${Math.round(
            10_000 / (processMs / 1000),
          )} events/s)\n`,
        );
      },
      { max: 40 },
    );
  }, 300_000);
});
