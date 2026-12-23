# Stellar Compatibility

MUXFLOW is deliberately narrow. It supports **verified Stellar Asset Contract (SAC) transfers to muxed contract (`W...`) destinations**. It does not claim universal Soroban contract compatibility.

## Compatibility matrix

| Component | Supported | Verified evidence | Notes |
| --- | --- | --- | --- |
| Stellar Protocol | 30+ | Testnet `getNetwork` returned `protocolVersion: 30`; live transfer succeeded | Protocol 30 is required for CAP-84 W addresses |
| Network passphrase | Configured per network record | Testnet: `Test SDF Network ; September 2015` | Every event, customer, payment, and ledger entry is bound to network configuration |
| Address format | `W...` muxed contract destination | SEP-23 vectors and SDK 17.5.0 round-trip tests | Base `C...` and uint64 ID are stored separately |
| Underlying contract | Stellar Asset Contract | SAC spec `transfer(from: address, to: muxed_address, amount: i128)` | Not arbitrary Soroban contracts |
| Asset | Configured SAC allowlist | Native XLM SAC and Circle testnet USDC SAC verified on-chain; 100 real testnet USDC transfers attributed | Wrong asset contract events are rejected |
| Payment function | SAC `transfer` with `W...` destination | Real testnet transfers to `W...` destinations succeeded, including a 100-customer USDC run | `transfer_from`, arbitrary contract functions, and contract storage keys are unsupported |
| Transaction shape | Exactly one Soroban operation per transaction | Stellar Core `validateSorobanOpsConsistency`; 100 live transfers each used one operation | Multiple Soroban operations in one transaction are rejected by Stellar Core |
| Event variant | Muxed SAC transfer event with `to_muxed_id: scvU64` | Live raw XDR decoded from testnet | Non-muxed transfer is recorded as non-muxed/ignored for customer credit |
| Transaction finality | `getTransaction(txHash).status === "SUCCESS"` | SDK and RPC source verified | `getEvents` can include failed-transaction events |
| RPC retention | `getEvents` within retained window | Default stock window 120,960 ledgers (~7 days) | Local checkpoint below `oldestLedger` is an unrecoverable gap for that RPC |

## Supported payment path

MUXFLOW supports a payment when all of the following are true:

1. The emitting contract is in the configured asset allowlist for the network and `MUXFLOW_DESTINATION_CONTRACT_ID` equals `MUXFLOW_ASSET_CONTRACT_ID`.
2. The contract instance executable is `stellar_asset` (verified during configuration).
3. The event is a contract event with four topics:
   - `scvSymbol("transfer")`
   - `scvAddress(from)`
   - `scvAddress(to)` where `to` is the base `C...` contract ID
   - `scvString(sep0011_asset)` matching the configured asset identifier
4. The event data is an `scvMap` with:
   - `amount`: `scvI128`, positive and within the supported asset limits
   - `to_muxed_id`: `scvU64`
5. The event's transaction has `getTransaction(txHash).status === "SUCCESS"`.
6. The event is not a duplicate under `(network, contract_id, event_id)`.

## Explicitly unsupported paths

The following are rejected and recorded with a machine-readable reason:

- Any contract that is not a verified SAC.
- Any contract function whose destination parameter is a normal `Address` rather than `MuxedAddress`.
- `transfer_from`, `approve`, `mint`, `burn`, `clawback`, and arbitrary custom contract events as customer deposits.
- `mint` events carrying a muxed contract destination through issuer transfer semantics as a customer payment path. MUXFLOW credits only `transfer` events.
- Events with missing `to_muxed_id`, non-`scvU64` `to_muxed_id`, missing `sep0011_asset`, wrong asset string, invalid address types, negative or zero amount, malformed XDR, or unexpected topic counts.
- Failed transactions, even if their events appear in `getEvents`.
- Classic muxed accounts (`M...`) as MUXFLOW deposit destinations.
- Muxed contract addresses in contract storage keys (prohibited by CAP-84 and the host).
- RPC history outside the retained range, unless an archive-capable source is configured.

## Asset verification procedure

Before enabling an asset configuration, an operator or MUXFLOW configuration check must verify:

1. The network passphrase matches the RPC's `getNetwork().passphrase`.
2. The RPC reports protocol version 30 or later.
3. The configured asset contract exists and its instance executable is `stellar_asset`.
4. The contract metadata symbol/name/decimal match the configured asset.
5. The expected `sep0011_asset` string is `native` for XLM or `CODE:ISSUER` for a credit asset.
6. A W-address transfer path is supported by the configured SAC. The SAC spec declares `to: muxed_address`; a real testnet transfer was used to verify the installed SDK and RPC path.

Run the built-in verifier:

```bash
pnpm --silent cli asset verify --json
```

The command fails with `UNSUPPORTED_PAYMENT_PATH` if the destination contract differs from the asset contract or if the contract executable is not `contractExecutableStellarAsset` (`isSac: true`). It also fails on RPC network passphrase mismatch or protocol version below 30.

`MUXFLOW_DESTINATION_CONTRACT_ID` must equal `MUXFLOW_ASSET_CONTRACT_ID`. A SAC transfer event emits from the asset contract and must target a `W...` address derived from that same contract. MUXFLOW does not support a separate destination contract on the verified path.

For Stellar testnet USDC, the verified values are:

```text
code:       USDC
issuer:     GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
contract:   CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
sep0011:    USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
decimals:   7
```

The verified report is [`docs/evidence/asset-verify.json`](evidence/asset-verify.json): `verified: true`, `executableType: contractExecutableStellarAsset`, `isSac: true`, protocol 30, RPC `https://soroban-testnet.stellar.org`.

## Live testnet evidence

The verified path was exercised with real Stellar testnet transactions:

| Run | Result | Report |
| --- | --- | --- |
| 100-customer Circle testnet USDC | 100/100 attributed, 100 ledger credits, 0 mismatches, 100 webhooks, reconciliation passed | [`evidence/testnet-usdc-100.json`](evidence/testnet-usdc-100.json) |
| 5-customer Circle testnet USDC | 5/5 attributed, 5 ledger credits, 0 mismatches, reconciliation passed | [`evidence/testnet-usdc-5.json`](evidence/testnet-usdc-5.json) |
| 1-customer native XLM | 1/1 attributed, 1 ledger credit, 0 mismatches, reconciliation passed | [`evidence/testnet-xlm-1.json`](evidence/testnet-xlm-1.json) |

See [`TESTNET_EVIDENCE.md`](TESTNET_EVIDENCE.md) for wallet setup transactions, transfer hashes, ledger ranges, and reproduction commands.

## One Soroban operation per transaction

Stellar Core permits exactly one Soroban operation per transaction (`validateSorobanOpsConsistency`). Each SAC `transfer` to a `W...` destination must therefore be submitted in its own transaction with its own sequence number. This is a protocol/core constraint, not a MUXFLOW limitation. The testnet simulator uses a bounded pool of temporary source accounts to submit multiple single-operation transactions concurrently.

## Operational limitation

The default Stellar RPC event retention is approximately seven days. MUXFLOW cannot reconstruct events that its configured RPC has already discarded. Operators must:

- run the indexer continuously with durable checkpoints;
- monitor `oldestLedger` and indexer lag;
- alert when the checkpoint is older than `oldestLedger`;
- configure an archive-capable RPC or independent indexing source when history beyond the retention window is required.

