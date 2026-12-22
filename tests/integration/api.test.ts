import { describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApiServer } from "@muxflow/server";
import { generateApiKey, type MuxFlowEnv } from "@muxflow/core";
import { CustomerRegistry } from "@muxflow/customer-registry";
import { insertApiKey, revokeApiKey, rotateApiKey } from "@muxflow/database";
import { PaymentEngine } from "@muxflow/payment-engine";
import { buildSacTransferEvent } from "@muxflow/simulator";
import {
  bootstrapTestRuntime,
  createTestCustomers,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

const SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";
const API_KEY = "mf_test_api_key_for_integration_suite";
const AUTH = { authorization: `Bearer ${API_KEY}` };

interface ApiResponse<T = any> {
  statusCode: number;
  headers: Record<string, unknown>;
  body: { success: boolean; data?: T; error?: { code: string; message: string; details?: unknown } };
}

async function call(
  app: FastifyInstance,
  options: {
    method: "GET" | "POST" | "DELETE";
    url: string;
    headers?: Record<string, string>;
    payload?: unknown;
  },
): Promise<ApiResponse> {
  const response = await app.inject({
    method: options.method,
    url: options.url,
    headers: options.headers,
    payload: options.payload as never,
  });
  return {
    statusCode: response.statusCode,
    headers: response.headers as Record<string, unknown>,
    body: JSON.parse(response.body),
  };
}

async function setup(
  database: Parameters<typeof bootstrapTestRuntime>[0],
  envOverrides: Record<string, string> = {},
) {
  const env: MuxFlowEnv = testEnv("postgres://unused", {
    MUXFLOW_API_KEY: API_KEY,
    ...envOverrides,
  });
  const runtime = await bootstrapTestRuntime(database, env);
  const app = await buildApiServer({ database, runtime, env, logger: false });
  return { env, runtime, app };
}

function paymentEvent(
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

describe("API integration", () => {
  it("serves health, readiness, metrics and OpenAPI without API authentication", async () => {
    await withTestDatabase(async (database) => {
      const { app } = await setup(database);
      try {
        const health = await call(app, { method: "GET", url: "/health" });
        expect(health.statusCode).toBe(200);
        expect(health.body.data.status).toBe("ok");

        const ready = await call(app, { method: "GET", url: "/ready" });
        expect(ready.statusCode).toBe(200);
        expect(ready.body.data.status).toBe("ready");

        const metrics = await app.inject({ method: "GET", url: "/metrics" });
        expect(metrics.statusCode).toBe(200);
        expect(metrics.headers["content-type"]).toContain("text/plain");
        expect(metrics.body).toContain("muxflow_api_http_requests_total");

        const openapi = await call(app, { method: "GET", url: "/openapi.json" });
        expect(openapi.statusCode).toBe(200);
        expect(openapi.body.data.openapi).toBe("3.0.3");
        expect(openapi.body.data.paths["/v1/customers"]).toBeTruthy();
        expect(openapi.body.data.paths["/v1/customers/{id}/suspend"]).toBeTruthy();
        expect(openapi.body.data.paths["/openapi.json"]).toBeTruthy();
        expect(openapi.body.data.paths["/health"].get.security).toEqual([]);
        expect(openapi.body.data.paths["/metrics"].get.security).toEqual(
          expect.arrayContaining([{}]),
        );
      } finally {
        await app.close();
      }
    });
  });

  it("protects /metrics when MUXFLOW_METRICS_TOKEN is configured", async () => {
    await withTestDatabase(async (database) => {
      const { app } = await setup(database, { MUXFLOW_METRICS_TOKEN: "metrics-secret-token" });
      try {
        const denied = await app.inject({ method: "GET", url: "/metrics" });
        expect(denied.statusCode).toBe(401);
        const wrong = await app.inject({
          method: "GET",
          url: "/metrics",
          headers: { authorization: "Bearer wrong-token" },
        });
        expect(wrong.statusCode).toBe(401);
        const bearer = await app.inject({
          method: "GET",
          url: "/metrics",
          headers: { authorization: "Bearer metrics-secret-token" },
        });
        expect(bearer.statusCode).toBe(200);
        const header = await app.inject({
          method: "GET",
          url: "/metrics",
          headers: { "x-metrics-token": "metrics-secret-token" },
        });
        expect(header.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });
  });

  it("requires a valid API key for all /v1 routes", async () => {
    await withTestDatabase(async (database) => {
      const { app } = await setup(database);
      try {
        const missing = await call(app, { method: "GET", url: "/v1/customers" });
        expect(missing.statusCode).toBe(401);
        expect(missing.body.error?.code).toBe("UNAUTHORIZED");

        const invalid = await call(app, {
          method: "GET",
          url: "/v1/customers",
          headers: { authorization: "Bearer mf_000000000000_notvalid" },
        });
        expect(invalid.statusCode).toBe(401);

        const xApiKey = await call(app, {
          method: "GET",
          url: "/v1/customers",
          headers: { "x-api-key": API_KEY },
        });
        expect(xApiKey.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });
  });

  it("enforces read/write permissions and revocation for API keys", async () => {
    await withTestDatabase(async (database) => {
      const { app, runtime } = await setup(database);
      try {
        const generated = generateApiKey();
        const inserted = await insertApiKey(database, {
          tenantId: runtime.tenantId,
          name: "read-only",
          keyPrefix: generated.keyPrefix,
          keyHash: generated.keyHash,
          permissions: ["read"],
        });
        const readHeaders = { authorization: `Bearer ${generated.key}` };

        const list = await call(app, { method: "GET", url: "/v1/customers", headers: readHeaders });
        expect(list.statusCode).toBe(200);

        const write = await call(app, {
          method: "POST",
          url: "/v1/customers",
          headers: readHeaders,
          payload: { externalId: "read_only_cannot_write" },
        });
        expect(write.statusCode).toBe(403);
        expect(write.body.error?.code).toBe("FORBIDDEN");

        await revokeApiKey(database, runtime.tenantId, inserted.id);
        const revoked = await call(app, { method: "GET", url: "/v1/customers", headers: readHeaders });
        expect(revoked.statusCode).toBe(401);
      } finally {
        await app.close();
      }
    });
  });

  it("rotates an API key atomically and invalidates the previous key", async () => {
    await withTestDatabase(async (database) => {
      const { app, runtime } = await setup(database);
      try {
        const original = generateApiKey();
        const inserted = await insertApiKey(database, {
          tenantId: runtime.tenantId,
          name: "primary",
          keyPrefix: original.keyPrefix,
          keyHash: original.keyHash,
          permissions: ["read", "write"],
        });
        const replacement = generateApiKey();
        const rotated = await rotateApiKey(database, {
          tenantId: runtime.tenantId,
          keyId: inserted.id,
          name: "primary-rotated",
          keyPrefix: replacement.keyPrefix,
          keyHash: replacement.keyHash,
        });
        expect(rotated?.replacement.rotated_from).toBe(inserted.id);
        expect(rotated?.previous.status).toBe("revoked");

        const oldKey = await call(app, {
          method: "GET",
          url: "/v1/customers",
          headers: { authorization: `Bearer ${original.key}` },
        });
        expect(oldKey.statusCode).toBe(401);

        const newKey = await call(app, {
          method: "GET",
          url: "/v1/customers",
          headers: { authorization: `Bearer ${replacement.key}` },
        });
        expect(newKey.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });
  });

  it("rejects API keys issued for another tenant", async () => {
    await withTestDatabase(async (database) => {
      const { app, runtime } = await setup(database);
      try {
        const otherTenant = await database.query<{ id: string }>(
          `INSERT INTO tenants (slug, name) VALUES ('other-tenant', 'Other tenant') RETURNING id`,
        );
        const generated = generateApiKey();
        await insertApiKey(database, {
          tenantId: otherTenant.rows[0]!.id,
          name: "other-tenant-key",
          keyPrefix: generated.keyPrefix,
          keyHash: generated.keyHash,
        });

        const response = await call(app, {
          method: "GET",
          url: "/v1/customers",
          headers: { authorization: `Bearer ${generated.key}` },
        });
        expect(response.statusCode).toBe(401);
        expect(response.body.error?.code).toBe("UNAUTHORIZED");
        expect(runtime.tenantId).not.toBe(otherTenant.rows[0]!.id);
      } finally {
        await app.close();
      }
    });
  });

  it("creates, lists, paginates, suspends and archives customers idempotently", async () => {
    await withTestDatabase(async (database) => {
      const { app, runtime } = await setup(database);
      try {
        const created = await call(app, {
          method: "POST",
          url: "/v1/customers",
          headers: { ...AUTH, "idempotency-key": "create-001" },
          payload: { externalId: "api_customer_001" },
        });
        expect(created.statusCode).toBe(201);
        expect(created.body.data.externalId).toBe("api_customer_001");
        expect(created.body.data.destination.depositAddress).toMatch(/^W[A-Z2-7]{68}$/);
        expect(typeof created.body.data.destination.muxedId).toBe("string");
        expect(created.body.data.destination.contractId).toBe(runtime.destinationContractId);

        const replay = await call(app, {
          method: "POST",
          url: "/v1/customers",
          headers: { ...AUTH, "idempotency-key": "create-001" },
          payload: { externalId: "api_customer_001" },
        });
        expect(replay.statusCode).toBe(201);
        expect(replay.body.data.id).toBe(created.body.data.id);
        expect(replay.body.data.destination.depositAddress).toBe(
          created.body.data.destination.depositAddress,
        );

        const conflict = await call(app, {
          method: "POST",
          url: "/v1/customers",
          headers: { ...AUTH, "idempotency-key": "create-001" },
          payload: { externalId: "different_customer" },
        });
        expect(conflict.statusCode).toBe(409);
        expect(conflict.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");

        const sameExternal = await call(app, {
          method: "POST",
          url: "/v1/customers",
          headers: AUTH,
          payload: { externalId: "api_customer_001" },
        });
        expect(sameExternal.statusCode).toBe(201);
        expect(sameExternal.body.data.id).toBe(created.body.data.id);

        for (let index = 2; index <= 4; index += 1) {
          const response = await call(app, {
            method: "POST",
            url: "/v1/customers",
            headers: AUTH,
            payload: { externalId: `api_customer_00${index}` },
          });
          expect(response.statusCode).toBe(201);
        }
        const count = await database.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM customers",
        );
        expect(count.rows[0]?.count).toBe(4);

        const page1 = await call(app, {
          method: "GET",
          url: "/v1/customers?limit=2",
          headers: AUTH,
        });
        expect(page1.statusCode).toBe(200);
        expect(page1.body.data.items).toHaveLength(2);
        expect(page1.body.data.nextCursor).toBeTruthy();

        const page2 = await call(app, {
          method: "GET",
          url: `/v1/customers?limit=2&cursor=${encodeURIComponent(page1.body.data.nextCursor)}`,
          headers: AUTH,
        });
        expect(page2.statusCode).toBe(200);
        expect(page2.body.data.items).toHaveLength(2);
        expect(page2.body.data.items[0].id).not.toBe(page1.body.data.items[0].id);

        const fetched = await call(app, {
          method: "GET",
          url: `/v1/customers/${created.body.data.id}`,
          headers: AUTH,
        });
        expect(fetched.statusCode).toBe(200);
        expect(fetched.body.data.destination.depositAddress).toBe(
          created.body.data.destination.depositAddress,
        );

        const deposit = await call(app, {
          method: "GET",
          url: `/v1/customers/${created.body.data.id}/deposit-address`,
          headers: AUTH,
        });
        expect(deposit.statusCode).toBe(200);
        expect(deposit.body.data.depositAddress).toBe(created.body.data.destination.depositAddress);

        const suspended = await call(app, {
          method: "POST",
          url: `/v1/customers/${created.body.data.id}/suspend`,
          headers: AUTH,
        });
        expect(suspended.statusCode).toBe(200);
        expect(suspended.body.data.status).toBe("suspended");

        const archived = await call(app, {
          method: "POST",
          url: `/v1/customers/${created.body.data.id}/archive`,
          headers: AUTH,
        });
        expect(archived.statusCode).toBe(200);
        expect(archived.body.data.status).toBe("archived");

        const afterArchive = await call(app, {
          method: "GET",
          url: `/v1/customers/${created.body.data.id}/deposit-address`,
          headers: AUTH,
        });
        expect(afterArchive.statusCode).toBe(200);
        expect(afterArchive.body.data.depositAddress).toBe(
          created.body.data.destination.depositAddress,
        );
      } finally {
        await app.close();
      }
    });
  });

  it("validates input and returns consistent error envelopes", async () => {
    await withTestDatabase(async (database) => {
      const { app } = await setup(database);
      try {
        const empty = await call(app, {
          method: "POST",
          url: "/v1/customers",
          headers: AUTH,
          payload: { externalId: "" },
        });
        expect(empty.statusCode).toBe(400);
        expect(empty.body.error?.code).toBe("INVALID_INPUT");

        const extra = await call(app, {
          method: "POST",
          url: "/v1/customers",
          headers: AUTH,
          payload: { externalId: "ok", unexpected: true },
        });
        expect(extra.statusCode).toBe(400);

        const badUuid = await call(app, {
          method: "GET",
          url: "/v1/customers/not-a-uuid",
          headers: AUTH,
        });
        expect(badUuid.statusCode).toBe(400);

        const missing = await call(app, {
          method: "GET",
          url: "/v1/customers/00000000-0000-4000-8000-000000000000",
          headers: AUTH,
        });
        expect(missing.statusCode).toBe(404);
        expect(missing.body.error?.code).toBe("CUSTOMER_NOT_FOUND");

        const badLimit = await call(app, {
          method: "GET",
          url: "/v1/customers?limit=1;DROP%20TABLE%20customers",
          headers: AUTH,
        });
        expect(badLimit.statusCode).toBe(400);

        const injection = await call(app, {
          method: "POST",
          url: "/v1/customers",
          headers: AUTH,
          payload: { externalId: "'; DROP TABLE customers; --" },
        });
        expect(injection.statusCode).toBe(201);
        const tableStillExists = await database.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM customers",
        );
        expect(tableStillExists.rows[0]?.count).toBe(1);

        const notFound = await call(app, { method: "GET", url: "/v1/does-not-exist", headers: AUTH });
        expect(notFound.statusCode).toBe(404);
        expect(notFound.body.error?.code).toBe("NOT_FOUND");
      } finally {
        await app.close();
      }
    });
  });

  it("exposes payments, filters, reconciliation and webhook management", async () => {
    await withTestDatabase(async (database) => {
      const { app, runtime } = await setup(database);
      try {
        const registry = new CustomerRegistry({ database, runtime });
        const [customer] = await createTestCustomers(registry, 1);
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
        const valid = paymentEvent(runtime, {
          eventId: "api-pay-1",
          ledger: 1001,
          muxedId: BigInt(customer!.destination.muxedId),
          amount: 2_000_000n,
        });
        await engine.processEvent(valid, { status: "SUCCESS", ledger: 1001 });
        const unmatched = paymentEvent(runtime, {
          eventId: "api-pay-unknown",
          ledger: 1002,
          muxedId: 777777n,
        });
        await engine.processEvent(unmatched, { status: "SUCCESS", ledger: 1002 });

        const payments = await call(app, { method: "GET", url: "/v1/payments", headers: AUTH });
        expect(payments.statusCode).toBe(200);
        expect(payments.body.data.items).toHaveLength(2);

        const unmatchedOnly = await call(app, {
          method: "GET",
          url: "/v1/payments?attributionStatus=unmatched",
          headers: AUTH,
        });
        expect(unmatchedOnly.body.data.items).toHaveLength(1);
        expect(unmatchedOnly.body.data.items[0].attributionStatus).toBe("unmatched");

        const byCustomer = await call(app, {
          method: "GET",
          url: `/v1/customers/${customer!.id}/payments`,
          headers: AUTH,
        });
        expect(byCustomer.statusCode).toBe(200);
        expect(byCustomer.body.data.items).toHaveLength(1);
        const paymentId = byCustomer.body.data.items[0].id;

        const detail = await call(app, {
          method: "GET",
          url: `/v1/payments/${paymentId}`,
          headers: AUTH,
        });
        expect(detail.statusCode).toBe(200);
        expect(detail.body.data.amountRaw).toBe("2000000");

        const missingPayment = await call(app, {
          method: "GET",
          url: "/v1/payments/00000000-0000-4000-8000-000000000000",
          headers: AUTH,
        });
        expect(missingPayment.statusCode).toBe(404);

        const noReconciliation = await call(app, {
          method: "GET",
          url: "/v1/reconciliation/latest",
          headers: AUTH,
        });
        expect(noReconciliation.statusCode).toBe(404);
        expect(noReconciliation.body.error?.code).toBe("RECONCILIATION_RUN_NOT_FOUND");

        const run = await call(app, {
          method: "POST",
          url: "/v1/reconciliation/run",
          headers: AUTH,
        });
        expect(run.statusCode).toBe(200);
        expect(run.body.data.status).toBe("passed");

        const latest = await call(app, {
          method: "GET",
          url: "/v1/reconciliation/latest",
          headers: AUTH,
        });
        expect(latest.statusCode).toBe(200);
        expect(latest.body.data.id).toBe(run.body.data.id);

        const issues = await call(app, {
          method: "GET",
          url: "/v1/reconciliation/issues",
          headers: AUTH,
        });
        expect(issues.statusCode).toBe(200);
        expect(issues.body.data.some((issue: { type: string }) => issue.type === "unmatched_payment")).toBe(true);

        const webhook = await call(app, {
          method: "POST",
          url: "/v1/webhooks",
          headers: AUTH,
          payload: { url: "https://127.0.0.1:8443/hook", description: "api test" },
        });
        expect(webhook.statusCode).toBe(201);
        expect(webhook.body.data.secret.startsWith("whsec_")).toBe(true);

        const listWebhooks = await call(app, { method: "GET", url: "/v1/webhooks", headers: AUTH });
        expect(listWebhooks.statusCode).toBe(200);
        expect(JSON.stringify(listWebhooks.body)).not.toContain(webhook.body.data.secret);

        const deliveries = await call(app, {
          method: "GET",
          url: `/v1/webhooks/${webhook.body.data.endpoint.id}/deliveries`,
          headers: AUTH,
        });
        expect(deliveries.statusCode).toBe(200);
        expect(deliveries.body.data).toEqual([]);

        const revoked = await call(app, {
          method: "DELETE",
          url: `/v1/webhooks/${webhook.body.data.endpoint.id}`,
          headers: AUTH,
        });
        expect(revoked.statusCode).toBe(200);
        expect(revoked.body.data.status).toBe("revoked");
      } finally {
        await app.close();
      }
    });
  });

  it("returns 503 for webhook routes when no encryption key is configured", async () => {
    await withTestDatabase(async (database) => {
      const { app } = await setup(database, { MUXFLOW_ENCRYPTION_KEY: "" });
      try {
        const response = await call(app, {
          method: "POST",
          url: "/v1/webhooks",
          headers: AUTH,
          payload: { url: "https://127.0.0.1:8443/hook" },
        });
        expect(response.statusCode).toBe(503);
        expect(response.body.error?.code).toBe("WEBHOOK_SECRET_UNAVAILABLE");
      } finally {
        await app.close();
      }
    });
  });

  it("enforces the configured rate limit with a retry-after header", async () => {
    await withTestDatabase(async (database) => {
      const { app } = await setup(database, { MUXFLOW_RATE_LIMIT_PER_MINUTE: "3" });
      try {
        const statuses: number[] = [];
        let retryAfter: unknown;
        for (let index = 0; index < 4; index += 1) {
          const response = await call(app, {
            method: "GET",
            url: "/v1/customers",
            headers: AUTH,
          });
          statuses.push(response.statusCode);
          if (response.statusCode === 429) {
            retryAfter = response.headers["retry-after"];
            expect(response.body.error?.code).toBe("RATE_LIMITED");
          }
        }
        expect(statuses).toEqual([200, 200, 200, 429]);
        expect(Number(retryAfter)).toBeGreaterThan(0);
      } finally {
        await app.close();
      }
    });
  });
});
