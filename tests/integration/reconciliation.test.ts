import { describe, expect, it } from "vitest";
import { CustomerRegistry } from "@muxflow/customer-registry";
import {
  ensureCheckpoint,
  markCheckpointGap,
  updateCheckpointHealth,
} from "@muxflow/database";
import { PaymentEngine } from "@muxflow/payment-engine";
import { ReconciliationEngine } from "@muxflow/reconciliation";
import { WebhookDeliveryWorker, WebhookService } from "@muxflow/webhooks";
import { buildSacTransferEvent } from "@muxflow/simulator";
import {
  bootstrapTestRuntime,
  createTestCustomers,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

const SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";

async function setup(database: Parameters<typeof bootstrapTestRuntime>[0], options?: { webhooks?: boolean }) {
  const env = testEnv("postgres://unused");
  const runtime = await bootstrapTestRuntime(database, env);
  const registry = new CustomerRegistry({ database, runtime });
  const customers = await createTestCustomers(registry, 2);
  const webhookService = options?.webhooks
    ? new WebhookService({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
        urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
      })
    : undefined;
  const engine = new PaymentEngine({
    database,
    config: {
      tenantId: runtime.tenantId,
      networkId: runtime.network.id,
      assetId: runtime.asset.id,
      assetCode: runtime.asset.code,
      assetContractId: runtime.asset.contractId,
      destinationContractId: runtime.destinationContractId,
      assetDecimals: runtime.asset.decimals,
      expectedAsset: runtime.asset.sep0011Asset,
      webhookService,
    },
  });
  const reconciliation = new ReconciliationEngine({
    database,
    config: {
      tenantId: runtime.tenantId,
      networkId: runtime.network.id,
      assetContractId: runtime.asset.contractId,
      destinationContractId: runtime.destinationContractId,
      lagThresholdLedgers: 100,
    },
  });
  return { env, runtime, registry, customers, webhookService, engine, reconciliation };
}

function makeEvent(input: {
  eventId: string;
  ledger: number;
  muxedId: bigint;
  amount?: bigint;
  contractId: string;
  destinationContractId: string;
  asset: string;
  txHash?: string;
}) {
  return buildSacTransferEvent({
    eventId: input.eventId,
    contractId: input.contractId,
    fromAddress: SOURCE,
    toContractId: input.destinationContractId,
    asset: input.asset,
    amount: input.amount ?? 1_000_000n,
    muxedId: input.muxedId,
    ledger: input.ledger,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    txHash: input.txHash,
  });
}

async function withTriggerDisabled<T>(
  database: Parameters<typeof bootstrapTestRuntime>[0],
  table: string,
  trigger: string,
  callback: () => Promise<T>,
): Promise<T> {
  await database.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
  try {
    return await callback();
  } finally {
    await database.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
  }
}

describe("reconciliation integration", () => {
  it("passes on a clean ledger and records a durable run", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine, reconciliation } = await setup(database);
      const event = makeEvent({
        eventId: "clean-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        contractId: runtime.asset.contractId,
        destinationContractId: runtime.destinationContractId,
        asset: runtime.asset.sep0011Asset,
      });
      const result = await engine.processEvent(event, {
        status: "SUCCESS",
        ledger: 1001,
        verifiedAt: new Date().toISOString(),
      });
      expect(result.status).toBe("processed");

      const report = await reconciliation.run({ createdBy: "test" });
      expect(report.status).toBe("passed");
      expect(report.summary.passed).toBe(true);
      expect(report.summary.issues.unresolved).toBe(0);
      expect(report.summary.counts.payments).toBe(1);
      expect(report.summary.counts.ledgerEntries).toBe(1);
      expect(report.issues).toEqual([]);

      const latest = await reconciliation.latest();
      expect(latest?.id).toBe(report.id);
      expect(latest?.status).toBe("passed");
    });
  });

  it("detects a missing ledger entry for an attributed payment", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine, reconciliation } = await setup(database);
      const event = makeEvent({
        eventId: "missing-ledger-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        contractId: runtime.asset.contractId,
        destinationContractId: runtime.destinationContractId,
        asset: runtime.asset.sep0011Asset,
      });
      await engine.processEvent(event, { status: "SUCCESS", ledger: 1001 });
      await withTriggerDisabled(database, "ledger_entries", "ledger_entries_append_only", async () => {
        await database.query("DELETE FROM ledger_entries");
      });

      const report = await reconciliation.run();
      expect(report.status).toBe("failed");
      expect(report.summary.passed).toBe(false);
      expect(report.summary.issues.unresolved).toBeGreaterThan(0);
      expect(report.issues.some((issue) => issue.type === "missing_ledger_entry" && issue.severity === "critical")).toBe(true);
    });
  });

  it("detects an amount mismatch between payment and ledger entry", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine, reconciliation } = await setup(database);
      const event = makeEvent({
        eventId: "amount-mismatch-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        contractId: runtime.asset.contractId,
        destinationContractId: runtime.destinationContractId,
        asset: runtime.asset.sep0011Asset,
      });
      await engine.processEvent(event, { status: "SUCCESS", ledger: 1001 });
      await withTriggerDisabled(database, "ledger_entries", "ledger_entries_append_only", async () => {
        await database.query("UPDATE ledger_entries SET amount_raw = amount_raw + 1");
      });

      const report = await reconciliation.run();
      expect(report.status).toBe("failed");
      expect(report.issues.some((issue) => issue.type === "amount_mismatch" && issue.severity === "critical")).toBe(true);
    });
  });

  it("detects an attribution integrity error when a payment is reassigned", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine, reconciliation } = await setup(database);
      const event = makeEvent({
        eventId: "reassigned-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        contractId: runtime.asset.contractId,
        destinationContractId: runtime.destinationContractId,
        asset: runtime.asset.sep0011Asset,
      });
      await engine.processEvent(event, { status: "SUCCESS", ledger: 1001 });
      await withTriggerDisabled(database, "payments", "payments_financial_immutability", async () => {
        await database.query("UPDATE payments SET customer_id = $1", [customers[1]!.id]);
      });

      const report = await reconciliation.run();
      expect(report.status).toBe("failed");
      expect(report.issues.some((issue) => issue.type === "attribution_integrity_error" && issue.severity === "critical")).toBe(true);
    });
  });

  it("reports unmatched payments as informational without failing reconciliation", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, engine, reconciliation } = await setup(database);
      const event = makeEvent({
        eventId: "unknown-id-1",
        ledger: 1001,
        muxedId: 9_999_999n,
        contractId: runtime.asset.contractId,
        destinationContractId: runtime.destinationContractId,
        asset: runtime.asset.sep0011Asset,
      });
      const result = await engine.processEvent(event, { status: "SUCCESS", ledger: 1001 });
      expect(result.status).toBe("unmatched");

      const report = await reconciliation.run();
      expect(report.status).toBe("passed");
      expect(report.summary.unmatchedPayments).toBe(1);
      expect(report.summary.issues.info).toBe(1);
      expect(report.summary.issues.unresolved).toBe(0);
      expect(report.issues.some((issue) => issue.type === "unmatched_payment" && issue.severity === "info")).toBe(true);
    });
  });

  it("reports rejected events as informational and counts them", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine, reconciliation } = await setup(database);
      const event = makeEvent({
        eventId: "failed-tx-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        contractId: runtime.asset.contractId,
        destinationContractId: runtime.destinationContractId,
        asset: runtime.asset.sep0011Asset,
      });
      const result = await engine.processEvent(event, { status: "FAILED", ledger: 1001 });
      expect(result.status).toBe("rejected");

      const report = await reconciliation.run();
      expect(report.status).toBe("passed");
      expect(report.summary.rejectedEvents).toBe(1);
      const summary = report.issues.find((issue) => issue.type === "rejected_transfer_summary");
      expect(summary?.severity).toBe("info");
      expect(summary?.details.total).toBe(1);
    });
  });

  it("aggregates rejected events into one bounded informational issue", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, engine, reconciliation } = await setup(database);
      for (let index = 0; index < 25; index += 1) {
        await engine.processEvent(
          makeEvent({
            eventId: `rejected-summary-${index}`,
            ledger: 2000 + index,
            muxedId: null,
            contractId: runtime.asset.contractId,
            destinationContractId: runtime.destinationContractId,
            asset: runtime.asset.sep0011Asset,
          }),
          { status: "SUCCESS", ledger: 2000 + index },
        );
      }

      const report = await reconciliation.run();
      const summaryIssues = report.issues.filter((issue) => issue.type === "rejected_transfer_summary");
      expect(summaryIssues).toHaveLength(1);
      expect(report.summary.rejectedEvents).toBe(25);
      expect(summaryIssues[0]?.details.total).toBe(25);
      expect(report.issues.length).toBeLessThanOrEqual(2);
    });
  });

  it("detects an undelivered webhook and passes once delivered", async () => {
    await withTestDatabase(async (database) => {
      const { env, runtime, customers, webhookService, engine, reconciliation } = await setup(database, {
        webhooks: true,
      });
      await webhookService!.createEndpoint({
        tenantId: runtime.tenantId,
        url: "https://127.0.0.1:8443/hook",
      });
      const event = makeEvent({
        eventId: "webhook-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        contractId: runtime.asset.contractId,
        destinationContractId: runtime.destinationContractId,
        asset: runtime.asset.sep0011Asset,
      });
      await engine.processEvent(event, { status: "SUCCESS", ledger: 1001 });

      const before = await reconciliation.run();
      expect(before.status).toBe("failed");
      expect(before.issues.some((issue) => issue.type === "webhook_not_delivered" && issue.severity === "warning")).toBe(true);

      const worker = new WebhookDeliveryWorker({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
        workerId: "recon-test-worker",
        urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
        fetchImpl: async () => new Response("ok", { status: 200 }),
      });
      const delivered = await worker.processBatch();
      expect(delivered.delivered).toBe(1);

      const after = await reconciliation.run();
      expect(after.status).toBe("passed");
      expect(after.summary.issues.unresolved).toBe(0);
    });
  });

  it("detects a checkpoint gap and indexer lag", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, reconciliation } = await setup(database);
      const checkpoint = await ensureCheckpoint(database, {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        contractId: runtime.asset.contractId,
      });
      await updateCheckpointHealth(database, {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        contractId: runtime.asset.contractId,
        lastSeenLedger: Number(checkpoint.last_committed_ledger) + 500,
        lastError: null,
      });
      await markCheckpointGap(database, {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        contractId: runtime.asset.contractId,
        details: { reason: "test gap" },
      });

      const report = await reconciliation.run();
      expect(report.status).toBe("failed");
      expect(report.issues.some((issue) => issue.type === "checkpoint_gap" && issue.severity === "critical")).toBe(true);
      expect(report.issues.some((issue) => issue.type === "indexer_lag" && issue.severity === "warning")).toBe(true);
    });
  });

  it("is read-only by default and never mutates financial rows", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine, reconciliation } = await setup(database);
      const event = makeEvent({
        eventId: "readonly-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        contractId: runtime.asset.contractId,
        destinationContractId: runtime.destinationContractId,
        asset: runtime.asset.sep0011Asset,
      });
      await engine.processEvent(event, { status: "SUCCESS", ledger: 1001 });
      await withTriggerDisabled(database, "ledger_entries", "ledger_entries_append_only", async () => {
        await database.query("UPDATE ledger_entries SET amount_raw = amount_raw + 1");
      });

      const snapshot = async () => ({
        payments: (await database.query("SELECT id, amount_raw, customer_id, payment_status, attribution_status, accounting_status FROM payments ORDER BY id")).rows,
        ledger: (await database.query("SELECT id, amount_raw, customer_id, entry_type FROM ledger_entries ORDER BY id")).rows,
        customers: (await database.query("SELECT id, external_id, status FROM customers ORDER BY id")).rows,
      });

      const before = await snapshot();
      const first = await reconciliation.run();
      const second = await reconciliation.run();
      const after = await snapshot();

      expect(after).toEqual(before);
      expect(first.status).toBe("failed");
      expect(second.id).not.toBe(first.id);
      const runs = await database.query<{ count: number }>("SELECT count(*)::int AS count FROM reconciliation_runs");
      expect(runs.rows[0]?.count).toBe(2);
    });
  });
});
