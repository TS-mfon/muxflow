import "dotenv/config";
import http from "node:http";
import { hostname } from "node:os";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { Counter, Registry, collectDefaultMetrics } from "prom-client";
import { parseEnv } from "@muxflow/core";
import {
  claimDueJobs,
  completeJob,
  createDatabase,
  failJob,
  type Database,
  type JobRow,
} from "@muxflow/database";
import { bootstrapRuntimeConfig } from "@muxflow/customer-registry";
import { ReconciliationEngine } from "@muxflow/reconciliation";
import { releaseExpiredLeases, upsertWorkerHeartbeat } from "@muxflow/recovery";
import {
  WebhookDeliveryWorker,
  computeRetryDelayMs,
} from "@muxflow/webhooks";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  const env = parseEnv(process.env);
  const logger = pino({
    level: env.MUXFLOW_LOG_LEVEL,
    redact: ["apiKey", "secret", "authorization", "headers.authorization"],
  });
  const database = createDatabase({
    connectionString: env.MUXFLOW_DATABASE_URL,
    applicationName: "muxflow-worker",
  });
  const runtime = await bootstrapRuntimeConfig(database, env);
  const workerId = `worker-${hostname()}-${process.pid}`;

  const webhookWorker = env.MUXFLOW_ENCRYPTION_KEY
    ? new WebhookDeliveryWorker({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY,
        workerId,
        urlPolicy: {
          allowPrivateAddresses: env.MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES,
          allowInsecureHttp: env.MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP,
        },
        timeoutMs: env.MUXFLOW_WEBHOOK_TIMEOUT_MS,
        logger,
      })
    : undefined;
  if (!webhookWorker) {
    logger.warn("MUXFLOW_ENCRYPTION_KEY is not set; webhook delivery is disabled");
  }

  const reconciliation = new ReconciliationEngine({
    database,
    config: {
      tenantId: runtime.tenantId,
      networkId: runtime.network.id,
      assetContractId: runtime.asset.contractId,
      destinationContractId: runtime.destinationContractId,
    },
  });

  const registry = new Registry();
  collectDefaultMetrics({ register: registry, prefix: "muxflow_worker_" });
  const webhookDeliveries = new Counter({
    name: "muxflow_worker_webhook_deliveries_total",
    help: "Webhook delivery attempts by outcome",
    labelNames: ["outcome"],
    registers: [registry],
  });
  const jobsProcessed = new Counter({
    name: "muxflow_worker_jobs_total",
    help: "Background jobs processed by outcome and type",
    labelNames: ["type", "outcome"],
    registers: [registry],
  });

  let stopping = false;
  let lastHeartbeatAt = 0;
  let degradedReason: string | null = null;
  let lastWebhookSummary: Record<string, unknown> = {};

  const metricsServer = env.MUXFLOW_WORKER_METRICS_PORT > 0
    ? http.createServer(async (request, response) => {
        if (request.url === "/health") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ status: "ok", service: "muxflow-worker", workerId }));
          return;
        }
        if (request.url === "/ready") {
          const ready = lastHeartbeatAt > 0 && degradedReason === null;
          response.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              status: ready ? "ready" : "not_ready",
              service: "muxflow-worker",
              workerId,
              degradedReason,
            }),
          );
          return;
        }
        if (request.url === "/metrics") {
          response.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
          response.end(await registry.metrics());
          return;
        }
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "not found" }));
      })
    : null;
  if (metricsServer) {
    await new Promise<void>((resolve, reject) => {
      metricsServer.once("error", reject);
      metricsServer.listen(env.MUXFLOW_WORKER_METRICS_PORT, "0.0.0.0", () => resolve());
    });
  }

  async function processJob(job: JobRow): Promise<void> {
    try {
      if (job.job_type === "reconciliation.run") {
        const createdBy =
          typeof job.payload.createdBy === "string" ? job.payload.createdBy : `worker:${workerId}`;
        const report = await reconciliation.run({ createdBy });
        await completeJob(database, job.id);
        jobsProcessed.inc({ type: job.job_type, outcome: report.summary.passed ? "passed" : "failed" });
        logger.info({ jobId: job.id, runId: report.id, passed: report.summary.passed }, "reconciliation job completed");
        return;
      }
      throw new Error(`unsupported job type: ${job.job_type}`);
    } catch (error) {
      const message = errorMessage(error);
      const retryDelayMs = computeRetryDelayMs({
        attemptNumber: job.attempts + 1,
        baseDelayMs: 500,
        maxDelayMs: 60_000,
        jitterRatio: 0.2,
        random: Math.random,
      });
      const updated = await failJob(database, job.id, { error: message, retryDelayMs });
      jobsProcessed.inc({
        type: job.job_type,
        outcome: updated?.status === "dead_lettered" ? "dead_lettered" : "failed",
      });
      logger.error({ err: error, jobId: job.id, retryDelayMs }, "background job failed");
    }
  }

  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "shutting down MUXFLOW worker");
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  while (!stopping) {
    let didWork = false;
    try {
      const leases = await releaseExpiredLeases(database);
      didWork ||= leases.webhookOutbox + leases.jobs + leases.systemLocks > 0;

      if (webhookWorker) {
        const summary = await webhookWorker.processBatch();
        lastWebhookSummary = { ...summary };
        webhookDeliveries.inc({ outcome: "delivered" }, summary.delivered);
        webhookDeliveries.inc({ outcome: "failed" }, summary.failed);
        webhookDeliveries.inc({ outcome: "dead_lettered" }, summary.deadLettered);
        didWork ||= summary.claimed > 0;
      }

      const jobs = await claimDueJobs(database, { workerId, limit: 10, leaseMs: 30_000 });
      for (const job of jobs) {
        await processJob(job);
        didWork = true;
      }

      degradedReason = null;
      lastHeartbeatAt = Date.now();
      await upsertWorkerHeartbeat(database, {
        workerId,
        service: "worker",
        status: "running",
        metadata: { webhook: lastWebhookSummary, leases, jobsClaimed: jobs.length },
      });
      if (!didWork) await sleep(env.MUXFLOW_WORKER_POLL_INTERVAL_MS);
    } catch (error) {
      degradedReason = errorMessage(error);
      logger.error({ err: error, workerId }, "worker loop failed");
      await upsertWorkerHeartbeat(database, {
        workerId,
        service: "worker",
        status: "degraded",
        metadata: { error: degradedReason },
      }).catch((heartbeatError: unknown) => {
        logger.error({ err: heartbeatError }, "failed to record worker heartbeat");
      });
      await sleep(Math.min(env.MUXFLOW_WORKER_POLL_INTERVAL_MS * 5, 10_000));
    }
  }

  if (metricsServer) {
    await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
  }
  await database.close();
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
