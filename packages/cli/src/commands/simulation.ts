import { writeFile } from "node:fs/promises";
import { Command } from "commander";
import { MuxFlowError } from "@muxflow/core";
import { Indexer, StellarRpcEventSource } from "@muxflow/indexer";
import {
  runChaosSimulation,
  runLocalSimulation,
  runTestnetSimulation,
  type SimulationOptions,
  type SimulationReport,
} from "@muxflow/simulator";
import { StellarRpcClient } from "@muxflow/stellar";
import {
  openRuntime,
  paymentEngineFromRuntime,
  printJson,
  webhookServiceFromEnv,
} from "../context.js";

interface SimulateCommandOptions {
  customers: string;
  network: string;
  reportOut?: string;
  json?: boolean;
  keepDatabase?: boolean;
  adminDatabaseUrl?: string;
  databaseUrl?: string;
  shuffle?: boolean;
  replayAfterRestart?: boolean;
  webhookFailures?: string;
}

function simulationOptionsFromFlags(options: SimulateCommandOptions): SimulationOptions {
  const customers = Number(options.customers);
  if (!Number.isInteger(customers) || customers < 1) {
    throw new MuxFlowError("INVALID_INPUT", "--customers must be a positive integer");
  }
  const webhookFailures =
    options.webhookFailures === undefined ? undefined : Number(options.webhookFailures);
  if (
    webhookFailures !== undefined &&
    (!Number.isInteger(webhookFailures) || webhookFailures < 0)
  ) {
    throw new MuxFlowError("INVALID_INPUT", "--webhook-failures must be a non-negative integer");
  }
  return {
    customers,
    keepDatabase: Boolean(options.keepDatabase),
    adminDatabaseUrl: options.adminDatabaseUrl,
    databaseUrl: options.databaseUrl,
    reportPath: options.reportOut,
    shuffle: Boolean(options.shuffle),
    replayAfterRestart: Boolean(options.replayAfterRestart),
    webhookFailures,
  };
}

async function emitReport(
  report: SimulationReport,
  options: { reportOut?: string; json?: boolean },
): Promise<void> {
  const output = `${JSON.stringify(report, null, 2)}\n`;
  if (options.reportOut) {
    await writeFile(options.reportOut, output, "utf8");
  }
  if (options.json || !options.reportOut) {
    process.stdout.write(output);
  } else {
    process.stdout.write(`simulation report written to ${options.reportOut}\n`);
  }
  if (report.status === "FAIL") process.exitCode = 1;
}

export function registerSimulationCommands(program: Command): void {
  program
    .command("simulate")
    .description("Run the independent MUXFLOW payment attribution simulator")
    .option("--customers <n>", "number of virtual customers", "100")
    .option("--network <network>", "local or testnet", "local")
    .option("--report-out <file>", "write the JSON report to a file")
    .option("--keep-database", "keep the temporary simulation database")
    .option("--admin-database-url <url>", "PostgreSQL admin URL used to create temporary databases")
    .option("--database-url <url>", "use an existing database instead of creating a temporary one")
    .option("--shuffle", "shuffle generated events before processing")
    .option("--replay-after-restart", "replay processed events after an engine restart")
    .option("--webhook-failures <n>", "inject this many transient webhook failures")
    .option("--json", "print JSON")
    .action(async (options: SimulateCommandOptions) => {
      const simulationOptions = simulationOptionsFromFlags(options);
      const report =
        options.network === "testnet"
          ? await runTestnetSimulation(simulationOptions)
          : await runLocalSimulation(simulationOptions);
      await emitReport(report, options);
    });

  program
    .command("chaos")
    .description("Run fault-injection and duplicate-replay scenarios")
    .option("--scenario <name>", "chaos scenario (all)", "all")
    .option("--customers <n>", "number of virtual customers", "100")
    .option("--report-out <file>", "write the JSON report to a file")
    .option("--keep-database", "keep the temporary simulation database")
    .option("--admin-database-url <url>", "PostgreSQL admin URL used to create temporary databases")
    .option("--database-url <url>", "use an existing database instead of creating a temporary one")
    .option("--webhook-failures <n>", "inject this many transient webhook failures")
    .option("--json", "print JSON")
    .action(
      async (options: SimulateCommandOptions & { scenario: string }) => {
        if (options.scenario !== "all") {
          throw new MuxFlowError(
            "INVALID_INPUT",
            `unsupported chaos scenario ${options.scenario}; supported: all`,
          );
        }
        const simulationOptions = simulationOptionsFromFlags({
          ...options,
          shuffle: true,
          replayAfterRestart: true,
        });
        const report = await runChaosSimulation(simulationOptions);
        await emitReport(report, options);
      },
    );

  program
    .command("replay")
    .description("Replay Stellar SAC events from RPC without advancing the durable checkpoint")
    .requiredOption("--from-ledger <n>", "first ledger to replay")
    .option("--to-ledger <n>", "last ledger to replay")
    .option("--limit <n>", "events per page", (value) => Number(value), 100)
    .option("--max-pages <n>", "maximum pages to read", (value) => Number(value), 1000)
    .option("--json", "print JSON")
    .action(
      async (options: {
        fromLedger: string;
        toLedger?: string;
        limit: number;
        maxPages: number;
        json?: boolean;
      }) => {
        const startLedger = Number(options.fromLedger);
        const endLedger = options.toLedger === undefined ? undefined : Number(options.toLedger);
        if (!Number.isInteger(startLedger) || startLedger < 1) {
          throw new MuxFlowError("INVALID_INPUT", "--from-ledger must be a positive integer");
        }
        if (endLedger !== undefined && (!Number.isInteger(endLedger) || endLedger < startLedger)) {
          throw new MuxFlowError("INVALID_INPUT", "--to-ledger must be >= --from-ledger");
        }
        const { database, env, runtime } = await openRuntime();
        try {
          const webhookService = webhookServiceFromEnv(database, env);
          const paymentEngine = paymentEngineFromRuntime(database, runtime, webhookService);
          const rpcClient = new StellarRpcClient({
            rpcUrl: runtime.network.rpcUrl,
            expectedPassphrase: runtime.network.passphrase,
            minimumProtocolVersion: runtime.network.minimumProtocolVersion,
            requestTimeoutMs: env.MUXFLOW_RPC_TIMEOUT_MS,
            allowHttp: env.MUXFLOW_RPC_ALLOW_HTTP,
          });
          const indexer = new Indexer({
            database,
            rpc: new StellarRpcEventSource(rpcClient),
            config: {
              tenantId: runtime.tenantId,
              networkId: runtime.network.id,
              expectedPassphrase: runtime.network.passphrase,
              minimumProtocolVersion: runtime.network.minimumProtocolVersion,
              assetContractId: runtime.asset.contractId,
              destinationContractId: runtime.destinationContractId,
              assetId: runtime.asset.id,
              assetCode: runtime.asset.code,
              assetDecimals: runtime.asset.decimals,
              expectedAsset: runtime.asset.sep0011Asset,
              paymentEngine,
            },
          });
          const summary = await indexer.replayRange({
            startLedger,
            endLedger,
            limit: options.limit,
            maxPages: options.maxPages,
          });
          printJson(summary);
        } finally {
          await database.close();
        }
      },
    );
}
