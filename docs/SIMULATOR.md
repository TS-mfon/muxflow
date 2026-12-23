# Simulator

The MUXFLOW Simulation and Verification Harness is a standalone application (`apps/simulator`). It is not a UI mock. It runs the same production decoder, attribution engine, ledger, webhook service/worker, reconciliation engine, and PostgreSQL schema as the service. Only the blockchain event source is replaceable.

The simulator exists so a developer can verify MUXFLOW before connecting a payment application or building a DApp.

## Mandatory 100-customer scenario

The local scenario creates 100 customers, one underlying destination contract, 100 unique `W...` addresses, and 370 deterministic test inputs:

| Scenario | Inputs |
| --- | --- |
| Customer 001-100, payment 1 | 100 |
| Customer 001-100, payment 2 | 100 |
| Customer 001-100, payment 3 | 100 |
| Duplicate event replay | 30 |
| Unknown muxed IDs | 10 |
| Non-muxed transfers | 10 |
| Incorrect asset events | 10 |
| Malformed events | 10 |
| **Total inputs** | **370** |

The expected valid payment count is **300**, not 370. Duplicate events must create zero additional payments or ledger credits. Unknown IDs become unmatched payments with no credit. Non-muxed, wrong-asset, and malformed inputs must not create customer credits.

The amounts vary per customer and include very small values, large values within the asset limits, and values whose decimal representation exercises exact integer arithmetic.

## Independent oracle

The simulator builds expected per-customer amounts and event outcomes before running the production pipeline. It then verifies:

- all 100 customers were created;
- all 100 muxed IDs and addresses are unique;
- every generated address independently decodes to the configured contract and uint64 ID;
- all 300 valid payments are discovered and attributed to the exact customer;
- each customer's ledger total equals the sum of its expected valid payments;
- duplicate events produce zero duplicate credits;
- unknown IDs remain unmatched and uncredited;
- invalid events are rejected/ignored with no customer credit;
- reconciliation passes with zero unresolved issues;
- database integrity invariants pass;
- every attributed payment produces one signed webhook with the correct payload;
- the report's assertion failures are zero.

The oracle does not reuse MUXFLOW's attribution or accounting logic to compute expected values.

## Modes

### Mode A: deterministic local simulation

```bash
muxflow simulate --customers 100 --report-out docs/evidence/sim-100-local.json
```

- Requires PostgreSQL admin access, but no internet, Stellar RPC, or funded account.
- Uses a temporary PostgreSQL database unless `--database-url` is provided.
- Sets the runtime RPC URL to an unreachable local address to prove the local pipeline does not depend on external connectivity.
- Generates synthetic SAC `transfer` fixtures and runs them through the production `PaymentEngine`.
- Runs a real local webhook receiver and verifies HMAC signatures and payloads.
- Runs the production reconciliation engine and database integrity checks.

### Mode B: Stellar testnet integration

```bash
pnpm --silent cli simulate --network testnet --customers 100 \
  --report-out docs/evidence/testnet-usdc-100.json
```

Requirements:

- `MUXFLOW_TESTNET_SECRET` — a funded Stellar testnet source account secret;
- `MUXFLOW_TESTNET_RPC_URL` (default `https://soroban-testnet.stellar.org`);
- `MUXFLOW_TESTNET_ASSET` (`XLM` or `USDC`; `USDC` uses the verified Circle testnet SAC);
- for USDC, a USDC trustline and positive USDC balance on the source account;
- enough XLM for Soroban resource fees (observed around 0.5 XLM per SAC transfer on testnet) plus temporary source-account funding;
- optionally `MUXFLOW_TESTNET_FUND=1` to use friendbot for an unfunded source;
- `MUXFLOW_TESTNET_CONCURRENCY` (default `20`, capped at `50`) for the temporary source-account pool;
- `MUXFLOW_TESTNET_HORIZON_URL` (default `https://horizon-testnet.stellar.org`) as a fallback for account sequence/balance lookups and transaction confirmation;
- `MUXFLOW_SIM_VERBOSE=0` to silence `[muxflow:testnet]` progress logs.

The simulator checks RPC compatibility, creates customers, funds a bounded pool of temporary source accounts, submits real testnet SAC transfers to the generated `W...` destinations, observes them through the real indexer/payment pipeline, and reconciles the result. Stellar Core permits one Soroban operation per transaction, so each transfer is submitted as its own transaction with its own sequence number. Temporary source-account creation and asset funding are batched into classic transactions of at most 100 operations, so the testnet harness is not capped at 100 customers. Practical limits are the source wallet's XLM/USDC balance, RPC rate limits, and the bounded source-account pool.

If the secret is absent, the RPC is unreachable, the source is unfunded, the trustline is missing, or the asset cannot be verified, the report is `BLOCKED`. It never reports `PASS` without real submitted transfers and verified attribution.

The default asset is XLM. `MUXFLOW_TESTNET_ASSET=USDC` uses the verified Circle testnet USDC SAC. If USDC cannot be used, the report clearly labels the selected asset and does not claim real USDC compatibility from a synthetic fixture.

The simulator queries live account sequence numbers from RPC with Horizon fallback, because Protocol 30 accounts created on testnet have ledger-derived sequence numbers. RPC calls use bounded timeouts and a resilient IPv4-preferring HTTP transport.

### Live testnet evidence

The verified live runs are recorded in:

| Run | Result | Report |
| --- | --- | --- |
| 500-customer Circle testnet USDC | 500/500 attributed, 500 credits, 500 webhooks, 0 mismatches, reconciliation passed | [`evidence/testnet-usdc-500.json`](evidence/testnet-usdc-500.json) |
| 100-customer Circle testnet USDC | 100/100 attributed, 100 credits, 100 webhooks, 0 mismatches, reconciliation passed | [`evidence/testnet-usdc-100.json`](evidence/testnet-usdc-100.json) |
| 5-customer Circle testnet USDC | 5/5 attributed, 5 credits, 5 webhooks, 0 mismatches | [`evidence/testnet-usdc-5.json`](evidence/testnet-usdc-5.json) |
| 1-customer native XLM | 1/1 attributed, 1 credit, 1 webhook, 0 mismatches | [`evidence/testnet-xlm-1.json`](evidence/testnet-xlm-1.json) |
| 1,000-customer local | 3,000/3,000 valid payments attributed, 3,000 webhooks, 1,011 assertions passed | [`evidence/sim-1000-local.json`](evidence/sim-1000-local.json) |

See [`TESTNET_EVIDENCE.md`](TESTNET_EVIDENCE.md) for wallet setup, transaction hashes, ledger ranges, and caveats.

### Mode C: fault injection

```bash
muxflow chaos --scenario all --customers 100 --report-out docs/evidence/sim-chaos-100.json
```

Chaos mode runs the local scenario with:

- shuffled event order;
- duplicate replay within the batch;
- replay after an engine restart;
- transient webhook failures (default 5) that must be retried successfully;
- reconciliation and database integrity checks after recovery.

See [`CHAOS_TESTING.md`](CHAOS_TESTING.md) for the full failure-testing matrix.

## CLI options

The simulator is available through `muxflow simulate` / `muxflow chaos`, `pnpm --silent cli simulate`, or directly as `node apps/simulator/dist/cli.js` / `pnpm simulate`. The direct simulator CLI also loads `.env`.

| Option | Meaning |
| --- | --- |
| `--customers <n>` | Customer count (default 100; local simulator guard accepts 1-100,000) |
| `--network <local|testnet>` | Simulation mode |
| `--report-out <file>` | Write the JSON report to a file |
| `--keep-database` | Keep the temporary database for inspection |
| `--admin-database-url <url>` | PostgreSQL admin URL for temporary database creation |
| `--database-url <url>` | Use an existing database instead of creating a temporary one |
| `--shuffle` | Shuffle fixture order before processing |
| `--replay-after-restart` | Replay processed events through a fresh engine instance |
| `--webhook-failures <n>` | Inject transient webhook failures |
| `--json` | Print the report as JSON |

## Report shape

Every run writes a JSON report with measured values (not illustrative placeholders):

```json
{
  "scenario": "100-customer-payment-attribution",
  "status": "PASS",
  "mode": "local",
  "generatedAt": "2026-12-22T00:00:00.000Z",
  "durationMs": 1234,
  "customers": { "created": 100, "unique_ids": 100, "unique_addresses": 100 },
  "payments": {
    "valid_submitted": 300,
    "valid_discovered": 300,
    "valid_attributed": 300,
    "duplicate_events": 30,
    "duplicate_credits": 0,
    "unmatched": 10,
    "invalid_rejected": 30
  },
  "accounting": {
    "expected_credits": 300,
    "actual_credits": 300,
    "amount_mismatches": 0,
    "duplicate_ledger_entries": 0
  },
  "reconciliation": { "passed": true, "unresolved_issues": 0 },
  "webhooks": { "delivered": 300, "failed": 0 },
  "assertions": { "passed": 111, "failed": 0, "failures": [] }
}
```

The exact assertion count is measured at runtime and may grow as checks are added. `input_totals`, `webhook_validation`, and `extra` fields add fixture counts, signature/payload verification, and database/integrity metadata.

## Scaling note

The 100-customer scenario is a demonstration scale, not an implementation limit. IDs are allocated from the full uint64 range, and the test suite includes a 10,000-customer allocation/round-trip workload and a 10,000-event load workload. The simulator has no fixed customer-count cap; customer creation is batched and the testnet harness batches classic source-account transactions in groups of at most 100 operations. Practical limits are database/storage capacity, the source wallet balance, RPC rate limits, and the configured source-account pool. Larger allocation targets (for example one million or ten million) are engineering scale goals, not claims about tested payment throughput.
