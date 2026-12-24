# Reconciliation

MUXFLOW reconciliation compares chain observations, persisted payments, attribution, ledger credits, webhook delivery state, and checkpoint progress. It is **read-only** with respect to financial records: it records a run and any issues, but it never rewrites payments, ledger entries, or customer mappings.

## Execution model

`ReconciliationEngine.run()` executes inside a PostgreSQL `REPEATABLE READ` transaction and:

1. creates a `reconciliation_runs` row;
2. evaluates the checks below;
3. inserts each finding into `reconciliation_issues` with a type, severity, and details;
4. stores a summary in the run;
5. marks the run `passed` only when there are zero unresolved issues.

`info` findings are recorded for auditability but do not make a run fail. `warning` and `critical` findings count as unresolved and make the run `failed`.

Run reconciliation with any of:

```bash
muxflow reconcile --json
curl -X POST -H "Authorization: Bearer $MUXFLOW_API_KEY" \
  http://localhost:3000/v1/reconciliation/run
```

Inspect results with:

```bash
muxflow report --format json
curl -H "Authorization: Bearer $MUXFLOW_API_KEY" \
  http://localhost:3000/v1/reconciliation/latest
curl -H "Authorization: Bearer $MUXFLOW_API_KEY" \
  "http://localhost:3000/v1/reconciliation/issues?severity=critical"
```

## Checks and issue types

| Condition | Issue type | Severity | Meaning |
| --- | --- | --- | --- |
| Valid accepted chain event has no payment record | `missing_ingestion` | `critical` | Ingestion or payment persistence is incomplete |
| Attributed payment has no ledger credit | `missing_ledger_entry` | `critical` | Accounting is incomplete |
| Ledger credit exists without its payment or chain event | `orphan_ledger_entry` | `critical` | Integrity violation |
| Duplicate payment rows for one event identity | `duplicate_payment` | `critical` | Duplicate attribution/accounting |
| More than one credit for a payment | `duplicate_ledger_entry` | `critical` | Duplicate accounting |
| Credit exists for a non-attributed payment | `attribution_integrity_error` | `critical` | Attribution/ledger mismatch |
| Payment customer does not match the destination mapping | `attribution_integrity_error` | `critical` | Wrong customer attribution |
| Ledger credit exists for a failed transaction | `failed_transaction_credit` | `critical` | Finality violation |
| Payment amount differs from decoded event amount or ledger amount | `amount_mismatch` | `critical` | Financial inconsistency |
| Customer payment total differs from ledger credit total | `missing_ledger_entry` | `critical` | Aggregate accounting mismatch |
| Valid payment has an unknown muxed ID | `unmatched_payment` | `info` | Investigate; no customer credit is allowed |
| Historical rejected/ignored events exist | `rejected_transfer_summary` | `info` | One bounded issue with totals by rejection reason; prevents unbounded issue-row growth |
| Event was rejected or ignored by the decoder | `rejected_transfer` | `info` | Reserved for per-event audit detail; normal runs aggregate into `rejected_transfer_summary` |
| Attributed payment's webhook was not delivered | `webhook_not_delivered` | `warning` | Delivery retry/investigation needed; financial status is unchanged |
| Durable checkpoint is older than RPC retained history | `checkpoint_gap` | `critical` | History is unrecoverable from the configured RPC |
| `last_seen_ledger - last_committed_ledger` exceeds threshold | `indexer_lag` | `warning` | Indexer is not keeping up |

The default lag threshold is `100` ledgers and can be configured on the reconciliation engine.

## Read-only repair policy

Reconciliation never silently mutates financial history. A `critical` finding is evidence to investigate, not an instruction to overwrite a record. Corrective actions must be explicit and auditable:

- re-run ingestion or replay for a missing event when the RPC still has the history;
- repair a missing ledger entry through an auditable accounting path;
- use compensating ledger entries for corrections;
- fix a wrong destination mapping only through a controlled, audited administrative process, never by silently reassigning an existing destination;
- configure an archive-capable RPC when a checkpoint gap is reported.

## Database integrity checks

`muxflow verify` (and `verifyDatabaseIntegrity()`) performs fast invariant checks separate from a full reconciliation run:

- database connectivity and required tables;
- no duplicate `(network_id, contract_id, muxed_id)` allocations;
- no duplicate payment event identities;
- at most one credit per payment;
- every attributed payment has a credit;
- unmatched payments have no credit;
- no credits for failed transactions;
- attributed customer matches the destination mapping;
- per-customer payment totals equal ledger credit totals;
- the muxed ID allocator counter is not behind existing destinations.

These checks are safe to run frequently and are used by the simulator oracle and release verification.
