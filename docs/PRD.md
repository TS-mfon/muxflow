# MUXFLOW Product Requirements

## 1. Product definition

**Product name:** MUXFLOW

**Category:** Self-hosted Stellar payment attribution infrastructure.

**Primary promise:** One underlying contract. Thousands of virtual deposit destinations. Reliable automatic payment attribution.

MUXFLOW is a developer-first payment infrastructure package. It is not a hosted platform, not a DApp, and not a payment application. A developer installs MUXFLOW on their own infrastructure, connects it to Stellar, configures a verified asset contract, creates customers, issues `W...` deposit addresses, and receives verified payment records with exactly-once accounting.

## 2. Target users

- Exchanges
- Fintech platforms
- Payment processors
- Remittance platforms
- Merchant infrastructure providers
- Payroll systems
- Subscription platforms
- Wallet providers

## 3. Product capabilities

| Capability | Developer outcome |
| --- | --- |
| Address Factory | Create and decode unique `W...` customer deposit addresses from one underlying contract. |
| Customer Registry | Manage virtual customer destinations with atomic uint64 allocation and permanent reservation. |
| Payment Indexer | Discover incoming SAC transfers from Stellar RPC with durable checkpoints. |
| Event Decoder | Decode muxed IDs, amounts, assets, and transfer event XDR. |
| Attribution Engine | Associate verified payments with customers; preserve unknown IDs as unmatched. |
| Accounting Ledger | Record append-only verified payment credits in exact integer units. |
| Reconciliation Engine | Detect missing, duplicate, orphaned, mismatched, or undelivered records. |
| Webhook Engine | Deliver signed payment notifications with retries and audit history. |
| Recovery Engine | Resume after shutdown, crashes, RPC interruptions, and expired leases. |
| CLI | Operate, inspect, reconcile, back up, and verify without a frontend. |
| SDK | Integrate the API from TypeScript applications. |
| Simulator | Verify the system independently without a DApp. |

## 4. Product philosophy

MUXFLOW must be self-hostable, database-independent at the architectural level (PostgreSQL is the reference implementation), deterministic, observable, recoverable, idempotent, secure by default, testable without a consuming application, explicit about unsupported payment paths, and capable of operating without any MUXFLOW-owned cloud service.

## 5. Technical reality and limitations

### CAP-84 and W addresses

Stellar Protocol 30 introduces muxed contract addresses in `W...` StrKey format, pairing a contract address with a uint64 ID. MUXFLOW uses the official `@stellar/stellar-sdk` (verified with 17.5.0) for encoding and decoding.

CAP-84 does not make every contract function accept muxed destinations. A contract must use the appropriate `MuxedAddress` parameter type. MUXFLOW therefore supports **verified Stellar Asset Contract transfers**, not arbitrary Soroban contracts.

### Event representation

The muxed ID is carried in the transfer event's `to_muxed_id` field as `scvU64`, inside an `scvMap` with `amount: scvI128`. MUXFLOW decodes the actual event XDR and verifies it against real Protocol 30 fixtures. A non-muxed transfer has an `scvI128` data value and is not attributed to a virtual customer.

### RPC retention

Stellar RPC `getEvents` has bounded event retention (approximately seven days by default; the configured window must be checked). MUXFLOW stores both the RPC pagination cursor and its own durable ledger checkpoint. It never uses the RPC cursor as its only recovery mechanism. If the checkpoint falls behind the RPC's `oldestLedger`, MUXFLOW records an unrecoverable gap and requires an archive-capable RPC.

### Transaction success

Events can appear for failed transactions. MUXFLOW verifies `getTransaction(txHash).status === "SUCCESS"` before confirming a payment.

### Critical flaw corrections

| Potential flaw | Required correction |
| --- | --- |
| Assuming every contract supports W addresses | Restrict supported paths to verified compatible SAC implementations. |
| Treating W as a separate wallet | Store base contract and uint64 ID separately. |
| Incorrect event decoding | Decode actual event XDR and verify against fixtures. |
| Duplicate event delivery | Enforce database uniqueness and idempotent processing. |
| RPC history expiration | Maintain durable checkpoints and alert on unrecoverable gaps. |
| Database failure during crediting | Persist event, attribution, ledger, and outbox atomically. |
| Customer ID collisions | Database uniqueness constraints and atomic allocation. |
| ID reuse | Never reuse an allocated ID in a contract namespace. |
| Wrong network | Bind every record to network and contract configuration. |
| Wrong asset | Verify the emitting token contract against an explicit allowlist. |
| Partial payments | Record actual received amount; never silently mark an invoice paid. |
| Multiple payments | Keep separate payment records and aggregate by policy. |
| Out-of-order processing | Deterministic ordering and ledger-based recovery. |
| Webhook duplication | Stable event IDs, signed payloads, documented retry semantics. |
| Self-hosted security | No mandatory hosted database, indexer, webhook relay, or API. |

## 6. Functional requirements

### 6.1 Address factory

- Generate `W...` addresses from a configured contract and uint64 ID.
- Decode `W...` addresses and recover the exact base contract and uint64 ID.
- Validate contract IDs, checksums, prefixes, and canonical round-trip encoding.
- Use `bigint` internally; never use JavaScript `number` for muxed IDs.
- Serialize IDs as decimal strings in JSON.
- Store IDs in PostgreSQL as `NUMERIC(20,0)` to preserve the full unsigned 64-bit range.
- Support allocation across the full uint64 range with no hardcoded 100-customer limit.

### 6.2 Customer registry

Each customer record includes internal UUID, external ID, network, contract ID, muxed ID, deposit address, status (`active`, `suspended`, `archived`), and timestamps.

Rules:

- External IDs are unique within a tenant.
- A muxed ID is never assigned twice in the same `(network, contract)` namespace.
- Archived IDs are never recycled.
- A customer cannot silently change its assigned address.
- Deletion/archive preserves historical payment attribution and destination reservation.
- Duplicate creation requests return the existing record when idempotent.
- Listings support cursor pagination.
- Concurrent allocations never produce duplicate IDs.

### 6.3 Payment indexer

The indexer must:

1. Connect to the configured Stellar RPC.
2. Verify health, network passphrase, and Protocol 30+ compatibility.
3. Discover latest and oldest retained ledgers.
4. Read contract events with pagination.
5. Filter to the configured asset contract.
6. Decode event topics and data XDR.
7. Identify eligible incoming SAC transfers.
8. Extract `to_muxed_id`.
9. Verify transaction success.
10. Persist raw event information.
11. Advance durable checkpoints only after events commit.
12. Dispatch events to attribution.

Required rejection/ignore cases:

- missing muxed ID (non-muxed transfer is ignored for customer credit);
- wrong asset contract or asset string;
- unsupported event signature or event type;
- invalid or non-positive amount;
- unexpected address type;
- unsuccessful or missing transaction;
- malformed XDR;
- duplicate event identity;
- checkpoint older than retained RPC history (unrecoverable gap).

### 6.4 Attribution engine

Attribution is deterministic. A verified `to_muxed_id` is looked up in the destination registry for the exact `(network, contract)` namespace. An unknown ID becomes an unmatched payment requiring investigation. It is never assigned to the nearest customer, inferred from amount, or auto-mapped to a new customer.

### 6.5 Internal ledger

The ledger is append-only. Every credit references customer, asset, network, contract, transaction hash, event ID, ledger sequence, amount, and payment record. Amounts use exact integer arithmetic in the asset's smallest units. Corrections use compensating entries, never destructive edits. MUXFLOW records accounting entries; it does not claim custody or withdrawal capability.

### 6.6 Reconciliation engine

Reconciliation compares chain events, payments, customer attribution, ledger credits, webhook delivery, and checkpoints. It must detect:

| Condition | Expected result |
| --- | --- |
| Chain payment exists, no payment record | `missing_ingestion` |
| Payment exists, no ledger credit | `missing_ledger_entry` |
| Ledger credit exists, no source event | `orphan_ledger_entry` |
| Payment appears twice | `duplicate_payment` |
| Duplicate ledger credits | `duplicate_ledger_entry` |
| Payment has unknown muxed ID | `unmatched_payment` (informational) |
| Incorrect asset or failed transaction credit | `failed_transaction_credit` / rejected transfer |
| Wrong customer mapping | `attribution_integrity_error` |
| Amount differs | `amount_mismatch` |
| Webhook not delivered | `webhook_not_delivered` |
| Checkpoint behind | `indexer_lag` |
| Checkpoint older than RPC history | `checkpoint_gap` |

Reconciliation is read-only by default and proposes corrective actions rather than silently rewriting financial history.

### 6.7 Payment state dimensions

Payments track independent status fields:

- `payment_status`: `observed`, `validating`, `confirmed`, `rejected`
- `attribution_status`: `unmatched`, `attributed`, `rejected`
- `accounting_status`: `not_applicable`, `pending`, `posted`, `reversed`, `failed`
- `webhook_status`: `not_applicable`, `pending`, `delivered`, `retrying`, `dead_lettered`

Rules:

- A duplicate event is not a new payment.
- An unmatched payment remains available for investigation.
- A rejected payment includes a reason.
- A confirmed payment never reverts because a webhook failed.
- Webhook failure never changes financial status.
- Manual corrections are auditable.
- Reprocessing is safe.

### 6.8 API and SDK

Required API endpoints:

| Method | Endpoint | Purpose |
| --- | --- | --- |
| POST | `/v1/customers` | Create customer |
| GET | `/v1/customers` | List customers |
| GET | `/v1/customers/{id}` | Customer details |
| GET | `/v1/customers/{id}/deposit-address` | Deposit destination |
| GET | `/v1/customers/{id}/payments` | Customer payment history |
| POST | `/v1/customers/{id}/suspend` | Suspend customer |
| POST | `/v1/customers/{id}/archive` | Archive customer |
| GET | `/v1/payments` | Search payments |
| GET | `/v1/payments/{id}` | Payment details |
| GET | `/v1/reconciliation/latest` | Latest report |
| POST | `/v1/reconciliation/run` | Run reconciliation |
| GET | `/v1/reconciliation/issues` | View issues |
| POST | `/v1/webhooks` | Register endpoint |
| GET | `/v1/webhooks` | List endpoints |
| GET | `/v1/webhooks/{id}/deliveries` | Delivery history |
| DELETE | `/v1/webhooks/{id}` | Revoke endpoint |
| GET | `/health` | Liveness |
| GET | `/ready` | Readiness |
| GET | `/metrics` | Prometheus metrics |
| GET | `/openapi.json` | OpenAPI document |

All mutating endpoints require authentication, validation, authorization, and appropriate idempotency behavior.

### 6.9 Webhooks

Webhook payloads include a stable event ID, timestamp, event type, payload, signature, signature version, and delivery identifier. Signing uses HMAC-SHA256 over `${timestamp}.${rawBody}` with constant-time verification, timestamp validation (default 300 seconds), retries with exponential backoff and jitter, dead-lettering after bounded attempts, URL validation, and SSRF protection. Secrets never appear in payloads or logs.

### 6.10 Simulator

The independent simulator is a standalone CLI application with a machine-readable JSON report. It runs the production decoder, attribution, ledger, reconciliation, and webhook code. Only the event source is replaceable in local mode. The oracle independently verifies each customer's exact credited amount.

Modes:

- **Mode A: local deterministic** — no internet, synthetic SAC fixtures, real temporary PostgreSQL database.
- **Mode B: Stellar testnet** — real funded testnet transfers, real RPC observation, verified testnet asset.
- **Mode C: fault injection** — shuffled events, duplicate replay after restart, transient webhook failures, and database integrity checks.

## 7. Database requirements

PostgreSQL is the production reference database. Required tables:

`tenants`, `networks`, `assets`, `runtime_configs`, `customers`, `muxed_id_counters`, `deposit_destinations`, `chain_events`, `payments`, `ledger_entries`, `checkpoints`, `webhook_endpoints`, `webhook_outbox`, `webhook_attempts`, `idempotency_keys`, `reconciliation_runs`, `reconciliation_issues`, `system_locks`, `jobs`, `api_keys`, `worker_heartbeats`, `schema_migrations`.

Mandatory database-level constraints:

- unique `(network_id, contract_id, muxed_id)` for destination allocation;
- unique chain event identity `(network_id, contract_id, event_id)`;
- unique payment source identity and unique ledger source identity;
- unique `(tenant_id, external_id)` for customers;
- unique idempotency key within `(tenant_id, scope, key)`;
- foreign keys for all financial references;
- check constraints for positive transfer amounts and valid statuses;
- atomic customer allocation;
- atomic payment, ledger, and outbox insertion.

Transaction hashes are insufficient as idempotency keys because a transaction can emit multiple relevant events.

## 8. Milestones and acceptance criteria

Release gate policy:

- **PASS** — all mandatory tests pass with recorded evidence.
- **FAIL** — any mandatory criterion fails.
- **BLOCKED** — external infrastructure prevents completion.
- **NOT TESTED** — no evidence exists.

No milestone is complete based on compilation or verbal claims.

### Milestone 0 — Technical verification and architecture lock

Verified Protocol 30 W-address encoding/decoding, full uint64 range, checksum/prefix rejection, SAC transfer signature, `to_muxed_id` event structure, and compatibility documentation. Evidence: [`docs/evidence/m0-verification-report.json`](evidence/m0-verification-report.json), [`docs/evidence/m0-testnet-transfer.json`](evidence/m0-testnet-transfer.json), [`docs/STELLAR_COMPATIBILITY.md`](STELLAR_COMPATIBILITY.md).

### Milestone 1 — Core SDK and address infrastructure

Acceptance covers A1.1-A1.15: one customer, 100 customers, 10,000 unique allocations, idempotent retries, 1,000 concurrent allocations, restart persistence, archive reservation, exact decode, malformed input rejection, database-enforced ID reuse rejection, network validation, empty-state migrations, timeout retry, and no partial allocation.

Evidence: [`docs/evidence/m1-verification-report.json`](evidence/m1-verification-report.json).

### Milestone 2 — Stellar payment indexing and event decoding

Acceptance covers A2.1-A2.20: valid SAC transfer discovery, muxed ID extraction, non-muxed/wrong-asset/unrelated/malformed/missing-ID handling, duplicate and out-of-order events, RPC retry and restart recovery, pagination timeout safety, empty-page termination, expired-history gap detection, wrong-network rejection, transaction verification, multiple events per transaction, failed-transaction rejection, and large-page pagination.

Evidence: [`docs/evidence/m2-verification-report.json`](evidence/m2-verification-report.json).

### Milestone 3 — Attribution, accounting, and reconciliation

Acceptance covers A3.1-A3.19: exact customer attribution, unknown-ID unmatched handling, duplicate replay safety, multiple payments and aggregates, multiple transfers in one transaction, partial payments, wrong asset and failed transaction rejection, append-only ledger, clean reconciliation, missing ledger detection, amount mismatch detection, attribution integrity detection, informational unmatched/rejected findings, webhook delivery reconciliation, checkpoint gap and lag detection, and read-only reconciliation.

Evidence: [`docs/evidence/m3-verification-report.json`](evidence/m3-verification-report.json).

### Milestone 4 — API, webhooks, security, backup/restore, recovery

Acceptance covers A4.1-A4.20 and A4.SEC: API authentication, permissions, revocation, cross-tenant rejection, customer CRUD/pagination/suspend/archive/idempotency, payment/reconciliation/webhook endpoints, input validation and injection resistance, rate limiting, health/readiness/metrics/OpenAPI, encrypted webhook secrets, SSRF policy, outbox deduplication, HMAC signing, retries/backoff, dead-lettering, redirect refusal, endpoint revocation, lease reclamation, API restart persistence, checksummed backup/restore, restart/replay recovery, and security hardening.

Evidence: [`docs/evidence/m4-verification-report.json`](evidence/m4-verification-report.json).

### Milestone 5 — Release, self-hosting, and independent verification

Acceptance covers A5.1-A5.20:

- A5.1 fresh Docker installation
- A5.2 no MUXFLOW cloud access
- A5.3 no MUXFLOW API key required from a vendor
- A5.4 no proprietary hosted database
- A5.5 container restart preserves data
- A5.6 source installation builds
- A5.7 npm package installation works
- A5.8 CLI commands execute
- A5.9 invalid environment configuration rejected
- A5.10 database backup created
- A5.11 database restore verified
- A5.12 OpenAPI matches endpoints
- A5.13 SDK documentation examples work
- A5.14 simulator 100-customer test passes
- A5.15 full end-to-end run reconciles all records
- A5.16 clean-machine installation has no undocumented dependency
- A5.17 security checks have no unresolved critical/high finding
- A5.18 CI pipeline passes all mandatory suites
- A5.19 license and dependency audit passes
- A5.20 reproducible release artifact and versioned changelog exist

Evidence: [`docs/evidence/m5-verification-report.json`](evidence/m5-verification-report.json) (generated by `pnpm verify:m5`). External checks that cannot run in the current environment are recorded as `BLOCKED`, not `PASS`.

## 9. Independent 100-customer simulation scenario

| Scenario | Transfers |
| --- | --- |
| Customer 001-100, one payment each | 100 |
| Customer 001-100, second payment each | 100 |
| Customer 001-100, third payment each | 100 |
| Duplicate event replay | 30 |
| Unknown muxed IDs | 10 |
| Non-muxed transfers | 10 |
| Incorrect asset events | 10 |
| Malformed events | 10 |
| **Total inputs** | **370** |

Expected valid payment count: **300**. Expected duplicate credits: **0**. The oracle verifies each customer's exact credited amount, not only aggregate totals.

Additional engineering workloads:

| Suite | Workload |
| --- | --- |
| Address uniqueness | 10,000 customers |
| Concurrent allocation | 1,000 simultaneous requests |
| Duplicate replay | 10,000 repeated deliveries |
| Event ordering | 10,000 shuffled events |
| Restart recovery | Forced restarts |
| RPC interruption | Simulated outages |
| Webhook failures | Failure/retry cases |
| Reconciliation corruption | Injected inconsistencies |
| Load test | 10,000 generated events |

## 10. Financial integrity invariants

| Invariant | Guarantee |
| --- | --- |
| I1 | One muxed ID cannot belong to two customers in the same namespace. |
| I2 | One chain event cannot create two payment credits. |
| I3 | An unmatched payment cannot create a customer credit. |
| I4 | An unsupported asset cannot create a credit. |
| I5 | A failed transaction cannot create a confirmed payment. |
| I6 | A payment's amount cannot change after confirmation. |
| I7 | Every credit has a valid source event. |
| I8 | Every payment belongs to the correct network and contract. |
| I9 | A retry cannot create an additional ledger entry. |
| I10 | Every committed payment has a corresponding accounting record. |
| I11 | Every confirmed payment has a durable source identity. |
| I12 | Reconciliation cannot silently alter financial history. |
| I13 | No customer mapping can be silently reassigned. |
| I14 | Total customer credits equal the sum of eligible ledger entries. |
| I15 | All amounts use exact integer arithmetic. |

## 11. Security and self-hosting requirements

- API keys stored as hashes; support rotation and revocation; separate read/write permissions.
- Never store private keys or seed phrases; never request custody credentials.
- Never log authentication secrets.
- Encrypt webhook signing secrets at rest.
- HMAC-SHA256 webhook signing, timestamp validation, constant-time comparison, SSRF protection, bounded retries, and delivery audit history.
- Containers run as non-root with `no-new-privileges`.
- Pin production dependency versions; generate an SBOM; audit dependencies and licenses.
- No telemetry, hosted database, hosted webhook relay, or vendor API key by default.
- Operator can stop, back up, restore, and restart the entire stack.

## 12. Performance and reliability targets

Initial engineering acceptance targets (not production throughput claims):

- 10,000 customer records with zero ID collisions.
- 1,000 concurrent allocations with zero duplicates.
- 10,000 local events processed correctly.
- Zero additional financial credits on duplicate processing.
- Resume from the last committed checkpoint after restart.
- Zero unexplained accounting discrepancies.
- No unbounded memory growth in long-running runs.
- No permanently stuck jobs; expired leases reclaimed.
- Local database-backed read p95 under 250 ms at a defined test load.
- Reconciliation completes on a 10,000-payment fixture.
- No flaky mandatory acceptance tests.
- Fresh installation follows documented commands.

## 13. Roadmap

**P0 — release blockers:** W address generation/decoding, customer and ID registry, SAC transfer indexing, attribution, idempotent processing, append-only ledger, reconciliation, durable recovery, Docker self-hosting, CLI, independent simulator, strict test suites.

**P1 — first expansion:** webhook management, public SDK, REST API, multi-tenant support, multiple asset configurations, Prometheus metrics, advanced reconciliation reports, backup/restore tooling, replay and investigation tools.

**P2 — ecosystem expansion:** Rust bindings, additional compatible Soroban payment contracts, additional SDK languages, multiple indexer adapters, advanced payment references, invoice matching, accounting exports, optional operator dashboard.

## 14. Non-negotiable engineering decisions

1. Self-hosting is mandatory from the first release.
2. TypeScript is the first implementation language.
3. Accounting uses an append-only ledger.
4. Testing uses an independent simulator, real testnet integration when credentials are available, and chaos tests.
5. No milestone passes without recorded evidence.
6. The simulator calls production processing functions; only the event source is replaceable.
7. Event identity, not transaction hash, is the idempotency key.
8. Recovery is never claimed when RPC history has already been discarded; archive recovery is documented.
