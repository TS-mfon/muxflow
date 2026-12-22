import { randomBytes } from "node:crypto";
import { parseEnv, type MuxFlowEnv } from "@muxflow/core";
import {
  createDatabase,
  runMigrations,
  type Database,
} from "@muxflow/database";
import {
  bootstrapRuntimeConfig,
  CustomerRegistry,
  type RuntimeConfig,
} from "@muxflow/customer-registry";
import {
  STELLAR_TESTNET_PASSPHRASE,
  VERIFIED_TESTNET_ASSETS,
} from "@muxflow/stellar";
import type { CustomerWithDestination } from "@muxflow/core";

export interface TestDatabase {
  name: string;
  url: string;
  database: Database;
  close(): Promise<void>;
  drop(): Promise<void>;
}

export function testAdminDatabaseUrl(): string {
  return (
    process.env.MUXFLOW_TEST_ADMIN_DATABASE_URL ??
    process.env.MUXFLOW_SIM_ADMIN_DATABASE_URL ??
    "postgres://muxflow@127.0.0.1:55432/postgres"
  );
}

export async function createTestDatabase(options?: {
  migrate?: boolean;
  max?: number;
  connectionTimeoutMillis?: number;
}): Promise<TestDatabase> {
  const adminUrl = testAdminDatabaseUrl();
  const admin = createDatabase({
    connectionString: adminUrl,
    applicationName: "muxflow-test-admin",
  });
  const name = `muxflow_test_${Date.now()}_${randomBytes(4).toString("hex")}`;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.close();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const database = createDatabase({
    connectionString: url.toString(),
    applicationName: "muxflow-test",
    max: options?.max ?? 20,
    connectionTimeoutMillis: options?.connectionTimeoutMillis ?? 30_000,
  });
  if (options?.migrate !== false) {
    await runMigrations(database, { migrationsDir: resolveMigrationsDir() });
  }
  return {
    name,
    url: url.toString(),
    database,
    async close() {
      await database.close();
    },
    async drop() {
      await database.close().catch(() => undefined);
      const dropAdmin = createDatabase({
        connectionString: adminUrl,
        applicationName: "muxflow-test-admin",
      });
      try {
        await dropAdmin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await dropAdmin.close();
      }
    },
  };
}

export async function withTestDatabase<T>(
  callback: (database: Database) => Promise<T>,
  options?: { max?: number; connectionTimeoutMillis?: number },
): Promise<T> {
  const testDatabase = await createTestDatabase(options);
  try {
    return await callback(testDatabase.database);
  } finally {
    await testDatabase.drop().catch(() => undefined);
  }
}

export function resolveMigrationsDir(): string {
  return process.env.MUXFLOW_MIGRATIONS_DIR ?? `${process.cwd()}/migrations`;
}

export function testEnv(
  databaseUrl: string,
  overrides: Record<string, string> = {},
): MuxFlowEnv {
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
    MUXFLOW_API_HOST: "127.0.0.1",
    MUXFLOW_API_PORT: "3000",
    MUXFLOW_RATE_LIMIT_PER_MINUTE: "1000000",
    MUXFLOW_RATE_LIMIT_WINDOW_MS: "60000",
    MUXFLOW_LOG_LEVEL: "silent",
    MUXFLOW_ENCRYPTION_KEY: "11".repeat(32),
    MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES: "true",
    MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP: "true",
    MUXFLOW_WEBHOOK_TIMEOUT_MS: "5000",
    MUXFLOW_INDEXER_POLL_INTERVAL_MS: "50",
    MUXFLOW_INDEXER_PAGE_LIMIT: "1000",
    MUXFLOW_INDEXER_MAX_PAGES_PER_POLL: "100",
    MUXFLOW_INDEXER_METRICS_PORT: "0",
    MUXFLOW_WORKER_METRICS_PORT: "0",
    MUXFLOW_WORKER_POLL_INTERVAL_MS: "50",
    ...overrides,
  });
}

export async function bootstrapTestRuntime(
  database: Database,
  env: MuxFlowEnv,
  options?: { indexerStartLedger?: number | null },
): Promise<RuntimeConfig> {
  return bootstrapRuntimeConfig(database, env, options);
}

export async function createTestCustomers(
  registry: CustomerRegistry,
  count: number,
  prefix = "customer",
): Promise<CustomerWithDestination[]> {
  const externalIds = Array.from(
    { length: count },
    (_, index) => `${prefix}_${String(index + 1).padStart(3, "0")}`,
  );
  const customers: CustomerWithDestination[] = [];
  const chunkSize = 500;
  for (let start = 0; start < externalIds.length; start += chunkSize) {
    const chunk = await registry.createCustomersBatch({
      externalIds: externalIds.slice(start, start + chunkSize),
    });
    customers.push(...chunk);
  }
  return customers;
}
