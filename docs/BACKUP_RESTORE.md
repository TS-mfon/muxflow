# Backup and Restore

MUXFLOW includes a portable logical backup and restore tool. It is intended for operational snapshots, migration between PostgreSQL instances, and restore verification. It is not a replacement for PostgreSQL physical backups, WAL archiving, or point-in-time recovery.

## CLI

```bash
muxflow backup --out /secure/backups/muxflow-2026-12-22.jsonl
muxflow restore --in /secure/backups/muxflow-2026-12-22.jsonl
```

`backup` writes:

- the logical JSONL file at `--out`;
- a sidecar checksum file at `<out>.sha256`.

`restore` verifies the sidecar checksum (when present), then restores the data in a single PostgreSQL transaction.

## Format

The backup is line-delimited JSON:

```json
{"type":"metadata","format":"muxflow-logical-backup","version":1,"createdAt":"...","tables":["schema_migrations","tenants","..."]}
{"type":"row","table":"tenants","row":{"id":"...","slug":"default","name":"Default tenant","created_at":"..."}}
{"type":"row","table":"customers","row":{"id":"...","tenant_id":"...","external_id":"customer_001","status":"active","created_at":"...","updated_at":"...","archived_at":null}}
```

Timestamps are serialized as ISO-8601 strings. JSONB values are written as JSON objects and cast back to `jsonb` during restore.

## Tables included

The logical backup covers all MUXFLOW tables:

```text
schema_migrations
tenants
networks
assets
runtime_configs
customers
muxed_id_counters
deposit_destinations
chain_events
payments
ledger_entries
checkpoints
webhook_endpoints
webhook_outbox
webhook_attempts
idempotency_keys
reconciliation_runs
reconciliation_issues
system_locks
jobs
api_keys
worker_heartbeats
```

## Restore behavior

1. The target database must already have the MUXFLOW schema applied (`muxflow migrate`).
2. If `<in>.sha256` exists, the checksum is verified before any target data is modified. A mismatch fails the restore.
3. The target tables are truncated in reverse dependency order inside one transaction.
4. Backup rows are inserted in the backup's table order.
5. Any failure rolls back the transaction, leaving the target database unchanged.

Restore replaces the target's MUXFLOW data. Do not point `restore` at a database that contains data you need to preserve unless you have a separate backup.

## Consistency and encryption

- The logical backup reads tables sequentially. For a transactionally consistent snapshot, pause the API/indexer/worker or take a PostgreSQL snapshot/physical backup first.
- `webhook_endpoints` contains encrypted signing secrets. Restoring those rows requires the same `MUXFLOW_ENCRYPTION_KEY` that encrypted them; without it, webhook secrets cannot be decrypted.
- API keys are stored as hashes, so a restore does not reveal plaintext keys.
- Never commit backups to source control. They contain customer identifiers, payment history, and encrypted secrets.

## Restore verification

The integration suite (`tests/integration/backup-restore.test.ts`) verifies:

- a checksummed backup restores identical financial state;
- a tampered backup is rejected before the target database is modified;
- restoring replaces pre-existing target data with the backup contents.

The M5 harness additionally exercises the CLI backup/restore path against temporary databases and verifies the restored customer/destination rows.

## Operational recommendation

Use both:

1. PostgreSQL physical backups / WAL archiving for disaster recovery and point-in-time recovery.
2. `muxflow backup` for portable, checksummed logical snapshots and restore drills.

After restoring, run:

```bash
muxflow verify --json
muxflow reconcile --json
```

Confirm that checkpoints are consistent with the configured RPC's retained history before restarting the indexer. If the restored checkpoint is older than `oldestLedger`, configure an archive-capable RPC; do not silently skip the missing range.
