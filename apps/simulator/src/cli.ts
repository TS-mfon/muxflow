#!/usr/bin/env node
import "dotenv/config";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  runChaosSimulation,
  runLocalSimulation,
  runTestnetSimulation,
  type SimulationReport,
} from "./index.js";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      customers: { type: "string", default: "100" },
      network: { type: "string", default: "local" },
      chaos: { type: "boolean", default: false },
      "keep-database": { type: "boolean", default: false },
      "admin-database-url": { type: "string" },
      "database-url": { type: "string" },
      "report-out": { type: "string" },
      shuffle: { type: "boolean", default: false },
      "replay-after-restart": { type: "boolean", default: false },
      "webhook-failures": { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const command = positionals[0] ?? "simulate";
  const customers = Number(values.customers);
  if (!Number.isInteger(customers) || customers < 1) {
    throw new Error("--customers must be a positive integer");
  }
  const options = {
    customers,
    keepDatabase: Boolean(values["keep-database"]),
    adminDatabaseUrl: values["admin-database-url"],
    databaseUrl: values["database-url"],
    reportPath: values["report-out"],
    shuffle: Boolean(values.shuffle),
    replayAfterRestart: Boolean(values["replay-after-restart"]),
    webhookFailures: values["webhook-failures"] ? Number(values["webhook-failures"]) : undefined,
  };

  let report: SimulationReport;
  if (command === "chaos" || values.chaos) {
    report = await runChaosSimulation(options);
  } else if (values.network === "testnet" || command === "testnet") {
    report = await runTestnetSimulation(options);
  } else {
    report = await runLocalSimulation(options);
  }

  const output = `${JSON.stringify(report, null, 2)}\n`;
  if (values["report-out"]) {
    await writeFile(values["report-out"], output, "utf8");
  }
  if (values.json || !values["report-out"]) {
    process.stdout.write(output);
  } else {
    process.stdout.write(`simulation report written to ${values["report-out"]}\n`);
  }
  if (report.status === "FAIL") process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
