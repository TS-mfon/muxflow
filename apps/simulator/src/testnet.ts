import { existsSync } from "node:fs";
import { setDefaultResultOrder } from "node:dns";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  Operation,
  TransactionBuilder,
  type Transaction,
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
  requestBuffer,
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
  duplicate: boolean;
}

interface PlannedTransfer {
  customer: CustomerWithDestination;
  amountStroops: bigint;
}

interface TemporarySource {
  keypair: Keypair;
  sequence: string;
  transfers: PlannedTransfer[];
  fundingStroops: bigint;
}

interface HorizonBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
}

interface HorizonAccount {
  sequence: string;
  balances: HorizonBalance[];
}

interface HorizonTransaction {
  successful: boolean;
  ledger: number;
  hash: string;
}

const TESTNET_HORIZON_URL =
  process.env.MUXFLOW_TESTNET_HORIZON_URL ?? "https://horizon-testnet.stellar.org";

setDefaultResultOrder("ipv4first");

function resolveMigrationsDir(): string {
  const cwdCandidate = path.resolve(process.cwd(), "migrations");
  if (existsSync(cwdCandidate)) return cwdCandidate;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../migrations");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function logTestnet(message: string): void {
  if (process.env.MUXFLOW_SIM_VERBOSE === "0") return;
  process.stderr.write(`[muxflow:testnet] ${message}\n`);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function formatRawAmount(amount: bigint, decimals: number): string {
  if (amount < 0n) throw new Error("cannot format a negative asset amount");
  if (decimals === 0) return amount.toString();
  const scale = 10n ** BigInt(decimals);
  const whole = amount / scale;
  const fraction = (amount % scale).toString().padStart(decimals, "0");
  return `${whole}.${fraction}`;
}

async function withRpcReadRetry<T>(label: string, operation: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(500 * 2 ** attempt);
    }
  }
  throw new Error(
    `Stellar RPC ${label} failed after retries: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
    { cause: lastError },
  );
}

async function fetchHorizon<T>(path: string, allowNotFound = false): Promise<T | null> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await requestBuffer({
        url: `${TESTNET_HORIZON_URL}${path}`,
        method: "GET",
        headers: { accept: "application/json" },
        timeoutMs: 12_000,
        maxRedirects: 2,
      });
      if (response.status === 404 && allowNotFound) return null;
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`Horizon HTTP ${response.status}`);
      }
      return JSON.parse(response.body.toString("utf8")) as T;
    } catch (error) {
      lastError = error;
      if (attempt < 1) await sleep(500);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function maxDecimal(left: string, right: string): string {
  return BigInt(left) >= BigInt(right) ? left : right;
}

function isPositiveDecimal(value: string): boolean {
  const [whole = "0", fraction = ""] = value.split(".");
  return BigInt(whole || "0") > 0n || /[1-9]/.test(fraction);
}

function isMissingAccountMessage(value: unknown): boolean {
  const message = value instanceof Error ? value.message : String(value ?? "");
  return /not found|does not exist|account not found|missing/i.test(message);
}

async function getTestnetAccount(
  rpc: StellarRpcClient,
  publicKey: string,
): Promise<{ sequence: string; balances: HorizonBalance[] | null }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const [rpcResult, horizonResult] = await Promise.allSettled([
      withTimeout(
        rpc.server.getAccount(publicKey).then((account) => account.sequenceNumber()),
        10_000,
        "RPC getAccount",
      ),
      withTimeout(
        fetchHorizon<HorizonAccount>(`/accounts/${encodeURIComponent(publicKey)}`, true),
        10_000,
        "Horizon account lookup",
      ),
    ]);

    const rpcSequence = rpcResult.status === "fulfilled" ? rpcResult.value : null;
    const horizonAccount = horizonResult.status === "fulfilled" ? horizonResult.value : null;
    const horizonSequence = horizonAccount?.sequence ?? null;
    if (rpcSequence && horizonSequence) {
      return {
        sequence: maxDecimal(rpcSequence, horizonSequence),
        balances: horizonAccount?.balances ?? null,
      };
    }
    if (rpcSequence) return { sequence: rpcSequence, balances: null };
    if (horizonSequence) {
      return { sequence: horizonSequence, balances: horizonAccount?.balances ?? null };
    }

    const horizonMissing =
      horizonResult.status === "fulfilled" && horizonResult.value === null;
    // The SDK's getAccount() can report "account not found" for any
    // getLedgerEntries failure, including transport errors. Only trust a
    // Horizon 404 as proof that the account is actually absent.
    if (horizonMissing) {
      throw new Error(`Account not found: ${publicKey}`);
    }

    lastError =
      rpcResult.status === "rejected"
        ? rpcResult.reason
        : horizonResult.status === "rejected"
          ? horizonResult.reason
          : lastError;
    if (attempt < 2) await sleep(1_000 * (attempt + 1));
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

type TransactionLookupResult =
  | { status: "SUCCESS" | "FAILED"; ledger: number }
  | { status: "NOT_FOUND" };

async function getTransactionResult(
  rpc: StellarRpcClient,
  hash: string,
): Promise<TransactionLookupResult> {
  const rpcLookup = rpc.server
    .getTransaction(hash)
    .then((result) => result)
    .catch(() => null)
    .then((result) => {
      if (!result) return { status: "NOT_FOUND" } as const;
      if (result.status === "SUCCESS" || result.status === "FAILED") {
        if (typeof result.ledger !== "number") return { status: "NOT_FOUND" } as const;
        return { status: result.status, ledger: result.ledger } as const;
      }
      return { status: "NOT_FOUND" } as const;
    });

  const boundedRpcLookup = withTimeout(
    rpcLookup,
    10_000,
    "RPC getTransaction",
  ).catch(() => ({ status: "NOT_FOUND" }) as const);

  const horizonLookup = withTimeout(
    fetchHorizon<HorizonTransaction>(`/transactions/${encodeURIComponent(hash)}`, true),
    10_000,
    "Horizon transaction lookup",
  )
    .then((result) => {
      const transaction = result;
      if (!transaction) return { status: "NOT_FOUND" } as const;
      return {
        status: transaction.successful ? ("SUCCESS" as const) : ("FAILED" as const),
        ledger: transaction.ledger,
      };
    })
    .catch(() => ({ status: "NOT_FOUND" }) as const);

  return await new Promise((resolve) => {
    let pending = 2;
    let settled = false;
    const settle = (result: TransactionLookupResult) => {
      if (settled) return;
      if (result.status !== "NOT_FOUND") {
        settled = true;
        resolve(result);
        return;
      }
      pending -= 1;
      if (pending === 0) {
        settled = true;
        resolve({ status: "NOT_FOUND" });
      }
    };
    void boundedRpcLookup.then(settle);
    void horizonLookup.then(settle);
  });
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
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

async function ensureSourceAccount(
  rpc: StellarRpcClient,
  publicKey: string,
  allowFriendbot: boolean,
): Promise<void> {
  try {
    await getTestnetAccount(rpc, publicKey);
    return;
  } catch (error) {
    if (!isMissingAccountMessage(error)) {
      throw new Error(
        `unable to load testnet source account ${publicKey}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (!allowFriendbot) {
      throw new Error(
        `testnet source account ${publicKey} is not funded and MUXFLOW_TESTNET_FUND is not enabled`,
      );
    }
  }
  const response = await requestBuffer({
    url: `https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`,
    method: "GET",
    timeoutMs: 20_000,
    maxRedirects: 2,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`friendbot funding failed with HTTP ${response.status}`);
  }
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await sleep(1_000);
    try {
      await getTestnetAccount(rpc, publicKey);
      return;
    } catch (error) {
      if (!isMissingAccountMessage(error)) {
        throw new Error(
          `unable to verify friendbot-funded source account ${publicKey}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
  throw new Error("funded testnet source account did not become visible in time");
}

async function assertSourceAssetBalance(input: {
  rpc: StellarRpcClient;
  publicKey: string;
  asset: Asset;
  assetLabel: string;
}): Promise<void> {
  const account = await getTestnetAccount(input.rpc, input.publicKey);

  if (input.asset.isNative()) {
    if (account.balances) {
      const nativeBalance = account.balances.find((balance) => balance.asset_type === "native");
      if (!nativeBalance || !isPositiveDecimal(nativeBalance.balance)) {
        throw new Error(
          `testnet source account ${input.publicKey} has no spendable XLM balance`,
        );
      }
      return;
    }
    const accountEntry = await withRpcReadRetry("getAccountEntry", () =>
      input.rpc.server.getAccountEntry(input.publicKey),
    );
    if (accountEntry.balance <= 0n) {
      throw new Error(
        `testnet source account ${input.publicKey} has no spendable XLM balance`,
      );
    }
    return;
  }

  if (account.balances) {
    const matching = account.balances.find(
      (balance) =>
        balance.asset_type !== "native" &&
        balance.asset_code === input.asset.getCode() &&
        balance.asset_issuer === input.asset.getIssuer(),
    );
    if (!matching) {
      throw new Error(
        `testnet source account ${input.publicKey} has no ${input.assetLabel} balance or trustline; add the trustline and fund the account before running a USDC simulation`,
      );
    }
    if (!isPositiveDecimal(matching.balance)) {
      throw new Error(
        `testnet source account ${input.publicKey} has zero ${input.assetLabel} balance; acquire the asset before running the simulation`,
      );
    }
    return;
  }

  const balance = await withRpcReadRetry("getAssetBalance", () =>
    input.rpc.server.getAssetBalance(
      input.publicKey,
      input.asset,
      STELLAR_TESTNET_PASSPHRASE,
    ),
  );
  if (!balance.balanceEntry) {
    throw new Error(
      `testnet source account ${input.publicKey} has no ${input.assetLabel} balance or trustline; add the trustline and fund the account before running a USDC simulation`,
    );
  }
  if (BigInt(balance.balanceEntry.amount) <= 0n) {
    throw new Error(
      `testnet source account ${input.publicKey} has zero ${input.assetLabel} balance; acquire the asset before running the simulation`,
    );
  }
}

async function submitSignedTransaction(input: {
  rpc: StellarRpcClient;
  transaction: Transaction;
  label: string;
}): Promise<{ hash: string; ledger: number; duplicate: boolean }> {
  const expectedHash = input.transaction.hash().toString();
  const findExisting = async () => {
    const existing = await getTransactionResult(input.rpc, expectedHash);
    return existing.status === "SUCCESS" || existing.status === "FAILED" ? existing : null;
  };
  const waitForAmbiguousSuccess = async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const existing = await findExisting();
      if (existing?.status === "SUCCESS") {
        return { hash: expectedHash, ledger: existing.ledger, duplicate: true };
      }
      if (existing?.status === "FAILED") {
        throw new Error(`testnet transaction ${expectedHash} failed while submitting ${input.label}`);
      }
      await sleep(1_000);
    }
    return null;
  };

  let sendResult: Awaited<ReturnType<StellarRpcClient["server"]["sendTransaction"]>> | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= 7; attempt += 1) {
    try {
      sendResult = await input.rpc.server.sendTransaction(input.transaction);
    } catch (error) {
      lastError = error;
      const recovered = await waitForAmbiguousSuccess();
      if (recovered) return recovered;
      await sleep(Math.min(1_000 * 2 ** attempt, 5_000));
      continue;
    }

    if (sendResult.status === "PENDING" || sendResult.status === "DUPLICATE") break;
    if (sendResult.status === "ERROR") {
      const recovered = await waitForAmbiguousSuccess();
      if (recovered) return recovered;
      throw new Error(
        `sendTransaction rejected ${input.label}: ${JSON.stringify(
          sendResult.errorResult ?? sendResult.status,
        )}`,
      );
    }
    if (sendResult.status === "TRY_AGAIN_LATER") {
      const recovered = await waitForAmbiguousSuccess();
      if (recovered) return recovered;
      await sleep(Math.min(1_000 * 2 ** attempt, 5_000));
    }
  }
  if (!sendResult || sendResult.status === "TRY_AGAIN_LATER") {
    throw new Error(
      `sendTransaction was still throttled for ${input.label} after retries${
        lastError instanceof Error ? `: ${lastError.message}` : ""
      }`,
    );
  }

  const hash = sendResult.hash;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const result = await getTransactionResult(input.rpc, hash);
    if (result.status === "SUCCESS") {
      return { hash, ledger: result.ledger, duplicate: sendResult.status === "DUPLICATE" };
    }
    if (result.status === "FAILED") {
      throw new Error(`testnet transaction ${hash} failed while submitting ${input.label}`);
    }
    await sleep(1_000);
  }
  throw new Error(`testnet transaction ${hash} did not confirm within 90s (${input.label})`);
}

async function submitTransfer(input: {
  rpc: StellarRpcClient;
  source: TemporarySource;
  customer: CustomerWithDestination;
  amountStroops: bigint;
  asset: Asset;
}): Promise<SubmittedTransfer> {
  const account = new Account(input.source.keypair.publicKey(), input.source.sequence);
  const builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: STELLAR_TESTNET_PASSPHRASE,
  }).setTimeout(120);

  // Stellar Core permits exactly one Soroban operation per transaction
  // (`validateSorobanOpsConsistency`). Each SAC transfer therefore needs its
  // own transaction and its own sequence number.
  builder.addSacTransferOperation(
    input.customer.destination.depositAddress,
    input.asset,
    input.amountStroops,
  );

  const transaction = builder.build();
  transaction.sign(input.source.keypair);
  const result = await submitSignedTransaction({
    rpc: input.rpc,
    transaction,
    label: `SAC transfer to ${input.customer.externalId}`,
  });
  return {
    customerId: input.customer.id,
    externalId: input.customer.externalId,
    muxedId: input.customer.destination.muxedId,
    depositAddress: input.customer.destination.depositAddress,
    amountStroops: input.amountStroops,
    transactionHash: result.hash,
    ledger: result.ledger,
    duplicate: result.duplicate,
  };
}

async function prepareTemporarySources(input: {
  rpc: StellarRpcClient;
  main: Keypair;
  asset: Asset;
  assetDecimals: number;
  customers: CustomerWithDestination[];
  concurrency: number;
}): Promise<TemporarySource[]> {
  if (input.customers.length === 0) return [];
  const sourceCount = Math.max(1, Math.min(input.concurrency, input.customers.length));
  const sources: TemporarySource[] = Array.from({ length: sourceCount }, () => ({
    keypair: Keypair.random(),
    sequence: "",
    transfers: [],
    fundingStroops: 0n,
  }));

  input.customers.forEach((customer, index) => {
    const source = sources[index % sourceCount]!;
    const amountStroops = 1_000_000n + BigInt(index);
    source.transfers.push({ customer, amountStroops });
    source.fundingStroops += amountStroops;
  });

  const mainAccount = await getTestnetAccount(input.rpc, input.main.publicKey());
  let mainSequence = BigInt(mainAccount.sequence);
  for (const batch of chunk(sources, 100)) {
    const createBuilder = new TransactionBuilder(
      new Account(input.main.publicKey(), mainSequence.toString()),
      {
        fee: BASE_FEE,
        networkPassphrase: STELLAR_TESTNET_PASSPHRASE,
      },
    ).setTimeout(120);
    for (const source of batch) {
      // Soroban SAC transfers cost a resource fee in XLM (observed ~0.5 XLM on
      // testnet) in addition to the account reserve and trustline reserve.
      const sorobanFeeBufferStroops = 6_500_000n * BigInt(source.transfers.length);
      const startingBalanceStroops = input.asset.isNative()
        ? source.fundingStroops + 10_000_000n + sorobanFeeBufferStroops
        : 15_000_000n + 1_000_000n + sorobanFeeBufferStroops;
      createBuilder.addOperation(
        Operation.createAccount({
          destination: source.keypair.publicKey(),
          startingBalance: formatRawAmount(startingBalanceStroops, 7),
        }),
      );
    }
    const createTransaction = createBuilder.build();
    createTransaction.sign(input.main);
    await submitSignedTransaction({
      rpc: input.rpc,
      transaction: createTransaction,
      label: `create ${batch.length} temporary source accounts`,
    });
    mainSequence += 1n;
  }

  await mapWithConcurrency(sources, input.concurrency, async (source) => {
    const account = await getTestnetAccount(input.rpc, source.keypair.publicKey());
    source.sequence = account.sequence;
  });

  if (input.asset.isNative()) return sources;

  await mapWithConcurrency(sources, input.concurrency, async (source) => {
    const account = new Account(source.keypair.publicKey(), source.sequence);
    const builder = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: STELLAR_TESTNET_PASSPHRASE,
    }).setTimeout(120);
    builder.addOperation(Operation.changeTrust({ asset: input.asset }));
    const transaction = builder.build();
    transaction.sign(source.keypair);
    await submitSignedTransaction({
      rpc: input.rpc,
      transaction,
      label: `test asset trustline for temporary source ${source.keypair.publicKey()}`,
    });
    source.sequence = (BigInt(source.sequence) + 1n).toString();
  });

  const fundedMainAccount = await getTestnetAccount(input.rpc, input.main.publicKey());
  let paymentSequence = BigInt(fundedMainAccount.sequence);
  for (const batch of chunk(sources, 100)) {
    const paymentBuilder = new TransactionBuilder(
      new Account(input.main.publicKey(), paymentSequence.toString()),
      {
        fee: BASE_FEE,
        networkPassphrase: STELLAR_TESTNET_PASSPHRASE,
      },
    ).setTimeout(120);
    for (const source of batch) {
      paymentBuilder.addOperation(
        Operation.payment({
          destination: source.keypair.publicKey(),
          asset: input.asset,
          amount: formatRawAmount(source.fundingStroops + 1_000_000n, input.assetDecimals),
        }),
      );
    }
    const paymentTransaction = paymentBuilder.build();
    paymentTransaction.sign(input.main);
    await submitSignedTransaction({
      rpc: input.rpc,
      transaction: paymentTransaction,
      label: `fund ${batch.length} temporary source accounts with test asset`,
    });
    paymentSequence += 1n;
  }

  return sources;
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
      requestTimeoutMs: Number(process.env.MUXFLOW_RPC_TIMEOUT_MS ?? "15000"),
      allowHttp: process.env.MUXFLOW_RPC_ALLOW_HTTP === "1" || process.env.MUXFLOW_RPC_ALLOW_HTTP === "true",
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
    logTestnet(
      `RPC healthy: protocol ${compatibility.protocolVersion}, latest ledger ${compatibility.latestLedger}`,
    );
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
    await assertSourceAssetBalance({
      rpc,
      publicKey: source.publicKey(),
      asset: selection.asset,
      assetLabel: selection.label,
    });
    logTestnet(`source account ready: ${source.publicKey().slice(0, 8)}... (${selection.label})`);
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
    logTestnet(`created ${customers.length} customers with unique W addresses`);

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

    const configuredConcurrency = Number(process.env.MUXFLOW_TESTNET_CONCURRENCY ?? "20");
    const concurrency =
      Number.isInteger(configuredConcurrency) && configuredConcurrency >= 1
        ? configuredConcurrency
        : 20;
    logTestnet(
      `preparing ${Math.min(concurrency, customers.length)} temporary source account(s) with concurrency ${concurrency}`,
    );
    const temporarySources = await prepareTemporarySources({
      rpc,
      main: source,
      asset: selection.asset,
      assetDecimals: selection.config.decimals,
      customers,
      concurrency,
    });
    logTestnet("temporary source accounts are funded and ready");
    logTestnet(`submitting ${customerCount} real SAC transfers`);
    const submitted = (
      await Promise.all(
        temporarySources.map(async (temporarySource) => {
          const results: SubmittedTransfer[] = [];
          for (const transfer of temporarySource.transfers) {
            results.push(
              await submitTransfer({
                rpc,
                source: temporarySource,
                customer: transfer.customer,
                amountStroops: transfer.amountStroops,
                asset: selection.asset,
              }),
            );
            temporarySource.sequence = (BigInt(temporarySource.sequence) + 1n).toString();
          }
          return results;
        }),
      )
    ).flat();

    const firstLedger = Math.min(...submitted.map((transfer) => transfer.ledger));
    const lastLedger = Math.max(...submitted.map((transfer) => transfer.ledger));
    logTestnet(
      `confirmed ${submitted.length} transfers in ledgers ${firstLedger}..${lastLedger}`,
    );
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
    let lastIndexLogAt = 0;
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
      if (Date.now() - lastIndexLogAt >= 10_000) {
        logTestnet(`indexing events: ${attributedCount}/${customerCount} customers attributed`);
        lastIndexLogAt = Date.now();
      }
      await sleep(2_000);
    }
    logTestnet(`indexing complete: ${attributedCount}/${customerCount} customers attributed`);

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
    const maxDeliveryRounds = Math.max(50, Math.ceil(customerCount / 100) + 50);
    for (let attempt = 0; attempt < maxDeliveryRounds; attempt += 1) {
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
    logTestnet(
      `reconciliation passed=${reconciliationReport.summary.passed} unresolved=${reconciliationReport.summary.issues.unresolved}`,
    );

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
        valid_submitted: submitted.filter((transfer) => !transfer.duplicate).length,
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
