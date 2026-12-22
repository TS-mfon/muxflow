# Operations

MUXFLOW runs as four cooperating processes plus PostgreSQL: the API, indexer, worker, and database. The reference deployment is Docker Compose, but the same services can run from source or installed packages.

## Service topology

| Service | Responsibility | Default port |
| --- | --- | --- |
| `api` | REST API, auth, OpenAPI, health/readiness, metrics | `3000` |
| `indexer` | Stellar RPC ingestion, decoding, transaction verification, checkpoints, attribution | `9101` when metrics enabled |
| `worker` | Webhook delivery, reconciliation jobs, lease cleanup, heartbeats | `9102` when metrics enabled |
| `postgres` | Durable customers, events, payments, ledger, outbox, checkpoints, audit state | `5432` (loopback by default in Compose) |
| `migrate` | One-shot SQL migration service | none |

The simulator is an optional standalone profile/tool, not a required production service.

## Starting and stopping

Docker Compose:

```bash
docker compose up -d
docker compose ps
docker compose logs -f api indexer worker
docker compose down          # preserves the PostgreSQL volume
docker compose down -v       # deletes the volume; intentional reset only
```

Source:

```bash
pnpm build
pnpm migrate
pnpm start        # API
pnpm indexer      # indexer
pnpm worker       # worker
```

`muxflow up` supervises the three built Node services and forwards `SIGINT`/`SIGTERM`. It does not manage PostgreSQL or migrations.

## Health and readiness

HTTP 200 from a process is not, by itself, proof that the service is making progress.

- **API `/health`** — returns `200` only if PostgreSQL responds to `SELECT 1`; otherwise `503`.
- **API `/ready`** — verifies the database, loads runtime configuration, and returns `503` if any checkpoint for the configured stream has `gap_detected_at`.
- **Indexer `/health`** — process liveness.
- **Indexer `/ready`** — `200` only after at least one successful poll and while not degraded; `503` while failing or after an unrecoverable gap.
- **Worker `/health`** — process liveness.
- **Worker `/ready`** — `200` only after a completed loop heartbeat with no degraded reason; `503` otherwise.

The indexer and worker metrics servers are disabled when their port is `0`. Docker Compose sets them to `9101` and `9102`.

## Metrics

The API exposes Prometheus text at `/metrics` (optionally protected by `MUXFLOW_METRICS_TOKEN`). Important metrics include:

- `muxflow_api_http_requests_total{method,route,status}`;
- `muxflow_api_http_request_duration_seconds{method,route,status}`;
- process metrics prefixed with `muxflow_`.

The indexer exposes:

- `muxflow_indexer_polls_total{outcome}`;
- `muxflow_indexer_events_total{outcome}`;
- `muxflow_indexer_last_committed_ledger`;
- `muxflow_indexer_rpc_lag_ledgers`.

The worker exposes:

- `muxflow_worker_webhook_deliveries_total{outcome}`;
- `muxflow_worker_jobs_total{type,outcome}`;
- process metrics prefixed with `muxflow_worker_`.

Alert on:

- API `/ready` returning `503` for more than a short window;
- indexer `/ready` returning `503` or heartbeat age exceeding a few poll intervals;
- `muxflow_indexer_rpc_lag_ledgers` growing beyond the configured reconciliation threshold;
- `checkpoints.gap_detected_at` becoming non-null;
- worker heartbeat stale or `status = degraded`;
- webhook `dead_lettered` counts or reconciliation `webhook_not_delivered` warnings;
- reconciliation critical issues and `checkpoint_gap`/`indexer_lag` findings.

## Logs and redaction

Services use Pino structured logs. The API redacts `authorization`, `x-api-key`, `apiKey`, and `secret` fields; the indexer/worker redact equivalent secret fields. API keys and webhook signing secrets are never intentionally logged.

Set `MUXFLOW_LOG_LEVEL` to `debug`, `info`, `warn`, or `error` as appropriate. Keep logs in operator-controlled storage; MUXFLOW does not ship telemetry.

## Leases, jobs, and dead letters

- Webhook outbox rows and `jobs` use `lease_owner`/`lease_expires_at`.
- Claims use `FOR UPDATE SKIP LOCKED`, so concurrent workers do not claim the same row.
- The worker calls `releaseExpiredLeases()` each loop: expired outbox rows return to retryable state; expired jobs return to retryable state or dead-letter at `max_attempts`; expired `system_locks` are deleted.
- `webhook_attempts` preserves per-attempt HTTP status, error, duration, and timestamps.
- A dead-lettered delivery is visible through `/v1/webhooks/:id/deliveries` and `muxflow webhook deliveries`.

## Common troubleshooting

| Symptom | Likely cause | Action |
| --- | --- | --- |
| API `/health` returns `503 DATABASE_ERROR` | PostgreSQL unavailable or wrong `MUXFLOW_DATABASE_URL` | Check database service, credentials, network, and pool connectivity |
| API `/ready` returns `503 NOT_READY` with `gapCount` | Checkpoint is older than RPC retained history | Configure an archive-capable RPC and recover the missing ledger range; do not silently reset the checkpoint |
| Indexer `/ready` is `503` immediately after start | No successful poll yet, or RPC compatibility failed | Check RPC URL, passphrase, protocol version, and logs |
| Indexer repeatedly fails with `RPC_NETWORK_MISMATCH` | Network passphrase does not match the RPC | Correct `MUXFLOW_NETWORK_PASSPHRASE` / network configuration |
| Indexer reports `UNRECOVERABLE_RPC_GAP` | RPC no longer retains the checkpoint's history | Use an archive-capable RPC or restore from an archive source |
| Payments stay unmatched | Muxed ID is not in `deposit_destinations` for the configured network/contract | Investigate the event and customer mapping; never auto-assign an unknown ID |
| Webhook deliveries are `dead_lettered` | Endpoint revoked, URL rejected, or max attempts exhausted | Inspect delivery attempts, endpoint status, URL policy, and receiver health |
| Webhook routes return `503 WEBHOOK_SECRET_UNAVAILABLE` | `MUXFLOW_ENCRYPTION_KEY` is not configured | Set a stable 32-byte key and restart API/worker |
| API returns `429 RATE_LIMITED` | Per-key in-process rate limit exceeded | Wait for `retry-after` or raise the limit for the workload; note limits are per process |
| Worker `/ready` is `503` | Worker loop is failing or has not completed a loop | Check database connectivity and worker logs |

## Graceful shutdown

All services handle `SIGINT` and `SIGTERM`. The API closes the Fastify server and database pool. The indexer and worker stop after the current loop iteration, close their metrics HTTP servers, and close PostgreSQL. In-flight work is protected by database transactions and leases, so a forced termination is recovered on restart.

## Self-hosting checks

Operators should verify:

- no outbound traffic to MUXFLOW-controlled services;
- no MUXFLOW account, vendor API key, hosted database, Redis, or webhook relay is required;
- PostgreSQL is restricted to the operator's network;
- TLS terminates at the operator's reverse proxy for the API and webhook receivers;
- `MUXFLOW_ENCRYPTION_KEY` is backed up securely and kept stable;
- `MUXFLOW_API_KEY` is a bootstrap convenience only; rotate and manage keys with the CLI;
- backups are tested by restoring into a separate database before an incident.
