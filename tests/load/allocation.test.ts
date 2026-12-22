import { describe, expect, it } from "vitest";
import { decodeMuxedContractAddress } from "@muxflow/stellar";
import { CustomerRegistry } from "@muxflow/customer-registry";
import {
  bootstrapTestRuntime,
  createTestCustomers,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

describe("allocation load", () => {
  it("allocates and verifies 10,000 unique virtual destinations", async () => {
    await withTestDatabase(
      async (database) => {
        const env = testEnv("postgres://unused");
        const runtime = await bootstrapTestRuntime(database, env);
        const registry = new CustomerRegistry({ database, runtime });

        const startedAt = Date.now();
        const customers = await createTestCustomers(registry, 10_000);
        const allocationMs = Date.now() - startedAt;

        expect(customers).toHaveLength(10_000);
        const ids = new Set(customers.map((customer) => customer.destination.muxedId));
        const addresses = new Set(
          customers.map((customer) => customer.destination.depositAddress),
        );
        expect(ids.size).toBe(10_000);
        expect(addresses.size).toBe(10_000);

        for (const customer of customers) {
          const decoded = decodeMuxedContractAddress(customer.destination.depositAddress);
          expect(decoded.contractId).toBe(runtime.destinationContractId);
          expect(decoded.muxedIdDecimal).toBe(customer.destination.muxedId);
        }

        const rows = await database.query<{
          customers: number;
          destinations: number;
          next_id: string;
        }>(
          `SELECT
             (SELECT count(*)::int FROM customers) AS customers,
             (SELECT count(*)::int FROM deposit_destinations) AS destinations,
             (SELECT next_id::text FROM muxed_id_counters LIMIT 1) AS next_id`,
        );
        expect(rows.rows[0]).toEqual({
          customers: 10_000,
          destinations: 10_000,
          next_id: "10000",
        });

        const seen = new Set<string>();
        let cursor: string | null = null;
        let pages = 0;
        do {
          const page = await registry.listCustomers({ limit: 500, cursor });
          pages += 1;
          for (const item of page.items) seen.add(item.id);
          cursor = page.nextCursor;
        } while (cursor);
        expect(seen.size).toBe(10_000);
        expect(pages).toBe(20);

        process.stdout.write(
          `[load] allocated 10000 destinations in ${allocationMs}ms (${Math.round(
            10_000 / (allocationMs / 1000),
          )} customers/s)\n`,
        );
      },
      { max: 20 },
    );
  }, 180_000);
});
