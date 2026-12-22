import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  runChaosSimulation,
  runLocalSimulation,
  runTestnetSimulation,
} from "@muxflow/simulator";
import { testAdminDatabaseUrl } from "../helpers/db.js";

const execFileAsync = promisify(execFile);

describe("simulator end-to-end", () => {
  it("runs the mandatory 100-customer / 300-payment local scenario and passes every assertion", async () => {
    const report = await runLocalSimulation({
      customers: 100,
      adminDatabaseUrl: testAdminDatabaseUrl(),
    });

    expect(report.status).toBe("PASS");
    expect(report.mode).toBe("local");
    expect(report.scenario).toBe("100-customer-payment-attribution");
    expect(report.customers).toEqual({ created: 100, unique_ids: 100, unique_addresses: 100 });
    expect(report.payments).toEqual({
      valid_submitted: 300,
      valid_discovered: 300,
      valid_attributed: 300,
      duplicate_events: 30,
      duplicate_credits: 0,
      unmatched: 10,
      invalid_rejected: 30,
    });
    expect(report.accounting).toEqual({
      expected_credits: 300,
      actual_credits: 300,
      amount_mismatches: 0,
      duplicate_ledger_entries: 0,
    });
    expect(report.reconciliation).toEqual({ passed: true, unresolved_issues: 0 });
    expect(report.webhooks).toEqual({ delivered: 300, failed: 0 });
    expect(report.assertions.failed).toBe(0);
    expect(report.assertions.passed).toBeGreaterThanOrEqual(111);
    expect(report.input_totals).toEqual({
      customers: 100,
      valid: 300,
      duplicates: 30,
      unknown: 10,
      nonMuxed: 10,
      wrongAsset: 10,
      malformed: 10,
      totalInputs: 370,
    });
    expect(report.webhook_validation).toEqual({
      receiver_received: 300,
      valid_signatures: 300,
      payload_mismatches: 0,
    });
  }, 120_000);

  it("writes a machine-readable report through the simulator CLI", async () => {
    const workdir = await mkdtemp(path.join(tmpdir(), "muxflow-sim-cli-"));
    const reportPath = path.join(workdir, "report.json");
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          "apps/simulator/dist/cli.js",
          "--customers",
          "10",
          "--report-out",
          reportPath,
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            MUXFLOW_SIM_ADMIN_DATABASE_URL: testAdminDatabaseUrl(),
          },
          timeout: 120_000,
        },
      );
      expect(stdout).toContain(reportPath);
      const report = JSON.parse(await readFile(reportPath, "utf8")) as {
        status: string;
        customers: { created: number };
        payments: { valid_submitted: number; duplicate_credits: number };
        assertions: { failed: number };
      };
      expect(report.status).toBe("PASS");
      expect(report.customers.created).toBe(10);
      expect(report.payments.valid_submitted).toBe(30);
      expect(report.payments.duplicate_credits).toBe(0);
      expect(report.assertions.failed).toBe(0);
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  }, 120_000);

  it("recovers from shuffled replay and injected webhook failures in chaos mode", async () => {
    const report = await runChaosSimulation({
      customers: 25,
      adminDatabaseUrl: testAdminDatabaseUrl(),
      webhookFailures: 5,
      replayAfterRestart: true,
      shuffle: true,
    });

    expect(report.status).toBe("PASS");
    expect(report.mode).toBe("chaos");
    expect(report.payments.valid_submitted).toBe(75);
    expect(report.payments.duplicate_credits).toBe(0);
    expect(report.accounting.actual_credits).toBe(75);
    expect(report.webhooks).toEqual({ delivered: 75, failed: 0 });
    expect(report.chaos.scenarios.every((scenario) => scenario.status === "PASS")).toBe(true);
    expect(report.extra?.webhook_attempt_failures).toBe(5);
    expect(report.assertions.failed).toBe(0);
  }, 120_000);

  it("reports BLOCKED, never PASS, when testnet RPC is unreachable", async () => {
    const previousRpcUrl = process.env.MUXFLOW_TESTNET_RPC_URL;
    const previousSecret = process.env.MUXFLOW_TESTNET_SECRET;
    process.env.MUXFLOW_TESTNET_RPC_URL = "https://127.0.0.1:1";
    delete process.env.MUXFLOW_TESTNET_SECRET;
    try {
      const report = await runTestnetSimulation({ customers: 3 });
      expect(report.status).toBe("BLOCKED");
      expect(report.mode).toBe("testnet");
      expect(report.payments.valid_submitted).toBe(0);
      expect(String(report.extra?.reason)).toContain("RPC compatibility check failed");
      expect(String(report.extra?.note)).toContain("never reports PASS");

      process.env.MUXFLOW_TESTNET_RPC_URL = "http://127.0.0.1:1";
      const insecure = await runTestnetSimulation({ customers: 3 });
      expect(insecure.status).toBe("BLOCKED");
      expect(String(insecure.extra?.reason)).toContain("RPC client configuration failed");
    } finally {
      if (previousRpcUrl === undefined) delete process.env.MUXFLOW_TESTNET_RPC_URL;
      else process.env.MUXFLOW_TESTNET_RPC_URL = previousRpcUrl;
      if (previousSecret === undefined) delete process.env.MUXFLOW_TESTNET_SECRET;
      else process.env.MUXFLOW_TESTNET_SECRET = previousSecret;
    }
  }, 60_000);
});
