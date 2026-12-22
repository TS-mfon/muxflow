#!/usr/bin/env node
import { Command } from "commander";
import { MuxFlowError } from "@muxflow/core";
import { registerCustomerCommands } from "./commands/customers.js";
import { registerOperationCommands } from "./commands/operations.js";
import { registerRuntimeCommands } from "./commands/runtime.js";
import { registerSimulationCommands } from "./commands/simulation.js";

const program = new Command();
program
  .name("muxflow")
  .description("Self-hosted Stellar payment attribution and reconciliation infrastructure")
  .version("0.1.0")
  .showHelpAfterError();

registerCustomerCommands(program);
registerOperationCommands(program);
registerRuntimeCommands(program);
registerSimulationCommands(program);

program.parseAsync(process.argv).catch((error: unknown) => {
  if (error instanceof MuxFlowError) {
    process.stderr.write(`MUXFLOW error [${error.code}]: ${error.message}\n`);
    if (error.details) process.stderr.write(`${JSON.stringify(error.details, null, 2)}\n`);
  } else if (error instanceof Error) {
    process.stderr.write(`error: ${error.message}\n`);
  } else {
    process.stderr.write(`error: ${String(error)}\n`);
  }
  process.exitCode = 1;
});
