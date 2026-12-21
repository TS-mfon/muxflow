# Architecture Decisions

## ADR-001: Self-hosted by default

MUXFLOW runs entirely in operator-controlled infrastructure: API, indexer, worker, PostgreSQL, and webhook delivery. No MUXFLOW-hosted database, indexer, webhook relay, API key, or telemetry endpoint is required. The only external dependency is a Stellar RPC endpoint chosen by the operator.

## ADR-002: TypeScript-first monorepo

The SDK, CLI, API, indexer, worker, simulator, and shared domain packages are TypeScript with strict compiler settings. There is no second full Rust implementation. The domain model and database schema remain language-neutral.

## ADR-003: PostgreSQL reference implementation with SQL migrations

PostgreSQL is the production reference database. MUXFLOW uses explicit SQL migrations and parameterized queries through `pg`. Database constraints are the final authority for uniqueness, foreign keys, positive amounts, and atomic allocation. No mandatory Redis or external queue is used; durable jobs are PostgreSQL-backed.

## ADR-004: Append-only accounting ledger

Ledger entries are immutable. A payment credit is an append-only ledger row referencing customer, network, contract, asset, transaction hash, event ID, ledger sequence, amount, and payment. Corrections use compensating entries; committed financial records are never silently updated or deleted.

## ADR-005: Event identity is not a transaction hash

A Stellar transaction can emit multiple contract events. MUXFLOW's canonical event identity is scoped by network and contract and uses the RPC event ID, for example:

```text
(network, contract_id, event_id)
```

Payments and ledger entries have unique source identities derived from that event identity. This prevents duplicate credits when RPC replays an event or when a transaction contains multiple transfers.

## ADR-006: uint64 IDs use BigInt and NUMERIC(20,0)

JavaScript `number` cannot exactly represent all uint64 values. MUXFLOW uses `bigint` internally and decimal strings in JSON. PostgreSQL `BIGINT` is signed, while CAP-84 IDs are unsigned 64-bit. MUXFLOW stores IDs in `NUMERIC(20,0)` (or a verified equivalent) and validates `0 <= id <= 2^64 - 1` at boundaries.

## ADR-007: Durable checkpoint plus RPC cursor

The indexer stores both the RPC pagination cursor and its own durable checkpoint. The cursor is used for efficient pagination; the checkpoint records committed progress. A checkpoint is advanced only after the corresponding events are persisted in a committed database transaction. If the checkpoint falls behind the RPC's `oldestLedger`, MUXFLOW reports an unrecoverable gap rather than skipping silently.

## ADR-008: Transaction success is verified independently

`getEvents` can include events from failed transactions, and newer RPC servers no longer return `inSuccessfulContractCall`. MUXFLOW calls `getTransaction(txHash)` and requires `status === "SUCCESS"` before a payment can become confirmed. A payment is confirmed only after a successful transfer event is observed in a closed ledger and the database transaction commits.

## ADR-009: Transactional outbox for webhooks

Payment persistence, ledger insertion, and webhook outbox insertion happen in the same database transaction. Webhook delivery is asynchronous. A webhook failure never changes a payment's financial status. Workers use leases, heartbeats, bounded retries, exponential backoff with jitter, and dead-letter handling.

## ADR-010: Independent status dimensions

Payments track separate `payment_status`, `attribution_status`, `accounting_status`, and `webhook_status`. A single status field cannot represent independent blockchain, attribution, accounting, and notification lifecycles.

## ADR-011: Deterministic processing

Events are ordered by their RPC event ID / ledger execution order. Attribution is deterministic: an unknown muxed ID becomes an unmatched payment and is never mapped to the nearest customer, inferred from an amount, or auto-assigned to a new customer.

## ADR-012: Independent simulator and oracle

The simulator is a standalone application, not a UI mock. Local simulation runs the same production decoder, attribution, ledger, and reconciliation code as the service while replacing only the blockchain event source. The expected-results oracle is implemented independently so the same bug cannot exist in both the system and its test.

## ADR-013: Webhook security

Webhooks are signed with HMAC-SHA256 using a per-endpoint secret. Deliveries include stable event IDs, timestamps, signature versions, and delivery identifiers. Receivers can enforce timestamp windows and constant-time signature checks. Outbound URLs are validated and SSRF-protected; secrets never appear in payloads or logs.

## ADR-014: Secure self-hosting defaults

Containers run as non-root. API keys are stored hashed and support rotation/revocation. Debug endpoints are disabled in production. Database access is restricted. The stack performs no telemetry by default. Dependency and container scanning, SBOM generation, and license checks are part of the release process.

