import dotenv from "dotenv";
import { parseEnv, type MuxFlowEnv } from "@muxflow/core";
import { createDatabase, type Database } from "@muxflow/database";
import {
  bootstrapRuntimeConfig,
  type RuntimeConfig,
} from "@muxflow/customer-registry";
import {
  PaymentEngine,
  type PaymentEngineConfig,
} from "@muxflow/payment-engine";
import { ReconciliationEngine } from "@muxflow/reconciliation";
import { WebhookService, type WebhookUrlPolicy } from "@muxflow/webhooks";

dotenv.config({ quiet: true });

export function databaseUrlFromEnv(): string {
  const url = process.env.MUXFLOW_DATABASE_URL;
  if (!url) {
    throw new Error("MUXFLOW_DATABASE_URL is required");
  }
  return url;
}

export function openDatabase(): Database {
  return createDatabase({ connectionString: databaseUrlFromEnv() });
}

export function envFromProcess(): MuxFlowEnv {
  return parseEnv(process.env);
}

export function webhookUrlPolicy(env: MuxFlowEnv): WebhookUrlPolicy {
  return {
    allowPrivateAddresses: env.MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES,
    allowInsecureHttp: env.MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP,
  };
}

export function webhookServiceFromEnv(
  database: Database,
  env: MuxFlowEnv,
): WebhookService | undefined {
  if (!env.MUXFLOW_ENCRYPTION_KEY) return undefined;
  return new WebhookService({
    database,
    encryptionKey: env.MUXFLOW_ENCRYPTION_KEY,
    urlPolicy: webhookUrlPolicy(env),
  });
}

export async function openRuntime(): Promise<{
  database: Database;
  env: MuxFlowEnv;
  runtime: RuntimeConfig;
}> {
  const env = envFromProcess();
  const database = openDatabase();
  const runtime = await bootstrapRuntimeConfig(database, env);
  return { database, env, runtime };
}

export function paymentEngineConfigFromRuntime(
  runtime: RuntimeConfig,
  webhookService?: WebhookService,
): PaymentEngineConfig {
  return {
    tenantId: runtime.tenantId,
    networkId: runtime.network.id,
    assetId: runtime.asset.id,
    assetCode: runtime.asset.code,
    assetContractId: runtime.asset.contractId,
    destinationContractId: runtime.destinationContractId,
    assetDecimals: runtime.asset.decimals,
    expectedAsset: runtime.asset.sep0011Asset,
    webhookService,
  };
}

export function paymentEngineFromRuntime(
  database: Database,
  runtime: RuntimeConfig,
  webhookService?: WebhookService,
): PaymentEngine {
  return new PaymentEngine({
    database,
    config: paymentEngineConfigFromRuntime(runtime, webhookService),
  });
}

export function reconciliationEngineFromRuntime(
  database: Database,
  runtime: RuntimeConfig,
): ReconciliationEngine {
  return new ReconciliationEngine({
    database,
    config: {
      tenantId: runtime.tenantId,
      networkId: runtime.network.id,
      assetContractId: runtime.asset.contractId,
      destinationContractId: runtime.destinationContractId,
    },
  });
}

export function printJson(value: unknown): void {
  process.stdout.write(
    `${JSON.stringify(
      value,
      (_key, item) => (typeof item === "bigint" ? item.toString() : item),
      2,
    )}\n`,
  );
}

export function printTable(headers: string[], rows: Array<Array<string | number | null>>): void {
  const widths = headers.map((header, index) =>
    Math.max(
      header.length,
      ...rows.map((row) => String(row[index] ?? "").length),
    ),
  );
  const formatRow = (row: Array<string | number | null>) =>
    row.map((value, index) => String(value ?? "").padEnd(widths[index]!)).join("  ");
  process.stdout.write(`${formatRow(headers)}\n`);
  process.stdout.write(`${widths.map((width) => "-".repeat(width)).join("  ")}\n`);
  for (const row of rows) process.stdout.write(`${formatRow(row)}\n`);
}
