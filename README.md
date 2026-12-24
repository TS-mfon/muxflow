# MUXFLOW

**Self-hosted Stellar payment attribution and reconciliation infrastructure.**

One underlying Stellar contract. Up to 2^64 virtual deposit destinations. Deterministic, exactly-once payment attribution.

MUXFLOW is an open-source (Apache-2.0), developer-first infrastructure package — not a hosted platform, not a DApp, and not a custodial wallet. Install it on your own infrastructure, connect it to a Stellar RPC endpoint, create customers, issue `W...` muxed contract deposit addresses, and receive verified payment records backed by an append-only ledger and a read-only reconciliation engine.

## What MUXFLOW is — and is not

**It is:**

- A self-hosted payment attribution and reconciliation engine for Stellar Asset Contract (SAC) transfers.
- An address factory and customer registry for CAP-84 / SEP-23 `W...` muxed contract addresses.
- An indexer, event decoder, attribution engine, append-only accounting ledger, reconciliation engine, webhook engine, recovery toolkit, CLI, TypeScript SDK, and independent simulator.

**It is not:**

- A hosted service, cloud dependency, or telemetry product.
- A DApp, checkout UI, or wallet.
- A custodian: MUXFLOW never asks for, stores, or uses private keys, seed phrases, or signing credentials.
- A general-purpose Soroban indexer. It does not claim compatibility with arbitrary contracts or every Stellar asset.
- A payment processor that moves funds. MUXFLOW observes and attributes on-chain payments; it does not initiate payouts or hold balances.

## Protocol model

Stellar Protocol 30 / CAP-84 defines muxed contract addresses in the `W...` StrKey format. A `W...` address is **not** a separate wallet or contract. It is:

```text
W address payload (40 bytes)
├── 32 bytes: underlying contract ID (C...)
└──  8 bytes: unsigned 64-bit muxed ID (big-endian, 0 .. 2^64-1)
```

MUXFLOW stores the base contract and uint64 ID separately and enforces the protocol boundaries:

- TypeScript internals use `bigint`, never `number`, for muxed IDs.
- API/JSON values serialize IDs as decimal strings.
- PostgreSQL stores IDs as `NUMERIC(20, 0)` because `BIGINT` is signed and would truncate the upper half of the uint64 range.
- Allocations are atomic and monotonic per `(network, contract_id)` namespace. IDs are never reused; archiving a customer permanently reserves its destination.
- Amounts use exact integer arithmetic in the asset's smallest units; no floating-point arithmetic is used for money.
- Deduplication is by event identity `(network_id, contract_id, event_id)`, not by transaction hash, because one transaction can emit multiple relevant events.

**Important CAP-84 limitation:** CAP-84 does not make every Soroban contract accept `W...` destinations. A contract must use the appropriate `MuxedAddress` parameter type. MUXFLOW's verified path is the Stellar Asset Contract `transfer` function to a `W...` destination. `MUXFLOW_DESTINATION_CONTRACT_ID` must equal `MUXFLOW_ASSET_CONTRACT_ID`. See [docs/STELLAR_COMPATIBILITY.md](docs/STELLAR_COMPATIBILITY.md).

## Architecture

```text
                    ┌──────────────────────────────────────────────┐
                    │            Stellar RPC endpoint              │
                    │   (operator-run or independently selected)   │
                    └──────────────────────┬───────────────────────┘
                                           │ getEvents / getTransaction
                                           ▼
┌───────────────┐   HTTP    ┌──────────────────────────────┐
│  Your app /   │◄─────────►│  MUXFLOW API (Fastify)       │
│  SDK / CLI    │           │  customers, payments, hooks  │
└───────────────┘           └──────────────┬───────────────┘
                                           │
┌───────────────┐           ┌──────────────▼───────────────┐
│  MUXFLOW      │           │  MUXFLOW Indexer             │
│  Worker       │           │  decode → verify → attribute │
│  webhooks,    │           └──────────────┬───────────────┘
│  leases, jobs │                          │
└───────┬───────┘                          │
        │                                  │
        ▼                                  ▼
┌────────────────────────────────────────────────────────────┐
│              PostgreSQL (operator-controlled)              │
│ customers · destinations · chain_events · payments ·       │
│ ledger_entries · checkpoints · webhook_outbox · jobs       │
└────────────────────────────────────────────────────────────┘
```

The same topology as a Mermaid diagram, including the verification loop:

```mermaid
flowchart LR
    subgraph Operator["Operator-controlled infrastructure"]
        App["Your application / SDK / CLI"]
        API["MUXFLOW API"]
        IDX["MUXFLOW Indexer"]
        PE["Payment Engine"]
        W["MUXFLOW Worker"]
        DB[("PostgreSQL")]
    end

    RPC["Stellar RPC endpoint<br/>(operator-run or independently selected)"]
    Hook["Merchant webhook receiver"]

    App -->|"REST + API key"| API
    API --> DB
    RPC -->|"getEvents + getTransaction"| IDX
    IDX --> PE
    PE -->|"atomic event + payment + ledger + outbox"| DB
    DB --> W
    W -->|"HMAC-signed payment.confirmed"| Hook
    App -->|"read payments / reconciliation"| API
```

The indexer is the only component that needs outbound access to Stellar RPC. The API, indexer, and worker all use the same operator-owned PostgreSQL database. No MUXFLOW-controlled cloud service is in the path.

## Status and evidence

| Check | Status | Evidence |
| --- | --- | --- |
| Protocol 30+ RPC compatibility | PASS | `getNetwork` protocol 30, testnet `latestLedger` / `oldestLedger` recorded in `docs/evidence/asset-verify.json` |
| Verified testnet USDC SAC | PASS | [docs/evidence/asset-verify.json](docs/evidence/asset-verify.json) |
| 100-customer live testnet USDC attribution | PASS | [docs/evidence/testnet-usdc-100.json](docs/evidence/testnet-usdc-100.json) |
| 500-customer live testnet USDC attribution | PASS | [docs/evidence/testnet-usdc-500.json](docs/evidence/testnet-usdc-500.json) |
| 20 real funded wallets / 47 live testnet deposits | PASS | [docs/evidence/real-wallets-20261223.json](docs/evidence/real-wallets-20261223.json) |
| 100 real funded wallets / 212 live testnet deposits | PASS | [docs/evidence/real-wallets-100-20261223.json](docs/evidence/real-wallets-100-20261223.json) |
| 5-customer live testnet USDC attribution | PASS | [docs/evidence/testnet-usdc-5.json](docs/evidence/testnet-usdc-5.json) |
| 1-customer live testnet XLM attribution | PASS | [docs/evidence/testnet-xlm-1.json](docs/evidence/testnet-xlm-1.json) |
| 100-customer deterministic local simulation | PASS | [docs/evidence/sim-100-local.json](docs/evidence/sim-100-local.json) |
| 1,000-customer deterministic local simulation | PASS | [docs/evidence/sim-1000-local.json](docs/evidence/sim-1000-local.json) |
| Chaos / duplicate replay / restart recovery | PASS | [docs/evidence/sim-chaos-100.json](docs/evidence/sim-chaos-100.json) |
| M1–M4 verification harnesses | PASS | `docs/evidence/m1-verification-report.json` … `m4-verification-report.json` |
| M5 release harness | 25 passed, 0 failed, 2 Docker-blocked, 1 remote CI not tested | [docs/evidence/m5-verification-report.json](docs/evidence/m5-verification-report.json) |
| Remote GitHub Actions CI | Check the repository Actions tab | `.github/workflows/ci.yml` |

**Live testnet result (100 real USDC transfers):** 100 customers created, 100 unique muxed IDs and `W...` addresses, 100/100 valid transfers discovered and attributed to the exact customer, 100 append-only ledger credits, 100 webhooks delivered, 0 amount mismatches, 0 duplicate ledger entries, 0 duplicate credits, reconciliation passed with 0 unresolved issues. The full transaction list and ledger range are in [docs/evidence/testnet-usdc-100.json](docs/evidence/testnet-usdc-100.json) and summarized in [docs/TESTNET_EVIDENCE.md](docs/TESTNET_EVIDENCE.md).

**Largest live testnet result (500 real USDC transfers):** 500 customers created, 500 unique muxed IDs and `W...` addresses, 500/500 transfers submitted, discovered, and attributed to the exact customer, 500 ledger credits, 500 webhooks delivered, 0 amount mismatches, 0 duplicate credits, reconciliation passed. The 500 transactions landed in ledgers `6395169`–`6395193`. See [docs/evidence/testnet-usdc-500.json](docs/evidence/testnet-usdc-500.json).

**Real funded-wallet run (20 wallets, 47 transactions):** 20 independent Stellar testnet wallets were created, funded via friendbot with 10,000 XLM each, given USDC trustlines, and swapped 5 XLM → ~10.55 USDC each. They submitted 47 real transactions: 45 valid customer deposits (20 × 1 USDC, 20 × 0.25 USDC, 5 × 0.1234567 USDC), 1 deposit to an unallocated max-uint64 `W...` address (unmatched, no credit), and 1 non-muxed transfer (ignored). MUXFLOW attributed 45/45 valid deposits, posted 45 ledger credits totaling `25.6172835 USDC`, delivered 45 HMAC-signed webhooks, reconciled with 0 unresolved issues, and passed 455 verification checks. All wallet, customer, and transaction hashes are in [docs/evidence/real-wallets-20261223.json](docs/evidence/real-wallets-20261223.json).

**100-wallet funded deposition run (212 real testnet transactions):** 100 independent Stellar testnet keypairs were generated, funded through friendbot with 10,000 XLM each, given USDC trustlines, and swapped XLM → USDC. They submitted **212 real transactions** to the protocol-native Circle USDC SAC on Stellar testnet (`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`), landing in ledgers `6423412`–`6423484`:

| Mix | Count | Result |
| --- | ---: | --- |
| Primary 1.0000000 USDC deposits (one per customer) | 100 | Attributed |
| Secondary 0.2500000 USDC deposits (one per customer) | 100 | Attributed |
| Varied 0.1234567 USDC deposits (customers 001–010) | 10 | Attributed |
| Max-uint64 `18446744073709551615` `W...` destination (unallocated) | 1 | Unmatched, no credit |
| Non-muxed `G...` transfer | 1 | Ignored, no credit |
| **Total** | **212** | **210 attributed, 1 unmatched, 1 ignored** |

Measured outcome: 100 customers, 100 unique `W...` addresses, muxed IDs exactly `0..99` (allocated concurrently, therefore not sequential by customer number), 210 attributed payments, **210 ledger credits totaling `126.2345670 USDC`**, 210 HMAC-signed `payment.confirmed` webhooks delivered, 1 unmatched payment retained for investigation, 0 duplicate credits, 0 amount mismatches, 0 critical reconciliation issues, and **2,239/2,239 verification checks passed**. Archiving `customer_100` preserved its destination and payment history; the next customer received muxed ID `100`, proving IDs are never recycled. The full JSON evidence file, including every transaction hash, wallet public key, address, amount, ledger, and webhook verification, is [docs/evidence/real-wallets-100-20261223.json](docs/evidence/real-wallets-100-20261223.json). The 151 MB logical backup was restored into a fresh database with checksum verification and identical counts/totals.

Representative transaction hashes from the 100-wallet run:

| Scenario | Amount | Transaction hash |
| --- | ---: | --- |
| `customer_001` primary | 1.0000000 USDC | `abeec3d3e90e6c9f6bbc8980fe696a1ab2a5987dc63d468e9a9477d0ce5f7c94` |
| `customer_001` secondary | 0.2500000 USDC | `220367054479e81a679c6b836b7a4fee63a1e124227df20a2c3e7c0db053593a` |
| `customer_001` varied | 0.1234567 USDC | `86e588b6fd5d88cc104699a447536851deacfd08f7d3f63534e72279bba141b9` |
| `customer_100` primary | 1.0000000 USDC | `4f6bb7f9bff576bfad4e6c9034b265fe009c7f16256a81c5326b55f1c9751e8c` |
| Unallocated max-uint64 `W...` | 0.5000000 USDC | `f3499d9b4d47fed01eb0a4fb8357dc58d14e52efefb3d674e7e27892eb739a6a` |
| Non-muxed `G...` transfer | 0.5000000 USDC | `740e8b41c932ad96bb2dbcac4181a429c1d6dddba0fdb49ff38f6d5ff0ecc89b` |

The complete list of all 212 hashes (with customer attribution and ledger number) is in [docs/TESTNET_EVIDENCE.md](docs/TESTNET_EVIDENCE.md).

**Scale:** there is no hardcoded customer-count cap. The testnet harness batches temporary source-account creation/funding at Stellar's protocol limit of 100 operations per classic transaction, and the local simulator handles 1,000 customers / 3,000 valid payments with 1,011 passing assertions. The M1 harness independently verifies 10,000 unique allocations.

**Docker note:** `docker compose --env-file .env.example config -q` passes. Runtime Docker checks (`docker version`, Compose build/up, container restart persistence) are recorded as `BLOCKED` in this environment because the Docker daemon is not accessible. Do not treat the Compose file as runtime-verified until you run it on a host with Docker access.

## Prerequisites

- Node.js 22 or newer (verified with Node 26.13.1)
- pnpm 10.34.10
- PostgreSQL 17 (or Docker Compose, which provides PostgreSQL 17.6)
- A Stellar RPC endpoint supporting Protocol 30+ (`getHealth`, `getNetwork`, `getEvents`, `getTransaction`)
- Optional: Stellar CLI 30.x for testnet wallet setup and manual payments

## Quick start — Docker Compose

```bash
git clone https://github.com/TS-mfon/muxflow.git
cd muxflow
cp .env.example .env
# Edit .env:
#   MUXFLOW_ENCRYPTION_KEY is required for webhooks: openssl rand -hex 32
#   Verify the asset contract values in .env.example before using them.
docker compose up -d
docker compose ps
curl -sS http://localhost:3000/health
curl -sS http://localhost:3000/ready
```

Compose starts `postgres`, runs the one-shot `migrate` service, then starts `api`, `indexer`, and `worker`. The API listens on `http://localhost:3000` by default. PostgreSQL is bound to `127.0.0.1` by default. Containers run as the non-root `node` user with `no-new-privileges:true`.

Run the optional simulator profile:

```bash
docker compose --profile simulator run --rm simulator
```

Stop without deleting data:

```bash
docker compose down
```

Delete the volume only when intentionally starting over:

```bash
docker compose down -v
```

## Quick start — from source

### 1. Clone, install, and build

```bash
git clone https://github.com/TS-mfon/muxflow.git
cd muxflow
pnpm install --frozen-lockfile
pnpm build
```

### 2. Start PostgreSQL and configure `.env`

Use any PostgreSQL 17 instance you control. For a local database:

```bash
createdb muxflow
```

Copy the baseline configuration and edit it:

```bash
cp .env.example .env
```

Generate a stable 32-byte webhook encryption key:

```bash
openssl rand -hex 32
# Paste the result into MUXFLOW_ENCRYPTION_KEY in .env
```

The verified Stellar testnet USDC configuration is already the default in `.env.example`:

```dotenv
MUXFLOW_NETWORK=testnet
MUXFLOW_NETWORK_PASSPHRASE=Test SDF Network ; September 2015
MUXFLOW_RPC_URL=https://soroban-testnet.stellar.org
MUXFLOW_RPC_TIMEOUT_MS=15000
MUXFLOW_RPC_ALLOW_HTTP=false
MUXFLOW_ASSET_CODE=USDC
MUXFLOW_ASSET_ISSUER=GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
MUXFLOW_ASSET_CONTRACT_ID=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
MUXFLOW_DESTINATION_CONTRACT_ID=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
MUXFLOW_ASSET_DECIMALS=7
MUXFLOW_DATABASE_URL=postgres://muxflow:muxflow@127.0.0.1:5432/muxflow
```

For native XLM on testnet, use:

```dotenv
MUXFLOW_ASSET_CODE=XLM
MUXFLOW_ASSET_ISSUER=
MUXFLOW_ASSET_CONTRACT_ID=CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC
MUXFLOW_DESTINATION_CONTRACT_ID=CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC
MUXFLOW_ASSET_DECIMALS=7
```

Never guess a contract ID. Verify it against the network before creating customer addresses.

### 3. Apply migrations and verify the asset

```bash
pnpm migrate
pnpm --silent cli bootstrap --json
pnpm --silent cli asset verify --json
```

`pnpm migrate` loads `.env` and applies every SQL migration. `bootstrap` upserts the network, asset, and destination configuration. `asset verify` checks:

- the RPC passphrase matches `MUXFLOW_NETWORK_PASSPHRASE`;
- the RPC protocol version is 30 or newer;
- the configured contract exists and its executable is `stellar_asset`;
- `MUXFLOW_DESTINATION_CONTRACT_ID` equals `MUXFLOW_ASSET_CONTRACT_ID`.

Do not continue if `asset verify` fails. See [docs/STELLAR_COMPATIBILITY.md](docs/STELLAR_COMPATIBILITY.md).

### 4. Start the services

In three terminals (all load `.env` automatically):

```bash
# Terminal 1 — REST API
pnpm start

# Terminal 2 — Stellar RPC indexer
pnpm indexer

# Terminal 3 — webhook/reconciliation worker
pnpm worker
```

Or supervise the three built services with one command:

```bash
pnpm cli up
```

`pnpm cli up` expects `pnpm build` to have run and does not start PostgreSQL or run migrations.

Check health and readiness:

```bash
curl -sS http://localhost:3000/health
curl -sS http://localhost:3000/ready
```

`/health` checks PostgreSQL. `/ready` checks the database, runtime configuration, and checkpoint gaps. An HTTP 200 from a process alone is not treated as proof of progress.

### 5. Create an API key and a customer

```bash
pnpm --silent cli keys create local-dev --permissions read,write --json
```

Store the returned `apiKey` securely — it is printed once. Then:

```bash
pnpm --silent cli customer create customer_001 \
  --idempotency-key create-customer-001 \
  --json
```

The response includes the customer's internal UUID and destination:

```json
{
  "id": "uuid",
  "externalId": "customer_001",
  "destination": {
    "networkId": "testnet",
    "contractId": "C...",
    "muxedId": "0",
    "depositAddress": "W...",
    "status": "active"
  }
}
```

Use `depositAddress` as the customer's virtual deposit destination. Send the customer a payment through a verified SAC `transfer` to that `W...` address.

### 6. Inspect payments, reconcile, and verify

```bash
pnpm --silent cli customer list --limit 100 --json
pnpm --silent cli payments list --json
pnpm --silent cli payments list --attribution unmatched --json
pnpm --silent cli reconcile --json
pnpm --silent cli verify --json
```

- `payments list` shows payment, attribution, accounting, and webhook statuses.
- Unknown muxed IDs remain `unmatched` with no ledger credit; they are never auto-assigned.
- `reconcile` is read-only and exits non-zero when unresolved issues exist.
- `verify` runs database integrity invariants.

## Using the API and SDK

Create a customer with curl:

```bash
curl -sS -X POST http://localhost:3000/v1/customers \
  -H "Authorization: Bearer $MUXFLOW_API_KEY" \
  -H "Idempotency-Key: customer-001-create" \
  -H "content-type: application/json" \
  -d '{"externalId":"customer_001"}'
```

List payments for that customer:

```bash
curl -sS "http://localhost:3000/v1/payments?customerId=$CUSTOMER_ID&limit=100" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"
```

TypeScript SDK:

```ts
import { MuxFlow } from "@muxflow/sdk";

const mux = new MuxFlow({
  serverUrl: "http://localhost:3000",
  apiKey: process.env.MUXFLOW_API_KEY!,
});

const customer = await mux.customers.create({
  externalId: "customer_001",
  idempotencyKey: "customer-001-create",
});

console.log(customer.destination.depositAddress); // W...
console.log(customer.destination.muxedId);        // decimal string

const payments = await mux.payments.list({ customerId: customer.id });
const report = await mux.reconciliation.latest();
```

See [docs/INTEGRATION_GUIDE.md](docs/INTEGRATION_GUIDE.md) for the full integration flow, webhook signature verification, and production checklist.

## Sending a payment to a `W...` destination

A payment must be a verified SAC `transfer` whose destination is the `W...` address. On Stellar, a `W...` destination is a `MuxedAddress`; a contract that takes a normal `Address` will not accept it. The verified path is:

```text
SAC contract: transfer(from: address, to: muxed_address, amount: i128)
Event data:   { amount: i128, to_muxed_id: u64 }
```

The sender's transaction must:

1. Use the configured asset's SAC contract (for example the Circle testnet USDC SAC).
2. Use the `W...` deposit address as the destination.
3. Succeed on-chain. MUXFLOW verifies `getTransaction(txHash).status === "SUCCESS"` before crediting.
4. Be sent as its own Soroban operation. Stellar Core permits exactly one Soroban operation per transaction (`validateSorobanOpsConsistency`).
5. Have enough XLM for the Soroban resource fee (observed around 0.5 XLM per SAC transfer on testnet) in addition to account and trustline reserves.

Example with `@stellar/stellar-sdk` 17.5.0 (the same call the testnet simulator uses):

```ts
import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";

const server = new rpc.Server("https://soroban-testnet.stellar.org");
const source = Keypair.fromSecret(process.env.TESTNET_SECRET!);
const account = await server.getAccount(source.publicKey());
const asset = new Asset(
  "USDC",
  "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
);

const tx = new TransactionBuilder(new Account(source.publicKey(), account.sequenceNumber()), {
  fee: BASE_FEE,
  networkPassphrase: "Test SDF Network ; September 2015",
})
  .setTimeout(120)
  .addSacTransferOperation(
    customer.destination.depositAddress, // W...
    asset,
    1_000_000n, // raw units: 0.1 USDC with 7 decimals
  )
  .build();

tx.sign(source);
const result = await server.sendTransaction(tx);
console.log(result.hash);
```

The exact transaction shape is verified by the live testnet runs in [docs/evidence/testnet-usdc-100.json](docs/evidence/testnet-usdc-100.json). Never send to a `W...` address with a classic payment operation or an arbitrary contract function; those paths are not supported.

## Independent verification and simulation

The simulator is a standalone application, not a UI mock. It calls the same production decoder, attribution engine, ledger, webhook service/worker, reconciliation engine, and PostgreSQL schema as the service. Only the blockchain event source is replaceable in local mode.

```bash
# Deterministic local 100-customer run (370 inputs, 300 valid payments)
pnpm --silent cli simulate --customers 100 \
  --report-out docs/evidence/sim-100-local.json

# Fault injection: shuffled order, duplicate replay, restart, webhook failures
pnpm --silent cli chaos --scenario all --customers 100 \
  --report-out docs/evidence/sim-chaos-100.json

# Read-only reconciliation and database integrity
pnpm --silent cli reconcile --json
pnpm --silent cli verify --json

# Replay a retained ledger range without advancing the checkpoint
pnpm --silent cli replay --from-ledger 100000 --to-ledger 100100 --json
```

The local scenario expects:

| Input | Count | Expected outcome |
| --- | ---: | --- |
| Customer 001–100, payment 1 | 100 | 100 attributed |
| Customer 001–100, payment 2 | 100 | 100 attributed |
| Customer 001–100, payment 3 | 100 | 100 attributed |
| Duplicate event replay | 30 | 0 new payments / credits |
| Unknown muxed IDs | 10 | 10 unmatched, 0 credits |
| Non-muxed transfers | 10 | ignored, 0 credits |
| Incorrect asset events | 10 | rejected, 0 credits |
| Malformed events | 10 | rejected, 0 credits |
| **Total inputs** | **370** | **300 valid payments, 0 incorrect credits** |

The oracle independently computes each customer's expected amount and verifies every individual customer total, not just the aggregate.

## Live Stellar testnet simulation

Testnet mode submits real Stellar transactions to the generated `W...` addresses and observes them through the real indexer.

Prerequisites:

- A funded testnet account with `MUXFLOW_TESTNET_SECRET` set in `.env` (never commit it).
- For USDC: a USDC trustline and a positive testnet USDC balance on the source account.
- Enough XLM for Soroban resource fees and temporary source-account funding.
- A Protocol 30+ testnet RPC (`MUXFLOW_TESTNET_RPC_URL`).

Run:

```bash
# Native XLM
MUXFLOW_TESTNET_ASSET=XLM \
pnpm --silent cli simulate --network testnet --customers 1 \
  --report-out docs/evidence/testnet-xlm-1.json

# Circle testnet USDC
MUXFLOW_TESTNET_ASSET=USDC \
pnpm --silent cli simulate --network testnet --customers 100 \
  --report-out docs/evidence/testnet-usdc-100.json
```

The simulator uses a bounded pool of temporary source accounts (`MUXFLOW_TESTNET_CONCURRENCY`, default 20, capped at 50) and submits one SAC transfer per transaction. If the secret is missing, the account is unfunded, the trustline is absent, or the RPC is unreachable, the report status is `BLOCKED` — never `PASS`.

See [docs/TESTNET_EVIDENCE.md](docs/TESTNET_EVIDENCE.md) for the exact wallet setup, transaction hashes, ledger ranges, and full results.

## Testnet wallet setup (optional, for reproducing live evidence)

The verified testnet wallet used for the evidence is public-only in this repository. To create your own:

```bash
stellar keys generate muxflow-testnet --network testnet --fund
stellar keys address muxflow-testnet
```

Add a USDC trustline for Circle testnet USDC (`GBBD47IF...`):

```bash
stellar tx new change-trust \
  --source-account muxflow-testnet \
  --network testnet \
  --line "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"
```

Swap some testnet XLM to USDC with a strict-send path payment, or obtain testnet USDC from a faucet:

```bash
stellar tx new path-payment-strict-send \
  --source-account muxflow-testnet \
  --network testnet \
  --send-asset native \
  --send-amount 100000000 \
  --destination "$(stellar keys address muxflow-testnet)" \
  --dest-asset "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" \
  --dest-min 1000000
```

Then export the secret only in your shell:

```bash
export MUXFLOW_TESTNET_SECRET="$(stellar keys secret muxflow-testnet)"
```

Never write the secret into `.env.example`, documentation, git history, or logs.

## Supported and unsupported payment paths

**Supported:** a verified Stellar Asset Contract `transfer` with:

- the configured asset contract as emitter;
- four topics: `transfer`, source address, destination base contract, configured SEP-11 asset string;
- event data containing a positive `i128` `amount` and `scvU64` `to_muxed_id`;
- a successful source transaction (`getTransaction.status === "SUCCESS"`);
- a unique event identity under `(network_id, contract_id, event_id)`.

**Explicitly unsupported (rejected or ignored with a recorded reason):**

- arbitrary Soroban contracts, or any contract that takes a normal `Address` instead of `MuxedAddress`;
- `transfer_from`, `approve`, `mint`, `burn`, `clawback`, and non-`transfer` SAC events as customer deposits;
- classic muxed accounts (`M...`);
- missing/non-`scvU64` `to_muxed_id`, wrong asset string, invalid amount, malformed XDR, unexpected topic counts;
- failed transactions, even when their events appear in `getEvents`;
- muxed contract addresses in contract storage keys (prohibited by CAP-84);
- history outside the RPC's retained range, unless an archive-capable RPC is configured.

See [docs/STELLAR_COMPATIBILITY.md](docs/STELLAR_COMPATIBILITY.md) for the full matrix and asset-verification procedure.

## Self-hosting guarantees

MUXFLOW does not require a MUXFLOW account, MUXFLOW API key, MUXFLOW-hosted database, Redis, webhook relay, or telemetry service. Customer records, payment records, ledger entries, checkpoints, and webhook deliveries stay in the operator's PostgreSQL database. Webhooks are delivered directly from the operator's infrastructure.

The only external dependency is the Stellar RPC endpoint you configure. It can be an operator-run RPC node or an independently selected RPC provider. MUXFLOW does not require access to a customer's wallet or custody credentials.

## Testing

```bash
pnpm build
pnpm typecheck
pnpm test                  # full Vitest suite
pnpm test:unit
pnpm test:integration
pnpm test:adversarial
pnpm test:chaos
pnpm test:load
pnpm test:e2e

# Milestone verification harnesses (write evidence under docs/evidence/)
export MUXFLOW_TEST_ADMIN_DATABASE_URL=postgres://muxflow:muxflow@127.0.0.1:5432/postgres
export MUXFLOW_SIM_ADMIN_DATABASE_URL=postgres://muxflow:muxflow@127.0.0.1:5432/postgres
pnpm verify:m1
pnpm verify:m2
pnpm verify:m3
pnpm verify:m4
pnpm verify:m5
```

Milestone harnesses record `PASS`, `FAIL`, `BLOCKED`, or `NOT_TESTED` per assertion. External dependencies that are unavailable are recorded as `BLOCKED`, not hidden. See [docs/TESTING.md](docs/TESTING.md) and [docs/CHAOS_TESTING.md](docs/CHAOS_TESTING.md).

## Repository layout

```text
muxflow/
├── apps/
│   ├── api/              # Fastify REST API, OpenAPI, auth, health/metrics
│   ├── indexer/          # Stellar RPC ingestion and checkpointing
│   ├── worker/           # Webhook delivery, leases, jobs, heartbeats
│   └── simulator/        # Independent local/chaos/testnet verification harness
├── packages/
│   ├── core/             # Types, config, errors, exact money helpers
│   ├── stellar/          # W addresses, RPC client, resilient HTTP transport
│   ├── address-factory/  # Address generation and decoding
│   ├── customer-registry/# Atomic customer + uint64 ID allocation
│   ├── event-decoder/    # SAC event XDR decoding and rejection rules
│   ├── payment-engine/   # Atomic payment + ledger + outbox processing
│   ├── attribution/      # Deterministic customer attribution
│   ├── ledger/           # Append-only accounting ledger
│   ├── reconciliation/   # Read-only consistency checks
│   ├── webhooks/         # HMAC signing, SSRF policy, retries, dead letters
│   ├── recovery/         # Integrity checks, leases, backup/restore
│   ├── database/         # Schema access and migrations
│   ├── sdk/              # TypeScript client
│   └── cli/              # Commander CLI
├── migrations/           # SQL migrations
├── scripts/              # Milestone verifiers, migration, SBOM, packaging
├── tests/                # unit, integration, adversarial, chaos, load, e2e
├── docs/                 # Protocol, architecture, operations, evidence
├── docker/               # Non-root production image
├── docker-compose.yml
├── .env.example
└── README.md
```

## Documentation

- [docs/INTEGRATION_GUIDE.md](docs/INTEGRATION_GUIDE.md) — protocol-level integration: API, SDK, payment construction, idempotency, webhooks, reconciliation, security, scaling, and production rollout
- [docs/PROTOCOL_DEEP_DIVE.md](docs/PROTOCOL_DEEP_DIVE.md) — CAP-84, `W...` encoding, SAC event decoding, finality, RPC retention, checkpoints, accounting invariants, and recovery
- [docs/TESTNET_EVIDENCE.md](docs/TESTNET_EVIDENCE.md) — live testnet wallet, transactions, ledger ranges, and results
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — system architecture and data flow
- [docs/PRD.md](docs/PRD.md) — product requirements and acceptance milestones
- [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) — installation and operation
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — every environment variable
- [docs/STELLAR_COMPATIBILITY.md](docs/STELLAR_COMPATIBILITY.md) — Protocol 30 / CAP-84 / SAC compatibility
- [docs/ADDRESS_FORMAT.md](docs/ADDRESS_FORMAT.md) — `W...` address and uint64 handling
- [docs/PAYMENT_LIFECYCLE.md](docs/PAYMENT_LIFECYCLE.md) — payment state machine and finality
- [docs/INDEXER.md](docs/INDEXER.md) — RPC ingestion, pagination, checkpoints, gaps
- [docs/RECONCILIATION.md](docs/RECONCILIATION.md) — accounting consistency rules
- [docs/WEBHOOKS.md](docs/WEBHOOKS.md) — signing, retries, SSRF policy, delivery
- [docs/API.md](docs/API.md) — REST API reference
- [docs/SDK.md](docs/SDK.md) — TypeScript SDK usage
- [docs/CLI.md](docs/CLI.md) — CLI reference
- [docs/TESTING.md](docs/TESTING.md) — test architecture and commands
- [docs/SIMULATOR.md](docs/SIMULATOR.md) — independent 100-customer simulation
- [docs/CHAOS_TESTING.md](docs/CHAOS_TESTING.md) — fault-injection and recovery testing
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — logs, metrics, health, troubleshooting
- [docs/BACKUP_RESTORE.md](docs/BACKUP_RESTORE.md) — logical backup and restore
- [docs/SECURITY.md](docs/SECURITY.md) — security model and disclosure process
- [docs/RELEASE.md](docs/RELEASE.md) — packaging, SBOM, checks, evidence

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| RPC calls hang or time out | Slow/flaky DNS, IPv6 routing, or RPC outage | MUXFLOW resolves IPv4 explicitly and caches DNS for 60s. Check `MUXFLOW_RPC_URL`, raise `MUXFLOW_RPC_TIMEOUT_MS`, and verify `curl -sS <rpc>` from the host. For local HTTP RPC only, set `MUXFLOW_RPC_ALLOW_HTTP=true`. |
| `asset verify` fails with `UNSUPPORTED_PAYMENT_PATH` | Contract is not a SAC, or destination contract differs from asset contract | Use a verified SAC contract and set `MUXFLOW_DESTINATION_CONTRACT_ID` equal to `MUXFLOW_ASSET_CONTRACT_ID`. |
| `RPC_NETWORK_MISMATCH` | Passphrase does not match the RPC network | Correct `MUXFLOW_NETWORK_PASSPHRASE`; testnet is `Test SDF Network ; September 2015`. |
| `RPC_PROTOCOL_UNSUPPORTED` | RPC is below Protocol 30 | Point MUXFLOW at a Protocol 30+ RPC. |
| `tx_bad_seq` in testnet simulator | Stale sequence number | MUXFLOW queries the live sequence from RPC/Horizon; rerun. Do not reuse a stale sequence. |
| `tx_insufficient_balance` | Not enough XLM for Soroban fees/reserves or no asset balance | Fund the source account with XLM and the configured asset; add a trustline for USDC. |
| `tx_malformed` with multiple operations | Stellar Core permits one Soroban operation per transaction | Submit one SAC transfer per transaction. |
| `UNRECOVERABLE_RPC_GAP` / `/ready` 503 | Durable checkpoint is older than the RPC's `oldestLedger` (~7 days default) | Use an archive-capable RPC or restore the missing range from an archive source. Do not silently reset the checkpoint. |
| Payment stays `unmatched` | `to_muxed_id` is not registered for this network/contract | Inspect the customer registry and event. Never auto-assign an unknown ID. |
| Webhook is `dead_lettered` | Endpoint revoked, SSRF policy rejected URL, or retries exhausted | Inspect `muxflow webhook deliveries <id> --json`, endpoint status, and receiver health. |
| Webhook routes return `503 WEBHOOK_SECRET_UNAVAILABLE` | `MUXFLOW_ENCRYPTION_KEY` is missing | Set a stable 32-byte key and restart API/worker. |
| `pnpm migrate` cannot find the database | `.env` not present or `MUXFLOW_DATABASE_URL` wrong | Copy `.env.example` to `.env` and set `MUXFLOW_DATABASE_URL`. `pnpm migrate` loads `.env`. |
| Docker checks are `BLOCKED` | Docker daemon unavailable or socket permission denied | Run `docker compose up -d` on a host with Docker access; MUXFLOW will not report Docker runtime checks as PASS until then. |

## Security

- API keys are stored as SHA-256 hashes; plaintext is shown once.
- Webhook signing secrets are encrypted at rest with AES-256-GCM using `MUXFLOW_ENCRYPTION_KEY`.
- Webhook signatures are HMAC-SHA256 over `timestamp.raw_body` with constant-time comparison and a 300-second tolerance.
- Webhook target validation blocks private, loopback, link-local, metadata, reserved, and credential-bearing URLs by default.
- `muxflow config` redacts API keys, metrics tokens, encryption keys, and database passwords.
- MUXFLOW never stores private keys or seed phrases and never asks for custody credentials.
- Containers run as a non-root user with `no-new-privileges`.

See [docs/SECURITY.md](docs/SECURITY.md) for the security model and disclosure process.

## License

Apache-2.0. See [LICENSE](LICENSE).
