# Testing

MUXFLOW uses Vitest for unit, integration, adversarial, chaos, load, and end-to-end tests. The test suite creates isolated temporary PostgreSQL databases through `MUXFLOW_TEST_ADMIN_DATABASE_URL` (or `MUXFLOW_SIM_ADMIN_DATABASE_URL`). No test requires Docker, a browser, a DApp, or a MUXFLOW cloud account.

## Prerequisites

- Node.js 22+
- pnpm 10.34.10
- PostgreSQL 17 reachable through an admin URL that can create/drop databases

```bash
export MUXFLOW_TEST_ADMIN_DATABASE_URL=postgres://muxflow:muxflow@127.0.0.1:5432/postgres
export MUXFLOW_SIM_ADMIN_DATABASE_URL=postgres://muxflow:muxflow@127.0.0.1:5432/postgres
```

The local development PostgreSQL in this workspace may use port `55432`; `.env.example` uses the Docker-standard port `5432`.

## Test commands

```bash
pnpm build                 # build all workspace packages and apps
pnpm typecheck             # typecheck all workspace packages and apps
pnpm test                  # full Vitest suite
pnpm test:unit             # package and app unit tests
pnpm test:integration      # API, database, indexer, payment, reconciliation, webhook tests
pnpm test:adversarial      # security and financial-invariant tests
pnpm test:chaos            # lease, checkpoint, restart, replay, and stalled-RPC tests
pnpm test:load             # 10,000-allocation and 10,000-event workloads
pnpm test:e2e              # simulator end-to-end and testnet-blocked tests
```

`pnpm test` runs `pnpm -r build` first through the `pretest` script. `pnpm typecheck` similarly builds first.

## Test architecture

| Layer | Location | What it proves |
| --- | --- | --- |
| Unit | `packages/*/test`, `tests/unit` | Address encoding/decoding, uint64 handling, money arithmetic, state transitions, SAC decoding, webhook signing/backoff, SDK request/error mapping, resilient RPC HTTP transport (`packages/stellar/test/http.test.ts`) |
| Integration | `tests/integration` | PostgreSQL constraints, atomic allocation, idempotency, indexer pagination/checkpoints, attribution/ledger, reconciliation, API auth/validation, webhooks, backup/restore |
| Adversarial | `tests/adversarial` | Financial invariants I1-I15, forged/malformed addresses, signature forgery/tampering/replay, SSRF, oversized/prototype-polluting payloads, unsafe environment values |
| Chaos/recovery | `tests/chaos` | Expired lease reclamation, stale heartbeats, checkpoint gaps, non-regressing checkpoints, restart replay, shuffled events, stalled cursors, stale RPC data |
| Load | `tests/load` | 10,000 unique virtual destinations; 10,000 repeated deliveries; 10,000 shuffled events across 100 customers with exact per-customer totals |
| End-to-end | `tests/e2e` | Mandatory 100-customer/370-input simulator, simulator CLI report, chaos recovery, testnet `BLOCKED` behavior |

## Acceptance verification harnesses

The milestone harnesses write machine-readable evidence to `docs/evidence/`:

```bash
pnpm verify:m1
pnpm verify:m2
pnpm verify:m3
pnpm verify:m4
pnpm verify:m5
```

Each harness uses `MilestoneVerifier` from `scripts/lib/verification.ts` and records every assertion as `PASS`, `FAIL`, `BLOCKED`, or `NOT_TESTED`. A harness exits non-zero only on `FAIL`; an unavailable external dependency is recorded as `BLOCKED` rather than hidden.

| Milestone | Evidence |
| --- | --- |
| M0 | `docs/evidence/m0-verification-report.json` |
| M1 | `docs/evidence/m1-verification-report.json` |
| M2 | `docs/evidence/m2-verification-report.json` |
| M3 | `docs/evidence/m3-verification-report.json` |
| M4 | `docs/evidence/m4-verification-report.json` |
| M5 | `docs/evidence/m5-verification-report.json` |

## Simulator and testnet tests

```bash
pnpm --silent cli simulate --customers 100 --report-out docs/evidence/sim-100-local.json
pnpm --silent cli chaos --scenario all --customers 100 --report-out docs/evidence/sim-chaos-100.json
```

The local simulator uses the production decoder, attribution engine, ledger, webhook service/worker, reconciliation engine, and database constraints. Only the event source is replaced with deterministic SAC fixtures. The oracle is implemented independently and checks every customer's exact credited amount, signature validity, payload fields, and database invariants.

Testnet simulation requires `MUXFLOW_TESTNET_SECRET` and a reachable Protocol 30+ RPC. Without them, the report is `BLOCKED`, never `PASS`. The automated test suite includes a test that forces an unreachable RPC and verifies this behavior.

Live testnet verification was completed on 2026-12-22 with real Stellar testnet transactions:

```bash
MUXFLOW_TESTNET_ASSET=USDC \
pnpm --silent cli simulate --network testnet --customers 100 \
  --report-out docs/evidence/testnet-usdc-100.json

MUXFLOW_TESTNET_ASSET=USDC \
pnpm --silent cli simulate --network testnet --customers 5 \
  --report-out docs/evidence/testnet-usdc-5.json

MUXFLOW_TESTNET_ASSET=XLM \
pnpm --silent cli simulate --network testnet --customers 1 \
  --report-out docs/evidence/testnet-xlm-1.json
```

The 100-customer USDC run attributed 100/100 real transfers with 100 ledger credits, 100 webhooks, zero mismatches, and a passing reconciliation report. See [`TESTNET_EVIDENCE.md`](TESTNET_EVIDENCE.md) and [`evidence/testnet-usdc-100.json`](evidence/testnet-usdc-100.json).

The test suite also covers the root causes fixed after the initial integration: bounded RPC request timeouts, IPv4 DNS resolution and caching, Protocol 30 ledger-derived account sequence numbers, one Soroban operation per transaction, and a bounded temporary source-account pool for testnet simulation.

## Test data and isolation

- Each integration test creates a uniquely named temporary database, runs `migrations/0001_initial.sql`, and drops the database afterward.
- The simulator can create a temporary database or use `--database-url`; `--keep-database` retains it for inspection.
- Tests never use production credentials, mainnet assets, or live webhooks.
- Webhook tests use local receivers and explicit test-only SSRF opt-ins.
- Tests assert database constraints directly, not only application-level validation.

## Security and dependency checks

```bash
pnpm audit --audit-level high
pnpm licenses list --json
pnpm sbom
```

The M5 harness records zero high/critical advisories, the license inventory, and the CycloneDX SBOM. CI runs the same checks with a frozen lockfile.

## CI

`.github/workflows/ci.yml` installs with `pnpm install --frozen-lockfile` against PostgreSQL 17, then runs build, typecheck, tests, milestone verification, release packing, SBOM generation, audit, and Compose syntax validation. Remote CI execution is reported as `NOT_TESTED` by a local `verify:m5` run unless the workflow has actually run in GitHub Actions.

## Coverage target

The project's engineering target is 80%+ coverage for changed code. Coverage measurement requires an additional Vitest coverage provider and is not currently wired as a mandatory release script; the mandatory release gate is the full test suite plus M1-M5 evidence.
