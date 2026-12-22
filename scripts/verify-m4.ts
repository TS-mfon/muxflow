import { parseEnv } from "@muxflow/core";
import { bootstrapRuntimeConfig, CustomerRegistry } from "@muxflow/customer-registry";
import { verifyDatabaseIntegrity } from "@muxflow/recovery";
import { buildApiServer } from "@muxflow/server";
import {
  STELLAR_TESTNET_PASSPHRASE,
  VERIFIED_TESTNET_ASSETS,
} from "@muxflow/stellar";
import {
  MilestoneVerifier,
  assert,
  ensureTestEnvironment,
  withVerificationDatabase,
} from "./lib/verification.js";

ensureTestEnvironment();

const USDC = VERIFIED_TESTNET_ASSETS.USDC!;
const API_KEY = "muxflow-m4-verification-api-key";

function envFor(databaseUrl: string) {
  return parseEnv({
    MUXFLOW_NETWORK: "testnet",
    MUXFLOW_NETWORK_PASSPHRASE: STELLAR_TESTNET_PASSPHRASE,
    MUXFLOW_RPC_URL: "http://127.0.0.1:1",
    MUXFLOW_ASSET_CODE: USDC.code,
    MUXFLOW_ASSET_ISSUER: USDC.issuer ?? "",
    MUXFLOW_ASSET_CONTRACT_ID: USDC.contractId,
    MUXFLOW_ASSET_DECIMALS: String(USDC.decimals),
    MUXFLOW_DESTINATION_CONTRACT_ID: USDC.contractId,
    MUXFLOW_DATABASE_URL: databaseUrl,
    MUXFLOW_API_HOST: "127.0.0.1",
    MUXFLOW_API_PORT: "3000",
    MUXFLOW_API_KEY: API_KEY,
    MUXFLOW_RATE_LIMIT_PER_MINUTE: "100000",
    MUXFLOW_RATE_LIMIT_WINDOW_MS: "60000",
    MUXFLOW_LOG_LEVEL: "silent",
    MUXFLOW_ENCRYPTION_KEY: "22".repeat(32),
    MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES: "true",
    MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP: "true",
    MUXFLOW_WEBHOOK_TIMEOUT_MS: "5000",
    MUXFLOW_INDEXER_POLL_INTERVAL_MS: "50",
    MUXFLOW_INDEXER_PAGE_LIMIT: "1000",
    MUXFLOW_INDEXER_MAX_PAGES_PER_POLL: "100",
    MUXFLOW_INDEXER_METRICS_PORT: "0",
    MUXFLOW_WORKER_METRICS_PORT: "0",
    MUXFLOW_WORKER_POLL_INTERVAL_MS: "50",
  });
}

const EXPECTED_OPENAPI_PATHS = [
  "/health",
  "/metrics",
  "/openapi.json",
  "/ready",
  "/v1/customers",
  "/v1/customers/{id}",
  "/v1/customers/{id}/archive",
  "/v1/customers/{id}/deposit-address",
  "/v1/customers/{id}/payments",
  "/v1/customers/{id}/suspend",
  "/v1/payments",
  "/v1/payments/{id}",
  "/v1/reconciliation/issues",
  "/v1/reconciliation/latest",
  "/v1/reconciliation/run",
  "/v1/webhooks",
  "/v1/webhooks/{id}",
  "/v1/webhooks/{id}/deliveries",
].sort();

async function main(): Promise<void> {
  const verifier = new MilestoneVerifier(
    "M4",
    "API, webhooks, security, backup/restore and external recovery",
  );
  const suite = await verifier.runTests([
    "tests/integration/api.test.ts",
    "tests/integration/webhooks.test.ts",
    "tests/integration/backup-restore.test.ts",
    "tests/chaos/recovery.test.ts",
    "tests/adversarial/security.test.ts",
    "tests/unit/webhooks.test.ts",
    "tests/unit/sdk.test.ts",
  ]);
  const suitePassed = suite.success && suite.failedTests === 0;
  const hasTitle = (text: string): boolean => suite.testTitles.some((title) => title.includes(text));

  await withVerificationDatabase(async (database, databaseUrl) => {
    const env = envFor(databaseUrl);
    const runtime = await bootstrapRuntimeConfig(database, env);
    const registry = new CustomerRegistry({ database, runtime });
    const customer = await registry.createCustomer({ externalId: "m4_restart_customer" });
    const integrity = await verifyDatabaseIntegrity(database);

    const app1 = await buildApiServer({ database, runtime, env, logger: false });
    let firstAddress = "";
    let openApi: {
      paths: Record<string, Record<string, unknown>>;
    } | null = null;
    try {
      const response = await app1.inject({
        method: "GET",
        url: `/v1/customers/${customer.id}`,
        headers: { authorization: `Bearer ${API_KEY}` },
      });
      assert(response.statusCode === 200, `API customer lookup returned ${response.statusCode}`);
      const body = response.json() as {
        success: boolean;
        data: { destination: { depositAddress: string } };
      };
      assert(body.success, "API response was not successful");
      firstAddress = body.data.destination.depositAddress;

      const openApiResponse = await app1.inject({ method: "GET", url: "/openapi.json" });
      assert(openApiResponse.statusCode === 200, "OpenAPI endpoint failed");
      openApi = (openApiResponse.json() as { data: { paths: Record<string, Record<string, unknown>> } }).data;
    } finally {
      await app1.close();
    }

    assert(openApi !== null, "OpenAPI document was not captured");
    const documentedPaths = Object.keys(openApi!.paths).sort();
    assert(
      JSON.stringify(documentedPaths) === JSON.stringify(EXPECTED_OPENAPI_PATHS),
      `OpenAPI paths differ from actual routes: ${documentedPaths.join(", ")}`,
    );

    const app2 = await buildApiServer({ database, runtime, env, logger: false });
    let secondAddress = "";
    try {
      for (const [path, operations] of Object.entries(openApi!.paths)) {
        const fastifyPath = path.replace(/\{([^}]+)\}/g, ":$1");
        for (const method of Object.keys(operations)) {
          const upper = method.toUpperCase();
          assert(
            app2.hasRoute({ method: upper as never, url: fastifyPath }),
            `OpenAPI documents missing route ${upper} ${path}`,
          );
        }
      }
      const response = await app2.inject({
        method: "GET",
        url: `/v1/customers/${customer.id}`,
        headers: { authorization: `Bearer ${API_KEY}` },
      });
      assert(response.statusCode === 200, "customer lookup failed after API restart");
      secondAddress = (
        response.json() as { data: { destination: { depositAddress: string } } }
      ).data.destination.depositAddress;
    } finally {
      await app2.close();
    }

    await verifier.check(
      "A4.1",
      "All /v1 routes require a valid API key",
      () => {
        assert(suitePassed, "API or security test suite failed");
        assert(hasTitle("requires a valid API key for all /v1 routes"), "API authentication test missing");
      },
    );

    await verifier.check(
      "A4.2",
      "API keys support read/write permissions and revocation",
      () => {
        assert(suitePassed, "API test suite failed");
        assert(hasTitle("enforces read/write permissions and revocation"), "permission test missing");
      },
    );

    await verifier.check(
      "A4.3",
      "API keys issued for another tenant are rejected",
      () => {
        assert(suitePassed, "API test suite failed");
        assert(hasTitle("rejects API keys issued for another tenant"), "cross-tenant test missing");
      },
    );

    await verifier.check(
      "A4.4",
      "Customer CRUD, pagination, suspension, archive and idempotency work through the API",
      () => {
        assert(suitePassed, "API test suite failed");
        assert(hasTitle("creates, lists, paginates, suspends and archives customers"), "customer API test missing");
      },
    );

    await verifier.check(
      "A4.5",
      "Payments, filters, reconciliation and webhook management endpoints work",
      () => {
        assert(suitePassed, "API test suite failed");
        assert(hasTitle("exposes payments, filters, reconciliation and webhook management"), "resource API test missing");
      },
    );

    await verifier.check(
      "A4.6",
      "Input validation, error envelopes and SQL-injection resistance are enforced",
      () => {
        assert(suitePassed, "API or security test suite failed");
        assert(hasTitle("validates input and returns consistent error envelopes"), "validation test missing");
        assert(hasTitle("hardens API payload handling"), "payload hardening test missing");
      },
    );

    await verifier.check(
      "A4.7",
      "API rate limiting returns a retry-after response",
      () => {
        assert(suitePassed, "API test suite failed");
        assert(hasTitle("enforces the configured rate limit"), "rate-limit test missing");
      },
    );

    await verifier.check(
      "A4.8",
      "Health, readiness, metrics and OpenAPI endpoints are implemented and documented",
      () => {
        assert(suitePassed, "API test suite failed");
        assert(hasTitle("serves health, readiness, metrics and OpenAPI"), "health/metrics test missing");
        assert(hasTitle("protects /metrics when MUXFLOW_METRICS_TOKEN"), "metrics auth test missing");
      },
    );

    await verifier.check(
      "A4.9",
      "Webhook signing secrets are encrypted at rest and returned only once",
      () => {
        assert(suitePassed, "webhook test suite failed");
        assert(hasTitle("stores webhook secrets encrypted and only returns the plaintext once"), "secret test missing");
      },
    );

    await verifier.check(
      "A4.10",
      "Webhook URL validation blocks SSRF, credentials and prohibited destinations",
      () => {
        assert(suitePassed, "webhook or security test suite failed");
        assert(hasTitle("enforces webhook URL and SSRF policy"), "SSRF policy test missing");
        assert(hasTitle("blocks SSRF targets and unsafe webhook URL schemes"), "SSRF security test missing");
      },
    );

    await verifier.check(
      "A4.11",
      "Only attributed payments enqueue webhooks and outbox rows are deduplicated",
      () => {
        assert(suitePassed, "webhook test suite failed");
        assert(hasTitle("enqueues only attributed payments and deduplicates outbox rows"), "outbox test missing");
      },
    );

    await verifier.check(
      "A4.12",
      "Webhook deliveries are signed with HMAC-SHA256 and verified independently",
      () => {
        assert(suitePassed, "webhook test suite failed");
        assert(hasTitle("delivers a signed payment.confirmed webhook"), "signed delivery test missing");
        assert(hasTitle("rejects webhook signature forgery"), "signature forgery test missing");
      },
    );

    await verifier.check(
      "A4.13",
      "Failed webhook deliveries are retried with bounded backoff",
      () => {
        assert(suitePassed, "webhook test suite failed");
        assert(hasTitle("retries a failed delivery and succeeds on a later attempt"), "retry test missing");
        assert(hasTitle("grows exponentially and respects the maximum delay"), "backoff test missing");
      },
    );

    await verifier.check(
      "A4.14",
      "Exhausted webhook deliveries are dead-lettered without changing payment financial status",
      () => {
        assert(suitePassed, "webhook test suite failed");
        assert(hasTitle("dead-letters after max attempts without changing financial status"), "dead-letter test missing");
      },
    );

    await verifier.check(
      "A4.15",
      "Webhook redirects are treated as failures and never followed",
      () => {
        assert(suitePassed, "webhook test suite failed");
        assert(hasTitle("treats redirects as failures and does not follow them"), "redirect test missing");
      },
    );

    await verifier.check(
      "A4.16",
      "Revoked webhook endpoints stop enqueueing and pending deliveries are dead-lettered",
      () => {
        assert(suitePassed, "webhook test suite failed");
        assert(hasTitle("stops enqueueing for revoked endpoints"), "revocation test missing");
      },
    );

    await verifier.check(
      "A4.17",
      "Expired delivery, job and lock leases are reclaimed exactly once",
      () => {
        assert(suitePassed, "webhook or recovery test suite failed");
        assert(hasTitle("reclaims an expired delivery lease"), "webhook lease test missing");
        assert(hasTitle("reclaims expired webhook, job and lock leases"), "lease recovery test missing");
      },
    );

    await verifier.check(
      "A4.18",
      "API restart preserves customers and deposit destinations",
      () => {
        assert(firstAddress.length > 0, "customer address missing before restart");
        assert(secondAddress === firstAddress, "customer address changed after API restart");
        assert(integrity.ok, "database integrity failed after API restart");
      },
    );

    await verifier.check(
      "A4.19",
      "Checksummed backups restore identical financial state and reject tampering",
      () => {
        assert(suitePassed, "backup/restore test suite failed");
        assert(hasTitle("creates a checksummed backup and restores identical financial state"), "backup test missing");
        assert(hasTitle("rejects a tampered backup before modifying the target database"), "tamper test missing");
        assert(hasTitle("replaces pre-existing target data with the backup contents"), "restore replace test missing");
      },
    );

    await verifier.check(
      "A4.20",
      "Full restart and replay resume without double processing",
      () => {
        assert(suitePassed, "recovery test suite failed");
        assert(hasTitle("replays events after an engine restart without double-crediting"), "restart replay test missing");
        assert(hasTitle("attributes shuffled out-of-order events"), "shuffled recovery test missing");
      },
    );

    await verifier.check(
      "A4.SEC",
      "Security hardening covers forged addresses, forged webhook signatures and unsafe configuration",
      () => {
        assert(suitePassed, "security test suite failed");
        assert(hasTitle("validates environment configuration and rejects unsafe values"), "env security test missing");
        assert(hasTitle("rejects forged, malformed and non-canonical W addresses"), "address forgery test missing");
        assert(hasTitle("rejects webhook signature forgery, tampering and replay windows"), "webhook security test missing");
      },
    );
  });

  await verifier.finish({
    openapi_paths: EXPECTED_OPENAPI_PATHS,
    suite_files: [
      "tests/integration/api.test.ts",
      "tests/integration/webhooks.test.ts",
      "tests/integration/backup-restore.test.ts",
      "tests/chaos/recovery.test.ts",
      "tests/adversarial/security.test.ts",
      "tests/unit/webhooks.test.ts",
      "tests/unit/sdk.test.ts",
    ],
  });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
