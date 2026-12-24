# Changelog

All notable changes to MUXFLOW are documented in this file. The format follows Keep a Changelog and the project uses semantic versioning.

## [Unreleased]

### Added

- 100-wallet funded testnet evidence run: 100 independent wallets, 100 customer `W...` addresses, 212 real testnet transactions, 210 attributed customer deposits totaling `126.2345670 USDC`, 1 unmatched max-uint64 payment, 1 ignored non-muxed transfer, 210 signed webhooks, and 2,239 passing verification checks (`docs/evidence/real-wallets-100-20261223.json`).
- Expanded protocol documentation: `docs/PROTOCOL_DEEP_DIVE.md` and a protocol-level `docs/INTEGRATION_GUIDE.md` with diagrams, SAC construction examples, finality rules, state machine, reconciliation matrix, security model, and capacity guidance.
- Bounded `rejected_transfer_summary` reconciliation issue and migration `0002_reconciliation_issue_summary.sql`.

### Fixed

- Reconciliation no longer inserts every historical rejected/ignored chain event into `reconciliation_issues` on each run. It emits one bounded summary issue with counts by reason, preventing unbounded table growth and preserving visibility of operational issues such as unmatched payments.
- Logical restore now runs schema migrations before truncating and restoring, so a backup can be restored into a fresh, unmigrated database.
- Added regression tests for bounded rejected-event reconciliation and restoring into an empty database.

### Verification

- 100-wallet funded testnet run: 212 real transactions submitted, 210/210 valid customer deposits attributed to the exact customer, 1 unmatched retained, 1 non-muxed ignored, 0 duplicate credits, 0 amount mismatches, 210/210 valid HMAC webhook signatures, reconciliation PASS with 0 unresolved issues, 11/11 database integrity checks passed, and checksummed backup/restore matched source counts and totals.

## [0.1.0] - 2026-12-22

### Added

- SEP-23 `W...` muxed contract address encoding, decoding, and canonical validation using `@stellar/stellar-sdk` 17.5.0.
- PostgreSQL-backed customer registry with atomic uint64 ID allocation, idempotent customer creation, cursor pagination, suspension, archive, and permanent destination reservation.
- Stellar RPC indexer for verified Stellar Asset Contract `transfer` events with muxed destination decoding, transaction-success verification, event deduplication, durable RPC cursor and ledger checkpoints, and unrecoverable-gap detection.
- Deterministic payment attribution engine with unmatched-payment handling, append-only ledger credits, and transactional webhook outbox insertion.
- Read-only reconciliation engine covering missing ingestion, missing/orphan/duplicate ledger entries, duplicate payments, attribution integrity, amount mismatches, failed-transaction credits, unmatched payments, rejected transfers, webhook delivery, indexer lag, and checkpoint gaps.
- Fastify REST API with hashed API keys, read/write permissions, key rotation and revocation, rate limiting, OpenAPI documentation, health/readiness endpoints, and Prometheus metrics.
- HMAC-SHA256 webhook signing, timestamp validation, SSRF-protected target validation, leases, bounded retries with exponential backoff and jitter, and dead-letter handling.
- Recovery tooling: database integrity checks, expired-lease reclamation, worker heartbeats, and checksummed logical JSON backup/restore.
- Commander CLI covering customer management, payment inspection, migrations, bootstrap, reconciliation, reports, API keys, webhooks, backup/restore, service supervision, replay, simulation, chaos, and verification.
- TypeScript SDK covering customers, payments, reconciliation, webhooks, health, readiness, and metrics.
- Independent simulator with deterministic local, chaos, and Stellar testnet modes and an oracle that verifies every customer's exact credited amount.
- M1-M5 verification harnesses with machine-readable evidence reports.
- Deterministic release packing (`pnpm pack:release`) and CycloneDX SBOM generation (`pnpm sbom`).
- CI workflow, security documentation, self-hosting documentation, and full release documentation set.

### Security

- API keys are stored as SHA-256 hashes and support permission scoping, rotation, and revocation.
- Webhook signing secrets are encrypted at rest with a 32-byte operator-provided key and returned only once at creation.
- Webhook target validation blocks private, loopback, link-local, metadata, reserved, and credential-bearing URLs by default.
- Containers run as a non-root user with `no-new-privileges`.
- `muxflow config` redacts API keys, metrics tokens, encryption keys, and database passwords.
- Pinned transitive `axios` to `1.21.0` via a pnpm override to resolve GHSA-6746-99mh-37fc.

### Fixed

- Added a resilient IPv4-preferring HTTP transport for Stellar RPC and Horizon with DNS caching, keep-alive agents, bounded timeouts, and bounded retries, fixing hangs and intermittent failures on slow/flaky DNS.
- Added `MUXFLOW_RPC_TIMEOUT_MS` and `MUXFLOW_RPC_ALLOW_HTTP`; RPC errors now include operation, URL, timeout, attempt count, and cause.
- Fixed Protocol 30 testnet sequence handling: the simulator queries live RPC/Horizon sequence numbers instead of assuming sequence 0 or 1.
- Fixed testnet transfer submission to use one Soroban operation per transaction, a bounded temporary source-account pool (`MUXFLOW_TESTNET_CONCURRENCY`), and XLM fee/reserve buffers.
- Fixed indexer ordering: decode events first, verify only accepted payment transactions (deduplicated by transaction hash), and prevent failed-transaction events from being credited later.
- Cold-start indexing now begins at the configured `startLedger` or the RPC's `oldestLedger`, avoiding unnecessary full-history scans and false retention gaps.
- `pnpm migrate` and the direct simulator CLI now load `.env` automatically.
- Replaced the stale 3-customer testnet evidence file with reproducible 100-customer USDC, 5-customer USDC, and 1-customer XLM reports.
- Removed artificial customer-count and concurrency caps from the simulator. Testnet source-account creation and funding are batched into classic transactions of at most 100 operations (Stellar's protocol limit), and webhook delivery rounds scale with the customer count instead of stopping at a fixed round count.
- Fixed `muxflow customer decode --json` crashing on BigInt values; JSON output now serializes muxed IDs as decimal strings.

### Verification

- Live Stellar testnet USDC: 100 customers, 100 unique `W...` addresses, 100 real SAC transfers discovered and attributed, 100 ledger credits, 100 webhooks, 0 amount mismatches, 0 duplicate credits, reconciliation passed (`docs/evidence/testnet-usdc-100.json`).
- Live Stellar testnet USDC: 500 customers, 500 unique `W...` addresses, 500 real SAC transfers discovered and attributed, 500 ledger credits, 500 webhooks, 0 amount mismatches, 0 duplicate credits, reconciliation passed (`docs/evidence/testnet-usdc-500.json`).
- Live Stellar testnet USDC: 5/5 attributed (`docs/evidence/testnet-usdc-5.json`).
- Live Stellar testnet native XLM: 1/1 attributed (`docs/evidence/testnet-xlm-1.json`).
- Live SAC verification: `isSac: true`, protocol 30 (`docs/evidence/asset-verify.json`).
- Local deterministic and chaos 100-customer runs: 300/300 valid payments attributed, 30 duplicate replays with 0 duplicate credits, 10 unmatched, 30 invalid rejected, 111 assertions passed (`docs/evidence/sim-100-local.json`, `docs/evidence/sim-chaos-100.json`).
- Local deterministic 1,000-customer run: 3,000/3,000 valid payments attributed, 3,000 webhooks delivered, 0 duplicate credits, 1,011 assertions passed (`docs/evidence/sim-1000-local.json`).
- Real funded-wallet run: 20 independent testnet wallets funded via friendbot, USDC trustlines added, XLM swapped to USDC, and 47 real transactions submitted; 45/45 valid deposits attributed, 1 max-uint64 unmatched, 1 non-muxed ignored, 45 signed webhooks, 455 verification checks passed, backup/restore verified (`docs/evidence/real-wallets-20261223.json`).

### Known limitations

- Only verified SAC `transfer` paths are supported; arbitrary Soroban contracts and non-`transfer` SAC events are rejected or ignored.
- Stellar RPC event retention is bounded. Operators must run the indexer continuously and configure an archive-capable RPC when a durable checkpoint falls outside retained history.
- Docker runtime verification depends on external infrastructure and is recorded as `BLOCKED` in the current environment because the Docker daemon socket is inaccessible; Compose syntax validation passes.
- Live testnet verification is complete for testnet only; mainnet assets and mainnet RPC have not been exercised.
