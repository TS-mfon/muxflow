# Testnet Verification Evidence

This document records the live Stellar testnet verification performed for MUXFLOW on **2026-12-22**. The machine-readable reports are stored under [`docs/evidence/`](evidence/).

## Environment

| Component | Value |
| --- | --- |
| Repository | `https://github.com/TS-mfon/muxflow` |
| Node.js | `v26.13.1` |
| pnpm | `10.34.10` |
| Stellar CLI | `30.1.0` |
| Stellar RPC | `https://soroban-testnet.stellar.org` |
| Stellar Horizon | `https://horizon-testnet.stellar.org` |
| Network passphrase | `Test SDF Network ; September 2015` |
| RPC protocol version | `30` |
| RPC ledger retention window | `120960` ledgers (~7 days) |

The local PostgreSQL instance used for tests and the local simulator was reachable at `postgres://muxflow@127.0.0.1:55432/postgres`. The live testnet simulator creates and drops its own temporary database.

## Testnet wallet

Wallet alias: `muxflow-testnet-20261222`

Public key:

```text
GDYFLKW4JUP3KK4T325Q5SEDQMYK45QV6V2OHA5NWKBG4MHUONKPXIBB
```

The secret key is **not** recorded in this repository or any evidence file. It is retrieved at runtime with `stellar keys secret muxflow-testnet-20261222` and exported only in the operator's shell.

### Verified assets

| Asset | Issuer | Stellar Asset Contract (`C...`) | Decimals |
| --- | --- | --- | ---: |
| XLM (native) | — | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | 7 |
| USDC (Circle testnet) | `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` | 7 |

### Wallet setup transactions

| Action | Transaction hash | Ledger |
| --- | --- | ---: |
| Add USDC trustline | `6ef114f8960ea1d76e1f680e87b83f14934b4061633e51b58af85077ba7f2508` | `6376824` |
| Swap XLM → USDC (`path-payment-strict-send`) | `b16f887cb80f84fd2a0b19bd08b7118d7a09829e6c072a936bd955eb0389619f` | `6376833` |

After setup, the wallet held approximately `107.68` testnet USDC and `9640` testnet XLM. That balance was sufficient to fund temporary source accounts and Soroban resource fees for the live runs.

## Asset verification

Report: [`docs/evidence/asset-verify.json`](evidence/asset-verify.json)

Command:

```bash
pnpm --silent cli asset verify --json
```

Measured result:

```json
{
  "verified": true,
  "assetCode": "USDC",
  "assetIssuer": "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  "assetContractId": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  "destinationContractId": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  "sep0011Asset": "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  "decimals": 7,
  "rpcCompatibility": {
    "rpcUrl": "https://soroban-testnet.stellar.org",
    "status": "healthy",
    "passphrase": "Test SDF Network ; September 2015",
    "protocolVersion": 30,
    "latestLedger": 6389924,
    "oldestLedger": 6268965,
    "ledgerRetentionWindow": 120960
  },
  "contract": {
    "assetContractId": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    "executableType": "contractExecutableStellarAsset",
    "isSac": true
  }
}
```

## 100-customer live USDC run — PASS

Report: [`docs/evidence/testnet-usdc-100.json`](evidence/testnet-usdc-100.json)

Result:

| Metric | Measured |
| --- | ---: |
| Customers created | 100 |
| Unique muxed IDs | 100 |
| Unique `W...` addresses | 100 |
| Valid transfers submitted | 100 |
| Valid transfers discovered | 100 |
| Valid transfers attributed | 100 |
| Duplicate events | 0 |
| Duplicate credits | 0 |
| Unmatched payments | 0 |
| Invalid/unsupported events rejected | 36 |
| Expected ledger credits | 100 |
| Actual ledger credits | 100 |
| Amount mismatches | 0 |
| Duplicate ledger entries | 0 |
| Webhooks delivered | 100 |
| Webhooks failed | 0 |
| Reconciliation | PASS (0 unresolved issues) |
| Assertions | 7 passed, 0 failed |

The 100 real SAC transfers landed in ledgers **`6389894`–`6389903`**. The full transaction list is in the JSON report. The first five transaction hashes are:

```text
7c120b1b3ec693a66259c10d68b9c9483ba80a19eaa3876d02877cebdec0405c
1331cfa59a16ade3f7b31de7ff08fa526895c1ab6b683939d8e65ba352dd4a03
c19059984177422883a1ce7ab6f8f561690e417e11b71bbd06a92743a8510705
96134fe27e146bc50de9a44b2cb404a3b5a6909b9f3e2ddbbfe2d66ca8c431cd
2e18782949e30f845323ef7751676d8d8c4a44c43dd116f2fe11732383b060f0
```

The run took approximately 89 seconds. Each transfer was a separate Soroban transaction, as required by Stellar Core's one-Soroban-operation-per-transaction rule.

`invalid_rejected: 36` counts unrelated or unsupported SAC events observed in the indexed ledger range. It does **not** mean 36 malformed inputs were synthesized for this run.

## 5-customer live USDC run — PASS

Report: [`docs/evidence/testnet-usdc-5.json`](evidence/testnet-usdc-5.json)

Result: 5 customers, 5 unique IDs/addresses, 5/5 valid transfers discovered and attributed, 5 ledger credits, 5 webhooks delivered, 0 amount mismatches, reconciliation passed. All transfers landed in ledger **`6389879`**.

Transaction hashes:

```text
65c941d7874cb8e586fa7b55dc096fbff0baedf1cf24b380cd0295fac05f8a43
29c51a838371b44d4530ba54af86a944da356ef5715ad3f086a394a7547a08bb
283ed64af07795569d0daae5b0c8c2fcc063f71363c75ea2b4d98ad40a3c4372
cd93dfa0e84db4dd06f4d40b7b3d2af14aef8ec45f0bd0785956a6e807adb353
068b2c95e7281303b0a6bec2efa437d52e8335a6081e94139114902e75d2f7d5
```

## 500-customer live USDC run — PASS

Report: [`docs/evidence/testnet-usdc-500.json`](evidence/testnet-usdc-500.json)

This is the largest live testnet run. It proves the testnet harness is not capped at 100 customers.

| Metric | Measured |
| --- | ---: |
| Customers created | 500 |
| Unique muxed IDs / `W...` addresses | 500 / 500 |
| Valid transfers submitted / discovered / attributed | 500 / 500 / 500 |
| Duplicate events / duplicate credits | 0 / 0 |
| Unmatched payments | 0 |
| Ledger credits | 500 |
| Amount mismatches / duplicate ledger entries | 0 / 0 |
| Webhooks delivered / failed | 500 / 0 |
| Reconciliation | PASS (0 unresolved issues) |
| Transfer ledgers | `6395169`–`6395193` |
| Duration | ~204 seconds |

First and last transaction hashes:

```text
dd81e44040922731656ebb0bbff47d66a46fa3783471e3be68786a6da4b9a17b
bc776c1a00d728fcc100e7c70ea69ad685a32162f0d65d0f43d8cd1c04e1154d
```

The run used 20 temporary source accounts (25 transfers per source) and 500 separate Soroban SAC transfer transactions. The source wallet balance changed from approximately `94.68 USDC / 9,434.29 XLM` to `42.67 USDC / 9,077.29 XLM` (about 52 USDC and 357 XLM spent on transfer amounts, account reserves, and Soroban fees).

`invalid_rejected: 88` counts unrelated or unsupported SAC events observed in the indexed ledger range, not synthetic malformed inputs.

## Real funded-wallet deposit run (20 wallets, 47 transactions) — PASS

Report: [`docs/evidence/real-wallets-20261223.json`](evidence/real-wallets-20261223.json)

Unlike the simulator-driven runs above, this run used 20 independent Stellar testnet wallets created with `Keypair.random()`. Each wallet was funded through friendbot with 10,000 XLM, given a USDC trustline, and swapped 5 XLM to ~10.55 USDC before depositing.

| Metric | Measured |
| --- | ---: |
| Independent wallets created and funded | 20 |
| Wallet trustline + XLM→USDC swap transactions | 40 |
| MUXFLOW customers created (muxed IDs `0`–`19`) | 20 |
| Unique `W...` deposit addresses | 20 |
| Real deposit transactions submitted | 47 |
| Valid customer deposits attributed | 45 |
| Unmatched max-uint64 deposit (no credit) | 1 |
| Non-muxed transfer ignored | 1 |
| Ledger credits | 45 |
| Total credited | `25.6172835 USDC` (`256172835` raw units) |
| Amount mismatches / duplicate credits | 0 / 0 |
| HMAC-signed webhooks delivered | 45 / 45 valid signatures |
| Reconciliation | PASS (0 unresolved issues) |
| Verification checks | 455 passed, 0 failed |
| Backup/restore | checksum verified; 20 tables, 566 rows restored |

Deposit mix:

- 20 × `1.0000000 USDC` primary deposits, one from each wallet to its customer.
- 20 × `0.2500000 USDC` secondary deposits, proving multiple payments per customer.
- 5 × `0.1234567 USDC` varied-amount deposits, proving exact integer accounting.
- 1 × `0.5000000 USDC` to a `W...` address with muxed ID `18446744073709551615` (uint64 max), which remained unmatched with no ledger credit.
- 1 × `0.5000000 USDC` non-muxed transfer to a `G...` address, which was ignored and created no payment.

The 47 deposit transactions landed in ledgers **`6395483`–`6395492`**. All 47 transaction hashes, 20 wallet public keys, 40 wallet setup transaction hashes, customer IDs, muxed IDs, and deposit addresses are recorded in [`evidence/real-wallets-20261223.json`](evidence/real-wallets-20261223.json). No wallet secret keys or webhook signing secrets are included.

Feature checks exercised by this run:

- customer creation, idempotent retry, pagination, detail, and deposit-address endpoints;
- W-address decode round-trip for every customer and the uint64 maximum;
- per-customer payment history and exact amount totals;
- payment detail and unmatched-payment filtering;
- HMAC-SHA256 webhook delivery and constant-time signature verification;
- read-only vs read-write API key permissions;
- reconciliation run/latest/issues;
- customer archive with permanent ID reservation (next customer received muxed ID `20`);
- database integrity verification and checksummed backup/restore.

## 1-customer live XLM run — PASS

Report: [`docs/evidence/testnet-xlm-1.json`](evidence/testnet-xlm-1.json)

Result: 1 customer, 1 unique ID/address, 1/1 valid native XLM SAC transfer discovered and attributed, 1 ledger credit, 1 webhook delivered, 0 amount mismatches, reconciliation passed. Transfer ledger: **`6389931`**.

Transaction hash:

```text
779b050109400bbe9ed7353bb19f8cdb7f106b06a33b5702e54d36786d7d669a
```

## Local deterministic and chaos runs — PASS

| Report | Customers | Valid payments | Duplicate events | Duplicate credits | Unmatched | Invalid rejected | Ledger credits | Webhooks | Assertions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| [`sim-100-local.json`](evidence/sim-100-local.json) | 100 | 300 | 30 | 0 | 10 | 30 | 300 | 300 | 111 passed, 0 failed |
| [`sim-chaos-100.json`](evidence/sim-chaos-100.json) | 100 | 300 | 30 | 0 | 10 | 30 | 300 | 300 | 111 passed, 0 failed |
| [`sim-1000-local.json`](evidence/sim-1000-local.json) | 1,000 | 3,000 | 30 | 0 | 10 | 30 | 3,000 | 3,000 | 1,011 passed, 0 failed |

The local scenario submits 370 inputs: 300 valid payments (three per customer), 30 duplicate event replays, 10 unknown muxed IDs, 10 non-muxed transfers, 10 wrong-asset events, and 10 malformed events. The oracle verifies every customer's exact credited amount independently of the attribution code.

The chaos run adds shuffled event order, duplicate replay after restart, and injected transient webhook failures. Recovery completes with zero duplicate credits and zero lost durable records.

## M5 harness live testnet run — PASS

Report: [`docs/evidence/sim-testnet-100.json`](evidence/sim-testnet-100.json)

The full `pnpm verify:m5` harness was run with `MUXFLOW_TESTNET_SECRET` set. Its
embedded live testnet gate (`A5.14-TESTNET`) created 100 customers, submitted 100
real native XLM SAC transfers, observed them through the production indexer, and
reconciled with zero unresolved issues.

| Metric | Measured |
| --- | ---: |
| Customers created | 100 |
| Unique muxed IDs / `W...` addresses | 100 / 100 |
| Valid transfers submitted / discovered / attributed | 100 / 100 / 100 |
| Duplicate credits | 0 |
| Ledger credits | 100 |
| Amount mismatches | 0 |
| Webhooks delivered / failed | 100 / 0 |
| Reconciliation | PASS (0 unresolved issues) |
| Transfer ledgers | `6394465`–`6394472` |

First transaction hash:

```text
908a23ed0862c31b696bc1a4f828456a5de74d0d4eafac62fbfa5efefef16102
```

The M5 report finished with **25 passed, 0 failed, 2 blocked (Docker runtime), 1
not tested (remote CI)**. The live testnet gate is a `PASS`; the overall report
status remains `BLOCKED` solely because the Docker daemon socket is inaccessible
in this environment.

## Historical blocked run

[`docs/evidence/testnet-simulation-blocked.json`](evidence/testnet-simulation-blocked.json) records an earlier 2026-12-21 attempt made before `MUXFLOW_TESTNET_SECRET` was configured. The report status is `BLOCKED` with the explicit reason, which demonstrates that testnet simulation never reports `PASS` without real submitted transfers and verified attribution. It is kept as historical evidence, not as a current failure.

The earlier `testnet-simulation-3.json` file was removed because it came from an older run and contained a misleading `invalid_rejected` count caused by scanning a much larger ledger range.

## Caveats and scope

- **No custom Soroban contract is deployed.** MUXFLOW integrates with protocol-native Stellar Asset Contracts. The verified path is SAC `transfer` to `W...` destinations. Do not claim a custom contract deployment.
- **SAC-only path.** `MUXFLOW_DESTINATION_CONTRACT_ID` must equal `MUXFLOW_ASSET_CONTRACT_ID`. Arbitrary Soroban contracts and non-`transfer` SAC events are unsupported.
- **Testnet only.** Mainnet assets and mainnet RPC were not exercised by these runs.
- **One Soroban operation per transaction.** Stellar Core enforces this. Each transfer is submitted as its own transaction. Temporary source-account creation and asset funding are batched into classic transactions of at most 100 operations, so the testnet harness supports larger customer counts; practical limits are the source wallet balance, RPC rate limits, and the bounded source-account pool.
- **Docker runtime `BLOCKED`.** Docker Compose syntax was validated, but runtime checks could not run in the build environment because the Docker daemon socket was inaccessible (`permission denied`). See [`m5-verification-report.json`](evidence/m5-verification-report.json).
- **RPC retention.** Live runs used the public testnet RPC. Operators must run the indexer continuously and configure an archive-capable RPC for history beyond the retention window.

## Reproducing the live runs

Never commit `MUXFLOW_TESTNET_SECRET`. Retrieve it at runtime:

```bash
export MUXFLOW_TESTNET_SECRET="$(stellar keys secret muxflow-testnet-20261222)"
```

Verify the asset:

```bash
export MUXFLOW_NETWORK=testnet
export MUXFLOW_NETWORK_PASSPHRASE="Test SDF Network ; September 2015"
export MUXFLOW_RPC_URL=https://soroban-testnet.stellar.org
export MUXFLOW_ASSET_CODE=USDC
export MUXFLOW_ASSET_ISSUER=GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
export MUXFLOW_ASSET_CONTRACT_ID=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
export MUXFLOW_DESTINATION_CONTRACT_ID=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
export MUXFLOW_ASSET_DECIMALS=7
export MUXFLOW_DATABASE_URL=postgres://muxflow:muxflow@127.0.0.1:5432/muxflow

pnpm --silent cli bootstrap --json
pnpm --silent cli asset verify --json
```

Run the 100-customer USDC testnet simulation:

```bash
MUXFLOW_TESTNET_ASSET=USDC \
pnpm --silent cli simulate --network testnet --customers 100 \
  --report-out docs/evidence/testnet-usdc-100.json
```

Run the 5-customer USDC testnet simulation:

```bash
MUXFLOW_TESTNET_ASSET=USDC \
pnpm --silent cli simulate --network testnet --customers 5 \
  --report-out docs/evidence/testnet-usdc-5.json
```

Run the 1-customer native XLM testnet simulation:

```bash
MUXFLOW_TESTNET_ASSET=XLM \
pnpm --silent cli simulate --network testnet --customers 1 \
  --report-out docs/evidence/testnet-xlm-1.json
```

Run the local deterministic and chaos simulations:

```bash
pnpm --silent cli simulate --customers 100 \
  --report-out docs/evidence/sim-100-local.json
pnpm --silent cli chaos --scenario all --customers 100 \
  --report-out docs/evidence/sim-chaos-100.json
```

For troubleshooting RPC timeouts, asset verification, sequence errors, fee errors, and expired history, see the [README troubleshooting section](../README.md#troubleshooting) and [OPERATIONS.md](OPERATIONS.md).
