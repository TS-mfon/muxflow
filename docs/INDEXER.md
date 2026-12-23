# Indexer

The MUXFLOW indexer discovers verified Stellar Asset Contract (SAC) transfer events from a configured Stellar RPC endpoint and dispatches them to the payment engine. It is intentionally narrow: it does not index arbitrary contract activity or treat every event from a token contract as a customer payment.

## Startup compatibility checks

Before polling, the indexer calls `StellarRpcClient.verifyCompatibility()`:

- `getHealth()` must report `status === "healthy"`;
- `getNetwork().passphrase` must match the configured network passphrase;
- `getNetwork().protocolVersion` must be at least `30`;
- `getLatestLedger()` must return a usable latest ledger.

The configured network passphrase and protocol version are also stored in the `networks` table. A mismatch fails startup with `RPC_NETWORK_MISMATCH` or `RPC_PROTOCOL_UNSUPPORTED` rather than silently indexing the wrong chain.

RPC calls use a bounded per-request timeout (`MUXFLOW_RPC_TIMEOUT_MS`, default 15 seconds), bounded retries, and a resilient IPv4-preferring HTTP transport with a 60-second DNS cache and keep-alive agents. Plain HTTP RPC is disabled unless `MUXFLOW_RPC_ALLOW_HTTP=true`.

## Polling loop

Each poll performs the following steps:

1. Verify RPC health and refresh `latestLedger` and `oldestLedger`.
2. Ensure a durable checkpoint row exists for `(tenant, network, asset contract, stream_name = sac-events)`.
3. Check whether the durable checkpoint is older than the RPC's `oldestLedger`.
4. Determine the starting position:
   - with a stored RPC cursor, continue from the cursor;
   - with no cursor and a committed ledger, start at `last_committed_ledger + 1`;
   - on a cold start, use the configured `startLedger` if present, otherwise `oldestLedger` (never ledger 1 by default);
   - if the selected start ledger is below `oldestLedger`, record an explicit gap instead of silently skipping.
5. Request contract events filtered to the configured asset contract:
   - first page uses `startLedger` (inclusive), or the stored RPC cursor;
   - subsequent pages use the RPC cursor only (a request never mixes `cursor` with `startLedger`/`endLedger`).
6. Deduplicate and sort events by ledger, transaction index, operation index, and event ID.
7. Decode every event first. Only events accepted by the SAC decoder have their transaction hash added to the verification set.
8. Verify each distinct accepted transaction hash once with `getTransaction(hash)` (deduplicated, bounded concurrency). Only `SUCCESS` transactions can produce a confirmed payment. Non-accepted events receive an `unverified` transaction status and can never create a credit.
9. Pass the decoded event + verification batch to `PaymentEngine.processBatch()`.
10. After a page's events have been committed, advance the checkpoint with the page's RPC cursor, last committed ledger, and last committed event ID.
11. Stop when the RPC returns an empty page or `maxPagesPerPoll` is reached.

The RPC cursor is an efficient pagination token, not the recovery record of truth. The durable checkpoint is stored separately in PostgreSQL and is only advanced after the page's payment/ledger transactions commit.

## Event filtering and decoding

The indexer requests only events emitted by `MUXFLOW_ASSET_CONTRACT_ID`. The decoder then requires all of the following for a customer payment:

- the emitting contract equals the configured asset contract;
- exactly four topics: `transfer` symbol, source address, destination contract address, and the configured SEP-11 asset string;
- the destination base contract equals `MUXFLOW_DESTINATION_CONTRACT_ID`;
- the event data is an `scvMap` containing a positive `i128` `amount` and an `scvU64` `to_muxed_id`;
- the transaction is successful according to `getTransaction`.

Non-transfer SAC events are ignored. Non-muxed transfers (event data is an `scvI128`) are ignored as `NON_MUXED_TRANSFER`. Wrong asset contracts, wrong destination contracts, malformed XDR, missing/invalid muxed IDs, invalid amounts, and failed transactions are recorded as rejected/ignored with a machine-readable reason and never create customer credits.

## Durable checkpoint and gap detection

The `checkpoints` row stores:

- `rpc_cursor` — last RPC pagination cursor used for a committed page;
- `last_committed_ledger` — highest ledger whose events have been committed;
- `last_committed_event_id` — last event identity committed;
- `last_committed_at` — commit time;
- `last_seen_ledger` and `last_health_check_at` — observed RPC progress;
- `gap_detected_at` and `gap_details` — an explicit unrecoverable history gap marker;
- `last_error` — last operational error.

If `last_committed_ledger > 0` and `last_committed_ledger < oldestLedger`, the configured RPC no longer has the missing history. MUXFLOW:

1. marks the checkpoint with `gap_detected_at` and details;
2. stops advancing the checkpoint;
3. raises `UNRECOVERABLE_RPC_GAP`;
4. causes `/ready` on the API to return `503` while the gap remains;
5. records the gap in reconciliation as a critical `checkpoint_gap` issue.

MUXFLOW does not silently skip ledgers. Recovery requires an archive-capable RPC or an independent archive source that still contains the missing range.

The stock Stellar RPC retention window is approximately `120,960` ledgers (about seven days at typical ledger cadence). Actual retention must be checked on the configured RPC using `getHealth()`.

## Retries, empty pages, and stalled cursors

- RPC calls use bounded retries with exponential backoff.
- A temporary RPC failure leaves the durable checkpoint unchanged; the next poll resumes from the last committed position.
- An empty page terminates pagination; the indexer does not loop indefinitely.
- A pagination cursor that repeats without progress is treated as stalled (`RPC_CURSOR_STALLED`) rather than silently spinning.
- If RPC reports a latest ledger behind the durable checkpoint, the indexer treats the RPC as stale/unavailable.
- The indexer loop backs off after failures up to 60 seconds and records degraded state in worker heartbeats.

## Event identity

The indexer and payment engine use event identity, not transaction hash:

```text
chain event:  <network>:<contract>:<event_id>
payment:      payment:<network>:<contract>:<event_id>
ledger:       ledger:<network>:<contract>:<event_id>
```

One transaction may contain multiple transfer events. Each valid event is independently deduplicated and attributed.

## Replay

The CLI can replay a ledger range from the configured RPC without advancing the durable checkpoint:

```bash
muxflow replay --from-ledger 100000 --to-ledger 100100 --limit 100 --max-pages 1000 --json
```

Replay uses the same decoder, transaction verification, payment engine, and idempotency constraints as normal indexing. Already processed events return duplicates and do not create additional credits.

## Indexer observability

When `MUXFLOW_INDEXER_METRICS_PORT` is non-zero, the indexer exposes:

- `GET /health` — process liveness;
- `GET /ready` — `200` only after a successful poll with no degraded state; `503` otherwise;
- `GET /metrics` — Prometheus metrics.

Key metrics include:

- `muxflow_indexer_polls_total{outcome}`;
- `muxflow_indexer_events_total{outcome}`;
- `muxflow_indexer_last_committed_ledger`;
- `muxflow_indexer_rpc_lag_ledgers`.

The indexer writes a heartbeat to `worker_heartbeats` on each poll and degraded-state update. A process that is alive but not polling will not appear healthy to monitoring that checks progress and heartbeats.

## Relevant configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `MUXFLOW_RPC_URL` | — | Stellar RPC endpoint (operator-controlled or independently selected) |
| `MUXFLOW_RPC_TIMEOUT_MS` | `15000` | Per-request RPC timeout in milliseconds |
| `MUXFLOW_RPC_ALLOW_HTTP` | `false` | Allow plain `http://` RPC URLs (local development only) |
| `MUXFLOW_INDEXER_POLL_INTERVAL_MS` | `2000` | Idle poll interval; failure backoff grows up to 60 seconds |
| `MUXFLOW_INDEXER_PAGE_LIMIT` | `1000` | Events per RPC page (`1..10000`) |
| `MUXFLOW_INDEXER_MAX_PAGES_PER_POLL` | `100` | Maximum pages per poll (`1..1000`) |
| `MUXFLOW_INDEXER_METRICS_PORT` | `0` | Metrics/health server port; `0` disables |

See [`CONFIGURATION.md`](CONFIGURATION.md) for the full environment reference.
