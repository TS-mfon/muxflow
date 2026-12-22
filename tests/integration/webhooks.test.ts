import { describe, expect, it } from "vitest";
import { CustomerRegistry } from "@muxflow/customer-registry";
import { listWebhookOutboxByPayment } from "@muxflow/database";
import { PaymentEngine } from "@muxflow/payment-engine";
import {
  SIGNATURE_VERSION,
  WEBHOOK_HEADERS,
  WebhookDeliveryWorker,
  WebhookService,
  isPrivateOrReservedAddress,
  validateWebhookTarget,
  verifyWebhookRequest,
  verifyWebhookSignature,
} from "@muxflow/webhooks";
import { buildSacTransferEvent } from "@muxflow/simulator";
import {
  bootstrapTestRuntime,
  createTestCustomers,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

const SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";
const HOOK_URL = "https://127.0.0.1:8443/hook";

async function setup(database: Parameters<typeof bootstrapTestRuntime>[0]) {
  const env = testEnv("postgres://unused");
  const runtime = await bootstrapTestRuntime(database, env);
  const registry = new CustomerRegistry({ database, runtime });
  const customers = await createTestCustomers(registry, 2);
  const webhookService = new WebhookService({
    database,
    encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
    urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
  });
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
  return { env, runtime, registry, customers, webhookService, engine };
}

async function processPayment(
  engine: PaymentEngine,
  runtime: Awaited<ReturnType<typeof bootstrapTestRuntime>>,
  input: { eventId: string; ledger: number; muxedId: bigint; amount?: bigint },
) {
  const event = buildSacTransferEvent({
    eventId: input.eventId,
    contractId: runtime.asset.contractId,
    fromAddress: SOURCE,
    toContractId: runtime.destinationContractId,
    asset: runtime.asset.sep0011Asset,
    amount: input.amount ?? 2_500_000n,
    muxedId: input.muxedId,
    ledger: input.ledger,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
  });
  return engine.processEvent(event, { status: "SUCCESS", ledger: input.ledger });
}

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function recordingFetch(responses: Array<() => Response>) {
  const captured: CapturedRequest[] = [];
  let call = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[key.toLowerCase()] = value;
    }
    captured.push({ url, headers, body: String(init?.body ?? "") });
    const responder = responses[Math.min(call, responses.length - 1)]!;
    call += 1;
    return responder();
  };
  return { fetchImpl, captured };
}

describe("webhook integration", () => {
  it("stores webhook secrets encrypted and only returns the plaintext once", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, webhookService } = await setup(database);
      const created = await webhookService.createEndpoint({
        tenantId: runtime.tenantId,
        url: HOOK_URL,
        description: "test endpoint",
      });
      expect(created.secret.startsWith("whsec_")).toBe(true);
      expect(created.endpoint.secretLast4).toBe(created.secret.slice(-4));
      expect(JSON.stringify(created.endpoint)).not.toContain(created.secret);

      const stored = await database.query<{ secret_encrypted: string }>(
        "SELECT secret_encrypted FROM webhook_endpoints WHERE id = $1",
        [created.endpoint.id],
      );
      expect(stored.rows[0]?.secret_encrypted.startsWith("v1.")).toBe(true);
      expect(stored.rows[0]?.secret_encrypted).not.toContain(created.secret);

      const listed = await webhookService.listEndpoints(runtime.tenantId);
      expect(listed).toHaveLength(1);
      expect(JSON.stringify(listed)).not.toContain(created.secret);

      const decrypted = await webhookService.getEndpointSecret(runtime.tenantId, created.endpoint.id);
      expect(decrypted).toBe(created.secret);
    });
  });

  it("enforces webhook URL and SSRF policy by default", async () => {
    expect(isPrivateOrReservedAddress("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedAddress("10.1.2.3")).toBe(true);
    expect(isPrivateOrReservedAddress("192.168.1.10")).toBe(true);
    expect(isPrivateOrReservedAddress("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedAddress("::1")).toBe(true);
    expect(isPrivateOrReservedAddress("fc00::1")).toBe(true);
    expect(isPrivateOrReservedAddress("2001:db8::1")).toBe(true);
    expect(isPrivateOrReservedAddress("93.184.216.34")).toBe(false);

    await expect(
      validateWebhookTarget("http://example.com/hook", { skipDnsResolution: true }),
    ).rejects.toMatchObject({ code: "WEBHOOK_URL_REJECTED" });
    await expect(
      validateWebhookTarget("https://127.0.0.1/hook"),
    ).rejects.toMatchObject({ code: "WEBHOOK_URL_REJECTED" });
    await expect(
      validateWebhookTarget("https://user:pass@example.com/hook", { skipDnsResolution: true }),
    ).rejects.toMatchObject({ code: "WEBHOOK_URL_REJECTED" });
    await expect(
      validateWebhookTarget("https://metadata.google.internal/computeMetadata", {
        skipDnsResolution: true,
      }),
    ).rejects.toMatchObject({ code: "WEBHOOK_URL_REJECTED" });
    await expect(
      validateWebhookTarget("ftp://example.com/hook", { skipDnsResolution: true }),
    ).rejects.toMatchObject({ code: "WEBHOOK_URL_REJECTED" });

    const allowed = await validateWebhookTarget("https://example.com/hook", {
      skipDnsResolution: true,
    });
    expect(allowed.url.hostname).toBe("example.com");

    await withTestDatabase(async (database) => {
      const { env, runtime } = await setup(database);
      const strictService = new WebhookService({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
      });
      await expect(
        strictService.createEndpoint({ tenantId: runtime.tenantId, url: "http://127.0.0.1/hook" }),
      ).rejects.toMatchObject({ code: "WEBHOOK_URL_REJECTED" });
      await expect(
        strictService.createEndpoint({ tenantId: runtime.tenantId, url: "https://127.0.0.1/hook" }),
      ).rejects.toMatchObject({ code: "WEBHOOK_URL_REJECTED" });
    });
  });

  it("enqueues only attributed payments and deduplicates outbox rows", async () => {
    await withTestDatabase(async (database) => {
      const { runtime, customers, webhookService, engine } = await setup(database);
      const endpoint = await webhookService.createEndpoint({
        tenantId: runtime.tenantId,
        url: HOOK_URL,
      });

      const attributed = await processPayment(engine, runtime, {
        eventId: "hook-enqueue-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
      });
      expect(attributed.status).toBe("processed");
      const outbox = await listWebhookOutboxByPayment(database, attributed.payment!.id);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]?.status).toBe("pending");

      const unmatched = await processPayment(engine, runtime, {
        eventId: "hook-enqueue-unknown",
        ledger: 1002,
        muxedId: 9_999_999n,
      });
      expect(unmatched.status).toBe("unmatched");
      const unmatchedOutbox = await listWebhookOutboxByPayment(database, unmatched.payment!.id);
      expect(unmatchedOutbox).toHaveLength(0);

      const duplicate = await webhookService.enqueuePaymentConfirmed(database, {
        payment: attributed.payment!,
        externalCustomerId: customers[0]!.externalId,
        assetCode: runtime.asset.code,
      });
      expect(duplicate.enqueued).toBe(0);
      expect(await listWebhookOutboxByPayment(database, attributed.payment!.id)).toHaveLength(1);
      expect(endpoint.endpoint.status).toBe("active");
    });
  });

  it("delivers a signed payment.confirmed webhook and records the attempt", async () => {
    await withTestDatabase(async (database) => {
      const { env, runtime, customers, webhookService, engine } = await setup(database);
      const created = await webhookService.createEndpoint({
        tenantId: runtime.tenantId,
        url: HOOK_URL,
      });
      const processed = await processPayment(engine, runtime, {
        eventId: "hook-deliver-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
        amount: 12_345_678n,
      });

      const { fetchImpl, captured } = recordingFetch([() => new Response("ok", { status: 200 })]);
      const worker = new WebhookDeliveryWorker({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
        workerId: "test-worker",
        urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
        fetchImpl,
      });
      const summary = await worker.processBatch();
      expect(summary).toEqual({ claimed: 1, delivered: 1, failed: 0, deadLettered: 0 });
      expect(captured).toHaveLength(1);

      const request = captured[0]!;
      expect(request.url).toBe(HOOK_URL);
      expect(request.headers[WEBHOOK_HEADERS.eventId]).toBe(`evt_pay_${processed.payment!.id}_confirmed`);
      expect(request.headers[WEBHOOK_HEADERS.eventType]).toBe("payment.confirmed");
      expect(request.headers[WEBHOOK_HEADERS.signatureVersion]).toBe(SIGNATURE_VERSION);
      expect(request.headers[WEBHOOK_HEADERS.deliveryId]).toBeTruthy();
      expect(request.headers[WEBHOOK_HEADERS.signature]).toMatch(/^v1=[0-9a-f]{64}$/);

      expect(
        verifyWebhookRequest({
          headers: request.headers,
          rawBody: request.body,
          secret: created.secret,
        }),
      ).toBe(true);
      expect(
        verifyWebhookRequest({
          headers: request.headers,
          rawBody: `${request.body} `,
          secret: created.secret,
        }),
      ).toBe(false);
      expect(
        verifyWebhookSignature({
          secret: created.secret,
          timestamp: request.headers[WEBHOOK_HEADERS.timestamp]!,
          rawBody: request.body,
          signature: request.headers[WEBHOOK_HEADERS.signature]!,
          toleranceSeconds: 300,
          nowSeconds: Math.floor(Date.now() / 1000) + 10_000,
        }),
      ).toBe(false);

      const payload = JSON.parse(request.body) as {
        type: string;
        data: { customerId: string; amount: string; amountRaw: string; muxedId: string; transactionHash: string };
      };
      expect(payload.type).toBe("payment.confirmed");
      expect(payload.data.customerId).toBe(customers[0]!.externalId);
      expect(payload.data.amount).toBe("1.2345678");
      expect(payload.data.amountRaw).toBe("12345678");
      expect(payload.data.muxedId).toBe(customers[0]!.destination.muxedId);
      expect(payload.data.transactionHash).toMatch(/^[0-9a-f]{64}$/);
      expect(request.body).not.toContain(created.secret);

      const deliveries = await webhookService.getDeliveries(
        runtime.tenantId,
        created.endpoint.id,
      );
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]?.status).toBe("delivered");
      expect(deliveries[0]?.attempts).toBe(1);
      expect(deliveries[0]?.attemptsHistory[0]?.status).toBe("success");
      expect(deliveries[0]?.attemptsHistory[0]?.httpStatus).toBe(200);

      const paymentRow = await database.query<{ payment_status: string; webhook_status: string; accounting_status: string }>(
        "SELECT payment_status, webhook_status, accounting_status FROM payments WHERE id = $1",
        [processed.payment!.id],
      );
      expect(paymentRow.rows[0]).toEqual({
        payment_status: "confirmed",
        webhook_status: "delivered",
        accounting_status: "posted",
      });
    });
  });

  it("retries a failed delivery and succeeds on a later attempt", async () => {
    await withTestDatabase(async (database) => {
      const { env, runtime, customers, webhookService, engine } = await setup(database);
      await webhookService.createEndpoint({ tenantId: runtime.tenantId, url: HOOK_URL });
      const processed = await processPayment(engine, runtime, {
        eventId: "hook-retry-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
      });

      const { fetchImpl, captured } = recordingFetch([
        () => new Response("server error", { status: 500 }),
        () => new Response("ok", { status: 200 }),
      ]);
      const worker = new WebhookDeliveryWorker({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
        workerId: "retry-worker",
        urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
        fetchImpl,
        retryBaseDelayMs: 60_000,
        jitterRatio: 0,
      });

      const first = await worker.processBatch();
      expect(first.failed).toBe(1);
      const afterFirst = await listWebhookOutboxByPayment(database, processed.payment!.id);
      expect(afterFirst[0]?.status).toBe("retrying");
      expect(afterFirst[0]?.attempts).toBe(1);
      expect(afterFirst[0]?.last_error).toContain("500");

      await database.query(
        "UPDATE webhook_outbox SET next_attempt_at = now() - interval '1 second' WHERE payment_id = $1",
        [processed.payment!.id],
      );
      const second = await worker.processBatch();
      expect(second.delivered).toBe(1);
      expect(captured).toHaveLength(2);

      const outbox = await listWebhookOutboxByPayment(database, processed.payment!.id);
      expect(outbox[0]?.status).toBe("delivered");
      expect(outbox[0]?.attempts).toBe(2);

      const attempts = await database.query<{ attempt_number: number; status: string; http_status: number }>(
        "SELECT attempt_number, status, http_status FROM webhook_attempts WHERE outbox_id = $1 ORDER BY attempt_number",
        [outbox[0]!.id],
      );
      expect(attempts.rows).toEqual([
        { attempt_number: 1, status: "failure", http_status: 500 },
        { attempt_number: 2, status: "success", http_status: 200 },
      ]);
    });
  });

  it("dead-letters after max attempts without changing financial status", async () => {
    await withTestDatabase(async (database) => {
      const { env, runtime, customers, webhookService, engine } = await setup(database);
      await webhookService.createEndpoint({ tenantId: runtime.tenantId, url: HOOK_URL });
      const processed = await processPayment(engine, runtime, {
        eventId: "hook-dead-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
      });
      await database.query(
        "UPDATE webhook_outbox SET max_attempts = 2 WHERE payment_id = $1",
        [processed.payment!.id],
      );

      const { fetchImpl } = recordingFetch([() => new Response("unavailable", { status: 503 })]);
      const worker = new WebhookDeliveryWorker({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
        workerId: "dead-worker",
        urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
        fetchImpl,
        retryBaseDelayMs: 0,
        jitterRatio: 0,
      });

      await worker.processBatch();
      await database.query(
        "UPDATE webhook_outbox SET next_attempt_at = now() - interval '1 second' WHERE payment_id = $1",
        [processed.payment!.id],
      );
      const second = await worker.processBatch();
      expect(second.deadLettered).toBe(1);

      const outbox = await listWebhookOutboxByPayment(database, processed.payment!.id);
      expect(outbox[0]?.status).toBe("dead_lettered");
      expect(outbox[0]?.attempts).toBe(2);

      const paymentRow = await database.query<{ payment_status: string; accounting_status: string; webhook_status: string }>(
        "SELECT payment_status, accounting_status, webhook_status FROM payments WHERE id = $1",
        [processed.payment!.id],
      );
      expect(paymentRow.rows[0]).toEqual({
        payment_status: "confirmed",
        accounting_status: "posted",
        webhook_status: "dead_lettered",
      });
    });
  });

  it("treats redirects as failures and does not follow them", async () => {
    await withTestDatabase(async (database) => {
      const { env, runtime, customers, webhookService, engine } = await setup(database);
      await webhookService.createEndpoint({ tenantId: runtime.tenantId, url: HOOK_URL });
      const processed = await processPayment(engine, runtime, {
        eventId: "hook-redirect-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
      });

      let redirectMode: RequestRedirect | undefined;
      const fetchImpl: typeof fetch = async (_input, init) => {
        redirectMode = init?.redirect;
        return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
      };
      const worker = new WebhookDeliveryWorker({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
        workerId: "redirect-worker",
        urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
        fetchImpl,
        jitterRatio: 0,
      });
      const summary = await worker.processBatch();
      expect(redirectMode).toBe("manual");
      expect(summary.failed).toBe(1);
      const outbox = await listWebhookOutboxByPayment(database, processed.payment!.id);
      expect(outbox[0]?.status).toBe("retrying");
      expect(outbox[0]?.last_error).toContain("302");
    });
  });

  it("stops enqueueing for revoked endpoints and dead-letters pending deliveries", async () => {
    await withTestDatabase(async (database) => {
      const { env, runtime, customers, webhookService, engine } = await setup(database);
      const created = await webhookService.createEndpoint({
        tenantId: runtime.tenantId,
        url: HOOK_URL,
      });
      const first = await processPayment(engine, runtime, {
        eventId: "hook-revoke-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
      });
      await webhookService.revokeEndpoint(runtime.tenantId, created.endpoint.id);

      const second = await processPayment(engine, runtime, {
        eventId: "hook-revoke-2",
        ledger: 1002,
        muxedId: BigInt(customers[1]!.destination.muxedId),
      });
      expect(await listWebhookOutboxByPayment(database, second.payment!.id)).toHaveLength(0);
      const secondRow = await database.query<{ webhook_status: string }>(
        "SELECT webhook_status FROM payments WHERE id = $1",
        [second.payment!.id],
      );
      expect(secondRow.rows[0]?.webhook_status).toBe("not_applicable");

      const worker = new WebhookDeliveryWorker({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
        workerId: "revoked-worker",
        urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
        fetchImpl: async () => new Response("should not be called", { status: 200 }),
      });
      const summary = await worker.processBatch();
      expect(summary.deadLettered).toBe(1);
      const outbox = await listWebhookOutboxByPayment(database, first.payment!.id);
      expect(outbox[0]?.status).toBe("dead_lettered");
      expect(outbox[0]?.last_error).toBe("endpoint_inactive");
    });
  });

  it("reclaims an expired delivery lease and delivers exactly once", async () => {
    await withTestDatabase(async (database) => {
      const { env, runtime, customers, webhookService, engine } = await setup(database);
      await webhookService.createEndpoint({ tenantId: runtime.tenantId, url: HOOK_URL });
      const processed = await processPayment(engine, runtime, {
        eventId: "hook-lease-1",
        ledger: 1001,
        muxedId: BigInt(customers[0]!.destination.muxedId),
      });
      await database.query(
        `UPDATE webhook_outbox
         SET status = 'processing', lease_owner = 'crashed-worker',
             lease_expires_at = now() - interval '1 minute'
         WHERE payment_id = $1`,
        [processed.payment!.id],
      );

      const { fetchImpl, captured } = recordingFetch([() => new Response("ok", { status: 200 })]);
      const worker = new WebhookDeliveryWorker({
        database,
        encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
        workerId: "recovery-worker",
        urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
        fetchImpl,
      });
      const summary = await worker.processBatch();
      expect(summary).toEqual({ claimed: 1, delivered: 1, failed: 0, deadLettered: 0 });
      expect(captured).toHaveLength(1);
      const outbox = await listWebhookOutboxByPayment(database, processed.payment!.id);
      expect(outbox[0]?.status).toBe("delivered");
    });
  });
});
