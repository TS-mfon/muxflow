import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { StrKey } from "@stellar/stellar-sdk";
import {
  parseEnv,
  type CustomerWithDestination,
  type MuxFlowEnv,
} from "@muxflow/core";
import {
  createDatabase,
  runMigrations,
  type Database,
} from "@muxflow/database";
import {
  bootstrapRuntimeConfig,
  CustomerRegistry,
  type RuntimeConfig,
} from "@muxflow/customer-registry";
import { PaymentEngine } from "@muxflow/payment-engine";
import { ReconciliationEngine } from "@muxflow/reconciliation";
import { verifyDatabaseIntegrity } from "@muxflow/recovery";
import { VERIFIED_TESTNET_ASSETS, STELLAR_TESTNET_PASSPHRASE } from "@muxflow/stellar";
import { WebhookDeliveryWorker, WebhookService } from "@muxflow/webhooks";
import { buildFixtureSet, type FixtureSet, type SimulationFixture } from "./fixtures.js";

export interface SimulationOptions {
  customers?: number;
  keepDatabase?: boolean;
  adminDatabaseUrl?: string;
  databaseUrl?: string;
  reportPath?: string;
  seed?: number;
  webhookFailures?: number;
  shuffle?: boolean;
  replayAfterRestart?: boolean;
}

export interface SimulationReport {
  scenario: string;
  status: "PASS" | "FAIL" | "BLOCKED";
  mode: "local" | "chaos" | "testnet";
  generatedAt: string;
  durationMs: number;
  database?: { name: string; kept: boolean };
  customers: {
    created: number;
    unique_ids: number;
    unique_addresses: number;
  };
  payments: {
    valid_submitted: number;
    valid_discovered: number;
    valid_attributed: number;
    duplicate_events: number;
    duplicate_credits: number;
    unmatched: number;
    invalid_rejected: number;
  };
  accounting: {
    expected_credits: number;
    actual_credits: number;
    amount_mismatches: number;
    duplicate_ledger_entries: number;
  };
  reconciliation: {
    passed: boolean;
    unresolved_issues: number;
  };
  webhooks: {
    delivered: number;
    failed: number;
  };
  assertions: {
    passed: number;
    failed: number;
    failures: Array<{ id: string; description: string; detail: string }>;
  };
  input_totals?: FixtureSet["totals"];
  webhook_validation?: {
    receiver_received: number;
    valid_signatures: number;
    payload_mismatches: number;
  };
  extra?: Record<string, unknown>;
}

interface ReceivedWebhook {
  headers: http.IncomingHttpHeaders;
  rawBody: string;
}

interface WebhookReceiver {
  url: string;
  received: ReceivedWebhook[];
  failedResponses: number;
  close(): Promise<void>;
}

interface PaymentAuditRow {
  id: string;
  customer_id: string | null;
  muxed_id: string | null;
  amount_raw: string;
  payment_status: string;
  attribution_status: string;
  accounting_status: string;
  webhook_status: string;
  event_id: string;
}

interface ChainEventAuditRow {
  event_id: string;
  decode_status: string;
  contract_id: string;
  transaction_status: string;
}

interface CustomerAuditRow {
  id: string;
  external_id: string;
}

interface OracleAssertion {
  id: string;
  description: string;
  passed: boolean;
  detail?: string;
}

function resolveMigrationsDir(): string {
  const cwdCandidate = path.resolve(process.cwd(), "migrations");
  if (existsSync(cwdCandidate)) return cwdCandidate;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../migrations");
}

export function deriveAdminDatabaseUrl(source = process.env): string {
  const configured = source.MUXFLOW_SIM_ADMIN_DATABASE_URL ?? source.MUXFLOW_DATABASE_URL;
  const raw = configured ?? "postgres://muxflow@127.0.0.1:55432/postgres";
  const url = new URL(raw);
  url.pathname = "/postgres";
  return url.toString();
}

export function simulationEnv(databaseUrl: string, overrides: Record<string, string> = {}): MuxFlowEnv {
  const usdc = VERIFIED_TESTNET_ASSETS.USDC!;
  return parseEnv({
    MUXFLOW_NETWORK: "testnet",
    MUXFLOW_NETWORK_PASSPHRASE: STELLAR_TESTNET_PASSPHRASE,
    MUXFLOW_RPC_URL: "http://127.0.0.1:1",
    MUXFLOW_ASSET_CODE: usdc.code,
    MUXFLOW_ASSET_ISSUER: usdc.issuer ?? "",
    MUXFLOW_ASSET_CONTRACT_ID: usdc.contractId,
    MUXFLOW_ASSET_DECIMALS: String(usdc.decimals),
    MUXFLOW_DESTINATION_CONTRACT_ID: usdc.contractId,
    MUXFLOW_DATABASE_URL: databaseUrl,
    MUXFLOW_API_HOST: "127.0.0.1",
    MUXFLOW_API_PORT: "3000",
    MUXFLOW_RATE_LIMIT_PER_MINUTE: "1000000",
    MUXFLOW_RATE_LIMIT_WINDOW_MS: "60000",
    MUXFLOW_LOG_LEVEL: "silent",
    MUXFLOW_ENCRYPTION_KEY: "11".repeat(32),
    MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES: "true",
    MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP: "true",
    MUXFLOW_WEBHOOK_TIMEOUT_MS: "5000",
    MUXFLOW_INDEXER_POLL_INTERVAL_MS: "100",
    MUXFLOW_INDEXER_PAGE_LIMIT: "1000",
    MUXFLOW_INDEXER_MAX_PAGES_PER_POLL: "100",
    MUXFLOW_INDEXER_METRICS_PORT: "0",
    MUXFLOW_WORKER_METRICS_PORT: "0",
    MUXFLOW_WORKER_POLL_INTERVAL_MS: "100",
    ...overrides,
  });
}

async function createTemporaryDatabase(adminDatabaseUrl: string): Promise<{ name: string; url: string }> {
  const admin = createDatabase({ connectionString: adminDatabaseUrl, applicationName: "muxflow-sim-admin" });
  try {
    const name = `muxflow_sim_${Date.now()}_${randomBytes(4).toString("hex")}`;
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = new URL(adminDatabaseUrl);
    url.pathname = `/${name}`;
    return { name, url: url.toString() };
  } finally {
    await admin.close();
  }
}

async function dropTemporaryDatabase(adminDatabaseUrl: string, name: string): Promise<void> {
  const admin = createDatabase({ connectionString: adminDatabaseUrl, applicationName: "muxflow-sim-admin" });
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await admin.close();
  }
}

async function startWebhookReceiver(failFirst = 0): Promise<WebhookReceiver> {
  const received: ReceivedWebhook[] = [];
  let failuresRemaining = failFirst;
  let failedResponses = 0;
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        failedResponses += 1;
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "injected webhook failure" }));
        return;
      }
      received.push({ headers: request.headers, rawBody });
      response.writeHead(204);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("webhook receiver did not bind to a TCP port");
  }
  return {
    url: `http://127.0.0.1:${address.port}/webhook`,
    received,
    get failedResponses() {
      return failedResponses;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function headerText(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value[0]) return value[0];
  return null;
}

function verifyIndependentSignature(
  secret: string,
  headers: http.IncomingHttpHeaders,
  rawBody: string,
): boolean {
  const timestamp = headerText(headers["muxflow-timestamp"]);
  const signature = headerText(headers["muxflow-signature"]);
  const version = headerText(headers["muxflow-signature-version"]);
  if (!timestamp || !signature || version !== "v1") return false;
  const timestampNumber = Number(timestamp);
  if (!Number.isSafeInteger(timestampNumber)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - timestampNumber) > 300) return false;
  const expected = `v1=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex")}`;
  const actualBuffer = Buffer.from(signature, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (actualBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(actualBuffer, expectedBuffer);
}

function decodeMuxedAddressIndependently(address: string): { contractId: string; muxedId: bigint } {
  const raw = StrKey.decodeMuxedContract(address);
  if (raw.length !== 40) throw new Error(`unexpected muxed contract payload length ${raw.length}`);
  const contractId = StrKey.encodeContract(raw.subarray(0, 32));
  const muxedId = new DataView(raw.buffer, raw.byteOffset + 32, 8).getBigUint64(0);
  return { contractId, muxedId };
}

async function createCustomers(
  registry: CustomerRegistry,
  count: number,
): Promise<CustomerWithDestination[]> {
  const externalIds = Array.from(
    { length: count },
    (_, index) => `customer_${String(index + 1).padStart(3, "0")}`,
  );
  const customers: CustomerWithDestination[] = [];
  const chunkSize = 500;
  for (let start = 0; start < externalIds.length; start += chunkSize) {
    const chunk = await registry.createCustomersBatch({
      externalIds: externalIds.slice(start, start + chunkSize),
    });
    customers.push(...chunk);
  }
  return customers;
}

function evaluateOracle(input: {
  expectedCustomers: CustomerWithDestination[];
  fixtureSet: FixtureSet;
  paymentRows: PaymentAuditRow[];
  chainEventRows: ChainEventAuditRow[];
  ledgerTotals: Map<string, bigint>;
  actualCreditCount: number;
  duplicateLedgerGroups: number;
  duplicatePaymentGroups: number;
  processingResults: Array<{ status: string; eventId: string }>;
  webhookOutboxCounts: Map<string, number>;
  webhookAttemptFailures: number;
  receiver: WebhookReceiver;
  webhookSecret: string;
  reconciliationPassed: boolean;
  reconciliationUnresolved: number;
  integrityOk: boolean;
  destinationContractId: string;
}): {
  assertions: OracleAssertion[];
  customers: SimulationReport["customers"];
  payments: SimulationReport["payments"];
  accounting: SimulationReport["accounting"];
  webhooks: SimulationReport["webhooks"];
  webhookValidation: NonNullable<SimulationReport["webhook_validation"]>;
} {
  const assertions: OracleAssertion[] = [];
  const add = (id: string, description: string, passed: boolean, detail?: string) => {
    assertions.push({ id, description, passed, ...(detail ? { detail } : {}) });
  };

  const uniqueIds = new Set(input.expectedCustomers.map((customer) => customer.destination.muxedId));
  const uniqueAddresses = new Set(
    input.expectedCustomers.map((customer) => customer.destination.depositAddress),
  );
  add(
    "customers.created",
    "all requested customers were created",
    input.expectedCustomers.length === input.fixtureSet.totals.customers,
    `created=${input.expectedCustomers.length}`,
  );
  add(
    "customers.unique_ids",
    "every customer has a unique muxed ID",
    uniqueIds.size === input.expectedCustomers.length,
    `unique=${uniqueIds.size}`,
  );
  add(
    "customers.unique_addresses",
    "every customer has a unique W address",
    uniqueAddresses.size === input.expectedCustomers.length,
    `unique=${uniqueAddresses.size}`,
  );

  let addressMismatches = 0;
  for (const customer of input.expectedCustomers) {
    try {
      const decoded = decodeMuxedAddressIndependently(customer.destination.depositAddress);
      if (
        decoded.contractId !== input.destinationContractId ||
        decoded.muxedId !== BigInt(customer.destination.muxedId)
      ) {
        addressMismatches += 1;
      }
    } catch {
      addressMismatches += 1;
    }
  }
  add(
    "customers.address_roundtrip",
    "every W address independently decodes to the exact contract and uint64 ID",
    addressMismatches === 0,
    `mismatches=${addressMismatches}`,
  );

  const paymentByEventId = new Map<string, PaymentAuditRow[]>();
  for (const row of input.paymentRows) {
    const list = paymentByEventId.get(row.event_id) ?? [];
    list.push(row);
    paymentByEventId.set(row.event_id, list);
  }
  const chainEventByEventId = new Map<string, ChainEventAuditRow[]>();
  for (const row of input.chainEventRows) {
    const list = chainEventByEventId.get(row.event_id) ?? [];
    list.push(row);
    chainEventByEventId.set(row.event_id, list);
  }

  let validDiscovered = 0;
  let validAttributed = 0;
  let amountMismatches = 0;
  let missingPayments = 0;

  for (const [eventId, expected] of input.fixtureSet.expectedValidByEventId) {
    const rows = paymentByEventId.get(eventId) ?? [];
    if (rows.length === 1) validDiscovered += 1;
    const row = rows[0];
    if (
      row &&
      row.payment_status === "confirmed" &&
      row.attribution_status === "attributed" &&
      row.customer_id === expected.customerId &&
      row.muxed_id === expected.muxedId &&
      row.amount_raw === expected.amountRaw
    ) {
      validAttributed += 1;
    } else if (!row) {
      missingPayments += 1;
    } else {
      amountMismatches += 1;
    }
  }

  for (const customer of input.expectedCustomers) {
    const expectation = input.fixtureSet.expectedByCustomer.get(customer.id);
    if (!expectation) {
      add(`customer.${customer.externalId}`, "customer has an oracle expectation", false, "missing expectation");
      continue;
    }
    const expectedEventIds = new Set(
      [...input.fixtureSet.expectedValidByEventId.values()]
        .filter((payment) => payment.customerId === customer.id)
        .map((payment) => payment.eventId),
    );
    const rows = input.paymentRows.filter(
      (row) => row.customer_id === customer.id && expectedEventIds.has(row.event_id),
    );
    const amountSet = new Set(expectation.amountsRaw.map((amount) => amount.toString(10)));
    const amountsMatch =
      rows.length === expectation.amountsRaw.length &&
      rows.every(
        (row) =>
          amountSet.has(row.amount_raw) &&
          row.attribution_status === "attributed" &&
          row.payment_status === "confirmed" &&
          row.accounting_status === "posted" &&
          row.webhook_status === "delivered",
      );
    const ledgerTotal = input.ledgerTotals.get(customer.id) ?? 0n;
    const totalMatches = ledgerTotal === expectation.totalRaw;
    if (!totalMatches) amountMismatches += 1;
    add(
      `customer.${customer.externalId}`,
      "customer receives exactly its three payments and ledger total",
      amountsMatch && totalMatches,
      `payments=${rows.length} ledger=${ledgerTotal.toString()} expected=${expectation.totalRaw.toString()}`,
    );
  }

  let unknownMismatches = 0;
  for (const eventId of input.fixtureSet.unknownEventIds) {
    const rows = paymentByEventId.get(eventId) ?? [];
    const expected = input.fixtureSet.expectedUnknownByEventId.get(eventId)!;
    const row = rows[0];
    if (
      rows.length !== 1 ||
      !row ||
      row.attribution_status !== "unmatched" ||
      row.customer_id !== null ||
      row.amount_raw !== expected.amountRaw ||
      row.muxed_id !== expected.muxedId
    ) {
      unknownMismatches += 1;
    }
  }
  add(
    "payments.unknown_unmatched",
    "unknown muxed IDs are stored as unmatched payments without credits",
    unknownMismatches === 0,
    `mismatches=${unknownMismatches}`,
  );

  const invalidEventIds = [
    ...input.fixtureSet.nonMuxedEventIds,
    ...input.fixtureSet.wrongAssetEventIds,
    ...input.fixtureSet.malformedEventIds,
  ];
  let invalidRejected = 0;
  let invalidMismatches = 0;
  for (const eventId of invalidEventIds) {
    const chainRows = chainEventByEventId.get(eventId) ?? [];
    const paymentRows = paymentByEventId.get(eventId) ?? [];
    const chain = chainRows[0];
    const rejected =
      chainRows.length === 1 &&
      chain !== undefined &&
      (chain.decode_status === "rejected" || chain.decode_status === "ignored") &&
      paymentRows.length === 0;
    if (rejected) invalidRejected += 1;
    else invalidMismatches += 1;
  }
  add(
    "payments.invalid_rejected",
    "non-muxed, wrong-asset and malformed events never create customer credits",
    invalidMismatches === 0 && invalidRejected === invalidEventIds.length,
    `rejected=${invalidRejected}/${invalidEventIds.length}`,
  );

  const duplicateResults = input.processingResults.filter((result) => result.status === "duplicate").length;
  let duplicateMismatches = 0;
  for (const eventId of input.fixtureSet.duplicateEventIds) {
    if ((paymentByEventId.get(eventId)?.length ?? 0) !== 1) duplicateMismatches += 1;
  }
  const duplicateCredits = input.duplicateLedgerGroups + input.duplicatePaymentGroups;
  add(
    "payments.duplicate_idempotency",
    "replayed events do not create extra payments or ledger credits",
    duplicateResults === input.fixtureSet.totals.duplicates &&
      duplicateMismatches === 0 &&
      duplicateCredits === 0,
    `duplicateResults=${duplicateResults} duplicateMismatches=${duplicateMismatches} duplicateCredits=${duplicateCredits}`,
  );

  const actualCredits = [...input.ledgerTotals.values()].reduce((sum, value) => sum + value, 0n);
  const expectedCredits = input.expectedCustomers.reduce(
    (sum, customer) => sum + (input.fixtureSet.expectedByCustomer.get(customer.id)?.totalRaw ?? 0n),
    0n,
  );
  add(
    "accounting.total_credits",
    "aggregate customer credits equal the sum of eligible expected payments",
    actualCredits === expectedCredits,
    `actual=${actualCredits.toString()} expected=${expectedCredits.toString()}`,
  );

  const delivered = input.webhookOutboxCounts.get("delivered") ?? 0;
  const notDelivered = [...input.webhookOutboxCounts.entries()]
    .filter(([status]) => status !== "delivered")
    .reduce((sum, [, count]) => sum + count, 0);
  let validSignatures = 0;
  let payloadMismatches = 0;
  const seenEventIds = new Set<string>();
  for (const webhook of input.receiver.received) {
    if (verifyIndependentSignature(input.webhookSecret, webhook.headers, webhook.rawBody)) {
      validSignatures += 1;
    } else {
      payloadMismatches += 1;
    }
    try {
      const payload = JSON.parse(webhook.rawBody) as {
        id?: string;
        type?: string;
        data?: {
          eventId?: string;
          customerId?: string;
          amountRaw?: string;
          muxedId?: string;
        };
      };
      const eventId = payload.data?.eventId;
      const expected = eventId ? input.fixtureSet.expectedValidByEventId.get(eventId) : undefined;
      if (
        !eventId ||
        !expected ||
        payload.type !== "payment.confirmed" ||
        payload.data?.customerId !== expected.customerExternalId ||
        payload.data?.amountRaw !== expected.amountRaw ||
        payload.data?.muxedId !== expected.muxedId ||
        seenEventIds.has(eventId)
      ) {
        payloadMismatches += 1;
      } else {
        seenEventIds.add(eventId);
      }
    } catch {
      payloadMismatches += 1;
    }
  }
  add(
    "webhooks.delivered_and_verified",
    "every attributed payment produces one signed, correct webhook delivery",
    delivered === input.fixtureSet.totals.valid &&
      notDelivered === 0 &&
      input.receiver.received.length === input.fixtureSet.totals.valid &&
      validSignatures === input.fixtureSet.totals.valid &&
      payloadMismatches === 0,
    `delivered=${delivered} received=${input.receiver.received.length} validSignatures=${validSignatures} mismatches=${payloadMismatches}`,
  );

  add(
    "reconciliation.passed",
    "read-only reconciliation reports no unresolved issues",
    input.reconciliationPassed && input.reconciliationUnresolved === 0,
    `passed=${input.reconciliationPassed} unresolved=${input.reconciliationUnresolved}`,
  );
  add(
    "database.integrity",
    "database integrity invariants pass",
    input.integrityOk,
  );

  return {
    assertions,
    customers: {
      created: input.expectedCustomers.length,
      unique_ids: uniqueIds.size,
      unique_addresses: uniqueAddresses.size,
    },
    payments: {
      valid_submitted: input.fixtureSet.totals.valid,
      valid_discovered: validDiscovered,
      valid_attributed: validAttributed,
      duplicate_events: duplicateResults,
      duplicate_credits: duplicateCredits,
      unmatched: input.paymentRows.filter((row) => row.attribution_status === "unmatched").length,
      invalid_rejected: invalidRejected,
    },
    accounting: {
      expected_credits: input.fixtureSet.totals.valid,
      actual_credits: input.actualCreditCount,
      amount_mismatches: amountMismatches + missingPayments,
      duplicate_ledger_entries: input.duplicateLedgerGroups,
    },
    webhooks: {
      delivered,
      failed: notDelivered + payloadMismatches,
    },
    webhookValidation: {
      receiver_received: input.receiver.received.length,
      valid_signatures: validSignatures,
      payload_mismatches: payloadMismatches,
    },
  };
}

export async function runLocalSimulation(options: SimulationOptions = {}): Promise<SimulationReport> {
  const startedAt = Date.now();
  const customerCount = options.customers ?? 100;
  if (!Number.isInteger(customerCount) || customerCount < 1) {
    throw new Error("customers must be a positive integer");
  }
  const adminUrl = options.adminDatabaseUrl ?? deriveAdminDatabaseUrl();
  const temporary = options.databaseUrl ? null : await createTemporaryDatabase(adminUrl);
  const databaseUrl = options.databaseUrl ?? temporary!.url;
  const database = createDatabase({
    connectionString: databaseUrl,
    applicationName: "muxflow-simulator",
    max: customerCount > 1_000 ? 30 : 20,
  });
  let receiver: WebhookReceiver | null = null;

  try {
    await runMigrations(database, { migrationsDir: resolveMigrationsDir() });
    const env = simulationEnv(databaseUrl);
    const runtime = await bootstrapRuntimeConfig(database, env);
    const registry = new CustomerRegistry({ database, runtime });
    const customers = await createCustomers(registry, customerCount);

    const usdc = VERIFIED_TESTNET_ASSETS.USDC!;
    const fixtureSet = buildFixtureSet({
      customers,
      networkId: runtime.network.id,
      assetContractId: runtime.asset.contractId,
      destinationContractId: runtime.destinationContractId,
      expectedAsset: runtime.asset.sep0011Asset,
      fromAddress: usdc.issuer!,
      otherAssetContractId: VERIFIED_TESTNET_ASSETS.XLM!.contractId,
      otherAsset: VERIFIED_TESTNET_ASSETS.XLM!.sep0011Asset,
    });

    receiver = await startWebhookReceiver(options.webhookFailures ?? 0);
    const webhookService = new WebhookService({
      database,
      encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
      urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
    });
    const endpoint = await webhookService.createEndpoint({
      tenantId: runtime.tenantId,
      url: receiver.url,
      description: "MUXFLOW simulator receiver",
      eventTypes: ["payment.confirmed"],
    });
    const webhookSecret = endpoint.secret;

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

    const fixturesToProcess: SimulationFixture[] = options.shuffle
      ? shuffleFixtures(fixtureSet.fixtures, options.seed)
      : fixtureSet.fixtures;
    const processingResults = await paymentEngine.processBatch(
      fixturesToProcess.map((fixture) => ({
        event: fixture.event,
        verification: fixture.verification,
      })),
    );

    if (options.replayAfterRestart) {
      const restartedEngine = new PaymentEngine({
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
      await restartedEngine.processBatch(
        fixtureSet.fixtures.map((fixture) => ({
          event: fixture.event,
          verification: fixture.verification,
        })),
      );
    }

    const deliveryWorker = new WebhookDeliveryWorker({
      database,
      encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
      workerId: "muxflow-simulator-worker",
      urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
      batchSize: 100,
      timeoutMs: 5_000,
      retryBaseDelayMs: 5,
      retryMaxDelayMs: 50,
      jitterRatio: 0,
    });
    const maxDeliveryRounds = Math.max(20, Math.ceil((customerCount * 4) / 100) + 20);
    for (let attempt = 0; attempt < maxDeliveryRounds; attempt += 1) {
      const summary = await deliveryWorker.processBatch();
      if (summary.claimed === 0) break;
      if (summary.delivered === summary.claimed) continue;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const reconciliationReport = await new ReconciliationEngine({
      database,
      config: {
        tenantId: runtime.tenantId,
        networkId: runtime.network.id,
        assetContractId: runtime.asset.contractId,
        destinationContractId: runtime.destinationContractId,
      },
    }).run({ createdBy: "muxflow-simulator" });

    const paymentRows = (
      await database.query<PaymentAuditRow>(
        `SELECT id, customer_id, muxed_id::text AS muxed_id, amount_raw::text AS amount_raw,
                payment_status, attribution_status, accounting_status, webhook_status, event_id
         FROM payments WHERE tenant_id = $1`,
        [runtime.tenantId],
      )
    ).rows;
    const chainEventRows = (
      await database.query<ChainEventAuditRow>(
        `SELECT event_id, decode_status, contract_id, transaction_status
         FROM chain_events WHERE tenant_id = $1`,
        [runtime.tenantId],
      )
    ).rows;
    const ledgerRows = (
      await database.query<{ customer_id: string; total: string }>(
        `SELECT customer_id, SUM(amount_raw)::text AS total
         FROM ledger_entries
         WHERE tenant_id = $1 AND entry_type = 'credit'
         GROUP BY customer_id`,
        [runtime.tenantId],
      )
    ).rows;
    const ledgerTotals = new Map(ledgerRows.map((row) => [row.customer_id, BigInt(row.total)]));
    const actualCreditCount = (
      await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ledger_entries
         WHERE tenant_id = $1 AND entry_type = 'credit'`,
        [runtime.tenantId],
      )
    ).rows[0]?.count ?? 0;
    const duplicateLedgerRows = (
      await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM (
           SELECT payment_id FROM ledger_entries
           WHERE tenant_id = $1 AND entry_type = 'credit'
           GROUP BY payment_id HAVING count(*) > 1
         ) duplicates`,
        [runtime.tenantId],
      )
    ).rows[0]?.count ?? 0;
    const duplicatePaymentRows = (
      await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM (
           SELECT event_id FROM payments WHERE tenant_id = $1
           GROUP BY event_id HAVING count(*) > 1
         ) duplicates`,
        [runtime.tenantId],
      )
    ).rows[0]?.count ?? 0;
    const outboxRows = (
      await database.query<{ status: string; count: number }>(
        `SELECT status, count(*)::int AS count FROM webhook_outbox
         WHERE tenant_id = $1 GROUP BY status`,
        [runtime.tenantId],
      )
    ).rows;
    const webhookOutboxCounts = new Map(outboxRows.map((row) => [row.status, row.count]));
    const attemptFailures = (
      await database.query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM webhook_attempts wa JOIN webhook_outbox o ON o.id = wa.outbox_id
         WHERE o.tenant_id = $1 AND wa.status = 'failure'`,
        [runtime.tenantId],
      )
    ).rows[0]?.count ?? 0;
    const integrity = await verifyDatabaseIntegrity(database);

    const oracle = evaluateOracle({
      expectedCustomers: customers,
      fixtureSet,
      paymentRows,
      chainEventRows,
      ledgerTotals,
      actualCreditCount,
      duplicateLedgerGroups: duplicateLedgerRows,
      duplicatePaymentGroups: duplicatePaymentRows,
      processingResults: processingResults.map((result) => ({
        status: result.status,
        eventId: result.payment?.eventId ?? result.reason ?? "",
      })),
      webhookOutboxCounts,
      webhookAttemptFailures: attemptFailures,
      receiver,
      webhookSecret,
      reconciliationPassed: reconciliationReport.summary.passed,
      reconciliationUnresolved: reconciliationReport.summary.issues.unresolved,
      integrityOk: integrity.ok,
      destinationContractId: runtime.destinationContractId,
    });

    const failures = oracle.assertions.filter((assertion) => !assertion.passed);
    const report: SimulationReport = {
      scenario: `${customerCount}-customer-payment-attribution`,
      status: failures.length === 0 ? "PASS" : "FAIL",
      mode: "local",
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      database: temporary
        ? { name: temporary.name, kept: Boolean(options.keepDatabase) }
        : { name: new URL(databaseUrl).pathname.slice(1), kept: true },
      customers: oracle.customers,
      payments: oracle.payments,
      accounting: oracle.accounting,
      reconciliation: {
        passed: reconciliationReport.summary.passed,
        unresolved_issues: reconciliationReport.summary.issues.unresolved,
      },
      webhooks: oracle.webhooks,
      assertions: {
        passed: oracle.assertions.length - failures.length,
        failed: failures.length,
        failures: failures.map((assertion) => ({
          id: assertion.id,
          description: assertion.description,
          detail: assertion.detail ?? "",
        })),
      },
      input_totals: fixtureSet.totals,
      webhook_validation: oracle.webhookValidation,
      extra: {
        webhook_attempt_failures: attemptFailures,
        reconciliation_run_id: reconciliationReport.id,
        reconciliation_summary: reconciliationReport.summary,
        database_integrity: integrity,
      },
    };
    return report;
  } finally {
    if (receiver) await receiver.close().catch(() => undefined);
    await database.close();
    if (temporary && !options.keepDatabase) {
      await dropTemporaryDatabase(adminUrl, temporary.name).catch(() => undefined);
    }
  }
}

function shuffleFixtures(fixtures: SimulationFixture[], seed = 0x5eed1234): SimulationFixture[] {
  const output = [...fixtures];
  let state = seed >>> 0;
  for (let index = output.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const swapIndex = state % (index + 1);
    const left = output[index]!;
    const right = output[swapIndex]!;
    output[index] = right;
    output[swapIndex] = left;
  }
  return output;
}

export { createTemporaryDatabase, dropTemporaryDatabase, startWebhookReceiver, createCustomers };
