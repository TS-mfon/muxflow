# MUXFLOW Integration Guide

This guide takes an application from a running MUXFLOW deployment to production traffic: creating API keys, registering customers, displaying `W...` deposit destinations, sending verified SAC payments, consuming signed webhooks, and proving accounting consistency.

MUXFLOW is self-hosted. Your application talks only to the MUXFLOW API you operate. There is no MUXFLOW-hosted account, relay, database, or telemetry service.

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
- `accountingStatus`: `posted`, `not_applicable`, `pending`.
- `webhookStatus`: `pending`, `retrying`, `delivered`, `dead_lettered`.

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

## 12. Further reading

- [API.md](API.md) — REST endpoints and response envelopes
- [SDK.md](SDK.md) — TypeScript SDK reference
- [WEBHOOKS.md](WEBHOOKS.md) — signing, retries, SSRF policy, delivery
- [PAYMENT_LIFECYCLE.md](PAYMENT_LIFECYCLE.md) — status dimensions and finality
- [RECONCILIATION.md](RECONCILIATION.md) — accounting consistency rules
- [OPERATIONS.md](OPERATIONS.md) — health, metrics, logs, troubleshooting
- [STELLAR_COMPATIBILITY.md](STELLAR_COMPATIBILITY.md) — supported and unsupported payment paths
