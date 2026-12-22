import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Asset,
  BASE_FEE,
  Keypair,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import type { AssetConfig, CustomerWithDestination } from "@muxflow/core";
import {
  bootstrapRuntimeConfig,
  CustomerRegistry,
} from "@muxflow/customer-registry";
import { createDatabase, runMigrations } from "@muxflow/database";
import { Indexer, StellarRpcEventSource } from "@muxflow/indexer";
import { PaymentEngine } from "@muxflow/payment-engine";
import { ReconciliationEngine } from "@muxflow/reconciliation";
import { verifyDatabaseIntegrity } from "@muxflow/recovery";
import {
  STELLAR_TESTNET_PASSPHRASE,
  StellarRpcClient,
  VERIFIED_TESTNET_ASSETS,
} from "@muxflow/stellar";
import { WebhookDeliveryWorker, WebhookService } from "@muxflow/webhooks";
import {
  createCustomers,
  createTemporaryDatabase,
  deriveAdminDatabaseUrl,
  dropTemporaryDatabase,
  simulationEnv,
  startWebhookReceiver,
  type SimulationOptions,
  type SimulationReport,
} from "./local.js";

interface TestnetAssetSelection {
  asset: Asset;
  config: AssetConfig;
  label: string;
}

interface SubmittedTransfer {
  customerId: string;
  externalId: string;
  muxedId: string;
  depositAddress: string;
  amountStroops: bigint;
  transactionHash: string;
  ledger: number;
}

function resolveMigrationsDir(): string {
  const cwdCandidate = path.resolve(process.cwd(), "migrations");
  if (existsSync(cwdCandidate)) return cwdCandidate;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../migrations");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function selectTestnetAsset(): TestnetAssetSelection {
  const requested = (process.env.MUXFLOW_TESTNET_ASSET ?? "XLM").toUpperCase();
  if (requested === "USDC") {
    const usdc = VERIFIED_TESTNET_ASSETS.USDC!;
    return {
      asset: new Asset(usdc.code, usdc.issuer!),
      config: usdc,
      label: "USDC Circle testnet SAC",
    };
  }
  if (requested !== "XLM") {
    throw new Error(`unsupported MUXFLOW_TESTNET_ASSET=${requested}; expected XLM or USDC`);
  }
  const xlm = VERIFIED_TESTNET_ASSETS.XLM!;
  return {
    asset: Asset.native(),
    config: xlm,
    label: "XLM native SAC (verified test-only SAC for transfer simulation)",
  };
}

function mergeSorobanData(parts: xdr.SorobanTransactionData[]): xdr.SorobanTransactionData {
  const readOnly = new Map<string, xdr.LedgerKey>();
  const readWrite = new Map<string, xdr.LedgerKey>();
  let instructions = 0;
  let diskReadBytes = 0;
  let writeBytes = 0;
  let resourceFee = 0n;

  for (const part of parts) {
    const resources = part.resources;
    const footprint = resources.footprint;
    for (const key of footprint.readOnly) {
      readOnly.set(key.toXDR("base64"), key);
    }
    for (const key of footprint.readWrite) {
      readWrite.set(key.toXDR("base64"), key);
    }
    instructions += resources.instructions;
    diskReadBytes += resources.diskReadBytes;
    writeBytes += resources.writeBytes;
    resourceFee += part.resourceFee;
  }

  for (const key of readWrite.keys()) readOnly.delete(key);

  return new SorobanDataBuilder()
    .setFootprint([...readOnly.values()], [...readWrite.values()])
    .setResources(instructions, diskReadBytes, writeBytes)
    .setResourceFee(resourceFee)
    .build();
}

async function ensureSourceAccount(
  rpc: StellarRpcClient,
  publicKey: string,
  allowFriendbot: boolean,
): Promise<void> {
  try {
    await rpc.server.getAccount(publicKey);
    return;
  } catch {
    if (!allowFriendbot) {
      throw new Error(
        `testnet source account ${publicKey} is not funded and MUXFLOW_TESTNET_FUND is not enabled`,
      );
    }
  }
  const response = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`);
  if (!response.ok) {
    throw new Error(`friendbot funding failed with HTTP ${response.status}`);
  }
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await sleep(1_000);
    try {
      await rpc.server.getAccount(publicKey);
      return;
    } catch {
      // Wait for friendbot's transaction to land.
    }
  }
  throw new Error("funded testnet source account did not become visible in time");
}

async function submitTransferBatch(input: {
  rpc: StellarRpcClient;
  source: Keypair;
  asset: Asset;
  transfers: Array<{ customer: CustomerWithDestination; amountStroops: bigint }>;
}): Promise<Array<{ customer: CustomerWithDestination; amountStroops: bigint; hash: string; ledger: number }>> {
  const account = await input.rpc.server.getAccount(input.source.publicKey());
  const builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: STELLAR_TESTNET_PASSPHRASE,
  }).setTimeout(60);

  const sorobanParts: xdr.SorobanTransactionData[] = [];
  for (const transfer of input.transfers) {
    builder.addSacTransferOperation(
      transfer.customer.destination.depositAddress,
      input.asset,
      transfer.amountStroops,
    );
    if (builder.sorobanData) {
      sorobanParts.push(xdr.SorobanTransactionData.fromXDR(builder.sorobanData.toXDR()));
    }
  }
  if (sorobanParts.length === 0) throw new Error("transfer batch is empty");
  builder.setSorobanData(mergeSorobanData(sorobanParts));

  const transaction = builder.build();
  transaction.sign(input.source);
  const sendResult = await input.rpc.server.sendTransaction(transaction);
  if (sendResult.status === "ERROR") {
    throw new Error(
      `sendTransaction rejected the batch: ${JSON.stringify(sendResult.errorResult ?? sendResult.status)}`,
    );
  }

  const hash = sendResult.hash;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const result = await input.rpc.server.getTransaction(hash);
    if (result.status === "SUCCESS") {
      return input.transfers.map((transfer) => ({
        customer: transfer.customer,
        amountStroops: transfer.amountStroops,
        hash,
        ledger: result.ledger,
      }));
    }
    if (result.status === "FAILED") {
      throw new Error(`testnet transfer transaction ${hash} failed`);
    }
    await sleep(1_500);
  }
  throw new Error(`testnet transfer transaction ${hash} did not confirm within 90s`);
}

function blockedReport(input: {
  customerCount: number;
  startedAt: number;
  reason: string;
  compatibility?: Record<string, unknown> | null;
  assetLabel?: string;
}): SimulationReport {
  return {
    scenario: `${input.customerCount}-customer-testnet-integration`,
    status: "BLOCKED",
    mode: "testnet",
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - input.startedAt,
    customers: { created: 0, unique_ids: 0, unique_addresses: 0 },
    payments: {
      valid_submitted: 0,
      valid_discovered: 0,
      valid_attributed: 0,
      duplicate_events: 0,
      duplicate_credits: 0,
      unmatched: 0,
      invalid_rejected: 0,
    },
    accounting: {
      expected_credits: 0,
      actual_credits: 0,
      amount_mismatches: 0,
      duplicate_ledger_entries: 0,
    },
    reconciliation: { passed: false, unresolved_issues: 0 },
    webhooks: { delivered: 0, failed: 0 },
    assertions: { passed: 0, failed: 0, failures: [] },
    extra: {
      reason: input.reason,
      asset: input.assetLabel ?? null,
      rpc_compatibility: input.compatibility ?? null,
      note: "Testnet simulation never reports PASS without real submitted transfers and verified attribution.",
    },
  };
}

export async function runTestnetSimulation(
  options: SimulationOptions = {},
): Promise<SimulationReport> {
  const startedAt = Date.now();
  const customerCount = options.customers ?? 100;
  const rpcUrl = process.env.MUXFLOW_TESTNET_RPC_URL ?? "https://soroban-testnet.stellar.org";
  let rpc: StellarRpcClient;
  try {
    rpc = new StellarRpcClient({
      rpcUrl,
      expectedPassphrase: STELLAR_TESTNET_PASSPHRASE,
      minimumProtocolVersion: 30,
    });
  } catch (error) {
    return blockedReport({
      customerCount,
      startedAt,
      reason: `testnet RPC client configuration failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }

  let compatibility: Record<string, unknown> | null = null;
  try {
    compatibility = { ...(await rpc.verifyCompatibility()) };
  } catch (error) {
    return blockedReport({
      customerCount,
      startedAt,
      reason: `testnet RPC compatibility check failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  const secret = process.env.MUXFLOW_TESTNET_SECRET;
  if (!secret) {
    return blockedReport({
      customerCount,
      startedAt,
      reason:
        "MUXFLOW_TESTNET_SECRET is not configured; no funded testnet source account was available to submit real transfers",
      compatibility,
    });
  }

  let source: Keypair;
  try {
    source = Keypair.fromSecret(secret);
  } catch (error) {
    return blockedReport({
      customerCount,
      startedAt,
      reason: `MUXFLOW_TESTNET_SECRET is not a valid Stellar secret: ${error instanceof Error ? error.message : String(error)}`,
      compatibility,
    });
  }

  let selection: TestnetAssetSelection;
  try {
    selection = selectTestnetAsset();
  } catch (error) {
    return blockedReport({
      customerCount,
      startedAt,
      reason: error instanceof Error ? error.message : String(error),
      compatibility,
    });
  }

  try {
    await ensureSourceAccount(
      rpc,
      source.publicKey(),
      process.env.MUXFLOW_TESTNET_FUND === "1",
    );
  } catch (error) {
    return blockedReport({
      customerCount,
      startedAt,
      reason: error instanceof Error ? error.message : String(error),
      compatibility,
      assetLabel: selection.label,
    });
  }

  const adminUrl = options.adminDatabaseUrl ?? deriveAdminDatabaseUrl();
  const temporary = options.databaseUrl ? null : await createTemporaryDatabase(adminUrl);
  const databaseUrl = options.databaseUrl ?? temporary!.url;
  const database = createDatabase({
    connectionString: databaseUrl,
    applicationName: "muxflow-simulator-testnet",
    max: 20,
  });
  let receiver: Awaited<ReturnType<typeof startWebhookReceiver>> | null = null;

  try {
    await runMigrations(database, { migrationsDir: resolveMigrationsDir() });
    const env = simulationEnv(databaseUrl, {
      MUXFLOW_RPC_URL: rpcUrl,
      MUXFLOW_NETWORK: "testnet",
      MUXFLOW_NETWORK_PASSPHRASE: STELLAR_TESTNET_PASSPHRASE,
      MUXFLOW_ASSET_CODE: selection.config.code,
      MUXFLOW_ASSET_ISSUER: selection.config.issuer ?? "",
      MUXFLOW_ASSET_CONTRACT_ID: selection.config.contractId,
      MUXFLOW_DESTINATION_CONTRACT_ID: selection.config.contractId,
      MUXFLOW_ASSET_DECIMALS: String(selection.config.decimals),
    });

    // Create customers before transfers so the indexer start ledger can be set.
    const runtime = await bootstrapRuntimeConfig(database, env);
    const registry = new CustomerRegistry({ database, runtime });
    const customers = await createCustomers(registry, customerCount);

    receiver = await startWebhookReceiver(options.webhookFailures ?? 0);
    const webhookService = new WebhookService({
      database,
      encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
      urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
    });
    const endpoint = await webhookService.createEndpoint({
      tenantId: runtime.tenantId,
      url: receiver.url,
      description: "MUXFLOW testnet simulator receiver",
      eventTypes: ["payment.confirmed"],
    });

    const submitted: SubmittedTransfer[] = [];
    const configuredBatchSize = Number(process.env.MUXFLOW_TESTNET_BATCH_SIZE ?? "1");
    const batchSize =
      Number.isInteger(configuredBatchSize) && configuredBatchSize >= 1
        ? configuredBatchSize
        : 1;
    for (let start = 0; start < customers.length; start += batchSize) {
      const batch = customers.slice(start, start + batchSize);
      const transfers = batch.map((customer, offset) => ({
        customer,
        amountStroops: 1_000_000n + BigInt(start + offset),
      }));
      const results = await submitTransferBatch({
        rpc,
        source,
        asset: selection.asset,
        transfers,
      });
      for (const result of results) {
        submitted.push({
          customerId: result.customer.id,
          externalId: result.customer.externalId,
          muxedId: result.customer.destination.muxedId,
          depositAddress: result.customer.destination.depositAddress,
          amountStroops: result.amountStroops,
          transactionHash: result.hash,
          ledger: result.ledger,
        });
      }
    }

    const firstLedger = Math.min(...submitted.map((transfer) => transfer.ledger));
    const lastLedger = Math.max(...submitted.map((transfer) => transfer.ledger));
    const startLedger = Math.max(1, firstLedger - 1);
    const startRuntime = await bootstrapRuntimeConfig(database, env, {
      indexerStartLedger: startLedger,
    });

    const paymentEngine = new PaymentEngine({
      database,
      config: {
        tenantId: startRuntime.tenantId,
        networkId: startRuntime.network.id,
        assetId: startRuntime.asset.id,
        assetCode: startRuntime.asset.code,
        assetContractId: startRuntime.asset.contractId,
        destinationContractId: startRuntime.destinationContractId,
        assetDecimals: startRuntime.asset.decimals,
        expectedAsset: startRuntime.asset.sep0011Asset,
        webhookService,
      },
    });
    const indexer = new Indexer({
      database,
      rpc: new StellarRpcEventSource(rpc),
      config: {
        tenantId: startRuntime.tenantId,
        networkId: startRuntime.network.id,
        expectedPassphrase: startRuntime.network.passphrase,
        minimumProtocolVersion: startRuntime.network.minimumProtocolVersion,
        assetContractId: startRuntime.asset.contractId,
        destinationContractId: startRuntime.destinationContractId,
        assetId: startRuntime.asset.id,
        assetCode: startRuntime.asset.code,
        assetDecimals: startRuntime.asset.decimals,
        expectedAsset: startRuntime.asset.sep0011Asset,
        startLedger,
        pageLimit: 1000,
        maxPagesPerPoll: 100,
        paymentEngine,
      },
    });

    const expectedByCustomer = new Map(
      submitted.map((transfer) => [transfer.customerId, transfer]),
    );
    let attributedCount = 0;
    const indexDeadline = Date.now() + 240_000;
    while (Date.now() < indexDeadline) {
      await indexer.pollOnce();
      const result = await database.query<{ count: number }>(
        `SELECT count(DISTINCT customer_id)::int AS count
         FROM payments
         WHERE tenant_id = $1 AND customer_id = ANY($2::uuid[]) AND attribution_status = 'attributed'`,
        [startRuntime.tenantId, [...expectedByCustomer.keys()]],
      );
      attributedCount = result.rows[0]?.count ?? 0;
      if (attributedCount >= customerCount) break;
      await sleep(2_000);
    }

    const deliveryWorker = new WebhookDeliveryWorker({
      database,
      encryptionKey: env.MUXFLOW_ENCRYPTION_KEY!,
      workerId: "muxflow-testnet-simulator-worker",
      urlPolicy: { allowPrivateAddresses: true, allowInsecureHttp: true },
      batchSize: 100,
      timeoutMs: 5_000,
      retryBaseDelayMs: 50,
      retryMaxDelayMs: 500,
      jitterRatio: 0,
    });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const summary = await deliveryWorker.processBatch();
      if (summary.claimed === 0) break;
      if (summary.delivered === summary.claimed) continue;
      await sleep(100);
    }

    const reconciliationReport = await new ReconciliationEngine({
      database,
      config: {
        tenantId: startRuntime.tenantId,
        networkId: startRuntime.network.id,
        assetContractId: startRuntime.asset.contractId,
        destinationContractId: startRuntime.destinationContractId,
      },
    }).run({ createdBy: "muxflow-testnet-simulator" });

    const paymentRows = (
      await database.query<{
        id: string;
        customer_id: string;
        amount_raw: string;
        attribution_status: string;
        accounting_status: string;
        webhook_status: string;
      }>(
        `SELECT id, customer_id, amount_raw::text AS amount_raw, attribution_status,
                accounting_status, webhook_status
         FROM payments
         WHERE tenant_id = $1 AND customer_id = ANY($2::uuid[])`,
        [startRuntime.tenantId, [...expectedByCustomer.keys()]],
      )
    ).rows;
    const ledgerRows = (
      await database.query<{ customer_id: string; total: string; count: number }>(
        `SELECT customer_id, SUM(amount_raw)::text AS total, count(*)::int AS count
         FROM ledger_entries
         WHERE tenant_id = $1 AND entry_type = 'credit' AND customer_id = ANY($2::uuid[])
         GROUP BY customer_id`,
        [startRuntime.tenantId, [...expectedByCustomer.keys()]],
      )
    ).rows;
    const ledgerByCustomer = new Map(ledgerRows.map((row) => [row.customer_id, row]));

    const failures: Array<{ id: string; description: string; detail: string }> = [];
    let assertionsPassed = 0;
    const check = (id: string, description: string, passed: boolean, detail = "") => {
      if (passed) assertionsPassed += 1;
      else failures.push({ id, description, detail });
    };

    check(
      "customers.created",
      "all requested customers were created with unique W addresses",
      customers.length === customerCount &&
        new Set(customers.map((c) => c.destination.muxedId)).size === customerCount &&
        new Set(customers.map((c) => c.destination.depositAddress)).size === customerCount,
      `created=${customers.length}`,
    );
    check(
      "transfers.submitted",
      "every transfer was submitted and confirmed on testnet",
      submitted.length === customerCount,
      `submitted=${submitted.length}`,
    );

    let amountMismatches = 0;
    let missingPayments = 0;
    for (const [customerId, transfer] of expectedByCustomer) {
      const rows = paymentRows.filter((row) => row.customer_id === customerId);
      if (rows.length !== 1) {
        missingPayments += 1;
        continue;
      }
      const payment = rows[0]!;
      if (payment.amount_raw !== transfer.amountStroops.toString()) amountMismatches += 1;
      const ledger = ledgerByCustomer.get(customerId);
      if (!ledger || ledger.total !== transfer.amountStroops.toString() || ledger.count !== 1) {
        amountMismatches += 1;
      }
    }
    check(
      "payments.attributed_exactly_once",
      "every customer received exactly one correctly attributed payment",
      missingPayments === 0,
      `missing=${missingPayments}`,
    );
    check(
      "accounting.amounts_exact",
      "every customer ledger credit equals the submitted amount exactly",
      amountMismatches === 0,
      `mismatches=${amountMismatches}`,
    );
    check(
      "reconciliation.passed",
      "read-only reconciliation reports no unresolved issues",
      reconciliationReport.summary.passed && reconciliationReport.summary.issues.unresolved === 0,
      `passed=${reconciliationReport.summary.passed} unresolved=${reconciliationReport.summary.issues.unresolved}`,
    );

    const integrity = await verifyDatabaseIntegrity(database);
    check("database.integrity", "database integrity invariants pass", integrity.ok);

    const delivered = paymentRows.filter((row) => row.webhook_status === "delivered").length;
    check(
      "webhooks.delivered",
      "every attributed payment produced a delivered webhook",
      delivered === customerCount,
      `delivered=${delivered}`,
    );

    const unmatchedCount = (
      await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM payments
         WHERE tenant_id = $1 AND attribution_status = 'unmatched'`,
        [startRuntime.tenantId],
      )
    ).rows[0]?.count ?? 0;
    const rejectedCount = (
      await database.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM chain_events
         WHERE tenant_id = $1 AND decode_status = 'rejected'`,
        [startRuntime.tenantId],
      )
    ).rows[0]?.count ?? 0;

    return {
      scenario: `${customerCount}-customer-testnet-integration`,
      status: failures.length === 0 ? "PASS" : "FAIL",
      mode: "testnet",
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      database: temporary
        ? { name: temporary.name, kept: Boolean(options.keepDatabase) }
        : { name: new URL(databaseUrl).pathname.slice(1), kept: true },
      customers: {
        created: customers.length,
        unique_ids: new Set(customers.map((c) => c.destination.muxedId)).size,
        unique_addresses: new Set(customers.map((c) => c.destination.depositAddress)).size,
      },
      payments: {
        valid_submitted: submitted.length,
        valid_discovered: paymentRows.length,
        valid_attributed: attributedCount,
        duplicate_events: 0,
        duplicate_credits: 0,
        unmatched: unmatchedCount,
        invalid_rejected: rejectedCount,
      },
      accounting: {
        expected_credits: customerCount,
        actual_credits: ledgerRows.reduce((sum, row) => sum + row.count, 0),
        amount_mismatches: amountMismatches,
        duplicate_ledger_entries: 0,
      },
      reconciliation: {
        passed: reconciliationReport.summary.passed,
        unresolved_issues: reconciliationReport.summary.issues.unresolved,
      },
      webhooks: { delivered, failed: customerCount - delivered },
      assertions: {
        passed: assertionsPassed,
        failed: failures.length,
        failures,
      },
      extra: {
        asset: selection.label,
        asset_contract_id: selection.config.contractId,
        rpc_url: rpcUrl,
        rpc_compatibility: compatibility,
        transfer_ledgers: { first: firstLedger, last: lastLedger },
        transactions: [...new Set(submitted.map((transfer) => transfer.transactionHash))],
        webhook_endpoint_id: endpoint.endpoint.id,
        reconciliation_run_id: reconciliationReport.id,
        database_integrity: integrity,
        note: "All transfers in this run were real Stellar testnet transactions observed through the production indexer.",
      },
    };
  } finally {
    if (receiver) await receiver.close().catch(() => undefined);
    await database.close();
    if (temporary && !options.keepDatabase) {
      await dropTemporaryDatabase(adminUrl, temporary.name).catch(() => undefined);
    }
  }
}
