import { describe, expect, it } from "vitest";
import { CustomerRegistry } from "@muxflow/customer-registry";
import {
  advanceCheckpoint,
  ensureCheckpoint,
  getCheckpoint,
} from "@muxflow/database";
import {
  Indexer,
  type RpcEventSource,
  type RpcEventsPage,
  type RpcEventsRequestLike,
} from "@muxflow/indexer";
import { PaymentEngine } from "@muxflow/payment-engine";
import {
  assertRecoverableCheckpoint,
  listStaleWorkerHeartbeats,
  releaseExpiredLeases,
  upsertWorkerHeartbeat,
  verifyCheckpointAgainstRpc,
  verifyDatabaseIntegrity,
} from "@muxflow/recovery";
import { buildSacTransferEvent, shuffleDeterministically } from "@muxflow/simulator";
import {
  bootstrapTestRuntime,
  createTestCustomers,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

const SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";

async function setup(database: Parameters<typeof bootstrapTestRuntime>[0], customerCount = 4) {
  const env = testEnv("postgres://unused");
  const runtime = await bootstrapTestRuntime(database, env);
  const registry = new CustomerRegistry({ database, runtime });
  const customers = await createTestCustomers(registry, customerCount);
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
  return { env, runtime, registry, customers, engine };
}

function makeEvent(
  runtime: Awaited<ReturnType<typeof bootstrapTestRuntime>>,
  input: { eventId: string; ledger: number; muxedId: bigint; amount?: bigint },
) {
  return buildSacTransferEvent({
    eventId: input.eventId,
    contractId: runtime.asset.contractId,
    fromAddress: SOURCE,
    toContractId: runtime.destinationContractId,
    asset: runtime.asset.sep0011Asset,
    amount: input.amount ?? 1_000_000n,
    muxedId: input.muxedId,
    ledger: input.ledger,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
  });
}

class ProgrammableRpc implements RpcEventSource {
  latestLedger = 2000;
  oldestLedger = 1;
  pages: RpcEventsPage[] = [];
  private calls = 0;

  async getHealth() {
    return {
      status: "healthy",
      latestLedger: this.latestLedger,
      oldestLedger: this.oldestLedger,
      ledgerRetentionWindow: 120_960,
    };
  }

  async getNetwork() {
    return { passphrase: "Test SDF Network ; September 2015", protocolVersion: 30 };
  }

  async getLatestLedger() {
    return { sequence: this.latestLedger, closeTime: "2026-01-01T00:00:00Z" };
  }

  async getEvents(_request: RpcEventsRequestLike): Promise<RpcEventsPage> {
    const page = this.pages[Math.min(this.calls, this.pages.length - 1)];
    this.calls += 1;
    if (!page) {
      return {
        events: [],
        cursor: "empty",
        latestLedger: this.latestLedger,
        oldestLedger: this.oldestLedger,
      };
    }
    return page;
  }

  async getTransaction() {
    return { status: "SUCCESS" as const, ledger: 1000 };
  }
}

describe("chaos and recovery", () => {
  it("reclaims expired webhook, job and lock leases without touching live leases", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine } = await setup(database);
      const event = makeEvent(runtime, {
        eventId: "lease-pay-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
      });
      await engine.processEvent(event, { status: "SUCCESS", ledger: 1001 });
      const payment = await database.query<{ id: string }>("SELECT id FROM payments LIMIT 1");

      await database.query(
        `INSERT INTO webhook_endpoints (tenant_id, url, secret_encrypted, secret_last4)
         VALUES ($1, 'https://127.0.0.1:8443/hook', 'v1.x.y.z', 'abcd')`,
        [runtime.tenantId],
      );
      const endpoint = await database.query<{ id: string }>("SELECT id FROM webhook_endpoints LIMIT 1");

      const expiredOutbox = await database.query<{ id: string }>(
        `INSERT INTO webhook_outbox
           (tenant_id, endpoint_id, payment_id, event_id, event_type, payload, status, attempts, max_attempts, lease_owner, lease_expires_at)
         VALUES ($1, $2, $3, 'evt_expired', 'payment.confirmed', '{}'::jsonb, 'processing', 1, 5, 'dead-worker', now() - interval '1 minute')
         RETURNING id`,
        [runtime.tenantId, endpoint.rows[0]!.id, payment.rows[0]!.id],
      );
      const liveOutbox = await database.query<{ id: string }>(
        `INSERT INTO webhook_outbox
           (tenant_id, endpoint_id, payment_id, event_id, event_type, payload, status, attempts, max_attempts, lease_owner, lease_expires_at)
         VALUES ($1, $2, $3, 'evt_live', 'payment.confirmed', '{}'::jsonb, 'processing', 1, 5, 'live-worker', now() + interval '5 minutes')
         RETURNING id`,
        [runtime.tenantId, endpoint.rows[0]!.id, payment.rows[0]!.id],
      );
      const expiredJob = await database.query<{ id: string }>(
        `INSERT INTO jobs (tenant_id, job_type, status, attempts, max_attempts, lease_owner, lease_expires_at)
         VALUES ($1, 'reconcile', 'processing', 1, 3, 'dead-worker', now() - interval '1 minute')
         RETURNING id`,
        [runtime.tenantId],
      );
      const exhaustedJob = await database.query<{ id: string }>(
        `INSERT INTO jobs (tenant_id, job_type, status, attempts, max_attempts, lease_owner, lease_expires_at)
         VALUES ($1, 'reconcile', 'processing', 3, 3, 'dead-worker', now() - interval '1 minute')
         RETURNING id`,
        [runtime.tenantId],
      );
      await database.query(
        `INSERT INTO system_locks (lock_key, owner, expires_at)
         VALUES ('expired-lock', 'dead-worker', now() - interval '1 minute'),
                ('live-lock', 'live-worker', now() + interval '5 minutes')`,
      );

      const summary = await releaseExpiredLeases(database);
      expect(summary).toEqual({ webhookOutbox: 1, jobs: 2, systemLocks: 1 });

      const outbox = await database.query<{ id: string; status: string; lease_owner: string | null }>(
        "SELECT id, status, lease_owner FROM webhook_outbox ORDER BY id",
      );
      const expiredRow = outbox.rows.find((row) => row.id === expiredOutbox.rows[0]!.id);
      const liveRow = outbox.rows.find((row) => row.id === liveOutbox.rows[0]!.id);
      expect(expiredRow).toMatchObject({ status: "retrying", lease_owner: null });
      expect(liveRow).toMatchObject({ status: "processing", lease_owner: "live-worker" });

      const jobs = await database.query<{ id: string; status: string }>("SELECT id, status FROM jobs ORDER BY id");
      expect(jobs.rows.find((row) => row.id === expiredJob.rows[0]!.id)?.status).toBe("failed");
      expect(jobs.rows.find((row) => row.id === exhaustedJob.rows[0]!.id)?.status).toBe("dead_lettered");

      const locks = await database.query<{ lock_key: string }>("SELECT lock_key FROM system_locks");
      expect(locks.rows.map((row) => row.lock_key)).toEqual(["live-lock"]);
    });
  });

  it("detects stale worker heartbeats", async () => {
    await withTestDatabase(async (database) => {
      await upsertWorkerHeartbeat(database, {
        workerId: "worker-fresh",
        service: "indexer",
        status: "running",
      });
      await upsertWorkerHeartbeat(database, {
        workerId: "worker-stale",
        service: "worker",
        status: "running",
      });
      await database.query(
        "UPDATE worker_heartbeats SET last_heartbeat_at = now() - interval '10 minutes' WHERE worker_id = 'worker-stale'",
      );
      const stale = await listStaleWorkerHeartbeats(database, 60_000);
      expect(stale.map((row) => row.worker_id)).toEqual(["worker-stale"]);
    });
  });

  it("detects unrecoverable checkpoint gaps and refuses to continue silently", async () => {
    await withTestDatabase(async (database) => {
      const { runtime } = await setup(database);
      const scope = {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        contractId: runtime.asset.contractId,
      };

      const none = await verifyCheckpointAgainstRpc(database, {
        ...scope,
        rpcCompatibility: { oldestLedger: 100, latestLedger: 200 },
      });
      expect(none.status).toBe("no_checkpoint");
      expect(none.ok).toBe(true);

      await ensureCheckpoint(database, scope);
      await advanceCheckpoint(database, {
        ...scope,
        rpcCursor: "c1",
        lastCommittedLedger: 500,
        lastCommittedEventId: "e1",
      });

      const healthy = await verifyCheckpointAgainstRpc(database, {
        ...scope,
        rpcCompatibility: { oldestLedger: 100, latestLedger: 900 },
      });
      expect(healthy.status).toBe("healthy");
      expect(healthy.ok).toBe(true);
      expect(healthy.details.lagLedgers).toBe(400);

      const gap = await verifyCheckpointAgainstRpc(database, {
        ...scope,
        rpcCompatibility: { oldestLedger: 600, latestLedger: 900 },
      });
      expect(gap.status).toBe("gap");
      expect(gap.ok).toBe(false);
      expect(gap.details.missingLedgerRange).toEqual({ from: 501, to: 599 });
      expect(() => assertRecoverableCheckpoint(gap)).toThrow(/UNRECOVERABLE_RPC_GAP|archive-capable RPC/);

      const checkpoint = await getCheckpoint(database, scope);
      expect(checkpoint?.gap_detected_at).not.toBeNull();
    });
  });

  it("never regresses a durable checkpoint", async () => {
    await withTestDatabase(async (database) => {
      const { runtime } = await setup(database);
      const scope = {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        contractId: runtime.asset.contractId,
      };
      await ensureCheckpoint(database, scope);
      await advanceCheckpoint(database, {
        ...scope,
        rpcCursor: "c1000",
        lastCommittedLedger: 1000,
        lastCommittedEventId: "e1000",
      });
      const regressed = await advanceCheckpoint(database, {
        ...scope,
        rpcCursor: "c900",
        lastCommittedLedger: 900,
        lastCommittedEventId: "e900",
      });
      expect(regressed).toBeNull();
      const checkpoint = await getCheckpoint(database, scope);
      expect(Number(checkpoint?.last_committed_ledger)).toBe(1000);
      expect(checkpoint?.rpc_cursor).toBe("c1000");
    });
  });

  it("replays events after an engine restart without double-crediting", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine } = await setup(database);
      const events = customers.map((customer, index) =>
        makeEvent(runtime, {
          eventId: `restart-${index}`,
          ledger: 1000 + index,
          muxedId: BigInt(customer.destination.muxedId),
          amount: 1_000_000n + BigInt(index),
        }),
      );
      for (const [index, event] of events.entries()) {
        const result = await engine.processEvent(event, { status: "SUCCESS", ledger: 1000 + index });
        expect(result.status).toBe("processed");
      }

      const restarted = new PaymentEngine({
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
      for (const event of shuffleDeterministically(events, 99)) {
        const result = await restarted.processEvent(event, { status: "SUCCESS", ledger: event.ledger });
        expect(result.status).toBe("duplicate");
      }

      const counts = await database.query<{ payments: number; ledger: number }>(
        `SELECT (SELECT count(*)::int FROM payments) AS payments,
                (SELECT count(*)::int FROM ledger_entries) AS ledger`,
      );
      expect(counts.rows[0]).toEqual({ payments: 4, ledger: 4 });
      const integrity = await verifyDatabaseIntegrity(database);
      expect(integrity.ok).toBe(true);
    });
  });

  it("attributes shuffled out-of-order events to the exact customers and amounts", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, engine } = await setup(database, 10);
      const expected = new Map<string, bigint>();
      const events = [];
      let ledger = 5000;
      for (let round = 0; round < 20; round += 1) {
        for (const [index, customer] of customers.entries()) {
          const amount = BigInt(100 + round * 1000 + index);
          expected.set(customer.id, (expected.get(customer.id) ?? 0n) + amount);
          events.push(
            makeEvent(runtime, {
              eventId: `shuffle-${round}-${index}`,
              ledger,
              muxedId: BigInt(customer.destination.muxedId),
              amount,
            }),
          );
          ledger += 1;
        }
      }

      const shuffled = shuffleDeterministically(events, 0xc0ffee);
      for (const event of shuffled) {
        const result = await engine.processEvent(event, { status: "SUCCESS", ledger: event.ledger });
        expect(result.status).toBe("processed");
      }

      const totals = await database.query<{ customer_id: string; total: string }>(
        `SELECT customer_id, SUM(amount_raw)::text AS total
         FROM ledger_entries GROUP BY customer_id`,
      );
      expect(totals.rows).toHaveLength(customers.length);
      for (const row of totals.rows) {
        expect(row.total).toBe(expected.get(row.customer_id)!.toString());
      }
      const integrity = await verifyDatabaseIntegrity(database);
      expect(integrity.ok).toBe(true);
    });
  });

  it("stops a stalled RPC pagination cursor instead of looping forever", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers } = await setup(database);
      const event = makeEvent(runtime, {
        eventId: "stall-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
      });
      const rpc = new ProgrammableRpc();
      rpc.pages = [
        { events: [event], cursor: "same", latestLedger: 2000, oldestLedger: 1 },
        { events: [event], cursor: "same", latestLedger: 2000, oldestLedger: 1 },
      ];
      const indexer = new Indexer({
        database,
        rpc,
        config: {
          tenantId: runtime.tenantId,
          networkId: runtime.network.id,
          expectedPassphrase: runtime.network.passphrase,
          minimumProtocolVersion: 30,
          assetContractId: runtime.asset.contractId,
          destinationContractId: runtime.destinationContractId,
          assetId: runtime.asset.id,
          assetCode: runtime.asset.code,
          assetDecimals: runtime.asset.decimals,
          expectedAsset: runtime.asset.sep0011Asset,
          pageLimit: 10,
          maxPagesPerPoll: 100,
          maxRetries: 0,
        },
      });
      await expect(indexer.pollOnce()).rejects.toMatchObject({ code: "RPC_CURSOR_STALLED" });
    });
  });

  it("rejects stale RPC ledger information behind the durable checkpoint", async () => {
    await withTestDatabase(async (database) => {
      const { runtime } = await setup(database);
      const scope = {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        contractId: runtime.asset.contractId,
      };
      await ensureCheckpoint(database, scope);
      await advanceCheckpoint(database, {
        ...scope,
        rpcCursor: "c1",
        lastCommittedLedger: 1500,
        lastCommittedEventId: "e1500",
      });

      const rpc = new ProgrammableRpc();
      rpc.latestLedger = 1000;
      rpc.pages = [
        { events: [], cursor: "c1", latestLedger: 1000, oldestLedger: 1 },
      ];
      const indexer = new Indexer({
        database,
        rpc,
        config: {
          tenantId: runtime.tenantId,
          networkId: runtime.network.id,
          expectedPassphrase: runtime.network.passphrase,
          minimumProtocolVersion: 30,
          assetContractId: runtime.asset.contractId,
          destinationContractId: runtime.destinationContractId,
          assetId: runtime.asset.id,
          assetCode: runtime.asset.code,
          assetDecimals: runtime.asset.decimals,
          expectedAsset: runtime.asset.sep0011Asset,
          maxRetries: 0,
        },
      });
      await expect(indexer.pollOnce()).rejects.toMatchObject({ code: "RPC_UNAVAILABLE" });
    });
  });
});
