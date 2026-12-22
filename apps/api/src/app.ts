import { createHash, timingSafeEqual } from "node:crypto";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { ZodError, z } from "zod";
import {
  ATTRIBUTION_STATUSES,
  MuxFlowError,
  PAYMENT_STATUSES,
  type MuxFlowEnv,
} from "@muxflow/core";
import { CustomerRegistry, loadRuntimeConfig, type RuntimeConfig } from "@muxflow/customer-registry";
import type { Database } from "@muxflow/database";
import { PaymentEngine } from "@muxflow/payment-engine";
import { ReconciliationEngine } from "@muxflow/reconciliation";
import { WebhookService } from "@muxflow/webhooks";
import {
  assertPermission,
  authenticateApiKey,
  bootstrapEnvApiKey,
  extractApiKey,
  requestAuth,
} from "./auth.js";
import { parseWithSchema, sendErrorEnvelope } from "./errors.js";
import { ApiMetrics } from "./metrics.js";
import { buildOpenApiDocument } from "./openapi.js";

export interface ApiServerOptions {
  database: Database;
  runtime: RuntimeConfig;
  env: MuxFlowEnv;
  logger?: boolean | Record<string, unknown>;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const customerCreateSchema = z
  .object({
    externalId: z.string().min(1).max(255),
  })
  .strict();

const uuidParamsSchema = z.object({ id: z.string().uuid() });

const customerListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  cursor: z.string().min(1).optional(),
});

const paymentListQuerySchema = z.object({
  customerId: z.string().uuid().optional(),
  paymentStatus: z.enum(PAYMENT_STATUSES).optional(),
  attributionStatus: z.enum(ATTRIBUTION_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  cursor: z.string().min(1).optional(),
});

const reconciliationIssuesQuerySchema = z.object({
  runId: z.string().uuid().optional(),
  severity: z.enum(["info", "warning", "critical"]).optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional(),
});

const webhookCreateSchema = z
  .object({
    url: z.string().min(8).max(2048),
    description: z.string().max(500).optional(),
    eventTypes: z.array(z.string().min(1).max(100)).min(1).max(20).optional(),
  })
  .strict();

const webhookDeliveriesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

function success(reply: FastifyReply, data: unknown, status = 200) {
  return reply.code(status).send({ success: true, data });
}

function routeLabel(request: FastifyRequest): string {
  const routeOptions = (request as FastifyRequest & { routeOptions?: { url?: string } }).routeOptions;
  return routeOptions?.url ?? request.url.split("?")[0] ?? request.url;
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export async function buildApiServer(options: ApiServerOptions): Promise<FastifyInstance> {
  const { database, runtime, env } = options;
  const app = Fastify({
    bodyLimit: 256 * 1024,
    logger:
      options.logger ??
      {
        level: env.MUXFLOW_LOG_LEVEL,
        redact: {
          paths: [
            "req.headers.authorization",
            "req.headers.x-api-key",
            "headers.authorization",
            "headers['x-api-key']",
            "apiKey",
            "secret",
          ],
          censor: "[REDACTED]",
        },
      },
  });

  if (env.MUXFLOW_API_KEY) {
    await bootstrapEnvApiKey(database, runtime.tenantId, env.MUXFLOW_API_KEY);
  }

  const registry = new CustomerRegistry({ database, runtime });
  const webhookService = env.MUXFLOW_ENCRYPTION_KEY
    ? new WebhookService({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY,
        urlPolicy: {
          allowPrivateAddresses: env.MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES,
          allowInsecureHttp: env.MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP,
        },
      })
    : null;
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
      webhookService: webhookService ?? undefined,
    },
  });
  const reconciliationEngine = new ReconciliationEngine({
    database,
    config: {
      tenantId: runtime.tenantId,
      networkId: runtime.network.id,
      assetContractId: runtime.asset.contractId,
      destinationContractId: runtime.destinationContractId,
    },
  });
  const metrics = new ApiMetrics();
  const rateBuckets = new Map<string, RateBucket>();
  let lastRateBucketSweep = Date.now();

  app.addHook("onResponse", async (request, reply) => {
    const labels = {
      method: request.method,
      route: routeLabel(request),
      status: String(reply.statusCode),
    };
    metrics.httpRequests.inc(labels);
    metrics.httpDuration.observe(labels, reply.elapsedTime / 1000);
  });

  app.addHook("preHandler", async (request, reply) => {
    if (!request.url.startsWith("/v1/")) return;
    const key = extractApiKey(request);
    if (!key) {
      throw new MuxFlowError("UNAUTHORIZED", "missing MUXFLOW API key");
    }
    const auth = await authenticateApiKey(database, runtime.tenantId, key);
    request.muxflowAuth = auth;
    assertPermission(auth, request.method === "GET" ? "read" : "write");

    const now = Date.now();
    if (now - lastRateBucketSweep >= env.MUXFLOW_RATE_LIMIT_WINDOW_MS || rateBuckets.size > 10_000) {
      for (const [bucketKey, candidate] of rateBuckets) {
        if (candidate.resetAt <= now) rateBuckets.delete(bucketKey);
      }
      lastRateBucketSweep = now;
    }
    const bucket = rateBuckets.get(auth.apiKeyId);
    if (!bucket || bucket.resetAt <= now) {
      rateBuckets.set(auth.apiKeyId, { count: 1, resetAt: now + env.MUXFLOW_RATE_LIMIT_WINDOW_MS });
    } else {
      bucket.count += 1;
      if (bucket.count > env.MUXFLOW_RATE_LIMIT_PER_MINUTE) {
        reply
          .code(429)
          .header("retry-after", String(Math.ceil((bucket.resetAt - now) / 1000)))
          .send({
            success: false,
            error: { code: "RATE_LIMITED", message: "API rate limit exceeded" },
          });
        return reply;
      }
    }
    return undefined;
  });

  app.get("/health", async (_request, reply) => {
    try {
      await database.query("SELECT 1 AS ok");
      return success(reply, {
        status: "ok",
        service: "muxflow-api",
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      return reply.code(503).send({
        success: false,
        error: {
          code: "DATABASE_ERROR",
          message: "database dependency is unavailable",
          details: { cause: error instanceof Error ? error.message : String(error) },
        },
      });
    }
  });

  app.get("/ready", async (_request, reply) => {
    try {
      await database.query("SELECT 1 AS ok");
      const loaded = await loadRuntimeConfig(database, runtime.tenantId);
      const gap = await database.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM checkpoints
         WHERE tenant_id = $1 AND network_id = $2 AND contract_id = $3
           AND gap_detected_at IS NOT NULL`,
        [runtime.tenantId, runtime.network.id, runtime.asset.contractId],
      );
      const checkpoint = await database.query<{
        last_committed_ledger: string;
        last_health_check_at: Date | null;
      }>(
        `SELECT last_committed_ledger, last_health_check_at FROM checkpoints
         WHERE tenant_id = $1 AND network_id = $2 AND contract_id = $3
         ORDER BY updated_at DESC LIMIT 1`,
        [runtime.tenantId, runtime.network.id, runtime.asset.contractId],
      );
      const gapCount = Number(gap.rows[0]?.count ?? "0");
      if (gapCount > 0) {
        return reply.code(503).send({
          success: false,
          error: {
            code: "NOT_READY",
            message: "indexer checkpoint has an unrecoverable gap",
            details: { gapCount },
          },
        });
      }
      return success(reply, {
        status: "ready",
        service: "muxflow-api",
        tenantId: loaded.tenantId,
        networkId: loaded.network.id,
        asset: loaded.asset.code,
        lastCommittedLedger: checkpoint.rows[0]?.last_committed_ledger ?? null,
        lastHealthCheckAt: checkpoint.rows[0]?.last_health_check_at?.toISOString() ?? null,
      });
    } catch (error) {
      return reply.code(503).send({
        success: false,
        error: {
          code: "NOT_READY",
          message: "MUXFLOW API is not ready",
          details: { cause: error instanceof Error ? error.message : String(error) },
        },
      });
    }
  });

  app.get("/metrics", async (request, reply) => {
    if (env.MUXFLOW_METRICS_TOKEN) {
      const authorization = request.headers.authorization;
      const bearer =
        typeof authorization === "string" && /^Bearer\s+/i.test(authorization)
          ? authorization.replace(/^Bearer\s+/i, "").trim()
          : null;
      const headerToken = request.headers["x-metrics-token"];
      const provided = bearer ?? (typeof headerToken === "string" ? headerToken.trim() : null);
      if (!provided || !constantTimeTokenMatch(provided, env.MUXFLOW_METRICS_TOKEN)) {
        return reply.code(401).send({
          success: false,
          error: { code: "UNAUTHORIZED", message: "metrics authentication is required" },
        });
      }
    }
    return reply.type("text/plain; version=0.0.4; charset=utf-8").send(await metrics.render());
  });

  app.get("/openapi.json", async (_request, reply) => success(reply, buildOpenApiDocument()));

  app.post("/v1/customers", async (request, reply) => {
    const body = parseWithSchema(customerCreateSchema, request.body);
    const header = request.headers["idempotency-key"];
    const idempotencyKey = typeof header === "string" ? header : undefined;
    const customer = await registry.createCustomer({
      externalId: body.externalId,
      idempotencyKey,
    });
    return success(reply, customer, 201);
  });

  app.get("/v1/customers", async (request, reply) => {
    const query = parseWithSchema(customerListQuerySchema, request.query);
    const page = await registry.listCustomers({
      limit: query.limit,
      cursor: query.cursor ?? null,
    });
    return success(reply, page);
  });

  app.get("/v1/customers/:id", async (request, reply) => {
    const params = parseWithSchema(uuidParamsSchema, request.params);
    return success(reply, await registry.getCustomerWithDestination(params.id));
  });

  app.get("/v1/customers/:id/deposit-address", async (request, reply) => {
    const params = parseWithSchema(uuidParamsSchema, request.params);
    return success(reply, await registry.getDepositAddress(params.id));
  });

  app.get("/v1/customers/:id/payments", async (request, reply) => {
    const params = parseWithSchema(uuidParamsSchema, request.params);
    const query = parseWithSchema(paymentListQuerySchema, request.query);
    await registry.getCustomer(params.id);
    const page = await paymentEngine.listPayments({
      customerId: params.id,
      paymentStatus: query.paymentStatus,
      attributionStatus: query.attributionStatus,
      limit: query.limit,
      cursor: query.cursor ?? null,
    });
    return success(reply, page);
  });

  app.post("/v1/customers/:id/archive", async (request, reply) => {
    const params = parseWithSchema(uuidParamsSchema, request.params);
    return success(reply, await registry.archiveCustomer(params.id));
  });

  app.post("/v1/customers/:id/suspend", async (request, reply) => {
    const params = parseWithSchema(uuidParamsSchema, request.params);
    return success(reply, await registry.suspendCustomer(params.id));
  });

  app.get("/v1/payments", async (request, reply) => {
    const query = parseWithSchema(paymentListQuerySchema, request.query);
    const page = await paymentEngine.listPayments({
      customerId: query.customerId,
      paymentStatus: query.paymentStatus,
      attributionStatus: query.attributionStatus,
      limit: query.limit,
      cursor: query.cursor ?? null,
    });
    return success(reply, page);
  });

  app.get("/v1/payments/:id", async (request, reply) => {
    const params = parseWithSchema(uuidParamsSchema, request.params);
    const payment = await paymentEngine.getPayment(params.id);
    if (!payment) {
      throw new MuxFlowError("PAYMENT_NOT_FOUND", `payment ${params.id} was not found`);
    }
    return success(reply, payment);
  });

  app.get("/v1/reconciliation/latest", async (_request, reply) => {
    const report = await reconciliationEngine.latest();
    if (!report) {
      throw new MuxFlowError(
        "RECONCILIATION_RUN_NOT_FOUND",
        "no reconciliation run exists yet",
      );
    }
    return success(reply, report);
  });

  app.post("/v1/reconciliation/run", async (request, reply) => {
    const auth = requestAuth(request);
    const report = await reconciliationEngine.run({ createdBy: `api-key:${auth.apiKeyId}` });
    return success(reply, report);
  });

  app.get("/v1/reconciliation/issues", async (request, reply) => {
    const query = parseWithSchema(reconciliationIssuesQuerySchema, request.query);
    const issues = await reconciliationEngine.listIssues(query);
    return success(reply, issues);
  });

  function requireWebhookService(): WebhookService {
    if (!webhookService) {
      throw new MuxFlowError(
        "WEBHOOK_SECRET_UNAVAILABLE",
        "MUXFLOW_ENCRYPTION_KEY must be configured for webhook endpoints",
      );
    }
    return webhookService;
  }

  app.post("/v1/webhooks", async (request, reply) => {
    const service = requireWebhookService();
    const body = parseWithSchema(webhookCreateSchema, request.body);
    const result = await service.createEndpoint({
      tenantId: runtime.tenantId,
      url: body.url,
      description: body.description ?? null,
      eventTypes: body.eventTypes,
    });
    return success(reply, result, 201);
  });

  app.get("/v1/webhooks", async (_request, reply) => {
    const service = requireWebhookService();
    return success(reply, await service.listEndpoints(runtime.tenantId));
  });

  app.get("/v1/webhooks/:id/deliveries", async (request, reply) => {
    const service = requireWebhookService();
    const params = parseWithSchema(uuidParamsSchema, request.params);
    const query = parseWithSchema(webhookDeliveriesQuerySchema, request.query);
    return success(
      reply,
      await service.getDeliveries(runtime.tenantId, params.id, query.limit ?? 100),
    );
  });

  app.delete("/v1/webhooks/:id", async (request, reply) => {
    const service = requireWebhookService();
    const params = parseWithSchema(uuidParamsSchema, request.params);
    return success(reply, await service.revokeEndpoint(runtime.tenantId, params.id));
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({
      success: false,
      error: { code: "NOT_FOUND", message: "route not found" },
    });
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof MuxFlowError) {
      return sendErrorEnvelope(reply, error);
    }
    if (error instanceof ZodError) {
      return sendErrorEnvelope(
        reply,
        new MuxFlowError("INVALID_INPUT", "request validation failed", {
          details: { issues: error.issues },
        }),
      );
    }
    const maybeFastifyError = error as { statusCode?: number; message?: string };
    if (
      typeof maybeFastifyError.statusCode === "number" &&
      maybeFastifyError.statusCode >= 400 &&
      maybeFastifyError.statusCode < 500
    ) {
      const code = maybeFastifyError.statusCode === 404 ? "NOT_FOUND" : "INVALID_INPUT";
      return reply.code(maybeFastifyError.statusCode).send({
        success: false,
        error: {
          code,
          message: maybeFastifyError.message ?? "invalid request",
        },
      });
    }
    request.log.error({ err: error }, "unhandled API error");
    return reply.code(500).send({
      success: false,
      error: { code: "INTERNAL_ERROR", message: "internal server error" },
    });
  });

  return app;
}
