# CLI Reference

The `muxflow` CLI operates the self-hosted stack without a frontend. It is implemented with Commander and can be run from a source checkout as `pnpm cli -- <command>` or from the installed package as `muxflow <command>`.

```bash
muxflow --version
muxflow --help
```

Most commands read the same environment variables as the services. See [`CONFIGURATION.md`](CONFIGURATION.md). Commands that need only PostgreSQL use `MUXFLOW_DATABASE_URL`; commands that need runtime configuration also validate the network, asset, destination contract, and RPC URL.

Unless noted, add `--json` for machine-readable output. A non-zero exit code indicates an error or a failed integrity/reconciliation check.

## Database and runtime

| Command | Purpose |
| --- | --- |
| `muxflow migrate [--dir <path>] [--json]` | Apply SQL migrations to `MUXFLOW_DATABASE_URL` |
| `muxflow bootstrap [--json]` | Create/update the network, asset, and runtime configuration from the environment |
| `muxflow asset verify [--json]` | Verify the configured contract is a live Stellar Asset Contract and the RPC is Protocol 30+ compatible |
| `muxflow config` | Print the validated environment configuration as JSON with secrets redacted |
| `muxflow verify [--json]` | Run database integrity invariants |
| `muxflow test [--full] [--json]` | Run local integrity checks; `--full` runs `pnpm test` |
| `muxflow up` | Start built API, indexer, and worker processes and forward signals |

`muxflow up` expects `apps/api/dist/server.js`, `apps/indexer/dist/index.js`, and `apps/worker/dist/index.js` to exist (`pnpm build` first). It does not start PostgreSQL or apply migrations.

`muxflow asset verify` fails with `UNSUPPORTED_PAYMENT_PATH` when `MUXFLOW_DESTINATION_CONTRACT_ID` differs from `MUXFLOW_ASSET_CONTRACT_ID` or when the contract executable is not `stellar_asset`. Run it before creating customer destinations.

## Customers and payments

| Command | Purpose |
| --- | --- |
| `muxflow customer create <externalId> [--idempotency-key <key>] [--json]` | Create a customer and allocate a `W...` address |
| `muxflow customer list [--limit <n>] [--cursor <cursor>] [--json]` | List customers with cursor pagination |
| `muxflow customer show <uuid-or-external-id> [--json]` | Show one customer |
| `muxflow customer archive <customerId> [--json]` | Archive a customer while reserving the destination |
| `muxflow customer export [--out <file>] [--limit <n>]` | Export all customers and destinations as JSON |
| `muxflow customer decode <W-address> [--json]` | Decode a `W...` address to contract ID and uint64 ID |
| `muxflow payments list [--customer <uuid>] [--status <status>] [--attribution <status>] [--limit <n>] [--cursor <cursor>] [--json]` | List payments |
| `muxflow payments show <paymentId> [--json]` | Show one payment |

Example:

```bash
muxflow customer create customer_001 --idempotency-key create-001 --json
muxflow customer show customer_001 --json
muxflow customer list --limit 100 --json
muxflow payments list --attribution unmatched --json
```

## Reconciliation and reports

| Command | Purpose |
| --- | --- |
| `muxflow reconcile [--created-by <name>] [--json]` | Run read-only reconciliation; exits non-zero if unresolved issues exist |
| `muxflow report [--format json|text] [--out <file>]` | Export the latest reconciliation report |

Example:

```bash
muxflow reconcile --created-by ops-check --json
muxflow report --format json --out reconciliation.json
```

## API keys

API keys are hashed before storage. The plaintext key is printed only once.

| Command | Purpose |
| --- | --- |
| `muxflow keys create <name> [--permissions read,write] [--json]` | Create a key |
| `muxflow keys list [--json]` | List keys without hashes |
| `muxflow keys rotate <keyId> [--name <name>] [--permissions <list>] [--json]` | Atomically revoke the old key and create a replacement |
| `muxflow keys revoke <keyId> [--json]` | Revoke a key |

```bash
muxflow keys create production-api --permissions read,write --json
muxflow keys rotate <key-id> --json
```

## Webhooks

| Command | Purpose |
| --- | --- |
| `muxflow webhook create <url> [--description <text>] [--event-types <list>] [--json]` | Register an endpoint and print its secret once |
| `muxflow webhook list [--json]` | List endpoints |
| `muxflow webhook deliveries <endpointId> [--limit <n>] [--json]` | Show delivery and attempt history |
| `muxflow webhook revoke <endpointId> [--json]` | Revoke an endpoint |

Webhook commands require `MUXFLOW_ENCRYPTION_KEY`.

## Backup and restore

| Command | Purpose |
| --- | --- |
| `muxflow backup --out <file>` | Create a logical JSONL backup and `.sha256` checksum |
| `muxflow restore --in <file>` | Verify the checksum and restore the backup into the configured database |

The target database must already have the MUXFLOW schema applied. See [`BACKUP_RESTORE.md`](BACKUP_RESTORE.md) for format and safety details.

## Simulator, chaos, and replay

| Command | Purpose |
| --- | --- |
| `muxflow simulate [--customers <n>] [--network local|testnet] [--report-out <file>] [--json]` | Run the independent simulator |
| `muxflow chaos [--scenario all] [--customers <n>] [--report-out <file>] [--json]` | Run shuffled replay and injected webhook-failure scenarios |
| `muxflow replay --from-ledger <n> [--to-ledger <n>] [--limit <n>] [--max-pages <n>] [--json]` | Replay RPC events without advancing the durable checkpoint |

Additional simulator options include `--keep-database`, `--admin-database-url`, `--database-url`, `--shuffle`, `--replay-after-restart`, and `--webhook-failures`. See [`SIMULATOR.md`](SIMULATOR.md).

```bash
muxflow simulate --customers 100 --report-out docs/evidence/sim-100-local.json
muxflow simulate --network testnet --customers 100 --report-out testnet-report.json
muxflow chaos --customers 100 --report-out docs/evidence/sim-chaos-100.json
```

Testnet simulation requires a funded `MUXFLOW_TESTNET_SECRET`. If it is missing or the RPC is unavailable, the report status is `BLOCKED`, never `PASS`.
