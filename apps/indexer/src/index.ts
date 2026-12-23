import "dotenv/config";
import http from "node:http";
import { hostname } from "node:os";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { Counter, Gauge, Registry, collectDefaultMetrics } from "prom-client";
import { MuxFlowError, parseEnv } from "@muxflow/core";
import { createDatabase } from "@muxflow/database";
import { bootstrapRuntimeConfig } from "@muxflow/customer-registry";
import { PaymentEngine } from "@muxflow/payment-engine";
import { Indexer, StellarRpcEventSource } from "@muxflow/indexer";
import { upsertWorkerHeartbeat } from "@muxflow/recovery";
import { StellarRpcClient } from "@muxflow/stellar";
import { WebhookService } from "@muxflow/webhooks";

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
    applicationName: "muxflow-indexer",
  });
  const runtime = await bootstrapRuntimeConfig(database, env);
  const workerId = `indexer-${hostname()}-${process.pid}`;

  const webhookService = env.MUXFLOW_ENCRYPTION_KEY
    ? new WebhookService({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY,
        urlPolicy: {
          allowPrivateAddresses: env.MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES,
          allowInsecureHttp: env.MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP,
        },
      })
    : undefined;
  const paymentEngine = new PaymentEngine({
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
      startLedger: runtime.indexerStartLedger,
      pageLimit: env.MUXFLOW_INDEXER_PAGE_LIMIT,
      maxPagesPerPoll: env.MUXFLOW_INDEXER_MAX_PAGES_PER_POLL,
      pollIntervalMs: env.MUXFLOW_INDEXER_POLL_INTERVAL_MS,
      paymentEngine,
      logger,
    },
  });

  const registry = new Registry();
  collectDefaultMetrics({ register: registry, prefix: "muxflow_indexer_" });
  const polls = new Counter({
    name: "muxflow_indexer_polls_total",
    help: "Indexer poll attempts by outcome",
    labelNames: ["outcome"],
    registers: [registry],
  });
  const events = new Counter({
    name: "muxflow_indexer_events_total",
    help: "Observed Stellar events by processing outcome",
    labelNames: ["outcome"],
    registers: [registry],
  });
  const lastCommittedLedger = new Gauge({
    name: "muxflow_indexer_last_committed_ledger",
    help: "Durable checkpoint last committed ledger",
    registers: [registry],
  });
  const rpcLagLedgers = new Gauge({
    name: "muxflow_indexer_rpc_lag_ledgers",
    help: "Latest RPC ledger minus durable committed ledger",
    registers: [registry],
  });

  let lastSuccessAt = 0;
  let degradedReason: string | null = null;
  let lastSummary: Record<string, unknown> = {};

  const metricsServer = env.MUXFLOW_INDEXER_METRICS_PORT > 0
    ? http.createServer(async (request, response) => {
        if (request.url === "/health") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ status: "ok", service: "muxflow-indexer", workerId }));
          return;
        }
        if (request.url === "/ready") {
          const ready = lastSuccessAt > 0 && degradedReason === null;
          response.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              status: ready ? "ready" : "not_ready",
              service: "muxflow-indexer",
              workerId,
              lastSuccessAt: lastSuccessAt ? new Date(lastSuccessAt).toISOString() : null,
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
      metricsServer.listen(env.MUXFLOW_INDEXER_METRICS_PORT, "0.0.0.0", () => resolve());
    });
  }

  const compatibility = await indexer.verifyCompatibility();
  logger.info({ compatibility, workerId }, "MUXFLOW indexer compatibility verified");

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "shutting down MUXFLOW indexer");
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  let failureCount = 0;
  while (!stopping) {
    try {
      const summary = await indexer.pollOnce();
      failureCount = 0;
      lastSuccessAt = Date.now();
      degradedReason = null;
      lastSummary = { ...summary };
      polls.inc({ outcome: "success" });
      events.inc({ outcome: "processed" }, summary.processed);
      events.inc({ outcome: "duplicate" }, summary.duplicates);
      events.inc({ outcome: "unmatched" }, summary.unmatched);
      events.inc({ outcome: "ignored" }, summary.ignored);
      events.inc({ outcome: "rejected" }, summary.rejected);
      lastCommittedLedger.set(summary.lastCommittedLedger);
      rpcLagLedgers.set(Math.max(0, summary.latestLedger - summary.lastCommittedLedger));
      await upsertWorkerHeartbeat(database, {
        workerId,
        service: "indexer",
        status: "running",
        metadata: { ...summary, rpcCursor: summary.rpcCursor ?? null },
      });
      logger.debug({ summary }, "indexer poll completed");
      if (summary.pages === 0) await sleep(env.MUXFLOW_INDEXER_POLL_INTERVAL_MS);
    } catch (error) {
      failureCount += 1;
      const code = error instanceof MuxFlowError ? error.code : "UNKNOWN";
      const message = errorMessage(error);
      degradedReason = `${code}: ${message}`;
      polls.inc({ outcome: code === "UNRECOVERABLE_RPC_GAP" ? "gap" : "error" });
      logger.error({ err: error, code, failureCount }, "indexer poll failed");
      await upsertWorkerHeartbeat(database, {
        workerId,
        service: "indexer",
        status: code === "UNRECOVERABLE_RPC_GAP" ? "gap" : "degraded",
        metadata: { error: message, code, failureCount, ...lastSummary },
      }).catch((heartbeatError: unknown) => {
        logger.error({ err: heartbeatError }, "failed to record degraded heartbeat");
      });
      const delay = Math.min(
        env.MUXFLOW_INDEXER_POLL_INTERVAL_MS * 2 ** Math.min(failureCount, 5),
        60_000,
      );
      await sleep(delay);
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
