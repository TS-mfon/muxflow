# MUXFLOW Protocol Deep Dive

This document explains the Stellar protocol mechanics behind MUXFLOW, the exact assumptions the implementation makes, and the failure modes that shaped its architecture. It is written for engineers integrating MUXFLOW, reviewing its security, or operating it under real payment traffic.

The central design decision is simple: **a customer deposit destination is not a new contract and not a new wallet.** It is a `W...` muxed contract address that combines one verified Stellar Asset Contract (SAC) with one unsigned 64-bit identifier. MUXFLOW observes transfers to that destination, verifies the source transaction, attributes the payment to the registered customer, and records an append-only accounting entry.

That model gives one underlying contract up to `2^64` virtual destinations without deploying a contract per customer. It also creates strict protocol requirements. CAP-84 does not make every Soroban contract accept muxed destinations, and a `W...` string is not meaningful unless the underlying contract and the contract function actually support the muxed path. MUXFLOW therefore supports a deliberately narrow, verified payment path: **SAC `transfer` to a muxed contract destination**, with an explicit allowlist for the asset contract and network.

## 1. Protocol Foundations

### 1.1 Stellar ledgers and contract events

Stellar closes ledgers continuously. Each closed ledger contains transactions and contract events. Stellar RPC exposes those events through `getEvents`, and exposes transaction status through `getTransaction`. MUXFLOW does not run a Stellar validator and does not maintain a full ledger archive. It consumes a configured RPC endpoint, keeps its own durable checkpoints, and stores every event it observes in PostgreSQL.

The important consequence is that RPC is an **observation source**, not the system of record. The system of record is the operator's PostgreSQL database. RPC may be unavailable, may return duplicates, may return events out of order, and may discard old history. MUXFLOW is designed around those realities rather than assuming a perfect stream.

### 1.2 Protocol 30, CAP-84, SEP-23, and CAP-67

Stellar Protocol 30 introduced the protocol capability that makes muxed contract destinations possible. The relevant pieces are:

- **CAP-84** defines muxed contract addresses and the contract-side handling needed for muxed destinations. It is the reason a contract address and a uint64 ID can be represented together as a `W...` StrKey value.
- **SEP-23** specifies the StrKey encoding family used for Stellar addresses. MUXFLOW uses the official `@stellar/stellar-sdk` StrKey implementation rather than a custom base32 or checksum implementation.
- **CAP-67** defines the contract event conventions used by Stellar Asset Contracts and other Soroban contracts, including the `transfer` event structure that carries `to_muxed_id`.
- **Stellar Asset Contract (SAC)** is the protocol-provided contract that wraps a Stellar classic asset (native XLM or an issued asset such as USDC). Its `transfer` path is the verified path MUXFLOW supports.

MUXFLOW does not claim that CAP-84 makes arbitrary Soroban contracts accept `W...` destinations. A contract function that declares a normal `Address` parameter is not automatically compatible with a muxed destination. The contract must use the appropriate muxed address type and must emit the expected event shape. For the MVP and current release line, MUXFLOW verifies and supports the SAC `transfer` path only.

### 1.3 One contract, many virtual destinations

A classic payment processor might deploy a contract per customer or generate a new account per customer. Both approaches create operational overhead: contract deployments, account reserves, key management, and address lifecycle complexity. MUXFLOW instead uses one verified SAC and allocates a uint64 ID per customer within that contract's namespace.

```text
                       one verified SAC contract (C...)
                                     |
             +-----------------------+-----------------------+
             |                       |                       |
       muxed ID 0              muxed ID 1              muxed ID 2
       W... address            W... address            W... address
       customer_001            customer_002            customer_003
```

The underlying contract is shared. The ID is virtual. MUXFLOW stores the base contract and the ID separately, and the database enforces uniqueness within `(network_id, contract_id, muxed_id)`.

The theoretical address space is `2^64 = 18,446,744,073,709,551,616` IDs. That is a protocol capacity statement, not a claim that one deployment should be expected to index or operate at that scale without capacity planning. Allocation capacity and payment-indexing throughput are separate engineering dimensions.

## 2. Muxed Contract Address Encoding

### 2.1 Binary layout

A `W...` muxed contract address decodes to exactly 40 bytes:

| Offset | Length | Meaning |
| --- | ---: | --- |
| `0` | 32 bytes | Underlying contract ID (`C...`) |
| `32` | 8 bytes | Unsigned 64-bit muxed ID, big-endian |

The text form is a canonical StrKey value beginning with `W`. MUXFLOW validates the StrKey checksum, decodes the payload, verifies the length is exactly 40 bytes, extracts the contract and uint64 ID, and then re-encodes the value to confirm it is canonical. A value that fails any of those checks is rejected with `INVALID_ADDRESS`.

```mermaid
flowchart LR
    A["W... StrKey"] --> B["Base32 decode + checksum validation"]
    B --> C["40-byte payload"]
    C --> D["bytes 0..31: C... contract ID"]
    C --> E["bytes 32..39: uint64 ID (big-endian)"]
    D --> F["Verify destination contract allowlist"]
    E --> G["Store as NUMERIC(20,0), expose as decimal string"]
    F --> H["Canonical re-encode check"]
    G --> H
```

### 2.2 Why JavaScript numbers are forbidden for IDs

JavaScript `number` is an IEEE-754 double-precision floating-point value. It cannot represent every integer in the uint64 range exactly. Values above `Number.MAX_SAFE_INTEGER` (`9,007,199,254,740,991`) can silently round. A rounded muxed ID could attribute a payment to the wrong customer or generate an address that does not match the intended ID.

MUXFLOW therefore enforces the following rules:

- TypeScript internals use `bigint` for muxed IDs.
- JSON and API responses serialize IDs as decimal strings, never JSON numbers.
- The SDK accepts decimal strings and does not coerce them to `number`.
- PostgreSQL stores IDs as `NUMERIC(20, 0)` because PostgreSQL `BIGINT` is signed and cannot represent the upper half of the uint64 range.
- The database has a check constraint limiting values to `0 .. 18446744073709551615`.
- The allocator uses an atomic database counter and refuses to allocate beyond `2^64 - 1`.

The maximum ID is a real test case, not a theoretical note. The live testnet evidence includes a deposit to a `W...` address constructed with muxed ID `18446744073709551615`. MUXFLOW decoded it exactly, stored it as an unmatched payment, and created no customer credit because no destination was registered for that ID.

### 2.3 Allocation rules

Allocation happens inside a database transaction. The allocator increments a per-namespace counter with an atomic `UPDATE ... RETURNING`, then inserts the customer, destination, and generated address. The uniqueness constraints on `(network_id, contract_id, muxed_id)` and `deposit_address` are the final backstop. If an allocation ever collided, the database would reject it rather than silently reuse an ID.

```mermaid
sequenceDiagram
    participant App as Application / SDK
    participant API as MUXFLOW API
    participant DB as PostgreSQL
    participant SDK as Stellar SDK

    App->>API: POST /v1/customers (externalId, Idempotency-Key)
    API->>DB: BEGIN
    API->>DB: Check idempotency key and existing externalId
    API->>DB: Allocate next muxed_id atomically
    API->>SDK: Encode W... from contract + uint64 ID
    API->>DB: Insert customer + deposit destination
    API->>DB: Commit
    API-->>App: 201 customer + destination
```

IDs are never recycled. Archiving or suspending a customer changes status and timestamps but leaves the destination row and its reserved ID in place. A later customer receives the next unused ID. This prevents an old deposit from being attributed to a new customer after the original customer is archived.

### 2.4 Idempotency and duplicate creation

Customer creation is safe to retry. Repeating the same `externalId` returns the existing customer and destination. Reusing an `Idempotency-Key` with a different request payload returns a conflict (`409 IDEMPOTENCY_CONFLICT` when the key is already bound to another request). The combination of an idempotency record, a unique `(tenant_id, external_id)` constraint, and the atomic allocator prevents a timeout or concurrent retry from creating a second customer or leaking an unused ID.

## 3. The SAC Transfer Path

### 3.1 What MUXFLOW accepts

MUXFLOW accepts a payment only when all of the following are true:

1. The configured asset contract is a verified SAC for the configured network.
2. `MUXFLOW_DESTINATION_CONTRACT_ID` equals `MUXFLOW_ASSET_CONTRACT_ID`.
3. The event was emitted by the configured asset contract.
4. The event is a contract event with four topics: `transfer`, `from`, `to` (base contract), and the SEP-11 asset string.
5. The event data is an `scvMap` containing a positive `i128` `amount` and an `scvU64` `to_muxed_id`.
6. The destination contract in the event matches the configured destination contract.
7. The asset string matches the configured SEP-11 asset (`native` for XLM or `CODE:ISSUER` for an issued asset).
8. `getTransaction(transactionHash).status === "SUCCESS"` for the source transaction.
9. The event has not already been processed under `(network_id, contract_id, event_id)`.

The SAC `transfer` event for a muxed destination has this logical shape:

```text
topics:
  [0] scvSymbol("transfer")
  [1] scvAddress(from)
  [2] scvAddress(to_base_contract)
  [3] scvString("USDC:ISSUER")

data:
  scvMap({
    "amount":       scvI128(raw_units),
    "to_muxed_id":  scvU64(muxed_id)
  })
```

The raw event XDR is persisted alongside the decoded payment. That gives operators and auditors the ability to re-decode the original bytes if a decoder rule is reviewed later. The decoder does not trust a human-readable RPC field alone; it decodes `ScVal` XDR with the official Stellar SDK.

### 3.2 Decode outcomes

Every observed event is classified as accepted, ignored, or rejected, and a reason is persisted for non-accepted events.

| Condition | Classification | Example reason |
| --- | --- | --- |
| Valid muxed SAC transfer to the configured destination | Accepted | — |
| Non-muxed SAC transfer (data is `scvI128`) | Ignored | `NON_MUXED_TRANSFER` |
| Event from another contract | Rejected | `WRONG_ASSET_CONTRACT` |
| Wrong destination contract | Rejected | `WRONG_DESTINATION_CONTRACT` |
| Wrong SEP-11 asset string | Rejected | `WRONG_ASSET` |
| Missing `to_muxed_id` | Rejected | `MISSING_MUXED_ID` |
| `to_muxed_id` is not `scvU64` | Rejected | `INVALID_MUXED_ID` |
| Zero or negative amount, or amount outside i128 | Rejected | `INVALID_AMOUNT` |
| Malformed XDR or unexpected topic count | Rejected | `MALFORMED_EVENT` / `UNSUPPORTED_EVENT_SIGNATURE` |
| Failed or not-found source transaction | Rejected | `FAILED_TRANSACTION` / `TRANSACTION_NOT_FOUND` |

The decoder rejects rather than guesses. A malformed or ambiguous event never creates a customer payment. An unknown but structurally valid muxed ID creates an unmatched payment with no ledger credit.

### 3.3 Why transaction hashes are not an idempotency key

One Stellar transaction can contain multiple operations and can emit multiple relevant contract events. A transaction hash identifies the transaction, not an individual payment event. If MUXFLOW deduplicated by transaction hash, a second valid transfer event in the same transaction would be dropped, or a retried event could be mistaken for the first one.

MUXFLOW's canonical identity is:

```text
event_source_identity = network_id + ":" + contract_id + ":" + event_id
payment_source_identity = "payment:" + event_source_identity
ledger_source_identity = "ledger:" + event_source_identity
```

The database enforces unique constraints on those identities. Re-delivery of the same RPC event is a no-op. A different event in the same transaction is processed independently.

### 3.4 Failed transactions

`getEvents` can surface contract events associated with a transaction that ultimately failed. MUXFLOW does not treat event presence as payment finality. The indexer calls `getTransaction(txHash)` and requires `status === "SUCCESS"` before a payment can be credited. A failed or unverifiable transaction is persisted as a rejected chain event with a reason and creates no payment or ledger entry.

## 4. End-to-End Payment Lifecycle

The lifecycle separates six things that are often conflated in payment systems:

```text
submitted
  != accepted for processing
  != included in a closed ledger
  != successful transaction with a verified transfer event
  != MUXFLOW database commit
  != downstream webhook delivery
```

```mermaid
sequenceDiagram
    participant Payer as Payer wallet / SDK
    participant SAC as Stellar Asset Contract
    participant RPC as Stellar RPC
    participant IDX as MUXFLOW Indexer
    participant PE as Payment Engine
    participant DB as PostgreSQL
    participant W as MUXFLOW Worker
    participant Hook as Merchant webhook

    Payer->>SAC: SAC transfer(to W..., amount i128)
    SAC-->>RPC: contract event (topics + data XDR)
    IDX->>RPC: getEvents(contract filter, cursor)
    RPC-->>IDX: events + cursor + ledger range
    IDX->>RPC: getTransaction(txHash)
    RPC-->>IDX: status SUCCESS + ledger
    IDX->>PE: decoded event + verification
    PE->>PE: decode ScVal, validate contract/asset/muxed ID/amount
    PE->>DB: BEGIN
    PE->>DB: insert chain_event (unique source identity)
    PE->>DB: resolve destination by muxed ID
    PE->>DB: insert payment (confirmed / attributed or unmatched)
    PE->>DB: insert append-only ledger credit (attributed only)
    PE->>DB: insert webhook outbox (attributed only)
    PE->>DB: advance checkpoint
    PE->>DB: COMMIT
    W->>DB: claim due webhook outbox rows with lease
    W->>Hook: POST payment.confirmed + HMAC headers
    Hook-->>W: 2xx
    W->>DB: mark delivered + record attempt
```

### 4.1 Atomicity boundary

For an attributed payment, the chain event, payment record, ledger credit, and webhook outbox row are inserted in one PostgreSQL transaction. If the database fails mid-way, the transaction rolls back. The checkpoint is not advanced past uncommitted work. When the indexer restarts, it resumes from the durable checkpoint and replays the event; the unique source identity makes the replay safe.

### 4.2 Payment status dimensions

MUXFLOW does not use one overloaded status column. Four independent dimensions describe the payment:

| Dimension | Values | Meaning |
| --- | --- | --- |
| `paymentStatus` | `observed`, `validating`, `confirmed`, `rejected` | Whether the chain event and source transaction were verified |
| `attributionStatus` | `attributed`, `unmatched`, `rejected` | Whether the muxed ID maps to a registered destination |
| `accountingStatus` | `posted`, `not_applicable`, `pending`, `failed`, `reversed` | Whether a ledger entry exists or is required |
| `webhookStatus` | `pending`, `retrying`, `delivered`, `dead_lettered`, `not_applicable` | Delivery state of the notification |

The state machines are deliberately narrow. A confirmed payment cannot transition back to `observed`. A webhook failure cannot change the payment's financial status. An unmatched payment can later become attributed only through an auditable process; it is never silently reassigned.

### 4.3 Partial and multiple payments

MUXFLOW records the actual amount received in each transfer. It does not assume that a customer's payment is an invoice settlement, and it does not mark an invoice fully paid because a transfer arrived. Multiple transfers to the same customer become multiple payments and multiple ledger credits. Customer totals are the exact integer sum of those credits.

All amounts are stored in the asset's smallest units as integer strings (`amountRaw`). For a 7-decimal asset such as testnet USDC, `1.0000000` is `10000000` raw units. Formatting uses the configured decimals; no floating-point arithmetic is used for money.

## 5. Indexing, Checkpoints, and RPC Retention

### 5.1 The indexer loop

The indexer performs the following steps on each poll:

1. Verify RPC health, network passphrase, and protocol compatibility.
2. Discover the RPC's `latestLedger` and `oldestLedger`.
3. Load the durable checkpoint for the configured asset contract.
4. Detect an unrecoverable gap if the checkpoint is older than `oldestLedger`.
5. Request contract events filtered by the configured asset contract, using the stored RPC cursor or a configured start ledger.
6. Decode, verify, deduplicate, and sort events deterministically.
7. Process each event through the payment engine.
8. Advance the checkpoint only after the batch's database transaction commits.
9. Update health metrics and repeat.

### 5.2 Cursor versus checkpoint

The RPC pagination cursor is a convenience for continuing a `getEvents` scan. It is not the only recovery mechanism. MUXFLOW stores both:

- `rpc_cursor`: the RPC pagination position;
- `last_committed_ledger` and `last_committed_event_id`: the durable application checkpoint.

If the cursor is lost or the RPC restarts, the durable checkpoint tells MUXFLOW where to resume. If the RPC no longer retains events back to the checkpoint, MUXFLOW raises an explicit `UNRECOVERABLE_RPC_GAP` instead of silently skipping history. The API `/ready` endpoint returns `503` when a checkpoint has an unrecoverable gap, and reconciliation records a critical checkpoint issue.

The default stock Stellar RPC event retention is bounded (commonly about 7 days or 120,960 ledgers). Operators must monitor retention and lag. For long outages or high-assurance auditing, connect MUXFLOW to an archive-capable RPC or an operator-controlled RPC deployment that retains the required range.

### 5.3 Ordering and duplicates

Events are deduplicated by event ID and sorted by `(ledger, transactionIndex, operationIndex, eventId)` before processing. This makes concurrent or replayed RPC responses deterministic. A duplicate event is recorded as a duplicate observation or ignored at the source identity boundary; it never creates a second payment or ledger entry.

An empty page terminates the current poll. A cursor that does not advance raises `RPC_CURSOR_STALLED` rather than looping forever. RPC timeouts, 5xx responses, and transient network failures are retried with bounded backoff.

```mermaid
flowchart TD
    A[Load checkpoint] --> B{Checkpoint older than oldestLedger?}
    B -- yes --> C[Mark UNRECOVERABLE_RPC_GAP; /ready 503]
    B -- no --> D[getEvents from cursor or startLedger]
    D --> E{Empty page?}
    E -- yes --> F[Commit checkpoint and sleep]
    E -- no --> G[Dedupe + sort events]
    G --> H[Decode + verify each transaction]
    H --> I[Process batch atomically]
    I --> J[Advance cursor + durable checkpoint]
    J --> K{More pages?}
    K -- yes --> D
    K -- no --> F
```

## 6. Attribution and Accounting

### 6.1 Exact attribution

Attribution is a deterministic lookup on `(tenant_id, network_id, destination_contract_id, muxed_id)`. If a matching destination exists, the payment is attributed to that destination's customer. If no matching destination exists, the payment is stored as `unmatched` with `customerId = null`, no ledger entry, and `accountingStatus = not_applicable`.

MUXFLOW never assigns an unknown ID to the nearest customer, never infers ownership from an amount, and never creates a customer automatically from an incoming payment. Those shortcuts create silent financial errors that are difficult to detect later.

Archived and suspended destinations remain in the registry. Archiving preserves historical attribution and permanently reserves the ID. Operators can decide whether a payment to an archived customer should be accepted operationally; MUXFLOW does not recycle the destination or erase the history.

### 6.2 Append-only ledger

The ledger is an accounting record, not a custody balance. It records verified payment credits. Each credit references:

- tenant, network, asset, and asset contract;
- customer and payment;
- chain event and event ID;
- transaction hash and ledger sequence;
- exact raw amount and entry type (`credit` or `compensation`).

Database triggers reject updates and deletes on `ledger_entries`. Once a payment is confirmed, its financial fields are immutable. Corrections require a compensating entry, not a destructive edit. Reconciliation is read-only and cannot rewrite financial history.

The system's financial invariants include:

- one muxed ID cannot belong to two customers in the same namespace;
- one chain event cannot create two payment credits;
- an unmatched payment cannot create a customer credit;
- an unsupported asset cannot create a USDC credit;
- a failed transaction cannot create a confirmed payment;
- a confirmed payment's amount cannot change;
- every credit has a valid source event and customer;
- every committed payment has a corresponding accounting record when attributed;
- retries cannot create additional ledger entries;
- total customer credits equal the sum of eligible ledger entries;
- all amounts use exact integer arithmetic.

## 7. Reconciliation

Reconciliation compares chain events, payments, attribution mappings, ledger entries, webhook outbox rows, and checkpoints. It is read-only. A run records its findings in `reconciliation_runs` and `reconciliation_issues`; it does not repair or rewrite records.

| Check | Severity | Meaning |
| --- | --- | --- |
| `missing_ingestion` | critical | Accepted, successful chain event has no payment record |
| `missing_ledger_entry` | critical | Attributed payment has no matching credit |
| `orphan_ledger_entry` | critical | Ledger credit has no valid source payment |
| `duplicate_payment` | critical | Same source identity appears more than once |
| `duplicate_ledger_entry` | critical | Same payment/source has more than one credit |
| `amount_mismatch` | critical | Payment and ledger or decoded event amounts differ |
| `attribution_integrity_error` | critical | Payment attribution does not match the destination mapping |
| `failed_transaction_credit` | critical | A failed transaction was credited |
| `checkpoint_gap` | critical | Checkpoint is outside retained RPC history |
| `webhook_not_delivered` | warning | Attributed payment notification is not delivered |
| `indexer_lag` | warning | Indexer is measurably behind the RPC |
| `unmatched_payment` | info | Valid payment with an unregistered muxed ID |
| `rejected_transfer_summary` | info | Aggregate count of rejected/ignored events by reason (bounded, one row per run) |
| `rejected_transfer` | info | Per-event audit row when explicit detail is required |

A run passes when there are zero unresolved warning/critical issues. Info issues are retained for operator visibility; an unmatched payment is expected to be an info issue until it is investigated. A critical issue should page an operator, not trigger an automatic financial rewrite.

## 8. Webhooks and Delivery Semantics

When an attributed payment commits, MUXFLOW inserts a `webhook_outbox` row for each active endpoint subscribed to `payment.confirmed`. Delivery is asynchronous and at-least-once. The payload contains a stable event ID (`evt_pay_<paymentId>_confirmed`), payment and customer identifiers, exact amount and raw amount, asset, network, transaction hash, ledger, event ID, and muxed ID.

The signature is HMAC-SHA256 over the exact raw body:

```text
signing_input = timestamp + "." + raw_body
signature     = "v1=" + hex(HMAC-SHA256(secret, signing_input))
```

The delivery includes `muxflow-event-id`, `muxflow-event-type`, `muxflow-delivery-id`, `muxflow-timestamp`, `muxflow-signature`, and `muxflow-signature-version` headers. Consumers must verify the signature with a constant-time comparison, reject timestamps outside a documented tolerance (MUXFLOW's reference verifier uses 300 seconds), and deduplicate by event ID. A `2xx` response is success. Non-`2xx`, redirects, timeouts, and network failures are retried with exponential backoff and jitter; exhausted deliveries become `dead_lettered`.

A webhook failure never changes `paymentStatus`, `attributionStatus`, `accountingStatus`, or the ledger. This separation is intentional: notification delivery is an integration concern, not a financial fact.

## 9. Security Boundaries

MUXFLOW is self-hosted, so the operator controls the API, database, RPC endpoint, and webhook destinations. The security model assumes the operator protects those components and treats the API as an internal or carefully exposed control plane.

- **No custody secrets.** MUXFLOW never asks for, stores, or uses private keys, seed phrases, or wallet credentials. It cannot move funds.
- **API keys are hashed.** Only a SHA-256 hash and prefix are stored. Plaintext is shown once. Keys can be rotated or revoked and can be limited to `read` or `read+write`.
- **Webhook secrets are encrypted at rest.** `MUXFLOW_ENCRYPTION_KEY` protects signing secrets with AES-256-GCM. Losing the key makes existing secrets undecryptable; back it up securely.
- **SSRF protection.** Webhook URLs are validated; private, loopback, link-local, metadata, reserved, and credential-bearing targets are blocked by default. Production deployments should keep `MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES=false` and require HTTPS.
- **Network binding.** Every customer, event, payment, and ledger row is bound to the configured network and contract. A testnet address is not silently interpreted as mainnet.
- **No silent telemetry.** MUXFLOW does not send customer data, addresses, transaction information, or webhook payloads to a MUXFLOW-controlled service. Blockchain connectivity requires a Stellar RPC endpoint chosen by the operator.

## 10. Failure Modes and Recovery

| Failure | Detection | Recovery behavior |
| --- | --- | --- |
| RPC temporarily unreachable | Health check / poll error | Bounded retries with backoff; checkpoint does not advance |
| RPC returns duplicate events | Unique source identity | Duplicate ignored; no second payment or credit |
| RPC returns events out of order | Deterministic sort | Events processed in ledger/transaction/operation order |
| RPC times out mid-pagination | No checkpoint advance past uncommitted page | Resume from durable checkpoint/cursor |
| RPC history expired | `oldestLedger` > checkpoint | `UNRECOVERABLE_RPC_GAP`; `/ready` 503; operator must use archive source |
| Database failure during processing | Transaction rollback | Event is replayed safely on restart |
| Indexer killed during poll | Restart loads durable checkpoint | Resumes without skipping committed work |
| Worker killed during webhook | Lease expiry | Outbox row becomes claimable again |
| Webhook receiver returns 500/429/timeout | Attempt recorded | Retry with exponential backoff and jitter |
| Webhook receiver unreachable long-term | Attempts exhausted | Delivery becomes `dead_lettered`; payment remains confirmed |
| Customer archived | Status change | Destination and ID remain reserved; history preserved |
| Unknown muxed ID | No destination match | Payment stored as `unmatched`; no credit |
| Wrong asset or failed transaction | Decode/verification rule | Rejected chain event with reason; no payment credit |

## 11. Compatibility and Limits

Supported:

- Stellar Protocol 30+ RPC endpoints that expose `getHealth`, `getNetwork`, `getLatestLedger`, `getEvents`, and `getTransaction`.
- Verified Stellar Asset Contracts for the configured asset and network.
- SAC `transfer` to `W...` muxed contract destinations, with `to_muxed_id` in the event data.
- Testnet and operator-configured networks with explicit network passphrases.

Not supported:

- Arbitrary Soroban contracts that do not accept muxed destinations or do not emit the verified SAC transfer event shape.
- `transfer_from`, `approve`, `mint`, `burn`, `clawback`, or custom contract events as customer deposits.
- Classic muxed accounts (`M...`) as MUXFLOW deposit destinations.
- Multiple Soroban operations in one transaction (Stellar Core rejects them).
- Silent recovery when RPC history has been discarded; an archive source is required.

## 12. Verification Evidence

The repository includes machine-readable evidence under [`docs/evidence/`](evidence/):

- **20 real funded wallets / 47 live testnet deposits** — independent wallets funded through friendbot, USDC trustlines, XLM→USDC swaps, primary and secondary customer deposits, a max-uint64 unmatched deposit, and a non-muxed transfer. `docs/evidence/real-wallets-20261223.json`.
- **100 real funded wallets / 212 live testnet deposits** — 100 independent wallets and customers, 210 attributed customer deposits, 1 max-uint64 unmatched deposit, 1 non-muxed transfer, 210 signed webhooks, reconciliation passed. `docs/evidence/real-wallets-100-20261223.json`.
- **500 live testnet USDC deposits** — protocol-level testnet harness with 500 customers and 500 transfers. `docs/evidence/testnet-usdc-500.json`.
- **Local deterministic and chaos simulations** — 1,000 customers / 3,000 valid payments, duplicate replay, shuffled ordering, and recovery scenarios. `docs/evidence/sim-1000-local.json` and `docs/evidence/sim-chaos-100.json`.

These runs verify behavior on Stellar testnet. They do not claim mainnet production throughput, and they do not replace an operator's own staging verification before accepting real funds.

## 13. Glossary

| Term | Meaning |
| --- | --- |
| SAC | Stellar Asset Contract: the protocol-provided contract for a Stellar asset |
| CAP-84 | Stellar protocol change enabling muxed contract addresses and destinations |
| CAP-67 | Contract event conventions used by SAC and other Soroban contracts |
| SEP-23 | StrKey address encoding family, including `C...` and `W...` values |
| `W...` | Muxed contract address: one contract ID plus one uint64 ID |
| Muxed ID | Unsigned 64-bit virtual destination identifier |
| `to_muxed_id` | Event data field carrying the muxed ID in a SAC transfer event |
| `event_id` | RPC-assigned unique event identifier within a contract stream |
| Checkpoint | Durable application position in the ledger/event stream |
| Cursor | Opaque RPC pagination token for `getEvents` |
| Outbox | PostgreSQL table holding pending webhook deliveries |
| Dead-lettered | Delivery state after retry exhaustion or permanent rejection |
| Reconciliation | Read-only consistency audit across chain, payments, ledger, webhooks, and checkpoints |
