# Configuration Reference

MUXFLOW validates environment variables with Zod at process startup. Invalid configuration fails fast with a descriptive error. `.env` is loaded automatically by the API, indexer, worker, CLI, migration script, and simulator CLI; `.env.example` is the documented baseline.

## Core network and asset settings

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MUXFLOW_NETWORK` | No | `testnet` | Network identifier. Known values: `testnet`, `mainnet`, `futurenet`; custom identifiers are allowed. |
| `MUXFLOW_NETWORK_PASSPHRASE` | Yes | — | Stellar network passphrase. For known networks it must match the canonical passphrase. |
| `MUXFLOW_RPC_URL` | Yes | — | Stellar RPC endpoint URL. |
| `MUXFLOW_RPC_TIMEOUT_MS` | No | `15000` | Per-request RPC timeout in milliseconds. Requests use bounded retries and an IPv4-preferring HTTP transport. |
| `MUXFLOW_RPC_ALLOW_HTTP` | No | `false` | Allow plain `http://` RPC URLs. Keep `false` except for local development RPC nodes. |
| `MUXFLOW_ASSET_CODE` | Yes | — | Asset code, for example `USDC` or `XLM`. |
| `MUXFLOW_ASSET_ISSUER` | Conditional | — | Required for non-native assets; omit or empty for XLM. |
| `MUXFLOW_ASSET_CONTRACT_ID` | Yes | — | Verified Stellar Asset Contract (`C...`) for the configured asset. |
| `MUXFLOW_ASSET_DECIMALS` | Yes | — | Integer from 0 to 38. Testnet XLM and USDC use 7. |
| `MUXFLOW_DESTINATION_CONTRACT_ID` | Yes | — | Base contract (`C...`) used to derive `W...` deposit addresses. For the verified SAC-only path this must equal `MUXFLOW_ASSET_CONTRACT_ID`. Arbitrary Soroban destination contracts are unsupported. |

## Database

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MUXFLOW_DATABASE_URL` | Yes | — | PostgreSQL connection string. PostgreSQL is the production reference database. |
| `MUXFLOW_MIGRATIONS_DIR` | No | `./migrations` | Directory containing SQL migrations for the production migrate entrypoint and containers. |

## API server

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MUXFLOW_API_HOST` | No | `0.0.0.0` | API bind address. |
| `MUXFLOW_API_PORT` | No | `3000` | API listen port (1-65535). |
| `MUXFLOW_API_KEY` | No | — | Optional bootstrap API key. Its SHA-256 hash is stored at startup; plaintext is never persisted. |
| `MUXFLOW_METRICS_TOKEN` | No | — | When set, `/metrics` requires `Authorization: Bearer <token>` or `x-metrics-token`. |
| `MUXFLOW_RATE_LIMIT_PER_MINUTE` | No | `600` | Per-API-key request limit within the window. |
| `MUXFLOW_RATE_LIMIT_WINDOW_MS` | No | `60000` | Rate-limit window in milliseconds. |
| `MUXFLOW_LOG_LEVEL` | No | `info` | Pino log level. |

## Webhooks

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MUXFLOW_ENCRYPTION_KEY` | Conditional | — | 32-byte key as 64 hex characters or base64. Required to create, list, revoke, or deliver webhook endpoints; webhook signing secrets are encrypted at rest with AES-256-GCM. |
| `MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES` | No | `false` | Allow webhook targets that resolve to private, loopback, or link-local addresses. Keep `false` in production. |
| `MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP` | No | `false` | Allow plain `http://` webhook targets. Keep `false` in production. |
| `MUXFLOW_WEBHOOK_TIMEOUT_MS` | No | `10000` | Per-attempt webhook HTTP timeout. |

## Indexer and worker

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MUXFLOW_INDEXER_POLL_INTERVAL_MS` | No | `2000` | Base poll interval. Failures use bounded exponential backoff up to 60 seconds. |
| `MUXFLOW_INDEXER_PAGE_LIMIT` | No | `1000` | Events requested per RPC page (1-10000). |
| `MUXFLOW_INDEXER_MAX_PAGES_PER_POLL` | No | `100` | Maximum pages processed per poll (1-1000). |
| `MUXFLOW_INDEXER_METRICS_PORT` | No | `0` | Indexer health/metrics HTTP port. `0` disables the server. |
| `MUXFLOW_WORKER_METRICS_PORT` | No | `0` | Worker health/metrics HTTP port. `0` disables the server. |
| `MUXFLOW_WORKER_POLL_INTERVAL_MS` | No | `1000` | Worker idle poll interval. |

## Verification and simulator

These variables are read by the test/simulator tooling rather than the runtime configuration schema.

| Variable | Default | Description |
| --- | --- | --- |
| `MUXFLOW_SIM_ADMIN_DATABASE_URL` | `postgres://muxflow:muxflow@127.0.0.1:5432/postgres` in `.env.example` | PostgreSQL admin URL used by the simulator to create/drop temporary databases. |
| `MUXFLOW_TEST_ADMIN_DATABASE_URL` | Same as above | PostgreSQL admin URL used by the test harness. |
| `MUXFLOW_SIM_CUSTOMERS` | `100` | Default customer count for the Compose simulator profile. |
| `MUXFLOW_TESTNET_SECRET` | — | Funded Stellar testnet account secret for live testnet simulation. Never commit this value. |
| `MUXFLOW_TESTNET_ASSET` | `XLM` | `XLM` or `USDC` for testnet simulation. `USDC` uses the verified Circle testnet SAC. |
| `MUXFLOW_TESTNET_RPC_URL` | `https://soroban-testnet.stellar.org` | RPC endpoint for testnet simulation. |
| `MUXFLOW_TESTNET_HORIZON_URL` | `https://horizon-testnet.stellar.org` | Horizon endpoint used as a fallback for account sequence/balance lookups and transaction confirmation. |
| `MUXFLOW_TESTNET_CONCURRENCY` | `20` | Maximum concurrent temporary source accounts/transfers (bounded to 1–50). Each SAC transfer is its own transaction. |
| `MUXFLOW_TESTNET_FUND` | `false` | Set to `1` to allow friendbot funding of an unfunded testnet source account. |
| `MUXFLOW_SIM_VERBOSE` | `1` | Set to `0` to silence `[muxflow:testnet]` progress logs. |

## Docker Compose PostgreSQL settings

| Variable | Default | Description |
| --- | --- | --- |
| `POSTGRES_USER` | `muxflow` | PostgreSQL role created by the Compose database service. |
| `POSTGRES_PASSWORD` | `muxflow` | PostgreSQL password. Change for any non-local deployment. |
| `POSTGRES_DB` | `muxflow` | Application database name. |
| `POSTGRES_PORT` | `5432` | Host loopback port mapped to PostgreSQL. |

The Compose file overrides `MUXFLOW_DATABASE_URL` inside containers to use the `postgres` service hostname. The `.env` value is used by host-run source deployments and CLI commands.

## Validation behavior

- Unknown network passphrases for `testnet`, `mainnet`, or `futurenet` are rejected with `WRONG_NETWORK`.
- Malformed `C...` contract IDs are rejected before any customer address can be allocated.
- `MUXFLOW_DESTINATION_CONTRACT_ID` must equal `MUXFLOW_ASSET_CONTRACT_ID` for the verified SAC-only payment path; otherwise startup fails with `UNSUPPORTED_PAYMENT_PATH`.
- Non-native assets without an issuer are rejected.
- Empty optional strings are treated as unset.
- Boolean values accept `true/false`, `1/0`, `yes/no`.
- `MUXFLOW_ENCRYPTION_KEY` must decode to exactly 32 bytes when webhook operations are invoked.

## Example: verified Stellar testnet configuration

```dotenv
MUXFLOW_NETWORK=testnet
MUXFLOW_NETWORK_PASSPHRASE=Test SDF Network ; September 2015
MUXFLOW_RPC_URL=https://soroban-testnet.stellar.org
MUXFLOW_RPC_TIMEOUT_MS=15000
MUXFLOW_RPC_ALLOW_HTTP=false
MUXFLOW_ASSET_CODE=USDC
MUXFLOW_ASSET_ISSUER=GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
MUXFLOW_ASSET_CONTRACT_ID=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
MUXFLOW_ASSET_DECIMALS=7
MUXFLOW_DESTINATION_CONTRACT_ID=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
MUXFLOW_DATABASE_URL=postgres://muxflow:muxflow@127.0.0.1:5432/muxflow
MUXFLOW_ENCRYPTION_KEY=<64-hex-character-key>
```

For live testnet simulation, also set:

```dotenv
MUXFLOW_TESTNET_SECRET=<funded-testnet-secret>
MUXFLOW_TESTNET_ASSET=USDC
MUXFLOW_TESTNET_RPC_URL=https://soroban-testnet.stellar.org
MUXFLOW_TESTNET_HORIZON_URL=https://horizon-testnet.stellar.org
MUXFLOW_TESTNET_CONCURRENCY=10
MUXFLOW_SIM_VERBOSE=1
```

For USDC, the source account must hold a USDC trustline and a positive USDC balance, plus enough XLM for Soroban resource fees and temporary source-account funding.

For production, verify the mainnet asset contract and destination contract independently. Do not copy testnet IDs into a mainnet configuration.
