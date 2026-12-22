import { runLocalSimulation, type SimulationOptions, type SimulationReport } from "./local.js";

export interface ChaosScenarioResult {
  name: string;
  status: "PASS" | "FAIL" | "BLOCKED";
  detail: string;
}

export interface ChaosReport extends SimulationReport {
  chaos: {
    scenarios: ChaosScenarioResult[];
  };
}

export async function runChaosSimulation(
  options: SimulationOptions = {},
): Promise<ChaosReport> {
  const local = await runLocalSimulation({
    ...options,
    shuffle: true,
    replayAfterRestart: true,
    webhookFailures: options.webhookFailures ?? 5,
  });
  const scenarios: ChaosScenarioResult[] = [
    {
      name: "out_of_order_and_duplicate_replay",
      status: local.assertions.failed === 0 ? "PASS" : "FAIL",
      detail: "events shuffled, replayed after engine restart and replayed within the original batch",
    },
    {
      name: "webhook_transient_failures_and_retries",
      status:
        local.webhooks.delivered === local.payments.valid_submitted && local.webhooks.failed === 0
          ? "PASS"
          : "FAIL",
      detail: `delivered=${local.webhooks.delivered} failed=${local.webhooks.failed}`,
    },
    {
      name: "database_integrity_after_faults",
      status:
        (local.extra?.database_integrity as { ok?: boolean } | undefined)?.ok === true
          ? "PASS"
          : "FAIL",
      detail: "database integrity invariants verified after fault injection",
    },
  ];
  const failed = scenarios.some((scenario) => scenario.status === "FAIL") || local.status === "FAIL";
  return {
    ...local,
    scenario: `chaos-${local.scenario}`,
    mode: "chaos",
    status: failed ? "FAIL" : local.status,
    chaos: { scenarios },
  };
}
