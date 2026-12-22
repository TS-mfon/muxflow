# Changelog

All notable changes to MUXFLOW are documented in this file. The format follows Keep a Changelog and the project uses semantic versioning.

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

### Known limitations

- Only verified SAC `transfer` paths are supported; arbitrary Soroban contracts and non-`transfer` SAC events are rejected or ignored.
- Stellar RPC event retention is bounded. Operators must run the indexer continuously and configure an archive-capable RPC when a durable checkpoint falls outside retained history.
- Docker runtime verification and live testnet verification depend on external infrastructure and are recorded as `BLOCKED` in the current environment when unavailable.
