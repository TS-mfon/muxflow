import { writeFile } from "node:fs/promises";
import { Command } from "commander";
import {
  MuxFlowError,
  generateApiKey,
} from "@muxflow/core";
import type { ReconciliationReport } from "@muxflow/reconciliation";
import {
  getDefaultTenant,
  insertApiKey,
  listApiKeys,
  revokeApiKey,
  rotateApiKey,
  runMigrations,
} from "@muxflow/database";
import {
  createLogicalBackup,
  restoreLogicalBackup,
  verifyDatabaseIntegrity,
} from "@muxflow/recovery";
import { StellarRpcClient } from "@muxflow/stellar";
import {
  envFromProcess,
  openDatabase,
  openRuntime,
  printJson,
  printTable,
  reconciliationEngineFromRuntime,
  webhookServiceFromEnv,
} from "../context.js";

function printReconciliation(report: ReconciliationReport): void {
  printTable(
    ["field", "value"],
    [
      ["run_id", report.id],
      ["status", report.status],
      ["passed", String(report.summary.passed)],
      ["payments", String(report.summary.counts.payments)],
      ["ledger_entries", String(report.summary.counts.ledgerEntries)],
      ["unmatched_payments", report.summary.unmatchedPayments],
      ["rejected_events", report.summary.rejectedEvents],
      ["issues_total", report.summary.issues.total],
      ["issues_unresolved", report.summary.issues.unresolved],
    ],
  );
  if (report.issues.length > 0) {
    process.stdout.write("\nIssues:\n");
    printTable(
      ["severity", "type", "event", "payment", "details"],
      report.issues.map((issue) => [
        issue.severity,
        issue.type,
        issue.eventId,
        issue.paymentId,
        JSON.stringify(issue.details),
      ]),
    );
  }
}

function redactDatabaseUrl(value: string): string {
  return value.replace(/(postgres(?:ql)?:\/\/[^:@/]+:)([^@/]+)(@)/i, "$1***$3");
}

export function registerOperationCommands(program: Command): void {
  program
    .command("migrate")
    .description("Apply database migrations")
    .option("--dir <path>", "migrations directory")
    .option("--json", "print JSON")
    .action(async (options: { dir?: string; json?: boolean }) => {
      const database = openDatabase();
      try {
        const result = await runMigrations(database, { migrationsDir: options.dir });
        if (options.json) printJson(result);
        else {
          process.stdout.write(`applied: ${result.applied.join(", ") || "(none)"}\n`);
          process.stdout.write(`skipped: ${result.skipped.join(", ") || "(none)"}\n`);
        }
      } finally {
        await database.close();
      }
    });

  program
    .command("bootstrap")
    .description("Create or update the runtime network, asset, and destination configuration")
    .option("--json", "print JSON")
    .action(async (options: { json?: boolean }) => {
      const { database, runtime } = await openRuntime();
      try {
        if (options.json) printJson(runtime);
        else {
          printTable(
            ["field", "value"],
            [
              ["tenant", runtime.tenantId],
              ["network", runtime.network.id],
              ["rpc", runtime.network.rpcUrl],
              ["asset", `${runtime.asset.code} (${runtime.asset.contractId})`],
              ["destination_contract", runtime.destinationContractId],
              ["decimals", runtime.asset.decimals],
            ],
          );
        }
      } finally {
        await database.close();
      }
    });

  program
    .command("reconcile")
    .description("Run read-only reconciliation against the configured network and asset")
    .option("--json", "print JSON")
    .option("--created-by <name>", "operator or process name", "muxflow-cli")
    .action(async (options: { json?: boolean; createdBy?: string }) => {
      const { database, runtime } = await openRuntime();
      try {
        const report = await reconciliationEngineFromRuntime(database, runtime).run({
          createdBy: options.createdBy,
        });
        if (options.json) printJson(report);
        else printReconciliation(report);
        if (!report.summary.passed) process.exitCode = 1;
      } finally {
        await database.close();
      }
    });

  program
    .command("verify")
    .description("Verify database integrity invariants")
    .option("--json", "print JSON")
    .action(async (options: { json?: boolean }) => {
      const database = openDatabase();
      try {
        const report = await verifyDatabaseIntegrity(database);
        if (options.json) printJson(report);
        else {
          printTable(
            ["check", "passed", "details"],
            report.checks.map((check) => [
              check.name,
              String(check.passed),
              JSON.stringify(check.details),
            ]),
          );
        }
        if (!report.ok) process.exitCode = 1;
      } finally {
        await database.close();
      }
    });

  program
    .command("report")
    .description("Export the latest reconciliation report")
    .option("--format <format>", "json or text", "json")
    .option("--out <file>", "write to file")
    .action(async (options: { format: string; out?: string }) => {
      const { database, runtime } = await openRuntime();
      try {
        const report = await reconciliationEngineFromRuntime(database, runtime).latest();
        if (!report) {
          throw new MuxFlowError(
            "RECONCILIATION_RUN_NOT_FOUND",
            "no reconciliation run exists; run `muxflow reconcile` first",
          );
        }
        const output =
          options.format === "text"
            ? [
                `run_id: ${report.id}`,
                `status: ${report.status}`,
                `passed: ${report.summary.passed}`,
                `unresolved_issues: ${report.summary.issues.unresolved}`,
                `unmatched_payments: ${report.summary.unmatchedPayments}`,
              ].join("\n")
            : JSON.stringify(report, null, 2);
        if (options.out) {
          await writeFile(options.out, `${output}\n`, "utf8");
          process.stdout.write(`report written to ${options.out}\n`);
        } else {
          process.stdout.write(`${output}\n`);
        }
      } finally {
        await database.close();
      }
    });

  const keys = program.command("keys").description("Manage hashed API keys");
  keys
    .command("create <name>")
    .description("Create an API key (the plaintext key is printed once)")
    .option("--permissions <list>", "comma-separated permissions", "read,write")
    .option("--json", "print JSON")
    .action(async (name: string, options: { permissions: string; json?: boolean }) => {
      const database = openDatabase();
      try {
        const tenant = await getDefaultTenant(database);
        const generated = generateApiKey();
        const permissions = options.permissions
          .split(",")
          .map((permission) => permission.trim())
          .filter(Boolean);
        const row = await insertApiKey(database, {
          tenantId: tenant.id,
          name,
          keyPrefix: generated.keyPrefix,
          keyHash: generated.keyHash,
          permissions,
        });
        const output = {
          id: row.id,
          name: row.name,
          keyPrefix: row.key_prefix,
          permissions: row.permissions,
          apiKey: generated.key,
        };
        if (options.json) printJson(output);
        else {
          printTable(
            ["id", "name", "prefix", "permissions"],
            [[row.id, row.name, row.key_prefix, row.permissions.join(",")]],
          );
          process.stdout.write(`API key (store securely, shown once): ${generated.key}\n`);
        }
      } finally {
        await database.close();
      }
    });

  keys
    .command("list")
    .description("List API keys (hashes are never shown)")
    .option("--json", "print JSON")
    .action(async (options: { json?: boolean }) => {
      const database = openDatabase();
      try {
        const tenant = await getDefaultTenant(database);
        const rows = await listApiKeys(database, tenant.id);
        const items = rows.map((row) => ({
          id: row.id,
          name: row.name,
          keyPrefix: row.key_prefix,
          permissions: row.permissions,
          status: row.status,
          createdAt: row.created_at.toISOString(),
          revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
        }));
        if (options.json) printJson(items);
        else {
          printTable(
            ["id", "name", "prefix", "permissions", "status"],
            items.map((item) => [item.id, item.name, item.keyPrefix, item.permissions.join(","), item.status]),
          );
        }
      } finally {
        await database.close();
      }
    });

  keys
    .command("rotate <keyId>")
    .description("Rotate an active API key, returning the replacement key once")
    .option("--name <name>", "name for the replacement key")
    .option("--permissions <list>", "comma-separated permissions (defaults to the existing key)")
    .option("--json", "print JSON")
    .action(
      async (
        keyId: string,
        options: { name?: string; permissions?: string; json?: boolean },
      ) => {
        const database = openDatabase();
        try {
          const tenant = await getDefaultTenant(database);
          const generated = generateApiKey();
          const permissions = options.permissions
            ?.split(",")
            .map((permission) => permission.trim())
            .filter(Boolean);
          const rotated = await rotateApiKey(database, {
            tenantId: tenant.id,
            keyId,
            name: options.name ?? `rotated-${generated.keyPrefix}`,
            keyPrefix: generated.keyPrefix,
            keyHash: generated.keyHash,
            permissions: permissions && permissions.length > 0 ? permissions : undefined,
          });
          if (!rotated) {
            throw new MuxFlowError(
              "API_KEY_NOT_FOUND",
              `active API key ${keyId} was not found`,
            );
          }
          const output = {
            id: rotated.replacement.id,
            name: rotated.replacement.name,
            keyPrefix: rotated.replacement.key_prefix,
            permissions: rotated.replacement.permissions,
            rotatedFrom: rotated.previous.id,
            revokedKeyId: rotated.previous.id,
            apiKey: generated.key,
          };
          if (options.json) printJson(output);
          else {
            printTable(
              ["id", "name", "prefix", "permissions", "rotated_from"],
              [[
                rotated.replacement.id,
                rotated.replacement.name,
                rotated.replacement.key_prefix,
                rotated.replacement.permissions.join(","),
                rotated.previous.id,
              ]],
            );
            process.stdout.write(`API key (store securely, shown once): ${generated.key}\n`);
          }
        } finally {
          await database.close();
        }
      },
    );

  keys
    .command("revoke <keyId>")
    .description("Revoke an API key")
    .option("--json", "print JSON")
    .action(async (keyId: string, options: { json?: boolean }) => {
      const database = openDatabase();
      try {
        const tenant = await getDefaultTenant(database);
        const row = await revokeApiKey(database, tenant.id, keyId);
        if (!row) throw new MuxFlowError("API_KEY_NOT_FOUND", `API key ${keyId} was not found`);
        if (options.json) printJson(row);
        else process.stdout.write(`revoked API key ${row.id}\n`);
      } finally {
        await database.close();
      }
    });

  const webhook = program.command("webhook").description("Manage webhook endpoints and deliveries");
  webhook
    .command("create <url>")
    .description("Register a webhook endpoint (secret is printed once)")
    .option("--description <text>", "endpoint description")
    .option("--event-types <list>", "comma-separated event types", "payment.confirmed")
    .option("--json", "print JSON")
    .action(
      async (
        url: string,
        options: { description?: string; eventTypes: string; json?: boolean },
      ) => {
        const { database, env } = await openRuntime();
        try {
          const service = webhookServiceFromEnv(database, env);
          if (!service) {
            throw new MuxFlowError(
              "WEBHOOK_SECRET_UNAVAILABLE",
              "MUXFLOW_ENCRYPTION_KEY is required to store webhook signing secrets",
            );
          }
          const runtimeTenant = await getDefaultTenant(database);
          const result = await service.createEndpoint({
            tenantId: runtimeTenant.id,
            url,
            description: options.description ?? null,
            eventTypes: options.eventTypes
              .split(",")
              .map((item) => item.trim())
              .filter(Boolean),
          });
          if (options.json) printJson(result);
          else {
            printTable(
              ["id", "url", "status", "secret_last4"],
              [[result.endpoint.id, result.endpoint.url, result.endpoint.status, result.endpoint.secretLast4]],
            );
            process.stdout.write(`webhook signing secret (shown once): ${result.secret}\n`);
          }
        } finally {
          await database.close();
        }
      },
    );

  webhook
    .command("list")
    .description("List webhook endpoints")
    .option("--json", "print JSON")
    .action(async (options: { json?: boolean }) => {
      const { database, env } = await openRuntime();
      try {
        const service = webhookServiceFromEnv(database, env);
        if (!service) {
          throw new MuxFlowError("WEBHOOK_SECRET_UNAVAILABLE", "MUXFLOW_ENCRYPTION_KEY is required");
        }
        const tenant = await getDefaultTenant(database);
        const endpoints = await service.listEndpoints(tenant.id);
        if (options.json) printJson(endpoints);
        else {
          printTable(
            ["id", "url", "status", "last4"],
            endpoints.map((endpoint) => [endpoint.id, endpoint.url, endpoint.status, endpoint.secretLast4]),
          );
        }
      } finally {
        await database.close();
      }
    });

  webhook
    .command("deliveries <endpointId>")
    .description("Show delivery history for an endpoint")
    .option("--limit <n>", "limit", (value) => Number(value), 100)
    .option("--json", "print JSON")
    .action(async (endpointId: string, options: { limit: number; json?: boolean }) => {
      const { database, env } = await openRuntime();
      try {
        const service = webhookServiceFromEnv(database, env);
        if (!service) {
          throw new MuxFlowError("WEBHOOK_SECRET_UNAVAILABLE", "MUXFLOW_ENCRYPTION_KEY is required");
        }
        const tenant = await getDefaultTenant(database);
        const deliveries = await service.getDeliveries(tenant.id, endpointId, options.limit);
        if (options.json) printJson(deliveries);
        else {
          printTable(
            ["id", "payment", "event", "status", "attempts", "last_error"],
            deliveries.map((delivery) => [
              delivery.id,
              delivery.paymentId,
              delivery.eventId,
              delivery.status,
              delivery.attempts,
              delivery.lastError,
            ]),
          );
        }
      } finally {
        await database.close();
      }
    });

  webhook
    .command("revoke <endpointId>")
    .description("Revoke a webhook endpoint")
    .option("--json", "print JSON")
    .action(async (endpointId: string, options: { json?: boolean }) => {
      const { database, env } = await openRuntime();
      try {
        const service = webhookServiceFromEnv(database, env);
        if (!service) {
          throw new MuxFlowError("WEBHOOK_SECRET_UNAVAILABLE", "MUXFLOW_ENCRYPTION_KEY is required");
        }
        const tenant = await getDefaultTenant(database);
        const endpoint = await service.revokeEndpoint(tenant.id, endpointId);
        if (options.json) printJson(endpoint);
        else process.stdout.write(`revoked webhook endpoint ${endpoint.id}\n`);
      } finally {
        await database.close();
      }
    });

  program
    .command("backup")
    .description("Create a logical JSON backup of the MUXFLOW database")
    .requiredOption("--out <file>", "output file")
    .action(async (options: { out: string }) => {
      const database = openDatabase();
      try {
        const result = await createLogicalBackup(database, options.out);
        printJson(result);
      } finally {
        await database.close();
      }
    });

  program
    .command("restore")
    .description("Restore a logical JSON backup")
    .requiredOption("--in <file>", "input backup file")
    .action(async (options: { in: string }) => {
      const database = openDatabase();
      try {
        const result = await restoreLogicalBackup(database, options.in);
        printJson(result);
      } finally {
        await database.close();
      }
    });

  program
    .command("config")
    .description("Print the validated runtime configuration with secrets redacted")
    .action(() => {
      const env = envFromProcess();
      printJson({
        ...env,
        MUXFLOW_DATABASE_URL: redactDatabaseUrl(env.MUXFLOW_DATABASE_URL),
        MUXFLOW_API_KEY: env.MUXFLOW_API_KEY ? "<redacted>" : undefined,
        MUXFLOW_METRICS_TOKEN: env.MUXFLOW_METRICS_TOKEN ? "<redacted>" : undefined,
        MUXFLOW_ENCRYPTION_KEY: env.MUXFLOW_ENCRYPTION_KEY ? "<redacted>" : undefined,
      });
    });

  const asset = program
    .command("asset")
    .description("Verify the configured Stellar Asset Contract against live RPC");

  asset
    .command("verify")
    .description("Verify the configured asset contract is a live Stellar Asset Contract")
    .option("--json", "print JSON")
    .action(async (options: { json?: boolean }) => {
      const { database, env, runtime } = await openRuntime();
      try {
        if (runtime.asset.contractId !== runtime.destinationContractId) {
          throw new MuxFlowError(
            "UNSUPPORTED_PAYMENT_PATH",
            "SAC-only MUXFLOW requires MUXFLOW_DESTINATION_CONTRACT_ID to equal MUXFLOW_ASSET_CONTRACT_ID",
            {
              details: {
                assetContractId: runtime.asset.contractId,
                destinationContractId: runtime.destinationContractId,
              },
            },
          );
        }
        const rpc = new StellarRpcClient({
          rpcUrl: runtime.network.rpcUrl,
          expectedPassphrase: runtime.network.passphrase,
          minimumProtocolVersion: runtime.network.minimumProtocolVersion,
          requestTimeoutMs: env.MUXFLOW_RPC_TIMEOUT_MS,
          allowHttp: env.MUXFLOW_RPC_ALLOW_HTTP,
        });
        const compatibility = await rpc.verifyCompatibility();
        const sac = await rpc.verifySacContract(runtime.asset.contractId);
        if (!sac.isSac) {
          throw new MuxFlowError(
            "UNSUPPORTED_PAYMENT_PATH",
            `contract ${runtime.asset.contractId} is ${sac.executableType}, not a Stellar Asset Contract`,
            { details: { contractId: runtime.asset.contractId, executableType: sac.executableType } },
          );
        }
        const result = {
          verified: true,
          assetCode: runtime.asset.code,
          assetIssuer: runtime.asset.issuer,
          assetContractId: runtime.asset.contractId,
          destinationContractId: runtime.destinationContractId,
          sep0011Asset: runtime.asset.sep0011Asset,
          decimals: runtime.asset.decimals,
          rpcCompatibility: compatibility,
          contract: sac,
        };
        if (options.json) printJson(result);
        else {
          printTable(
            ["check", "value"],
            [
              ["asset", `${runtime.asset.code}${runtime.asset.issuer ? `:${runtime.asset.issuer}` : ""}`],
              ["contract", runtime.asset.contractId],
              ["destination_contract", runtime.destinationContractId],
              ["executable", sac.executableType],
              ["protocol", String(compatibility.protocolVersion)],
              ["passphrase", compatibility.passphrase],
              ["status", "verified"],
            ],
          );
        }
      } finally {
        await database.close();
      }
    });
}
