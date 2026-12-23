import { describe, expect, it } from "vitest";
import { MuxFlowError, UINT64_MAX } from "@muxflow/core";
import { createDatabase } from "@muxflow/database";
import {
  assertSacDestinationCompatibility,
  bootstrapRuntimeConfig,
  CustomerRegistry,
} from "@muxflow/customer-registry";
import { AddressFactory, decodeMuxedContractAddress } from "@muxflow/address-factory";
import { VERIFIED_TESTNET_ASSETS } from "@muxflow/stellar";
import {
  bootstrapTestRuntime,
  createTestCustomers,
  createTestDatabase,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

describe("customer registry integration", () => {
  it("A1.1/A1.2/A1.8 creates one and one hundred customers with unique decodable W addresses", async () => {
    await withTestDatabase(async (database) => {
      const env = testEnv("postgres://unused");
      const runtime = await bootstrapTestRuntime(database, env);
      const registry = new CustomerRegistry({ database, runtime });

      const single = await registry.createCustomer({ externalId: "customer_single" });
      expect(single.status).toBe("active");
      expect(single.destination.depositAddress.startsWith("W")).toBe(true);
      const decodedSingle = decodeMuxedContractAddress(single.destination.depositAddress);
      expect(decodedSingle.contractId).toBe(runtime.destinationContractId);
      expect(decodedSingle.muxedIdDecimal).toBe(single.destination.muxedId);

      const customers = await createTestCustomers(registry, 100);
      expect(customers).toHaveLength(100);
      expect(new Set(customers.map((c) => c.destination.muxedId)).size).toBe(100);
      expect(new Set(customers.map((c) => c.destination.depositAddress)).size).toBe(100);

      for (const customer of customers) {
        const decoded = decodeMuxedContractAddress(customer.destination.depositAddress);
        expect(decoded.contractId).toBe(runtime.destinationContractId);
        expect(decoded.muxedIdDecimal).toBe(customer.destination.muxedId);
      }
    });
  });

  it("A1.4/A1.14 returns the existing customer for repeated external IDs and idempotency keys", async () => {
    await withTestDatabase(async (database) => {
      const env = testEnv("postgres://unused");
      const runtime = await bootstrapTestRuntime(database, env);
      const registry = new CustomerRegistry({ database, runtime });

      const first = await registry.createCustomer({ externalId: "repeat_me" });
      const second = await registry.createCustomer({ externalId: "repeat_me" });
      expect(second.id).toBe(first.id);
      expect(second.destination.depositAddress).toBe(first.destination.depositAddress);

      const keyed = await registry.createCustomer({
        externalId: "idem_customer",
        idempotencyKey: "idem-create-1",
      });
      const replay = await registry.createCustomer({
        externalId: "idem_customer",
        idempotencyKey: "idem-create-1",
      });
      expect(replay.id).toBe(keyed.id);
      expect(replay.destination.depositAddress).toBe(keyed.destination.depositAddress);

      await expect(
        registry.createCustomer({
          externalId: "different_customer",
          idempotencyKey: "idem-create-1",
        }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    });
  });

  it("A1.5 allocates unique IDs under 1,000 concurrent customer creations", async () => {
    await withTestDatabase(
      async (database) => {
        const env = testEnv("postgres://unused");
        const runtime = await bootstrapTestRuntime(database, env);
        const registry = new CustomerRegistry({ database, runtime });

        const count = 1_000;
        const results = await Promise.all(
          Array.from({ length: count }, (_, index) =>
            registry.createCustomer({ externalId: `concurrent_${index}` }),
          ),
        );
        expect(results).toHaveLength(count);
        expect(new Set(results.map((r) => r.destination.muxedId)).size).toBe(count);
        expect(new Set(results.map((r) => r.destination.depositAddress)).size).toBe(count);

        const rows = await database.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM deposit_destinations`,
        );
        expect(rows.rows[0]?.count).toBe(count);
      },
      { max: 40, connectionTimeoutMillis: 60_000 },
    );
  }, 120_000);

  it("A1.6/A1.15 preserves customer IDs and addresses across service restarts", async () => {
    const testDatabase = await createTestDatabase({ max: 10 });
    try {
      const env = testEnv(testDatabase.url);
      const runtime = await bootstrapTestRuntime(testDatabase.database, env);
      const registry = new CustomerRegistry({ database: testDatabase.database, runtime });
      const created = await createTestCustomers(registry, 20);

      await testDatabase.close();
      const reopened = createDatabase({ connectionString: testDatabase.url });
      try {
        const runtimeAfter = await bootstrapRuntimeConfig(reopened, env);
        const registryAfter = new CustomerRegistry({ database: reopened, runtime: runtimeAfter });
        for (const customer of created) {
          const loaded = await registryAfter.getCustomerWithDestination(customer.id);
          expect(loaded.externalId).toBe(customer.externalId);
          expect(loaded.destination.muxedId).toBe(customer.destination.muxedId);
          expect(loaded.destination.depositAddress).toBe(customer.destination.depositAddress);
        }
      } finally {
        await reopened.close();
      }
    } finally {
      await testDatabase.drop();
    }
  });

  it("A1.7 reserves archived destinations and never reuses IDs", async () => {
    await withTestDatabase(async (database) => {
      const env = testEnv("postgres://unused");
      const runtime = await bootstrapTestRuntime(database, env);
      const registry = new CustomerRegistry({ database, runtime });

      const customer = await registry.createCustomer({ externalId: "to_archive" });
      const archived = await registry.archiveCustomer(customer.id);
      expect(archived.status).toBe("archived");
      expect(archived.destination.status).toBe("archived");
      expect(archived.destination.muxedId).toBe(customer.destination.muxedId);

      const next = await registry.createCustomer({ externalId: "after_archive" });
      expect(next.destination.muxedId).not.toBe(customer.destination.muxedId);
      expect(BigInt(next.destination.muxedId)).toBeGreaterThan(BigInt(customer.destination.muxedId));

      await expect(
        database.query(
          `INSERT INTO deposit_destinations
             (tenant_id, customer_id, network_id, contract_id, muxed_id, deposit_address)
           VALUES ($1, $2, $3, $4, $5::numeric, $6)`,
          [
            runtime.tenantId,
            next.id,
            runtime.network.id,
            runtime.destinationContractId,
            customer.destination.muxedId,
            customer.destination.depositAddress,
          ],
        ),
      ).rejects.toMatchObject({ code: "23505" });

      const archivedAgain = await registry.getCustomerWithDestination(customer.id);
      expect(archivedAgain.destination.depositAddress).toBe(customer.destination.depositAddress);
    });
  });

  it("A1.9/A1.10/A1.12 rejects malformed contracts, invalid IDs, and wrong networks", async () => {
    await withTestDatabase(async (database) => {
      const env = testEnv("postgres://unused");
      const runtime = await bootstrapTestRuntime(database, env);
      const registry = new CustomerRegistry({ database, runtime });

      await expect(
        registry.createCustomer({ externalId: "bad_contract", contractId: "not-a-contract" }),
      ).rejects.toBeInstanceOf(MuxFlowError);
      await expect(
        registry.createCustomer({ externalId: "wrong_network", networkId: "mainnet" }),
      ).rejects.toMatchObject({ code: "WRONG_NETWORK" });

      const factory = new AddressFactory({
        networkId: runtime.network.id,
        contractId: runtime.destinationContractId,
      });
      expect(() => factory.generate(UINT64_MAX + 1n)).toThrow(MuxFlowError);
      expect(() => factory.generate(-1n)).toThrow(MuxFlowError);
    });
  });

  it("A1.13 creates all required tables from an empty database", async () => {
    await withTestDatabase(async (database) => {
      const result = await database.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' ORDER BY table_name`,
      );
      const tables = new Set(result.rows.map((row) => row.table_name));
      for (const required of [
        "tenants",
        "networks",
        "assets",
        "customers",
        "deposit_destinations",
        "chain_events",
        "payments",
        "ledger_entries",
        "checkpoints",
        "webhook_endpoints",
        "webhook_outbox",
        "webhook_attempts",
        "idempotency_keys",
        "reconciliation_runs",
        "reconciliation_issues",
        "system_locks",
        "schema_migrations",
      ]) {
        expect(tables.has(required), `missing table ${required}`).toBe(true);
      }
    });
  });

  it("rejects an asset/destination contract mismatch for the SAC-only path", async () => {
    expect(() =>
      assertSacDestinationCompatibility(
        VERIFIED_TESTNET_ASSETS.USDC!.contractId,
        VERIFIED_TESTNET_ASSETS.XLM!.contractId,
      ),
    ).toThrow(/SAC-only path/);
    expect(() =>
      assertSacDestinationCompatibility(
        VERIFIED_TESTNET_ASSETS.USDC!.contractId,
        VERIFIED_TESTNET_ASSETS.USDC!.contractId,
      ),
    ).not.toThrow();
  });

  it("paginates customer listings without duplicates or gaps", async () => {
    await withTestDatabase(async (database) => {
      const env = testEnv("postgres://unused");
      const runtime = await bootstrapTestRuntime(database, env);
      const registry = new CustomerRegistry({ database, runtime });
      await createTestCustomers(registry, 25);

      const seen = new Set<string>();
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page = await registry.listCustomers({ limit: 10, cursor });
        pages += 1;
        for (const item of page.items) seen.add(item.id);
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen.size).toBe(25);
      expect(pages).toBe(3);
    });
  });
});
