# MUXFLOW Architecture

## Overview

MUXFLOW is a self-hosted, TypeScript-first payment attribution and reconciliation engine for Stellar Asset Contract (SAC) transfers to muxed contract (`W...`) destinations. It separates five concerns that are often conflated in payment indexers:

1. **Virtual destination management** — deterministic `W...` addresses derived from one underlying contract and a uint64 ID.
2. **Chain observation** — durable ingestion of SAC events with transaction verification and explicit gap detection.
3. **Attribution** — mapping a verified `to_muxed_id` to a registered customer, with unmatched payments preserved for investigation.
4. **Accounting** — append-only, exact-integer ledger credits written atomically with payment and webhook outbox records.
5. **Verification** — read-only reconciliation, integrity checks, and an independent simulator that exercises the production pipeline.

The system is intentionally not a generic blockchain indexer, a custody wallet, or a DApp.

## Runtime topology

```text
                         ┌──────────────────────────────┐
                         │  Operator / Developer        │
                         │  REST API · SDK · CLI        │
                         └──────────────┬───────────────┘
                                        │
                     ┌──────────────────▼──────────────────┐
                     │             API service             │
                     │  Fastify · auth · rate limit        │
                     │  customers · payments · webhooks    │
                     │  reconciliation · OpenAPI · metrics │
                     └──────────────────┬──────────────────┘
                                        │
┌──────────────┐    ┌──────────────────▼──────────────────┐    ┌──────────────┐
│ Stellar RPC  │◄───│             Indexer                 │    │  Webhook     │
│ getHealth    │    │  compatibility · getEvents          │    │  receiver(s) │
│ getNetwork   │    │  pagination · getTransaction        │    └──────▲───────┘
│ getEvents    │    │  checkpoint · gap detection         │           │
│ getTransaction│   └──────────────────┬──────────────────┘           │
└──────────────┘                       │                              │
                                       ▼                              │
                          ┌─────────────────────────────┐             │
                          │        Payment Engine       │             │
                          │  decode → verify → attribute│             │
                          │  persist atomically          │             │
                          └──────────────┬──────────────┘             │
                                         │                            │
                    ┌────────────────────▼────────────────────┐       │
                    │            PostgreSQL 17                │       │
                    │  customers · destinations · chain_events│       │
                    │  payments · ledger_entries · checkpoints│       │
                    │  webhook_outbox · reconciliation_*      │       │
                    └────────────────────┬────────────────────┘       │
                                         │                            │
                                         ▼                            │
                          ┌─────────────────────────────┐             │
                          │         Worker              ├─────────────┘
                          │  webhook delivery · leases  │
                          │  reconciliation jobs        │
                          │  heartbeats · metrics       │
                          └─────────────────────────────┘
```

The simulator runs the same payment engine, decoder, ledger, reconciliation, and webhook code against a temporary PostgreSQL database. In local mode only the RPC event source is replaced with synthetic SAC fixtures.

## Process model

| Process | Entrypoint | Responsibility |
| --- | --- | --- |
| API | `apps/api` (`@muxflow/server`) | Authenticated REST API, OpenAPI document, health/readiness, Prometheus metrics, webhook management, reconciliation triggers. |
| Indexer | `apps/indexer` (`@muxflow/indexer-service`) | RPC compatibility checks, event pagination, transaction verification, durable checkpoints, payment processing, indexer metrics/readiness. |
| Worker | `apps/worker` (`@muxflow/worker`) | Webhook delivery with leases/backoff/dead-lettering, reconciliation job execution, expired-lease cleanup, heartbeats, worker metrics/readiness. |
| Simulator | `apps/simulator` (`@muxflow/simulator`) | Standalone local, chaos, and testnet verification with an independent oracle. |
| CLI | `packages/cli` (`@muxflow/cli`) | Operator commands for customers, payments, keys, webhooks, reconciliation, backups, migrations, replay, simulation, and verification. |

All services are stateless except PostgreSQL. Multiple API processes may run behind a load balancer; the indexer should run as a single active poller per configured asset stream, and the worker uses database leases so multiple workers can safely compete for outbox rows and jobs.

## Package responsibilities

| Package | Responsibility |
| --- | --- |
| `@muxflow/core` | Constants, error types, money/i128 utilities, uint64 parsing, event/payment/ledger source identities, payment status types and transitions, environment schema, API key hashing. |
| `@muxflow/stellar` | SEP-23 `W...` encode/decode, contract validation, known networks, verified testnet assets, RPC client with compatibility checks, SAC transfer event decoder. |
| `@muxflow/database` | PostgreSQL pool, SQL migration runner, repositories for tenants, networks, assets, runtime config, customers, destinations, ID allocation, events, payments, ledger, checkpoints, webhooks, reconciliation, jobs, locks, API keys. |
| `@muxflow/address-factory` | Generates and decodes deposit addresses and allocates uint64 IDs through the database allocator. |
| `@muxflow/customer-registry` | Runtime bootstrap, customer creation with idempotency, batch creation, listing/pagination, suspension, archive, destination lookup. |
| `@muxflow/event-decoder` | RPC event normalization and SAC event decoding entrypoint. |
| `@muxflow/attribution` | Deterministic lookup of `(network, contract, muxed_id)` to an active/suspended/archived destination. |
| `@muxflow/ledger` | Append-only credit posting with unique payment source identity and compensating-entry support. |
| `@muxflow/payment-engine` | Atomic chain-event persistence, payment creation, attribution, ledger credit, and webhook outbox insertion. |
| `@muxflow/indexer` | RPC event source adapter, compatibility validation, pagination, retry, ordering, deduplication, checkpoint advancement, gap detection, replay. |
| `@muxflow/reconciliation` | Read-only consistency checks and durable reconciliation run/issue records. |
| `@muxflow/webhooks` | Secret encryption, payload construction, HMAC-SHA256 signing, SSRF-safe URL validation, delivery worker, retries, leases, dead-lettering. |
| `@muxflow/recovery` | Integrity invariants, logical JSON backup/restore, checkpoint verification, heartbeat tracking, expired lease reclamation. |
| `@muxflow/sdk` | Typed HTTP client for customers, payments, reconciliation, webhooks, health, readiness, and metrics. |
| `@muxflow/cli` | Operator command-line interface. |

## Data flow

### 1. Customer and destination creation

1. The API or CLI calls `CustomerRegistry.createCustomer` with an external ID and optional idempotency key.
2. `runIdempotent` reserves the idempotency key inside a database transaction. Reusing a key with the same payload returns the stored response; reusing it with a different payload returns `IDEMPOTENCY_CONFLICT`.
3. The registry checks whether the external ID already exists in the tenant. If it exists with the same destination namespace, the existing record is returned. If it exists with a different namespace, creation fails with `DUPLICATE_CUSTOMER`.
4. `allocateMuxedId` atomically increments `muxed_id_counters.next_id` for `(network_id, contract_id)` and returns the previous value. PostgreSQL row locking serializes concurrent allocations. The counter is `NUMERIC(20,0)` so the full uint64 range is representable.
5. The address factory encodes `W...` using the 32-byte contract and 8-byte big-endian uint64. The result is decoded and round-trip validated before insertion.
6. Customer and deposit destination rows are committed together. A unique constraint on `(network_id, contract_id, muxed_id)` prevents duplicate allocation at the database level.
7. Archiving a customer changes status but keeps the destination reserved. The counter never decrements, so IDs are never reused.

### 2. Payment ingestion and attribution

1. The indexer verifies RPC health, network passphrase, protocol version, latest ledger, and oldest retained ledger.
2. It loads the durable checkpoint containing both the RPC pagination cursor and `last_committed_ledger`.
3. If the checkpoint is older than the RPC's `oldestLedger`, it records a checkpoint gap and raises `UNRECOVERABLE_RPC_GAP`. It never silently skips ledgers.
4. `getEvents` pages through events filtered by the configured asset contract. Events are deduplicated by `(contract_id, event_id)` and sorted by ledger, transaction index, operation index, and event ID.
5. Transaction hashes are verified through `getTransaction(txHash)`. Only `SUCCESS` transactions can produce payments.
6. The SAC decoder validates the four topics (`transfer`, source address, destination contract, SEP-11 asset), the data map (`amount: scvI128`, `to_muxed_id: scvU64`), positive i128 amount, destination contract match, and asset match.
7. For each event, the payment engine opens one database transaction:
   - insert or detect an existing `chain_events` row using unique source identity `(network, contract, event_id)`;
   - for accepted successful transfers, insert a `payments` row using unique payment source identity;
   - look up the destination by `(network, contract, muxed_id)`;
   - if matched, insert one `ledger_entries` credit and enqueue `webhook_outbox` rows in the same transaction;
   - if unmatched, persist the payment as unmatched with no ledger credit and no webhook.
8. After the page commits, the checkpoint is advanced to the RPC cursor and the last processed event ledger. Empty pages advance to the RPC latest ledger and stop the poll without looping.
9. A stalled RPC cursor or stale ledger response fails the poll rather than looping or skipping data.

### 3. Webhook delivery

1. `payment.confirmed` outbox rows are created atomically with the payment and ledger credit.
2. The worker claims due rows with a lease, validates the endpoint is active, decrypts the signing secret, and re-validates the target URL (DNS and SSRF policy).
3. The payload is serialized once and signed over `${timestamp}.${rawBody}` using HMAC-SHA256.
4. Delivery success marks the outbox row delivered and updates the payment's `webhook_status` aggregate. Failure records an attempt, schedules exponential backoff with jitter, and dead-letters after the maximum attempts.
5. Webhook failure never changes payment, attribution, or accounting status.

### 4. Reconciliation

Reconciliation runs inside a database transaction, creates a durable run record, inserts issues, and computes a summary. It is read-only with respect to financial records: it never edits payments, ledger entries, or attributions. Operators inspect issues and apply explicit, auditable corrections.

## Data model and constraints

The initial schema (`migrations/0001_initial.sql`) contains:

| Table | Purpose |
| --- | --- |
| `tenants` | Tenant isolation and default tenant bootstrap. |
| `networks` | Network passphrase, RPC URL, minimum protocol version. |
| `assets` | Verified token contract allowlist and SEP-11 asset identity. |
| `runtime_configs` | Active tenant network, asset, destination contract, optional start ledger. |
| `customers` | Tenant-scoped external customer records. |
| `muxed_id_counters` | Monotonic uint64 allocator per `(network, contract)`. |
| `deposit_destinations` | Customer-to-muxed-ID and `W...` address mappings. |
| `chain_events` | Raw observed events, decode result, transaction verification result. |
| `payments` | Attributed, unmatched, or rejected payment records with independent status dimensions. |
| `ledger_entries` | Append-only credits and compensating entries. |
| `checkpoints` | RPC cursor, last committed ledger, health, and gap details. |
| `webhook_endpoints` | Registered endpoints and encrypted signing secrets. |
| `webhook_outbox` | Reliable delivery queue and lease state. |
| `webhook_attempts` | Per-attempt delivery audit history. |
| `idempotency_keys` | Request deduplication and stored responses. |
| `reconciliation_runs` | Durable reconciliation runs. |
| `reconciliation_issues` | Detected inconsistencies with severity and details. |
| `system_locks` | Lease-based coordination. |
| `jobs` | PostgreSQL-backed background jobs. |
| `api_keys` | Hashed API keys, permissions, status, rotation lineage. |
| `worker_heartbeats` | Worker liveness and degraded-state reporting. |

Database-level guarantees include:

- unique `(network_id, contract_id, muxed_id)` on `deposit_destinations`;
- unique `(network_id, contract_id, event_id)` on `chain_events`;
- unique `(network_id, asset_contract_id, event_id)` on `payments`;
- unique `source_identity` on `chain_events`, `payments`, and `ledger_entries`;
- one credit per payment via a partial unique index on `ledger_entries`;
- unique `(tenant_id, external_id)` on `customers`;
- unique `(tenant_id, scope, key)` on `idempotency_keys`;
- unique `(endpoint_id, event_id, event_type)` on `webhook_outbox`;
- foreign keys for financial references and check constraints for positive amounts, valid statuses, and canonical IDs.

## Identity and ordering

Event identity is **not** a transaction hash. A single Stellar transaction may emit multiple relevant transfer events. MUXFLOW uses:

```text
chain event source identity:  <network>:<contract>:<event_id>
payment source identity:      payment:<network>:<contract>:<event_id>
ledger source identity:       ledger:<network>:<contract>:<event_id>
```

This makes duplicate RPC delivery, replay after restart, and concurrent workers idempotent at the event level.

## Failure and recovery model

- **Duplicate event delivery** — unique constraints and event identity return the existing payment; no second credit.
- **RPC timeout during pagination** — checkpoint is not advanced until the page's events commit; retry resumes from the last committed cursor.
- **Process crash** — checkpoints, outbox rows, and leases are durable in PostgreSQL. Restart resumes safely.
- **Database failure during crediting** — chain event, payment, ledger entry, and outbox insert share one transaction. Partial accounting cannot commit.
- **Expired worker leases** — `releaseExpiredLeases` returns processing outbox rows and jobs to retryable states or dead-letters them at the attempt limit.
- **RPC history expiration** — checkpoint older than `oldestLedger` marks a gap and raises an alert; archive-capable RPC recovery is required.
- **Webhook outage** — bounded retries with exponential backoff and jitter; dead-lettering does not alter financial status.
- **Stuck indexer/worker** — readiness endpoints report progress/degraded state, heartbeats record worker liveness, and metrics expose lag and job outcomes.

## Security boundaries

- No private keys or seed phrases are stored or requested. MUXFLOW never takes custody of funds.
- All `/v1/*` routes require a hashed API key with `read` or `write` permission.
- Webhook secrets are encrypted at rest with AES-256-GCM using `MUXFLOW_ENCRYPTION_KEY` and returned only once.
- Outbound webhook targets are validated to block private, loopback, link-local, metadata, reserved, and credential-bearing URLs unless explicitly allowed.
- Webhook redirects are never followed.
- Database access is restricted to the configured connection; no hosted database is required.
- Containers run as non-root with `no-new-privileges`.

## Observability

- Structured Pino logs with secret redaction.
- API Prometheus metrics: `muxflow_api_http_requests_total`, `muxflow_api_http_request_duration_seconds`, plus Node process metrics.
- Indexer metrics: poll outcomes, event outcomes, last committed ledger, RPC lag.
- Worker metrics: webhook deliveries by outcome, jobs processed, heartbeats.
- `/health` verifies process liveness and database reachability; `/ready` verifies runtime configuration and absence of checkpoint gaps.
- Indexer and worker metrics servers expose `/health`, `/ready`, and `/metrics` when their ports are enabled.

## Deployment

The reference deployment is Docker Compose with PostgreSQL, a one-shot migration service, API, indexer, and worker. Source and package deployments are also supported. See [`SELF_HOSTING.md`](SELF_HOSTING.md) and [`CONFIGURATION.md`](CONFIGURATION.md).

## Explicit non-goals

- Universal support for arbitrary Soroban contracts.
- Custody, withdrawal, signing, or wallet functionality.
- Invoice settlement inference from amounts or customer proximity.
- Mutating financial history during reconciliation.
- A mandatory hosted MUXFLOW control plane.
- A frontend dashboard as a prerequisite for verification.
