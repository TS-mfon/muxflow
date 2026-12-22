# Chaos Testing and Recovery

MUXFLOW is tested against partial failures, duplicate delivery, process restarts, and inconsistent state. A normal test asks whether a function works. MUXFLOW's adversarial and chaos suites also ask what happens when processing succeeds halfway, the database or RPC becomes unavailable, the process restarts, and the same event arrives again.

## Automated suites

```bash
pnpm test:adversarial
pnpm test:chaos
pnpm test:load
muxflow chaos --scenario all --customers 100 --report-out docs/evidence/sim-chaos-100.json
```

## Failure categories and coverage

| Category | Covered behavior | Test location |
| --- | --- | --- |
| Input and function failures | Invalid/forged `W...` addresses, malformed XDR, invalid uint64, zero/negative/overflow amounts, wrong asset/destination, oversized and prototype-polluting API bodies, unsafe environment configuration | `tests/unit`, `tests/adversarial`, `packages/stellar/test` |
| Logic failures | Wrong customer attribution, wrong asset, amount mismatch, duplicate payment, duplicate credit, failed-transaction credit, attribution/ledger mismatch, state immutability | `tests/integration`, `tests/adversarial/financial-invariants.test.ts` |
| Concurrency | 1,000 concurrent customer allocations, concurrent duplicate event delivery, atomic ID allocation, outbox claim with `FOR UPDATE SKIP LOCKED` | `tests/integration/customer-registry.test.ts`, `tests/adversarial/financial-invariants.test.ts`, `tests/integration/webhooks.test.ts` |
| Process recovery | API restart persistence, indexer restart from committed checkpoint, replay after engine restart, lease reclamation after a crashed worker | `tests/integration`, `tests/chaos/recovery.test.ts` |
| RPC failures | Temporary disconnect/retry, mid-pagination failure, empty page termination, duplicate/out-of-order events, stale ledger response, stalled cursor, history expiration gap, wrong network | `tests/integration/indexer.test.ts`, `tests/chaos/recovery.test.ts` |
| Webhook failures | HTTP errors, retries, exponential backoff with jitter, timeout, redirect refusal, endpoint revocation, dead-lettering, expired leases, signature forgery/tampering/replay windows | `tests/integration/webhooks.test.ts`, `tests/unit/webhooks.test.ts`, `tests/adversarial/security.test.ts` |
| Security | SQL injection/payload hardening, cross-tenant key rejection, unauthenticated access, key revocation/rotation, SSRF, unsafe webhook URLs, secret handling | `tests/integration/api.test.ts`, `tests/integration/webhooks.test.ts`, `tests/adversarial/security.test.ts` |

## Frozen and stuck-state detection

MUXFLOW implements:

1. **Worker heartbeats** — indexer and worker write `worker_heartbeats` rows; stale heartbeats can be listed.
2. **Job and outbox leases** — claims set `lease_owner` and `lease_expires_at` with `FOR UPDATE SKIP LOCKED`.
3. **Lease expiration** — `releaseExpiredLeases()` returns expired outbox rows and jobs to retryable states, or dead-letters jobs at the attempt limit, and deletes expired system locks.
4. **Bounded retries** — jobs and webhook deliveries have `max_attempts` (default 8 for outbox).
5. **Exponential backoff with jitter** — failed webhooks and jobs are scheduled with bounded delay.
6. **Dead-letter handling** — exhausted or permanently invalid deliveries become `dead_lettered`.
7. **Stalled cursor detection** — repeated pagination cursors without progress raise `RPC_CURSOR_STALLED`.
8. **Indexer lag and gap metrics** — `muxflow_indexer_rpc_lag_ledgers` and checkpoint gap state are persisted.
9. **Health and readiness** — `/health` checks liveness/dependencies; `/ready` requires actual successful progress and no degraded/gap state for indexer/worker services.
10. **Graceful shutdown** — services handle `SIGINT`/`SIGTERM`, stop loops, close HTTP servers, and close database pools.

## Simulator chaos scenarios

`muxflow chaos` runs the production pipeline with deterministic fault injection:

| Scenario | Injected fault | Expected result |
| --- | --- | --- |
| `out_of_order_and_duplicate_replay` | Shuffled events, duplicate events, and replay after an engine restart | Exact per-customer totals; zero duplicate credits |
| `webhook_transient_failures_and_retries` | Initial webhook failures followed by healthy responses | All 300 payments delivered, zero failed deliveries |
| `database_integrity_after_faults` | Integrity verification after replay/retries | All database invariants pass |

The chaos report includes the base simulation report plus a `chaos.scenarios` array. A scenario failure or any oracle assertion failure makes the overall report `FAIL`.

## Recovery invariants

The following must remain true after every injected fault:

- A checkpoint never regresses and never skips uncommitted events.
- An event identity can produce at most one payment and one ledger credit.
- A failed transaction never produces a confirmed payment.
- A duplicate or replayed event never creates a second credit.
- A webhook failure never changes financial status.
- An expired lease is reclaimed once, not duplicated.
- A gap older than RPC retention is surfaced as `UNRECOVERABLE_RPC_GAP`, not silently skipped.
- A stale RPC behind the durable checkpoint is rejected as unavailable.

## Limits of the current suite

The repository includes deterministic tests and the 100-customer chaos simulation. A 24-hour soak test and real infrastructure outage campaigns are operational exercises that depend on a long-running deployment; they are not claimed as completed by the local M5 run. Use the same commands and metrics in a staging environment for those campaigns.
