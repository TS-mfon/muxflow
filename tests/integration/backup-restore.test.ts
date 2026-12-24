import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CustomerRegistry } from "@muxflow/customer-registry";
import {
  advanceCheckpoint,
  ensureCheckpoint,
} from "@muxflow/database";
import { PaymentEngine } from "@muxflow/payment-engine";
import { ReconciliationEngine } from "@muxflow/reconciliation";
import {
  createLogicalBackup,
  restoreLogicalBackup,
  verifyDatabaseIntegrity,
} from "@muxflow/recovery";
import { buildSacTransferEvent } from "@muxflow/simulator";
import {
  bootstrapTestRuntime,
  createTestCustomers,
  createTestDatabase,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

const SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";

async function seed(database: Parameters<typeof bootstrapTestRuntime>[0]) {
  const env = testEnv("postgres://unused");
  const runtime = await bootstrapTestRuntime(database, env);
  const registry = new CustomerRegistry({ database, runtime });
  const customers = await createTestCustomers(registry, 3);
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
    },
  });
  const attributed = buildSacTransferEvent({
    eventId: "backup-pay-1",
    contractId: runtime.asset.contractId,
    fromAddress: SOURCE,
    toContractId: runtime.destinationContractId,
    asset: runtime.asset.sep0011Asset,
    amount: 7_000_000n,
    muxedId: BigInt(customers[0]!.destination.muxedId),
    ledger: 1001,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
  });
  await engine.processEvent(attributed, { status: "SUCCESS", ledger: 1001 });

  const unmatched = buildSacTransferEvent({
    eventId: "backup-pay-2",
    contractId: runtime.asset.contractId,
    fromAddress: SOURCE,
    toContractId: runtime.destinationContractId,
    asset: runtime.asset.sep0011Asset,
    amount: 500_000n,
    muxedId: 424242n,
    ledger: 1002,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
  });
  await engine.processEvent(unmatched, { status: "SUCCESS", ledger: 1002 });

  await ensureCheckpoint(database, {
    tenantId: runtime.tenantId,
    networkId: runtime.network.id,
    contractId: runtime.asset.contractId,
  });
  await advanceCheckpoint(database, {
    tenantId: runtime.tenantId,
    networkId: runtime.network.id,
    contractId: runtime.asset.contractId,
    rpcCursor: "cursor-1002",
    lastCommittedLedger: 1002,
    lastCommittedEventId: "backup-pay-2",
  });

  const reconciliation = new ReconciliationEngine({
    database,
    config: {
      tenantId: runtime.tenantId,
      networkId: runtime.network.id,
      assetContractId: runtime.asset.contractId,
      destinationContractId: runtime.destinationContractId,
    },
  });
  const report = await reconciliation.run({ createdBy: "backup-test" });
  return { runtime, customers, report };
}

const COMPARED_TABLES = [
  "tenants",
  "networks",
  "assets",
  "customers",
  "deposit_destinations",
  "chain_events",
  "payments",
  "ledger_entries",
  "checkpoints",
  "reconciliation_runs",
  "reconciliation_issues",
] as const;

describe("backup and restore integration", () => {
  it("creates a checksummed backup and restores identical financial state", async () => {
    const workdir = await mkdtemp(path.join(tmpdir(), "muxflow-backup-"));
    const backupPath = path.join(workdir, "backup.jsonl");
    try {
      await withTestDatabase(async (sourceDatabase) => {
        const { report } = await seed(sourceDatabase);
        expect(report.status).toBe("passed");

        const backup = await createLogicalBackup(sourceDatabase, backupPath);
        expect(backup.rowCounts.customers).toBe(3);
        expect(backup.rowCounts.payments).toBe(2);
        expect(backup.rowCounts.ledger_entries).toBe(1);
        expect(backup.rowCounts.checkpoints).toBe(1);

        const content = await readFile(backupPath, "utf8");
        const actualHash = createHash("sha256").update(content, "utf8").digest("hex");
        expect(actualHash).toBe(backup.checksum);
        const checksumFile = await readFile(`${backupPath}.sha256`, "utf8");
        expect(checksumFile).toContain(backup.checksum);

        const target = await createTestDatabase();
        try {
          const restored = await restoreLogicalBackup(target.database, backupPath);
          expect(restored.checksumVerified).toBe(true);
          expect(restored.restoredTables).toBeGreaterThan(0);
          expect(restored.restoredRows).toBe(
            Object.values(backup.rowCounts).reduce((sum, count) => sum + count, 0),
          );

          for (const table of COMPARED_TABLES) {
            const sourceRows = await sourceDatabase.query(`SELECT * FROM ${table} ORDER BY 1`);
            const targetRows = await target.database.query(`SELECT * FROM ${table} ORDER BY 1`);
            expect(targetRows.rows, `table ${table}`).toEqual(sourceRows.rows);
          }

          const integrity = await verifyDatabaseIntegrity(target.database);
          expect(integrity.ok).toBe(true);
          expect(integrity.checks.every((check) => check.passed)).toBe(true);

          const checkpoint = await target.database.query<{
            rpc_cursor: string;
            last_committed_ledger: string;
          }>("SELECT rpc_cursor, last_committed_ledger FROM checkpoints");
          expect(checkpoint.rows[0]).toEqual({
            rpc_cursor: "cursor-1002",
            last_committed_ledger: "1002",
          });
        } finally {
          await target.drop();
        }
      });
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  it("rejects a tampered backup before modifying the target database", async () => {
    const workdir = await mkdtemp(path.join(tmpdir(), "muxflow-backup-tamper-"));
    const backupPath = path.join(workdir, "backup.jsonl");
    try {
      let sourceChecksum = "";
      await withTestDatabase(async (sourceDatabase) => {
        await seed(sourceDatabase);
        const backup = await createLogicalBackup(sourceDatabase, backupPath);
        sourceChecksum = backup.checksum;
      });

      const content = await readFile(backupPath, "utf8");
      const tampered = content.replace("7000000", "7000001");
      expect(tampered).not.toBe(content);
      await writeFile(backupPath, tampered, "utf8");

      const target = await createTestDatabase();
      try {
        const before = await target.database.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM schema_migrations",
        );
        await expect(restoreLogicalBackup(target.database, backupPath)).rejects.toThrow(
          /checksum mismatch/,
        );
        const after = await target.database.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM schema_migrations",
        );
        expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
        expect(sourceChecksum).toMatch(/^[0-9a-f]{64}$/);
      } finally {
        await target.drop();
      }
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  it("replaces pre-existing target data with the backup contents", async () => {
    const workdir = await mkdtemp(path.join(tmpdir(), "muxflow-backup-replace-"));
    const backupPath = path.join(workdir, "backup.jsonl");
    try {
      await withTestDatabase(async (sourceDatabase) => {
        await seed(sourceDatabase);
        await createLogicalBackup(sourceDatabase, backupPath);
      });

      const target = await createTestDatabase();
      try {
        const env = testEnv("postgres://unused");
        const runtime = await bootstrapTestRuntime(target.database, env);
        const registry = new CustomerRegistry({ database: target.database, runtime });
        await registry.createCustomer({ externalId: "stale_customer" });

        const restored = await restoreLogicalBackup(target.database, backupPath);
        expect(restored.checksumVerified).toBe(true);
        const customers = await target.database.query<{ external_id: string }>(
          "SELECT external_id FROM customers ORDER BY external_id",
        );
        expect(customers.rows.map((row) => row.external_id)).toEqual([
          "customer_001",
          "customer_002",
          "customer_003",
        ]);
      } finally {
        await target.drop();
      }
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  it("restores a logical backup into an empty, unmigrated database", async () => {
    const workdir = await mkdtemp(path.join(tmpdir(), "muxflow-backup-empty-"));
    const backupPath = path.join(workdir, "backup.jsonl");
    try {
      await withTestDatabase(async (sourceDatabase) => {
        await seed(sourceDatabase);
        await createLogicalBackup(sourceDatabase, backupPath);
      });

      const target = await createTestDatabase({ migrate: false });
      try {
        const restored = await restoreLogicalBackup(target.database, backupPath);
        expect(restored.checksumVerified).toBe(true);
        expect(restored.restoredTables).toBeGreaterThan(0);

        const payments = await target.database.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM payments",
        );
        expect(payments.rows[0]?.count).toBe(2);
        const integrity = await verifyDatabaseIntegrity(target.database);
        expect(integrity.ok).toBe(true);
      } finally {
        await target.drop();
      }
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });
});
