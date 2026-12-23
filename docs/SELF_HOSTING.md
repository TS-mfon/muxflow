# Self-Hosting MUXFLOW

MUXFLOW is self-hosted by default. It has no MUXFLOW cloud dependency, no mandatory hosted database, no Redis requirement, no hosted webhook relay, and no telemetry. All customer, payment, ledger, checkpoint, and delivery data stays in the operator's PostgreSQL database.

The only external dependency is the Stellar RPC endpoint configured with `MUXFLOW_RPC_URL`. It can be an operator-operated node or an independently selected RPC provider.

## Prerequisites

- Node.js 22 or newer (for source or package deployments)
- pnpm 10.34.10 (for source builds)
- PostgreSQL 17 (production reference database)
- Docker Engine with Compose v2 (for the Docker installation)
- A verified Protocol 30+ Stellar RPC endpoint

## Installation mode 1: Docker Compose (recommended)

```bash
cp .env.example .env
openssl rand -hex 32   # copy into MUXFLOW_ENCRYPTION_KEY
# Edit .env with your network, RPC URL, verified asset contract, destination contract,
# database password, and API bootstrap key (or create keys with the CLI later).
docker compose up -d
```

Compose starts:

| Service | Purpose | Default exposure |
| --- | --- | --- |
| `postgres` | PostgreSQL 17.6 data store | `127.0.0.1:5432` |
| `migrate` | One-shot database migration | none |
| `api` | REST API, OpenAPI, health, readiness, metrics | `localhost:3000` |
| `indexer` | Stellar RPC ingestion and attribution | metrics on `127.0.0.1:9101` |
| `worker` | Webhook delivery, reconciliation jobs, lease cleanup | metrics on `127.0.0.1:9102` |
| `simulator` | Optional 100-customer local verification profile | writes to `./artifacts` |

Check status and logs:

```bash
docker compose ps
docker compose logs -f api indexer worker
curl -sS http://localhost:3000/health
curl -sS http://localhost:3000/ready
```

Run the simulator profile:

```bash
docker compose --profile simulator run --rm simulator
```

Stop the stack without deleting data:

```bash
docker compose down
```

Delete data only when intentionally starting over:

```bash
docker compose down -v
```

The containers run as the non-root `node` user with `no-new-privileges:true`. PostgreSQL is bound to loopback by default.

> The Compose file is validated with `docker compose --env-file .env.example config -q`. Runtime container checks require Docker daemon access on the host. If the daemon is unavailable, MUXFLOW records the check as `BLOCKED` rather than claiming success.

## Installation mode 2: package installation

MUXFLOW builds publishable tarballs for `@muxflow/sdk`, `@muxflow/server`, `@muxflow/cli`, and the supporting packages:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm pack:release
```

The tarballs and a deterministic manifest are written to `artifacts/release/`. Install them into an application, for example:

```bash
npm install ./artifacts/release/muxflow-core-0.1.0.tgz \
            ./artifacts/release/muxflow-sdk-0.1.0.tgz
```

`@muxflow/sdk` is the client integration package. `@muxflow/server` exposes `buildApiServer` for embedding the API in a Node.js application. The `@muxflow/cli` package installs the `muxflow` binary. All release artifacts include only built `dist/` files, `package.json`, and release documents.

The packages are not published to a public registry by this repository's build. Publishing is an explicit release step controlled by the operator or maintainers.

## Installation mode 3: source deployment

```bash
pnpm install --frozen-lockfile
pnpm build
cp .env.example .env
# Edit .env: database URL, verified asset/destination contract, RPC URL, encryption key
pnpm migrate
pnpm --silent cli bootstrap --json
pnpm --silent cli asset verify --json
pnpm start
```

Run the indexer and worker as separate processes:

```bash
pnpm indexer
pnpm worker
```

Or let the CLI supervise the three built services:

```bash
pnpm cli up
```

`muxflow up` starts the API, indexer, and worker from `dist/` and forwards `SIGINT`/`SIGTERM`. It does not start PostgreSQL or run migrations; run `pnpm migrate` first.

`pnpm migrate`, the services, and the CLI all load `.env` automatically. `pnpm --silent cli asset verify --json` must pass before creating customer destinations; it verifies the RPC passphrase, Protocol 30+ support, SAC executable type, and destination/asset contract equality.

## Required configuration

At minimum, configure:

- `MUXFLOW_NETWORK`, `MUXFLOW_NETWORK_PASSPHRASE`, and `MUXFLOW_RPC_URL`
- optional `MUXFLOW_RPC_TIMEOUT_MS` (default `15000`) and `MUXFLOW_RPC_ALLOW_HTTP` (default `false`)
- `MUXFLOW_ASSET_CODE`, `MUXFLOW_ASSET_ISSUER` (for non-native assets), `MUXFLOW_ASSET_CONTRACT_ID`, and `MUXFLOW_ASSET_DECIMALS`
- `MUXFLOW_DESTINATION_CONTRACT_ID` — must equal `MUXFLOW_ASSET_CONTRACT_ID` on the verified SAC-only path
- `MUXFLOW_DATABASE_URL`
- `MUXFLOW_ENCRYPTION_KEY` if webhook endpoints will be used

See [`CONFIGURATION.md`](CONFIGURATION.md) for every variable, default, and validation rule.

## API authentication

All `/v1/*` routes require an API key. Bootstrap one of two ways:

1. Set `MUXFLOW_API_KEY` in the environment. On API startup, MUXFLOW stores its hash in `api_keys` and never stores the plaintext.
2. Create a key with the CLI and store the printed key securely:

```bash
pnpm cli keys create production-api --permissions read,write --json
```

Send it as `Authorization: Bearer <key>` or `x-api-key: <key>`. Create read-only keys for consumers that only list customers and payments. Rotate keys with `muxflow keys rotate <keyId>`; the old key is revoked atomically and the replacement plaintext is printed once.

## Verified asset configuration

Do not guess contract IDs. Use [`STELLAR_COMPATIBILITY.md`](STELLAR_COMPATIBILITY.md) and the evidence files to verify the network passphrase, protocol version, contract executable (`stellar_asset`), asset metadata, and SEP-11 identifier before enabling an asset.

```bash
pnpm --silent cli asset verify --json
```

The command fails with `UNSUPPORTED_PAYMENT_PATH` if the destination contract differs from the asset contract or the contract is not a SAC. It fails with `RPC_NETWORK_MISMATCH` or `RPC_PROTOCOL_UNSUPPORTED` when the RPC does not match the configured network or Protocol 30+.

Only Stellar Asset Contract `transfer` events with a muxed `to_muxed_id` are treated as customer payments. Other contracts and event types are rejected or ignored with a recorded reason.

## Operational checks after installation

```bash
pnpm --silent cli config               # validates env; redacts secrets and DB passwords
pnpm --silent cli asset verify --json  # verifies RPC + SAC contract
pnpm --silent cli bootstrap --json     # creates/updates network, asset, and runtime config
pnpm --silent cli verify --json        # database integrity invariants
pnpm --silent cli reconcile --json     # read-only reconciliation
pnpm --silent cli test --json          # local integrity checks
pnpm --silent cli simulate --customers 100 --json
```

Live testnet evidence is recorded in [`TESTNET_EVIDENCE.md`](TESTNET_EVIDENCE.md). See [`INTEGRATION_GUIDE.md`](INTEGRATION_GUIDE.md) for the full developer integration flow.

## No-cloud verification

The local simulator replaces only the Stellar RPC event source and runs the production decoder, attribution, ledger, reconciliation, and webhook pipeline against a temporary PostgreSQL database. It does not contact any MUXFLOW service. The only outbound network calls in normal operation are:

1. The configured Stellar RPC endpoint.
2. Webhook endpoints explicitly registered by the operator.
3. Optional Stellar testnet friendbot funding in the testnet simulator when `MUXFLOW_TESTNET_FUND=1`.

No telemetry is sent by default.
