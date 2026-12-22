# Security

MUXFLOW is self-hosted payment attribution infrastructure. It handles customer identifiers, deposit destinations, payment records, accounting entries, API keys, and webhook signing secrets. Self-hosting does not remove the need for a security model; this document describes the controls and the operator's responsibilities.

## Non-custodial design

- MUXFLOW never stores private keys, seed phrases, or custody credentials.
- MUXFLOW never asks for access to a customer's wallet.
- MUXFLOW does not sign Stellar transactions or move funds.
- Deposit destinations are virtual `W...` addresses derived from a configured contract and uint64 ID.

## Authentication and authorization

- API keys are generated with a `mf_<12-hex-prefix>_<random-secret>` format.
- Only the SHA-256 hash and a lookup prefix are stored in `api_keys`; the plaintext is printed once and never persisted.
- API key verification uses a constant-time comparison.
- Keys have explicit permissions (`read`, `write`); `GET /v1/*` requires `read`, mutating routes require `write`.
- A key issued for a different tenant is rejected.
- Keys can be revoked immediately and rotated atomically. Rotation revokes the previous key and returns the replacement plaintext once.
- `MUXFLOW_API_KEY` is an optional bootstrap key; its hash is stored at API startup. Operators should manage production keys with `muxflow keys`.
- `/v1/*` requests are rate limited per API key. Rate-limit buckets are in-process, so multiple API replicas each enforce their own limit; use a reverse proxy or gateway for global limits.

## Data protection

- All `/v1/*` request bodies, query parameters, and UUID path parameters are validated with Zod.
- Request bodies are limited to 256 KiB.
- SQL queries use parameter binding; user input is not interpolated into SQL.
- Logs use Pino with redaction for authorization headers, API keys, and secret fields.
- Webhook signing secrets are encrypted at rest with AES-256-GCM using a 32-byte operator-provided `MUXFLOW_ENCRYPTION_KEY`.
- Database access should be restricted to the operator's private network; the Compose file binds PostgreSQL to loopback by default.
- Backups contain customer and financial data and encrypted webhook secrets; store them in encrypted, access-controlled storage.

## Webhook security

- Outbound URLs must be valid `https://` URLs by default and must not contain embedded credentials.
- SSRF protection blocks localhost, metadata services, private/reserved IPv4 and IPv6 ranges, and DNS resolutions to those ranges.
- The target is re-validated before every delivery, not only at registration.
- Redirects are never followed.
- Deliveries are signed with HMAC-SHA256 over `timestamp + "." + rawBody` and include a signature version, stable event ID, and delivery ID.
- Receivers should verify signatures in constant time and reject timestamps outside a short window (the reference verifier defaults to 300 seconds).
- Delivery is at-least-once; receivers must deduplicate by event ID.
- Retries are bounded, use exponential backoff with jitter, and dead-letter after the configured maximum. A webhook failure never changes financial status.

## Input and financial integrity

Database constraints are the final authority:

- unique muxed ID per `(network, contract)`;
- unique chain event, payment, and ledger source identities;
- one credit per payment;
- foreign keys for financial references;
- positive amount checks;
- immutable deposit destination identity;
- immutable confirmed payment financial fields;
- append-only ledger entries with a trigger rejecting update/delete;
- explicit `NUMERIC(20,0)` muxed IDs and `NUMERIC(78,0)` raw amounts.

Unknown muxed IDs remain unmatched and never create customer credits. Failed transactions, wrong assets, wrong destinations, non-muxed transfers, and malformed events are rejected or ignored.

## Self-hosted operational security

- Containers run as the non-root `node` user with `no-new-privileges:true`.
- No MUXFLOW cloud account, vendor API key, hosted database, Redis, or webhook relay is required.
- MUXFLOW does not send telemetry to its creators by default.
- Debug endpoints are not exposed in production.
- Pin dependencies with the frozen lockfile, run `pnpm audit --audit-level high`, generate an SBOM with `pnpm sbom`, and review license output.
- Terminate TLS at an operator-controlled reverse proxy for the API and webhook receivers.
- Restrict database network access and use a dedicated least-privilege database role where possible.
- Rotate API keys and the webhook encryption key according to operator policy. Rotating `MUXFLOW_ENCRYPTION_KEY` requires re-encrypting existing webhook secrets; there is no automatic re-encryption tool in 0.1.0.
- Never commit `.env`, backups, API keys, webhook secrets, or testnet account secrets.

## Self-hosting acceptance checklist

1. MUXFLOW works without a MUXFLOW account.
2. MUXFLOW works without a vendor-issued MUXFLOW API key.
3. MUXFLOW sends no telemetry to its creators by default.
4. MUXFLOW does not require hosted Redis.
5. MUXFLOW does not require a proprietary hosted database.
6. MUXFLOW does not require a proprietary webhook service.
7. Customer records stay in the operator's database.
8. Webhook payloads are delivered directly from the operator's infrastructure.
9. Logs are stored locally or in a destination explicitly configured by the operator.
10. The operator can stop, back up, restore, and restart the stack.

Stellar RPC connectivity is still required. The RPC endpoint can be operator-run or independently selected; self-hosting MUXFLOW does not require running a full Stellar node.

## Threat model and out of scope

Protected against:

- forged/malformed addresses and contract IDs;
- unauthorized API access, cross-tenant keys, and permission escalation;
- webhook signature forgery, tampering, and replay outside the timestamp window;
- SSRF and credential-bearing webhook URLs;
- duplicate event delivery and double crediting;
- failed-transaction crediting and wrong-asset crediting;
- accidental financial mutation through API or reconciliation.

Out of scope for 0.1.0:

- custody, key management, transaction signing, and fund withdrawal;
- universal Soroban contract compatibility;
- distributed rate limiting across multiple API replicas;
- built-in TLS termination;
- automatic re-encryption of webhook secrets after encryption-key rotation;
- a hosted dashboard or SaaS control plane.

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Report it privately to the repository maintainers through the repository's GitHub Security Advisory channel, including a description, reproduction steps, affected version, and impact. Maintainers should acknowledge the report, investigate, and coordinate disclosure before publishing details.
