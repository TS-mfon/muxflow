# MUXFLOW

**Self-hosted Stellar payment attribution and reconciliation infrastructure.**

One underlying Stellar contract. Many virtual deposit destinations. Reliable, exactly-once payment attribution.

MUXFLOW is a developer-first infrastructure package, not a hosted platform and not a DApp. Install it on your own infrastructure, connect it to a Stellar RPC endpoint, create customers, issue `W...` muxed contract deposit addresses, and receive verified payment records backed by an append-only ledger and a read-only reconciliation engine.

## What MUXFLOW provides

- **Address factory** — generates and validates `W...` muxed contract addresses from one configured destination contract and a uint64 ID.
- **Customer registry** — atomic, database-backed allocation of unique IDs with no reuse after archive.
- **SAC payment indexer** — ingests Stellar Asset Contract `transfer` events, verifies transaction success, and maintains durable checkpoints.
- **Attribution engine** — maps a verified `to_muxed_id` to the registered customer; unknown IDs become unmatched payments for investigation.
- **Append-only ledger** — exact integer accounting in the asset's smallest units, with one credit per confirmed payment.
- **Reconciliation engine** — read-only detection of missing records, duplicates, amount mismatches, orphan credits, webhook failures, indexer lag, and checkpoint gaps.
- **Webhook engine** — HMAC-SHA256 signed notifications with retries, backoff, leases, and dead-lettering.
- **Recovery tooling** — durable checkpoints, lease reclamation, integrity checks, and checksummed logical backup/restore.
- **CLI and SDK** — operate and integrate without a frontend or a consuming application.
- **Independent simulator** — local, chaos, and Stellar testnet verification with an independent oracle.

## Supported payment path

MUXFLOW deliberately supports **verified Stellar Asset Contract (SAC) `transfer` events to muxed contract (`W...`) destinations**. It does not claim universal Soroban contract compatibility. See [`docs/STELLAR_COMPATIBILITY.md`](docs/STELLAR_COMPATIBILITY.md) for the exact verified path, limitations, and asset-verification procedure.

## Quick start (source)

Prerequisites: Node.js 22+, pnpm 10.34.10, and PostgreSQL 17 (or Docker Compose).

```bash
git clone <your-repository-url> muxflow
cd muxflow
cp .env.example .env
# Edit .env: set MUXFLOW_RPC_URL, asset contract, database URL, and encryption key.
pnpm install --frozen-lockfile
pnpm build
pnpm migrate
pnpm start
```

Run the indexer and worker in separate terminals (or use `pnpm cli up` after building):

```bash
pnpm indexer
pnpm worker
```

Generate an API key and create a customer:

```bash
pnpm cli keys create local-dev --json
pnpm cli customer create customer_001 --json
pnpm cli customer list --json
```

## Quick start (Docker Compose)

```bash
cp .env.example .env
# Set MUXFLOW_ENCRYPTION_KEY (generate with: openssl rand -hex 32)
docker compose up -d
```

The `migrate` service applies migrations before the API, indexer, and worker start. The API is available on `http://localhost:3000` by default. See [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md) for the full deployment guide.

> Docker Compose syntax is verified by the M5 harness. Container runtime execution must be verified on a host with Docker daemon access; see [`docs/RELEASE.md`](docs/RELEASE.md) for the current evidence status.

## Verify MUXFLOW independently

The repository includes a standalone simulator that calls the same production decoder, attribution, ledger, and reconciliation code as the service. Only the blockchain event source is replaceable in local mode.

```bash
# Local deterministic 100-customer simulation
muxflow simulate --customers 100 --report-out docs/evidence/sim-100-local.json

# Fault injection, duplicate replay, and shuffled event order
muxflow chaos --customers 100 --report-out docs/evidence/sim-chaos-100.json

# Read-only reconciliation and database integrity checks
muxflow reconcile
muxflow verify

# Full milestone verification (M1-M5)
pnpm verify:m1
pnpm verify:m2
pnpm verify:m3
pnpm verify:m4
pnpm verify:m5
```

The local 100-customer scenario submits 370 inputs: 300 valid payments, 30 duplicate event replays, 10 unknown muxed IDs, 10 non-muxed transfers, 10 wrong-asset events, and 10 malformed events. The expected result is exactly 300 attributed payments and 300 ledger credits, with zero duplicate credits.

## Self-hosting guarantees

MUXFLOW does not require a MUXFLOW account, MUXFLOW API key, MUXFLOW-hosted database, Redis, webhook relay, or telemetry service. Customer records, payment records, ledger entries, checkpoints, and webhook deliveries stay in the operator's PostgreSQL database. Webhooks are delivered directly from the operator's infrastructure.

The only external dependency is the Stellar RPC endpoint you configure. It can be an operator-run RPC node or an independently selected RPC provider.

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — system architecture and data flow
- [`docs/PRD.md`](docs/PRD.md) — product requirements and acceptance milestones
- [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md) — installation and operation
- [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md) — every environment variable
- [`docs/STELLAR_COMPATIBILITY.md`](docs/STELLAR_COMPATIBILITY.md) — protocol and SAC limitations
- [`docs/ADDRESS_FORMAT.md`](docs/ADDRESS_FORMAT.md) — W address and uint64 handling
- [`docs/PAYMENT_LIFECYCLE.md`](docs/PAYMENT_LIFECYCLE.md) — payment state machine and finality
- [`docs/INDEXER.md`](docs/INDEXER.md) — RPC ingestion, pagination, checkpoints, and gaps
- [`docs/RECONCILIATION.md`](docs/RECONCILIATION.md) — accounting consistency checks
- [`docs/WEBHOOKS.md`](docs/WEBHOOKS.md) — signing, retries, SSRF policy, and delivery
- [`docs/API.md`](docs/API.md) — REST API reference
- [`docs/SDK.md`](docs/SDK.md) — TypeScript SDK usage
- [`docs/CLI.md`](docs/CLI.md) — CLI reference
- [`docs/TESTING.md`](docs/TESTING.md) — test architecture and verification commands
- [`docs/SIMULATOR.md`](docs/SIMULATOR.md) — independent 100-customer simulation
- [`docs/CHAOS_TESTING.md`](docs/CHAOS_TESTING.md) — fault-injection and recovery testing
- [`docs/OPERATIONS.md`](docs/OPERATIONS.md) — logs, metrics, health, and troubleshooting
- [`docs/BACKUP_RESTORE.md`](docs/BACKUP_RESTORE.md) — logical backup and restore
- [`docs/SECURITY.md`](docs/SECURITY.md) — security model and disclosure process
- [`docs/RELEASE.md`](docs/RELEASE.md) — packaging, SBOM, checks, and evidence

## License

Apache-2.0. See [`LICENSE`](LICENSE).
