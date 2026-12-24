# MUXFLOW Integration Guide

This guide takes an application from a running MUXFLOW deployment to production traffic: creating API keys, registering customers, displaying `W...` deposit destinations, sending verified SAC payments, consuming signed webhooks, and proving accounting consistency.

MUXFLOW is self-hosted. Your application talks only to the MUXFLOW API you operate. There is no MUXFLOW-hosted account, relay, database, or telemetry service.

## Integration map

The integration has four moving parts: your application, the MUXFLOW API, the MUXFLOW indexer/worker, and the Stellar RPC endpoint you choose. Your application never talks to the Stellar RPC to discover payments; MUXFLOW does that. Your application talks to the API to create destinations and read payment state, and receives signed webhooks for timely notification.

```mermaid
flowchart LR
    App["Your application / SDK / CLI"] -->|"HTTPS + API key"| API["MUXFLOW API"]
    API --> DB[("PostgreSQL")]
    RPC["Stellar RPC (operator-selected)"] -->|"getEvents + getTransaction"| IDX["MUXFLOW Indexer"]
    IDX --> PE["Payment Engine"]
    PE --> DB
    DB --> W["MUXFLOW Worker"]
    W -->|"signed HTTPS webhook"| App
    App -->|"read payments / reconciliation"| API
```

The API is the control plane. The indexer is the observation plane. The worker is the delivery and background-job plane. PostgreSQL is the system of record. The Stellar RPC is an observation source, not the system of record.

## 1. Prerequisites

You need:

- A running MUXFLOW API, indexer, and worker (see [SELF_HOSTING.md](SELF_HOSTING.md) or the [README](../README.md)).
- A PostgreSQL database controlled by your operator.
- A verified Stellar Asset Contract (SAC) for the asset you want to accept. MUXFLOW's verified path is SAC `transfer` to `W...` destinations only.
- `MUXFLOW_DESTINATION_CONTRACT_ID` equal to `MUXFLOW_ASSET_CONTRACT_ID`.
- An API key with `read` and/or `write` permissions.
- `MUXFLOW_ENCRYPTION_KEY` configured on the API and worker if you will use webhooks.

Validate the deployment before integrating:

```bash
curl -sS http://localhost:3000/health
curl -sS http://localhost:3000/ready
pnpm --silent cli asset verify --json
pnpm --silent cli config
```

`muxflow config` redacts API keys, metrics tokens, encryption keys, and database passwords. `/ready` returns `503` if a durable checkpoint has an unrecoverable RPC gap.

## 2. Create an API key

API keys are stored as SHA-256 hashes. The plaintext key is returned once.

```bash
pnpm --silent cli keys create my-service --permissions read,write --json
```

Response:

```json
{
  "id": "key-uuid",
  "name": "my-service",
  "keyPrefix": "mf_...",
  "permissions": ["read", "write"],
  "apiKey": "mf_live_..."
}
```

Store `apiKey` in your secret manager. Use:

- `read` keys for dashboards, payment lookups, reconciliation reads, and webhook delivery inspection.
- `write` keys for customer creation, reconciliation runs, and webhook management.

Send the key as either header:

```http
Authorization: Bearer mf_live_...
```

or:

```http
x-api-key: mf_live_...
```

Rotate a key without downtime:

```bash
pnpm --silent cli keys rotate <key-id> --json
```

The old key is revoked atomically and the replacement plaintext is returned once. Revoke a key explicitly with `muxflow keys revoke <key-id>`.

## 3. Register a customer and get a deposit address

Each customer is assigned one virtual `W...` destination from the configured contract and a unique uint64 muxed ID.

### curl

```bash
export MUXFLOW_SERVER_URL=http://localhost:3000
export MUXFLOW_API_KEY=mf_live_...

curl -sS -X POST "$MUXFLOW_SERVER_URL/v1/customers" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY" \
  -H "Idempotency-Key: customer-001-create" \
  -H "content-type: application/json" \
  -d '{"externalId":"customer_001"}'
```

### TypeScript SDK

```ts
import { MuxFlow } from "@muxflow/sdk";

const mux = new MuxFlow({
  serverUrl: process.env.MUXFLOW_SERVER_URL ?? "http://localhost:3000",
  apiKey: process.env.MUXFLOW_API_KEY!,
});

const customer = await mux.customers.create({
  externalId: "customer_001",
  idempotencyKey: "customer-001-create",
});

console.log(customer.id);                          // internal UUID
console.log(customer.destination.depositAddress);  // W...
console.log(customer.destination.muxedId);         // decimal string, never a number
console.log(customer.destination.contractId);      // C...
```

Response shape:

```json
{
  "success": true,
  "data": {
    "id": "customer-uuid",
    "tenantId": "tenant-uuid",
    "externalId": "customer_001",
    "status": "active",
    "destination": {
      "id": "destination-uuid",
      "networkId": "testnet",
      "contractId": "C...",
      "muxedId": "0",
      "depositAddress": "W...",
      "status": "active"
    }
  }
}
```

### Idempotency and duplicates

- Repeating the same `externalId` returns the existing customer and destination.
- Reusing an `Idempotency-Key` with a different request payload returns `409 IDEMPOTENCY_CONFLICT`.
- Repeating a create after a timeout is safe: use the same `Idempotency-Key`.
- IDs are never reassigned. Archiving or suspending a customer leaves its destination permanently reserved.

### List, paginate, inspect, archive

```bash
curl -sS "$MUXFLOW_SERVER_URL/v1/customers?limit=100" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"

curl -sS "$MUXFLOW_SERVER_URL/v1/customers/<customer-uuid>" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"

curl -sS "$MUXFLOW_SERVER_URL/v1/customers/<customer-uuid>/deposit-address" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"
```

Use the returned `nextCursor` unchanged for the next page. `limit` is 1–500.

```ts
let cursor: string | undefined;
do {
  const page = await mux.customers.list({ limit: 500, cursor });
  for (const item of page.items) {
    console.log(item.externalId, item.destination.depositAddress);
  }
  cursor = page.nextCursor ?? undefined;
} while (cursor);
```

Archive or suspend without recycling the ID:

```bash
curl -sS -X POST "$MUXFLOW_SERVER_URL/v1/customers/<customer-uuid>/archive" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"
```

## 4. Display the deposit destination to your user

Give the customer the exact `destination.depositAddress` (`W...`) and, if useful, the asset code and network. Do not display the muxed ID as a separate wallet and do not convert it to a JavaScript `number`.

Example customer-facing instruction:

> Send USDC on Stellar testnet to `W...`. Only the configured USDC Stellar Asset Contract transfer path is supported. Your payment is credited after the transaction succeeds in a closed ledger and MUXFLOW observes its verified transfer event.

## 5. Sending a payment to a `W...` destination

The sender must submit a verified Stellar Asset Contract `transfer` whose destination is the `W...` address. The verified event shape is:

```text
topics: [ symbol("transfer"), address(from), address(to_contract), string("USDC:ISSUER") ]
data:   { amount: i128, to_muxed_id: u64 }
```

Requirements:

1. The transaction must be successful. MUXFLOW calls `getTransaction(txHash)` and requires `status === "SUCCESS"` before crediting.
2. The asset contract must be the configured SAC contract. Other assets and arbitrary contracts are rejected.
3. The destination must be the `W...` address. The base contract inside the `W...` address must equal the configured destination contract (which must equal the asset contract).
4. Submit exactly one Soroban operation per transaction. Stellar Core rejects transactions with multiple Soroban operations.
5. Fund the sender with enough XLM for the Soroban resource fee (roughly 0.5 XLM per SAC transfer on testnet in observed runs) plus account/trustline reserves.
6. For non-native assets such as USDC, the sender must hold a trustline and a positive balance of that asset.

Example using `@stellar/stellar-sdk` 17.5.0:

```ts
import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";

const server = new rpc.Server(process.env.STELLAR_RPC_URL!);
const source = Keypair.fromSecret(process.env.STELLAR_SECRET!);
const sourceAccount = await server.getAccount(source.publicKey());

const asset = new Asset(
  "USDC",
  "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
);

const tx = new TransactionBuilder(
  new Account(source.publicKey(), sourceAccount.sequenceNumber()),
  {
    fee: BASE_FEE,
    networkPassphrase: "Test SDF Network ; September 2015",
  },
)
  .setTimeout(120)
  .addSacTransferOperation(
    depositAddress, // exact W... value from customer.destination.depositAddress
    asset,
    1_000_000n,     // raw units: 0.1 USDC with 7 decimals
  )
  .build();

tx.sign(source);
const submitted = await server.sendTransaction(tx);
console.log(submitted.hash);
```

Do not use classic `Payment` operations, `M...` muxed accounts, or arbitrary contract functions for MUXFLOW deposits. They are not supported and will not be credited.

## 6. Read payment records

### API

```bash
# All payments
curl -sS "$MUXFLOW_SERVER_URL/v1/payments?limit=100" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"

# One customer's payments
curl -sS "$MUXFLOW_SERVER_URL/v1/payments?customerId=<customer-uuid>&limit=100" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"

# Only unmatched payments
curl -sS "$MUXFLOW_SERVER_URL/v1/payments?attributionStatus=unmatched&limit=100" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"

# One payment
curl -sS "$MUXFLOW_SERVER_URL/v1/payments/<payment-uuid>" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"
```

### SDK

```ts
const page = await mux.payments.list({
  customerId: customer.id,
  limit: 100,
});

for (const payment of page.items) {
  console.log({
    id: payment.id,
    amountRaw: payment.amountRaw,      // exact integer string
    amount: payment.amount,            // formatted decimal string
    paymentStatus: payment.paymentStatus,
    attributionStatus: payment.attributionStatus,
    accountingStatus: payment.accountingStatus,
    webhookStatus: payment.webhookStatus,
  });
}
```

Statuses are independent:

- `paymentStatus`: `observed`, `validating`, `confirmed`, `rejected`.
- `attributionStatus`: `attributed`, `unmatched`, `rejected`.
- `accountingStatus`: `posted`, `not_applicable`, `pending`, `failed`, `reversed`.
- `webhookStatus`: `pending`, `retrying`, `delivered`, `dead_lettered`, `not_applicable`.

An `unmatched` payment has no customer and no ledger credit. A webhook failure never changes the financial status of a payment.

## 7. Webhooks

### Register an endpoint

```bash
curl -sS -X POST "$MUXFLOW_SERVER_URL/v1/webhooks" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "url": "https://merchant.example/webhooks/muxflow",
    "description": "Production",
    "eventTypes": ["payment.confirmed"]
  }'
```

The response includes the signing `secret` exactly once. Store it in your secret manager. MUXFLOW stores only an encrypted copy and the last four characters.

SDK:

```ts
const created = await mux.webhooks.create({
  url: "https://merchant.example/webhooks/muxflow",
  description: "Production",
  eventTypes: ["payment.confirmed"],
});

console.log(created.endpoint.id, created.secret); // secret shown once
```

List, inspect deliveries, and revoke:

```bash
curl -sS "$MUXFLOW_SERVER_URL/v1/webhooks" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"

curl -sS "$MUXFLOW_SERVER_URL/v1/webhooks/<endpoint-id>/deliveries" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"

curl -sS -X DELETE "$MUXFLOW_SERVER_URL/v1/webhooks/<endpoint-id>" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"
```

### Payload

```json
{
  "id": "evt_pay_<payment-uuid>_confirmed",
  "type": "payment.confirmed",
  "createdAt": "2026-12-22T00:00:00.000Z",
  "data": {
    "paymentId": "<payment-uuid>",
    "customerId": "customer_001",
    "internalCustomerId": "<customer-uuid>",
    "amount": "0.1000000",
    "amountRaw": "1000000",
    "asset": "USDC",
    "assetContractId": "C...",
    "network": "testnet",
    "destinationContractId": "C...",
    "transactionHash": "64-hex-characters",
    "ledger": 6389894,
    "eventId": "000000...",
    "muxedId": "0",
    "confirmedAt": "2026-12-22T00:00:00.000Z"
  }
}
```

### Headers

| Header | Meaning |
| --- | --- |
| `muxflow-event-id` | Stable event ID; deduplicate on this value |
| `muxflow-event-type` | `payment.confirmed` |
| `muxflow-delivery-id` | Delivery/outbox row ID |
| `muxflow-timestamp` | Unix seconds as a decimal string |
| `muxflow-signature` | `v1=<hex HMAC-SHA256>` |
| `muxflow-signature-version` | `v1` |
| `user-agent` | `MuxFlow-Webhook/0.1` |

### Verify the signature

The signature is computed over the exact raw request body:

```text
signing_input = timestamp + "." + raw_body
signature     = "v1=" + HMAC-SHA256(secret, signing_input).hex
```

Use the raw bytes. Parsing and re-serializing JSON can change whitespace or key order and invalidate the signature.

Using the reference helper:

```ts
import { verifyWebhookRequest } from "@muxflow/webhooks";

const valid = verifyWebhookRequest({
  headers: request.headers,
  rawBody, // exact bytes as a UTF-8 string
  secret: process.env.MUXFLOW_WEBHOOK_SECRET!,
  toleranceSeconds: 300,
});

if (!valid) {
  return response.status(401).end();
}
```

Dependency-free Node.js example:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

function verifyMuxFlowWebhook(input: {
  secret: string;
  timestamp: string;
  signature: string;
  rawBody: string;
  toleranceSeconds?: number;
}): boolean {
  const timestampSeconds = Number(input.timestamp);
  if (!Number.isSafeInteger(timestampSeconds)) return false;

  const tolerance = input.toleranceSeconds ?? 300;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestampSeconds) > tolerance) return false;

  const expected = `v1=${createHmac("sha256", input.secret)
    .update(`${input.timestamp}.${input.rawBody}`, "utf8")
    .digest("hex")}`;

  const actualBuffer = Buffer.from(input.signature, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (actualBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(actualBuffer, expectedBuffer);
}
```

### Delivery semantics

- Delivery is at-least-once. Deduplicate by `muxflow-event-id`.
- A `2xx` response is success. Non-`2xx`, timeouts, network errors, and redirects are failures.
- Default per-attempt timeout: 10 seconds (`MUXFLOW_WEBHOOK_TIMEOUT_MS`).
- Retries use exponential backoff with jitter, up to 8 attempts, then `dead_lettered`.
- Every attempt is recorded in `webhook_attempts` and visible through `GET /v1/webhooks/:id/deliveries`.
- Webhook failures never alter payment or ledger records.

## 8. Reconciliation and integrity checks

Run a read-only reconciliation:

```bash
curl -sS -X POST "$MUXFLOW_SERVER_URL/v1/reconciliation/run" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"
```

Read the latest report and issues:

```bash
curl -sS "$MUXFLOW_SERVER_URL/v1/reconciliation/latest" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"

curl -sS "$MUXFLOW_SERVER_URL/v1/reconciliation/issues?severity=critical&limit=100" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"
```

CLI:

```bash
pnpm --silent cli reconcile --json
pnpm --silent cli verify --json
pnpm --silent cli report --format json --out reconciliation.json
```

Reconciliation is read-only. It detects missing ingestion, missing ledger credits, orphan credits, duplicate payments, attribution mismatches, amount mismatches, failed-transaction credits, unmatched payments, rejected events, webhook delivery gaps, indexer lag, and checkpoint gaps. It never silently rewrites financial history.

## 9. Handling unmatched payments

An unknown `to_muxed_id` is preserved as an `unmatched` payment with no customer and no ledger credit. This is intentional. MUXFLOW never assigns an unknown ID to the nearest customer, infers it from the amount, or auto-creates a customer.

Investigate with:

```bash
pnpm --silent cli payments list --attribution unmatched --json
```

Check whether the ID belongs to a customer in the configured network/contract namespace, whether the event came from the expected contract, and whether the customer was created before the payment. Do not edit payment or ledger rows directly. If a correction is required, use an auditable compensating entry through the documented accounting process.

## 10. Production checklist

- **Verify the asset first.** Run `muxflow asset verify --json` against the production RPC and confirm `isSac: true`, protocol 30+, and matching destination/asset contract IDs.
- **Use HTTPS webhooks.** Keep `MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES=false` and `MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP=false` in production. Register only public HTTPS endpoints you control.
- **Protect the encryption key.** `MUXFLOW_ENCRYPTION_KEY` decrypts webhook signing secrets. Back it up securely and keep it stable; restoring a backup with webhook endpoints requires the same key.
- **Rotate API keys.** Use `read` keys for consumers and `write` keys only for services that create customers or manage webhooks. Rotate on a schedule and after any suspected exposure.
- **Run the indexer continuously.** Stellar RPC retains a bounded event window (roughly 7 days / 120,960 ledgers by default). Monitor `oldestLedger` and indexer lag. Configure an archive-capable RPC if you need history beyond retention.
- **Back up and test restore.** Use `muxflow backup --out <file>` and restore into a separate database before an incident. See [BACKUP_RESTORE.md](BACKUP_RESTORE.md).
- **Alert on progress, not just HTTP 200.** Watch API `/ready`, indexer `/ready` and `muxflow_indexer_rpc_lag_ledgers`, worker heartbeat freshness, dead-lettered webhooks, and critical reconciliation issues.
- **Never store custody secrets.** MUXFLOW never needs private keys, seed phrases, or wallet credentials. Do not put them in `.env`, logs, or webhook payloads.
- **Validate Docker on your host.** Compose syntax is checked in CI, but container runtime checks must be run on a host with Docker daemon access.
- **Note rate-limit scope.** API rate limits are per process (`MUXFLOW_RATE_LIMIT_PER_MINUTE`); account for multiple API replicas if you scale horizontally.

## 11. End-to-end smoke test

From a source checkout with PostgreSQL available:

```bash
pnpm build
pnpm migrate
pnpm --silent cli bootstrap --json
pnpm --silent cli asset verify --json

# Start API, indexer, and worker in separate terminals:
# pnpm start
# pnpm indexer
# pnpm worker

pnpm --silent cli keys create smoke-test --permissions read,write --json
pnpm --silent cli customer create customer_001 --json
pnpm --silent cli customer list --limit 10 --json
pnpm --silent cli verify --json
pnpm --silent cli reconcile --json
```

Then run the independent local simulator:

```bash
pnpm --silent cli simulate --customers 100 \
  --report-out docs/evidence/sim-100-local.json
```

The simulator verifies all 100 customers, 300 valid payments, 30 duplicate replays, 10 unknown IDs, and 30 invalid/unsupported inputs without needing a frontend or DApp.

## 12. Protocol-level payment construction

This section describes how to submit a real SAC transfer to a MUXFLOW `W...` destination and how to verify the result. The same path is used by the live evidence runs in `docs/evidence/`.

### 12.1 The only supported transaction shape

The payment must be a successful Stellar transaction containing one Soroban operation: the SAC `transfer` operation whose destination is the customer's `W...` address. Stellar Core rejects transactions containing multiple Soroban operations, so submit one transfer per transaction.

Do not use:

- classic `Payment` operations;
- `M...` classic muxed accounts;
- arbitrary contract functions;
- `transfer_from`, `approve`, `mint`, `burn`, or `clawback` as customer deposit paths;
- transactions with multiple Soroban operations.

The underlying SAC must be verified for the network. For Stellar testnet USDC, the verified values are:

```text
Network passphrase: Test SDF Network ; September 2015
USDC issuer:        GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
USDC SAC contract:  CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
Decimals:           7
SEP-11 asset:       USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
```

For native XLM, the verified testnet SAC contract is `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, and the SEP-11 asset string is `native`.

### 12.2 Submit and wait for finality

The following example uses `@stellar/stellar-sdk` 17.5.0 and the verified `addSacTransferOperation` helper. It signs with a payer secret from the environment and waits for `getTransaction` to report `SUCCESS` in a closed ledger.

```ts
import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  Networks,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";

const server = new rpc.Server(process.env.STELLAR_RPC_URL!);
const payer = Keypair.fromSecret(process.env.STELLAR_SECRET!);
const usdc = new Asset(
  "USDC",
  "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
);

export async function sendDeposit(input: {
  depositAddress: string;
  amountRaw: bigint;
}): Promise<{ hash: string; ledger: number }> {
  const account = await server.getAccount(payer.publicKey());
  const tx = new TransactionBuilder(
    new Account(payer.publicKey(), account.sequenceNumber()),
    {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    },
  )
    .setTimeout(180)
    .addSacTransferOperation(input.depositAddress, usdc, input.amountRaw)
    .build();

  tx.sign(payer);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") {
    throw new Error(`Stellar rejected transaction: ${JSON.stringify(sent)}`);
  }

  for (let attempt = 0; attempt < 90; attempt += 1) {
    const result = await server.getTransaction(sent.hash);
    if (result.status === "SUCCESS") {
      return { hash: sent.hash, ledger: result.ledger };
    }
    if (result.status === "FAILED") {
      throw new Error(`Stellar transaction failed: ${sent.hash}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Timed out waiting for ledger close: ${sent.hash}`);
}
```

The payer must have:

- enough XLM for the transaction fee, Soroban resource fee, and account reserve;
- a trustline for a non-native asset such as USDC;
- a positive balance of the asset being transferred;
- a sequence number loaded from the current ledger.

Observed testnet SAC transfers consume roughly 0.5 XLM of Soroban resource fee per transfer, but fees are network conditions, not a fixed guarantee. Fund the payer with a safety margin and monitor balances.

### 12.3 Verify the event, not just the submission

`sendTransaction` returning a hash does not mean the payment is final. The transaction must be included in a closed ledger and must succeed. MUXFLOW performs this verification itself:

1. It observes the contract event through `getEvents`.
2. It decodes the event topics and data as XDR `ScVal` values.
3. It checks the emitting contract, destination contract, asset string, amount, and `to_muxed_id`.
4. It calls `getTransaction(txHash)` and requires `status === "SUCCESS"`.
5. It commits the chain event, payment, ledger credit, and webhook outbox atomically.

Do not treat a `sendTransaction` response, an unverified event, or a webhook receipt as proof that funds are available. Treat the payment as financially confirmed only when MUXFLOW returns `paymentStatus: "confirmed"`, `attributionStatus: "attributed"`, and `accountingStatus: "posted"` (or when your reconciliation confirms the same state).

### 12.4 Testing address generation without moving funds

You can generate and decode a `W...` destination locally with the official SDK or the MUXFLOW CLI:

```ts
import {
  decodeMuxedContractAddress,
  encodeMuxedContractAddress,
} from "@muxflow/stellar";

const address = encodeMuxedContractAddress(
  "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  "18446744073709551615",
);

const decoded = decodeMuxedContractAddress(address);
console.log(decoded.contractId);
console.log(decoded.muxedIdDecimal);
```

```bash
pnpm --silent cli customer decode W... --json
```

Never convert `muxedId` to a JavaScript `number`. It is a uint64 serialized as a decimal string.

## 13. Idempotency, retries, and exactly-once behavior

Payment infrastructure must assume every network call can time out after the remote side has already succeeded. MUXFLOW makes each write safe to retry and makes each financial event safe to replay.

### 13.1 Customer creation

Use an `Idempotency-Key` on every create request. If the response is lost, retry with the same key and the same body. If the key was already used with a different body, the API returns `409 IDEMPOTENCY_CONFLICT`. If the same `externalId` is submitted again without a key, MUXFLOW returns the existing customer and destination.

The unique constraints on `(tenant_id, external_id)` and the atomic muxed ID allocator ensure that concurrent retries cannot create two customers or consume two IDs for one customer.

### 13.2 Payment ingestion

The payment identity is `(network_id, contract_id, event_id)`, not the transaction hash. One transaction can contain multiple events, and the RPC can deliver the same event more than once. MUXFLOW persists a unique source identity for every chain event, payment, and ledger entry. Replaying an event returns the existing record and never creates a second credit.

### 13.3 API retry policy for your application

Retry only operations that are safe to repeat:

| Operation | Safe to retry? | Guidance |
| --- | --- | --- |
| `POST /v1/customers` | Yes, with the same idempotency key | Retry on network errors, 429, and 5xx |
| `GET /v1/customers`, `GET /v1/payments` | Yes | Read-only; retry with backoff |
| `POST /v1/reconciliation/run` | Yes, but rate-limit it | Each run creates an audit record; do not retry in a tight loop |
| `POST /v1/webhooks` | Yes, but avoid duplicates | Check existing endpoints first; creating an endpoint returns a new signing secret |
| `DELETE /v1/webhooks/:id` | Yes | Revocation is idempotent from the caller's perspective |

Use exponential backoff with jitter, cap retries, and log the final failure with the request ID or idempotency key. Do not retry a `400`, `401`, `403`, `404`, or `409` response without fixing the request.

### 13.4 Webhook consumer idempotency

Webhook delivery is at-least-once. Store `muxflow-event-id` in a unique table in your application before processing the event:

```sql
CREATE TABLE processed_muxflow_events (
  event_id TEXT PRIMARY KEY,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

Insert the event ID and apply your business side effect in the same database transaction. If the insert conflicts, the event was already processed; return `200` so MUXFLOW stops retrying. This gives your application effectively-once business behavior on top of at-least-once delivery.

## 14. Data model and query patterns

MUXFLOW separates identity, chain observation, payment state, accounting, delivery, and verification. The main tables are:

| Table | Responsibility |
| --- | --- |
| `tenants` | Tenant isolation |
| `networks` | Network passphrase, RPC URL, minimum protocol version |
| `assets` | Approved asset contract, code, issuer, decimals, SEP-11 string |
| `customers` | External customer ID, status, timestamps |
| `deposit_destinations` | Customer-to-contract-to-muxed-ID mapping and `W...` address |
| `chain_events` | Raw observed event, decoded payload, decode status, transaction status |
| `payments` | Attributed or unmatched payment, amounts, independent statuses |
| `ledger_entries` | Append-only credits and compensating entries |
| `checkpoints` | Durable RPC cursor and committed ledger position |
| `webhook_endpoints` | Encrypted signing secret and subscribed event types |
| `webhook_outbox` | Durable pending deliveries |
| `webhook_attempts` | Per-attempt HTTP status, error, duration, timestamps |
| `reconciliation_runs` | Audit record of each read-only reconciliation |
| `reconciliation_issues` | Detected issues with severity and details |
| `idempotency_keys` | Request deduplication records |
| `system_locks` | Worker coordination |
| `worker_heartbeats` | Liveness and progress evidence |

```mermaid
erDiagram
    TENANTS ||--o{ CUSTOMERS : owns
    CUSTOMERS ||--|| DEPOSIT_DESTINATIONS : has
    NETWORKS ||--o{ DEPOSIT_DESTINATIONS : scopes
    ASSETS ||--o{ PAYMENTS : denominates
    CHAIN_EVENTS ||--o| PAYMENTS : produces
    PAYMENTS ||--o| LEDGER_ENTRIES : posts
    PAYMENTS ||--o{ WEBHOOK_OUTBOX : notifies
    WEBHOOK_ENDPOINTS ||--o{ WEBHOOK_OUTBOX : receives
    WEBHOOK_OUTBOX ||--o{ WEBHOOK_ATTEMPTS : records
    RECONCILIATION_RUNS ||--o{ RECONCILIATION_ISSUES : finds
```

### 14.1 Exact amount handling

Amounts are stored as integer strings in the asset's smallest units. For USDC with 7 decimals:

```text
1.0000000 USDC -> amountRaw "10000000"
0.2500000 USDC -> amountRaw "2500000"
0.1234567 USDC -> amountRaw "1234567"
```

Never parse `amountRaw` into a JavaScript `number` for arithmetic. Use `BigInt` in TypeScript, `numeric` in PostgreSQL, or a decimal library in your application. Sum customer totals from ledger entries, not by summing formatted floats.

### 14.2 Cursor pagination

List endpoints return `{ items, nextCursor }`. Pass `nextCursor` unchanged as the `cursor` query parameter for the next page. `limit` is 1-500 for customers, payments, and webhook deliveries, and 1-2000 for reconciliation issues. Do not construct or modify cursors; treat them as opaque tokens.

## 15. Payment state machine and fulfillment rules

MUXFLOW exposes four independent state dimensions so a notification failure cannot corrupt accounting and an unmatched payment cannot be mistaken for a credited one.

```mermaid
stateDiagram-v2
    [*] --> observed
    observed --> validating
    observed --> rejected
    validating --> confirmed
    validating --> rejected

    state "Attribution" as Attribution {
        [*] --> unmatched
        unmatched --> attributed
        unmatched --> rejected
    }

    state "Accounting" as Accounting {
        [*] --> not_applicable
        not_applicable --> pending
        pending --> posted
        pending --> failed
        posted --> reversed
        failed --> pending
    }

    state "Webhook" as Webhook {
        [*] --> not_applicable
        not_applicable --> pending
        pending --> retrying
        retrying --> delivered
        retrying --> dead_lettered
    }
```

### 15.1 Fulfillment rule

A merchant should fulfill an order only when the payment record shows:

```json
{
  "paymentStatus": "confirmed",
  "attributionStatus": "attributed",
  "accountingStatus": "posted"
}
```

`webhookStatus` is an operational delivery signal. It is useful for alerting and retries, but it is not proof of payment. If a webhook is `dead_lettered`, query the payment and reconciliation state before taking business action; the financial record may still be valid and confirmed.

### 15.2 Partial payments and multiple payments

MUXFLOW does not implement invoice matching. It records each transfer's exact amount. If a customer sends 0.50 USDC against a 1.00 USDC invoice, you receive a confirmed 0.50 USDC payment; the invoice is not silently marked paid. If a customer sends two transfers, you receive two payment records. Your application owns invoice policy, tolerance rules, and aggregation.

### 15.3 Unmatched payments

An unknown `to_muxed_id` becomes an `unmatched` payment with `customerId: null` and no ledger credit. Investigate it with:

```bash
curl -sS "$MUXFLOW_SERVER_URL/v1/payments?attributionStatus=unmatched&limit=100" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"
```

Check whether the ID belongs to a customer in the configured network and contract namespace. Do not update payment or ledger rows directly. If an operator-approved correction is required, follow the documented compensating-entry process and keep the audit trail.

## 16. Reconciliation and operational response

Reconciliation is a read-only audit. Schedule it periodically (for example, every 5-15 minutes in production and on demand after incidents) and alert on unresolved warning/critical issues.

```mermaid
flowchart TD
    A[Reconciliation run] --> B[Compare chain_events, payments, ledger, webhooks, checkpoints]
    B --> C{Unresolved warning or critical?}
    C -- no --> D[Record PASS]
    C -- yes --> E[Persist issues + notify operator]
    E --> F[Investigate source records read-only]
    F --> G{Correction needed?}
    G -- no --> H[Close incident with evidence]
    G -- yes --> I[Operator-approved compensating action]
    I --> J[Re-run reconciliation]
```

### 16.1 Issue response matrix

| Issue | Severity | First response |
| --- | --- | --- |
| `missing_ingestion` | critical | Check indexer health, checkpoint, and RPC history; do not advance checkpoint past the missing event |
| `missing_ledger_entry` | critical | Check whether the payment transaction failed mid-write; replay safely after confirming the database state |
| `orphan_ledger_entry` | critical | Treat as an integrity incident; inspect the ledger entry and its source identity before any correction |
| `duplicate_payment` / `duplicate_ledger_entry` | critical | Preserve evidence, stop automated repairs, and review unique constraints and database triggers |
| `amount_mismatch` | critical | Compare raw event XDR, payment `amountRaw`, and ledger `amountRaw`; do not edit confirmed financial fields |
| `failed_transaction_credit` | critical | Verify `getTransaction` status and chain event; escalate as a financial integrity incident |
| `checkpoint_gap` | critical | Restore from an archive-capable RPC or operator backup; `/ready` will remain unhealthy until resolved |
| `webhook_not_delivered` | warning | Inspect `GET /v1/webhooks/:id/deliveries`, receiver health, URL policy, and retry state |
| `indexer_lag` | warning | Check RPC latency, poll interval, page limits, database load, and indexer process health |
| `unmatched_payment` | info | Investigate the muxed ID and customer registry; never auto-assign |
| `rejected_transfer_summary` | info | Review the per-reason counts; no customer credit was created |
| `rejected_transfer` | info | Review the documented rejection reason; no customer credit was created |

### 16.2 Readiness and progress

HTTP `200` on a process does not prove that payments are flowing. Use:

- `GET /health` on the API for liveness and database reachability;
- `GET /ready` on the API for configuration, database, and checkpoint-gap readiness;
- indexer `/ready` and `muxflow_indexer_rpc_lag_ledgers` for indexing progress;
- worker heartbeats and job lease metrics for background progress;
- `GET /metrics` for Prometheus scraping;
- reconciliation status and unresolved issue counts for financial consistency.

## 17. Security hardening for integrators

### 17.1 API keys

- Create separate keys for read-only consumers and write-capable services.
- Store plaintext keys in a secret manager, never in source control or browser code.
- Rotate keys with `muxflow keys rotate <key-id>` and revoke old keys explicitly.
- Send keys only over TLS in production.
- Never expose the MUXFLOW API directly to untrusted end users; put your own authenticated backend in front of it.

### 17.2 Webhook security

- Use HTTPS endpoints with valid certificates.
- Keep `MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES=false` and `MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP=false` in production.
- Verify the HMAC signature over the exact raw body, enforce a timestamp tolerance, and compare in constant time.
- Deduplicate by `muxflow-event-id`.
- Return `2xx` only after your application has durably recorded the event or applied the idempotent business effect.
- Do not log webhook secrets, API keys, or full authorization headers.

### 17.3 Network and asset binding

Every customer, destination, event, payment, and ledger entry is bound to a network and contract. Confirm before go-live that:

- the network passphrase matches the RPC's `getNetwork` response;
- the RPC protocol version is 30 or later;
- `MUXFLOW_ASSET_CONTRACT_ID` is a verified SAC for the intended asset;
- `MUXFLOW_DESTINATION_CONTRACT_ID` equals `MUXFLOW_ASSET_CONTRACT_ID`;
- the asset code, issuer, decimals, and SEP-11 string match the asset you intend to accept.

Run `muxflow asset verify --json` against the exact production RPC before creating customers.

### 17.4 Threat model summary

| Threat | Control |
| --- | --- |
| Spoofed payment event | Verify emitting contract, asset allowlist, event signature, destination contract, and transaction success |
| Replayed RPC event | Unique source identity `(network, contract, event_id)` and idempotent processing |
| Wrong-network interpretation | Network-bound records and `RPC_NETWORK_MISMATCH` startup validation |
| Duplicate customer allocation | Atomic allocator plus unique database constraints |
| ID reuse after archive | Permanent reservation; IDs are never recycled |
| Webhook forgery | HMAC-SHA256 over timestamp and raw body with constant-time verification |
| Webhook SSRF | URL validation blocks private, loopback, link-local, metadata, reserved, and credential-bearing targets by default |
| API key leakage | Hashed storage, one-time plaintext display, rotation/revocation, redacted logs |
| Database tampering | Immutability triggers, append-only ledger, read-only reconciliation, integrity verification |

## 18. Performance, scaling, and capacity planning

MUXFLOW separates address-allocation capacity from payment-indexing capacity.

### 18.1 Address allocation

The allocator is database-backed and monotonic. It has no hardcoded customer cap and supports the full uint64 range subject to database and operational limits. The M1 verification harness creates 10,000 destinations without collisions, and concurrent allocation is protected by an atomic counter plus unique constraints.

For high-throughput onboarding, use batch creation where available in your application layer or moderate concurrency (for example, 10-20 concurrent API creates) and monitor PostgreSQL connection pool usage. Do not rely on retries to hide duplicate allocations; unique constraints must remain enabled.

### 18.2 Indexing

Indexing throughput depends on RPC latency, event volume, page size, database performance, and how much history must be scanned. Tune:

- `MUXFLOW_INDEXER_PAGE_LIMIT` (bounded by the RPC and implementation limits);
- `MUXFLOW_INDEXER_MAX_PAGES_PER_POLL`;
- `MUXFLOW_INDEXER_POLL_INTERVAL_MS`;
- PostgreSQL indexes, connection limits, and disk latency;
- RPC retention and archive capability.

Monitor `muxflow_indexer_rpc_lag_ledgers` and checkpoint age. A process that is alive but not advancing is unhealthy even if its HTTP liveness endpoint returns `200`.

### 18.3 Webhook delivery

Webhook delivery is asynchronous and bounded by endpoint responsiveness. Slow receivers increase outbox depth and retry volume. Use a receiver that acknowledges quickly (persist the event, then process asynchronously) and returns `2xx` only after durable acceptance. Monitor dead-lettered deliveries and attempt latency.

### 18.4 What the evidence does and does not claim

The repository's evidence includes local simulations at 1,000 customers / 3,000 valid payments, a 500-transfer testnet run, and real funded-wallet runs with 20 and 100 wallets. These are correctness and integration evidence. They are not a guarantee of production throughput on your hardware, network, or RPC provider.

## 19. Testing and certification before go-live

Run the following layers in order. Do not skip from a local unit test directly to real funds.

```bash
# 1. Build and unit/integration tests
pnpm build
pnpm test

# 2. Database integrity
pnpm --silent cli verify --json

# 3. Deterministic local simulation (100 customers, 370 inputs)
pnpm --silent cli simulate --customers 100 --report-out /tmp/sim-100.json

# 4. Fault injection and duplicate replay
pnpm --silent cli chaos --scenario all

# 5. Asset and network verification against the target RPC
pnpm --silent cli asset verify --json

# 6. Read-only reconciliation
pnpm --silent cli reconcile --json
```

For a real testnet certification:

1. Create independent funded wallets or use a testnet funding workflow.
2. Register customers and verify every `W...` address decodes to the exact contract and uint64 ID.
3. Submit one transfer per customer, plus a second transfer to prove multiple-payment handling.
4. Submit an unknown-ID transfer and a non-muxed transfer and confirm neither creates a customer credit.
5. Wait for the indexer to observe every valid transaction and for the worker to deliver webhooks.
6. Run reconciliation and require zero unresolved issues.
7. Verify webhook signatures, customer totals, ledger credits, and backup/restore.
8. Archive a customer and prove its ID is reserved and the next customer receives the next ID.

The machine-readable evidence from the repository's 20-wallet and 100-wallet runs can be used as templates for your own certification report.

## 20. Troubleshooting matrix

| Symptom | Likely cause | Resolution |
| --- | --- | --- |
| `401 UNAUTHORIZED` | Missing, revoked, or malformed API key | Check `Authorization: Bearer ...` or `x-api-key`; rotate/revoke keys intentionally |
| `403 FORBIDDEN` | Read-only key used on a write endpoint | Use a key with `write` permission for customer creation, reconciliation runs, or webhook management |
| `400 INVALID_ADDRESS` | Malformed `W...`, wrong prefix, or bad checksum | Generate addresses with MUXFLOW; do not hand-edit StrKey values |
| `400 INVALID_MUXED_ID` | Non-decimal, negative, or out-of-range uint64 | Use a decimal string in `0..18446744073709551615` |
| `400 WRONG_NETWORK` | Request network does not match runtime | Point the request at the deployment configured for the intended network |
| `400 UNSUPPORTED_PAYMENT_PATH` | Asset contract is not a verified SAC or destination contract differs | Run `muxflow asset verify`; set destination contract equal to asset contract |
| `409 IDEMPOTENCY_CONFLICT` | Same idempotency key used with a different body | Use a new key for a new request, or retry with the original body |
| `409 ID_REUSE_FORBIDDEN` | Allocator collision or attempted reuse | Treat as an integrity incident; do not disable unique constraints |
| `503 WEBHOOK_SECRET_UNAVAILABLE` | `MUXFLOW_ENCRYPTION_KEY` not configured | Set a stable 32-byte key and restart API/worker |
| `503 UNRECOVERABLE_RPC_GAP` | Checkpoint older than RPC retained history | Use an archive-capable RPC or restore missing history; do not silently reset the checkpoint |
| `RPC_NETWORK_MISMATCH` | Passphrase does not match the RPC | Correct `MUXFLOW_NETWORK_PASSPHRASE` |
| `RPC_PROTOCOL_UNSUPPORTED` | RPC below Protocol 30 | Use a Protocol 30+ RPC endpoint |
| Payment stays `unmatched` | Muxed ID not registered for this network/contract | Inspect customer registry; never auto-assign |
| Webhook is `dead_lettered` | Receiver failure, URL rejection, or retries exhausted | Inspect delivery attempts, receiver logs, and URL policy |
| Indexer alive but not advancing | RPC stall, cursor issue, database lock, or gap | Check indexer logs, `/ready`, checkpoint, and `muxflow_indexer_rpc_lag_ledgers` |
| Worker alive but jobs stuck | Lease expiry, database lock, or poison job | Check heartbeats, leases, job attempts, and dead-letter queue |

### 20.1 Error envelope

All API errors use the same envelope:

```json
{
  "success": false,
  "error": {
    "code": "INVALID_INPUT",
    "message": "request validation failed",
    "details": { "issues": [] }
  }
}
```

Use `error.code` for programmatic handling and `error.details` for diagnostics. Do not parse human-readable messages as a stable API.

## 21. Production rollout checklist

- [ ] PostgreSQL is backed up and restore has been tested with the same `MUXFLOW_ENCRYPTION_KEY`.
- [ ] API, indexer, and worker run as separate processes/containers with restart policies.
- [ ] TLS terminates in front of the API; API keys are stored in a secret manager.
- [ ] `MUXFLOW_ENCRYPTION_KEY` is stable, backed up, and never committed.
- [ ] `MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES=false` and `MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP=false` in production.
- [ ] `muxflow asset verify --json` passes against the production RPC.
- [ ] `/health`, `/ready`, `/metrics`, indexer lag, worker heartbeats, and reconciliation issues are monitored.
- [ ] Alerting fires on critical reconciliation issues, dead-lettered webhooks, and unrecoverable RPC gaps.
- [ ] Webhook consumers verify signatures, enforce timestamp tolerance, deduplicate by event ID, and return `2xx` only after durable acceptance.
- [ ] A staging testnet run has exercised valid, duplicate, unmatched, non-muxed, failed, and archived-customer cases.
- [ ] Operational runbooks cover indexer restart, worker restart, backup/restore, key rotation, and archive RPC recovery.

## 22. Further reading

- [PROTOCOL_DEEP_DIVE.md](PROTOCOL_DEEP_DIVE.md) — CAP-84, SAC event decoding, finality, retention, and failure modes
- [API.md](API.md) — REST endpoints and response envelopes
- [SDK.md](SDK.md) — TypeScript SDK reference
- [WEBHOOKS.md](WEBHOOKS.md) — signing, retries, SSRF policy, delivery
- [PAYMENT_LIFECYCLE.md](PAYMENT_LIFECYCLE.md) — status dimensions and finality
- [RECONCILIATION.md](RECONCILIATION.md) — accounting consistency rules
- [OPERATIONS.md](OPERATIONS.md) — health, metrics, logs, troubleshooting
- [STELLAR_COMPATIBILITY.md](STELLAR_COMPATIBILITY.md) — supported and unsupported payment paths
- [TESTNET_EVIDENCE.md](TESTNET_EVIDENCE.md) — live testnet transactions and measured results
