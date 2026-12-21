# Technical Risks and Mitigations

| Risk | Severity | Why it matters | Mitigation |
| --- | --- | --- | --- |
| SAC event topic discrepancy (CAP-84 prose vs emitted event) | High | A decoder using three topics would miss or misparse every real transfer | Decoder requires the verified four-topic form with `sep0011_asset`; tests use real captured XDR |
| `inSuccessfulContractCall` removed from RPC | High | Relying on it would misclassify failed-transaction events | Require `getTransaction(txHash).status === "SUCCESS"` |
| Failed transactions emit events | High | A failed SAC call could create a false payment | Independent transaction verification before persistence/credit |
| RPC history expiry | High | Checkpoint gaps become unrecoverable | Durable checkpoint, retention monitoring, explicit gap alert, archive RPC recovery documentation |
| Duplicate event delivery | High | Double credit | Unique `(network, contract_id, event_id)` and unique payment/ledger source identities |
| Multiple transfers in one transaction | High | Transaction-hash idempotency would drop valid payments or merge them | Event-level identity and per-event processing |
| Database failure mid-credit | High | Chain event without matching ledger entry | Persist event, attribution, ledger, and outbox atomically in one transaction |
| Unsigned 64-bit ID handling | High | Silent truncation or precision loss | `bigint` internally, decimal strings in JSON, `NUMERIC(20,0)` in PostgreSQL, boundary validation |
| Concurrent ID allocation | High | Duplicate customer IDs | Database unique constraint + atomic allocator + transactional customer creation |
| ID reuse after archive | High | Old deposit credited to new customer | Permanent destination reservation; archive never recycles IDs |
| Wrong network or asset | High | Cross-network or wrong-token attribution | Bind every record to network and contract; explicit asset allowlist; verify SAC metadata |
| Unsupported Soroban contract | Medium | False claim of universal support | Restrict to verified SAC `transfer` path; reject unsupported signatures |
| Unknown muxed ID | Medium | Misattribution | Create unmatched payment requiring investigation; never auto-map |
| Partial payment | Medium | Incorrect invoice status | Record actual received amount; never infer full payment |
| Webhook replay/duplication | Medium | Consumer side effects | Stable delivery/event IDs, HMAC, timestamp validation, documented retry semantics |
| Webhook SSRF | High | Internal network access | URL validation, private/link-local/metadata IP blocking, DNS re-resolution checks, timeouts |
| Worker stuck state | Medium | Payments not delivered or processed | Heartbeats, leases, lease expiration, bounded retries, dead-letter state, lag metrics |
| Simulator oracle shares bug | Medium | False confidence | Independent oracle; verify every customer amount, not only aggregate |
| Self-hosted security | High | Operator handles financial records | Hashed API keys, rotation/revocation, non-root containers, no secrets in logs, secure defaults |
| Docker environment limitations | Medium | Cannot claim fresh Docker test if daemon unavailable | Document environment limitation as BLOCKED/NOT TESTED, provide Compose config and local PostgreSQL integration evidence separately |

