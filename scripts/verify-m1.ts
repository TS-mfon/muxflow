import { MuxFlowError, UINT64_MAX } from "@muxflow/core";
import { AddressFactory, decodeMuxedContractAddress } from "@muxflow/address-factory";
import { CustomerRegistry, bootstrapRuntimeConfig } from "@muxflow/customer-registry";
import { STELLAR_TESTNET_PASSPHRASE, VERIFIED_TESTNET_ASSETS } from "@muxflow/stellar";
import { createDatabase, runMigrations } from "@muxflow/database";
import { parseEnv } from "@muxflow/core";
import {
  MilestoneVerifier,
  assert,
  defaultAdminDatabaseUrl,
  ensureTestEnvironment,
  repoRoot,
  withVerificationDatabase,
} from "./lib/verification.js";
import path from "node:path";

ensureTestEnvironment();

function envFor(databaseUrl: string) {
  const usdc = VERIFIED_TESTNET_ASSETS.USDC!;
  return parseEnv({
    MUXFLOW_NETWORK: "testnet",
    MUXFLOW_NETWORK_PASSPHRASE: STELLAR_TESTNET_PASSPHRASE,
    MUXFLOW_RPC_URL: "http://127.0.0.1:1",
    MUXFLOW_ASSET_CODE: usdc.code,
    MUXFLOW_ASSET_ISSUER: usdc.issuer ?? "",
    MUXFLOW_ASSET_CONTRACT_ID: usdc.contractId,
    MUXFLOW_ASSET_DECIMALS: String(usdc.decimals),
    MUXFLOW_DESTINATION_CONTRACT_ID: usdc.contractId,
    MUXFLOW_DATABASE_URL: databaseUrl,
    MUXFLOW_LOG_LEVEL: "silent",
  });
}

async function main() {
  const verifier = new MilestoneVerifier("M1", "Core SDK and address infrastructure");
  const adminUrl = defaultAdminDatabaseUrl();
  const metrics: Record<string, unknown> = {};

  await withVerificationDatabase(async (database, databaseUrl) => {
    const env = envFor(databaseUrl);
    const runtime = await bootstrapRuntimeConfig(database, env);
    const registry = new CustomerRegistry({ database, runtime });

    await verifier.check("A1.1", "Create one customer produces one record and one W address", async () => {
      const customer = await registry.createCustomer({ externalId: "m1_single" });
      assert(customer.id.length > 0, "customer id missing");
      assert(customer.destination.depositAddress.startsWith("W"), "deposit address is not a W address");
      const decoded = decodeMuxedContractAddress(customer.destination.depositAddress);
      assert(decoded.contractId === runtime.destinationContractId, "decoded contract mismatch");
      assert(decoded.muxedIdDecimal === customer.destination.muxedId, "decoded muxed ID mismatch");
    });

    await verifier.check("A1.2", "Create 100 customers produces exactly 100 unique IDs and addresses", async () => {
      const customers = await registry.createCustomersBatch({
        externalIds: Array.from({ length: 100 }, (_, index) => `m1_customer_${index + 1}`),
      });
      assert(customers.length === 100, `expected 100 customers, got ${customers.length}`);
      assert(new Set(customers.map((c) => c.destination.muxedId)).size === 100, "duplicate muxed IDs");
      assert(
        new Set(customers.map((c) => c.destination.depositAddress)).size === 100,
        "duplicate deposit addresses",
      );
    });

    await verifier.check("A1.3/A1.8", "Create 10,000 customers without duplicates and decode every address", async () => {
      const startedAt = Date.now();
      const externalIds = Array.from({ length: 10_000 }, (_, index) => `m1_scale_${index + 1}`);
      const customers: Awaited<ReturnType<CustomerRegistry["createCustomersBatch"]>> = [];
      for (let start = 0; start < externalIds.length; start += 500) {
        customers.push(
          ...(await registry.createCustomersBatch({
            externalIds: externalIds.slice(start, start + 500),
          })),
        );
      }
      const durationMs = Date.now() - startedAt;
      assert(customers.length === 10_000, `expected 10000 customers, got ${customers.length}`);
      const ids = new Set(customers.map((c) => c.destination.muxedId));
      const addresses = new Set(customers.map((c) => c.destination.depositAddress));
      assert(ids.size === 10_000, `duplicate IDs: ${10_000 - ids.size}`);
      assert(addresses.size === 10_000, `duplicate addresses: ${10_000 - addresses.size}`);
      for (const customer of customers) {
        const decoded = decodeMuxedContractAddress(customer.destination.depositAddress);
        assert(decoded.contractId === runtime.destinationContractId, "decoded contract mismatch");
        assert(decoded.muxedIdDecimal === customer.destination.muxedId, "decoded ID mismatch");
      }
      metrics.allocation_10000_ms = durationMs;
      metrics.allocation_10000_rate_per_second = Math.round(10_000 / (durationMs / 1000));
    });

    await verifier.check("A1.4/A1.14", "Repeated external IDs and idempotency keys never duplicate customers", async () => {
      const first = await registry.createCustomer({ externalId: "m1_repeat" });
      const second = await registry.createCustomer({ externalId: "m1_repeat" });
      assert(second.id === first.id, "repeat externalId returned a different customer");
      assert(
        second.destination.depositAddress === first.destination.depositAddress,
        "repeat externalId returned a different address",
      );
      const keyed = await registry.createCustomer({
        externalId: "m1_idem",
        idempotencyKey: "m1-idem-key",
      });
      const replay = await registry.createCustomer({
        externalId: "m1_idem",
        idempotencyKey: "m1-idem-key",
      });
      assert(replay.id === keyed.id, "idempotency replay returned a different customer");
      let conflict = false;
      try {
        await registry.createCustomer({ externalId: "m1_idem_other", idempotencyKey: "m1-idem-key" });
      } catch (error) {
        conflict = error instanceof MuxFlowError && error.code === "IDEMPOTENCY_CONFLICT";
      }
      assert(conflict, "idempotency key reuse with a different payload was not rejected");
    });

    await verifier.check("A1.5", "1,000 concurrent creations allocate no duplicate IDs", async () => {
      const results = await Promise.all(
        Array.from({ length: 1_000 }, (_, index) =>
          registry.createCustomer({ externalId: `m1_concurrent_${index}` }),
        ),
      );
      assert(new Set(results.map((c) => c.destination.muxedId)).size === 1_000, "duplicate IDs under concurrency");
      assert(
        new Set(results.map((c) => c.destination.depositAddress)).size === 1_000,
        "duplicate addresses under concurrency",
      );
    });

    await verifier.check("A1.6", "Restart preserves existing IDs and addresses", async () => {
      const sample = await registry.createCustomer({ externalId: "m1_restart_sample" });
      const reopened = createDatabase({ connectionString: databaseUrl });
      try {
        const runtimeAfter = await bootstrapRuntimeConfig(reopened, env);
        const registryAfter = new CustomerRegistry({ database: reopened, runtime: runtimeAfter });
        const loaded = await registryAfter.getCustomerWithDestination(sample.id);
        assert(loaded.destination.muxedId === sample.destination.muxedId, "muxed ID changed after restart");
        assert(
          loaded.destination.depositAddress === sample.destination.depositAddress,
          "deposit address changed after restart",
        );
      } finally {
        await reopened.close();
      }
    });

    await verifier.check("A1.7/A1.11", "Archived destinations stay reserved and ID reuse is rejected by the database", async () => {
      const customer = await registry.createCustomer({ externalId: "m1_archive" });
      const archived = await registry.archiveCustomer(customer.id);
      assert(archived.status === "archived", "customer was not archived");
      const next = await registry.createCustomer({ externalId: "m1_after_archive" });
      assert(next.destination.muxedId !== customer.destination.muxedId, "archived ID was reused");
      let rejected = false;
      try {
        await database.query(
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
        );
      } catch (error) {
        rejected = (error as { code?: string }).code === "23505";
      }
      assert(rejected, "database accepted a duplicate muxed ID allocation");
    });

    await verifier.check("A1.9/A1.10/A1.12", "Malformed contracts, invalid uint64 IDs and wrong networks are rejected", async () => {
      let badContract = false;
      try {
        await registry.createCustomer({ externalId: "m1_bad_contract", contractId: "not-a-contract" });
      } catch (error) {
        badContract = error instanceof MuxFlowError && error.code === "INVALID_CONTRACT_ID";
      }
      assert(badContract, "malformed contract was not rejected");

      const factory = new AddressFactory({
        networkId: runtime.network.id,
        contractId: runtime.destinationContractId,
      });
      let badId = false;
      try {
        factory.generate(UINT64_MAX + 1n);
      } catch (error) {
        badId = error instanceof MuxFlowError && error.code === "INVALID_MUXED_ID";
      }
      assert(badId, "uint64 overflow was not rejected");

      let wrongNetwork = false;
      try {
        await registry.createCustomer({ externalId: "m1_wrong_network", networkId: "mainnet" });
      } catch (error) {
        wrongNetwork = error instanceof MuxFlowError && error.code === "WRONG_NETWORK";
      }
      assert(wrongNetwork, "wrong network was not rejected");
    });

    await verifier.check("A1.13", "Migrations create all required tables from an empty database", async () => {
      const result = await database.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
      );
      const tables = new Set(result.rows.map((row) => row.table_name));
      for (const required of [
        "tenants",
        "networks",
        "assets",
        "runtime_configs",
        "customers",
        "muxed_id_counters",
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
        "jobs",
        "api_keys",
        "worker_heartbeats",
        "schema_migrations",
      ]) {
        assert(tables.has(required), `missing table ${required}`);
      }
    });

    await verifier.check("A1.15", "Interrupted allocation leaves no partially created destination", async () => {
      const before = await database.query<{ customers: number; destinations: number }>(
        `SELECT (SELECT count(*)::int FROM customers) AS customers,
                (SELECT count(*)::int FROM deposit_destinations) AS destinations`,
      );
      await database.transaction(async (client) => {
        await client.query(
          "INSERT INTO customers (tenant_id, external_id) VALUES ($1, 'm1_rolled_back')",
          [runtime.tenantId],
        );
        throw new Error("simulated crash before destination allocation");
      }).catch(() => undefined);
      const after = await database.query<{ customers: number; destinations: number }>(
        `SELECT (SELECT count(*)::int FROM customers) AS customers,
                (SELECT count(*)::int FROM deposit_destinations) AS destinations`,
      );
      assert(after.rows[0]!.customers === before.rows[0]!.customers, "rolled-back customer remained persisted");
      assert(
        after.rows[0]!.destinations === before.rows[0]!.destinations,
        "destination count changed after rollback",
      );
      const mismatch = await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM customers c
         LEFT JOIN deposit_destinations d ON d.customer_id = c.id
         WHERE d.id IS NULL`,
      );
      assert(mismatch.rows[0]?.count === 0, "found customers without destinations");
    });
  });

  const suites = await Promise.all([
    verifier.runTests([
      "tests/unit/address-factory.test.ts",
      "tests/unit/sdk.test.ts",
      "tests/integration/customer-registry.test.ts",
      "tests/load/allocation.test.ts",
    ]),
  ]);
  metrics.suites = suites;
  metrics.migrations_dir = path.join(repoRoot, "migrations");
  await verifier.finish(metrics);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
