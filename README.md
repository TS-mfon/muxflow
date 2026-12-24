# MUXFLOW

![MUXFLOW — self-hosted Stellar payment attribution](assets/brand/muxflow-wordmark-1600.png)

**Self-hosted Stellar payment attribution and reconciliation infrastructure.**

One underlying Stellar contract. Up to 2^64 virtual deposit destinations. Deterministic, exactly-once payment attribution.

MUXFLOW is an open-source (Apache-2.0), developer-first infrastructure package — not a hosted platform, not a DApp, and not a custodial wallet. Install it on your own infrastructure, connect it to a Stellar RPC endpoint, create customers, issue `W...` muxed contract deposit addresses, and receive verified payment records backed by an append-only ledger and a read-only reconciliation engine.

Brand assets: [`assets/brand/`](assets/brand/) contains the PNG logo, square icon, transparent mark, wordmark, and editable SVG source.

## What MUXFLOW is — and is not

**It is:**

- A self-hosted payment attribution and reconciliation engine for Stellar Asset Contract (SAC) transfers.
- An address factory and customer registry for CAP-84 / SEP-23 `W...` muxed contract addresses.
- An indexer, event decoder, attribution engine, append-only accounting ledger, reconciliation engine, webhook engine, recovery toolkit, CLI, TypeScript SDK, and independent simulator.

**It is not:**

- A hosted service, cloud dependency, or telemetry product.
- A DApp, checkout UI, or wallet.
- A custodian: MUXFLOW never asks for, stores, or uses private keys, seed phrases, or signing credentials.
- A general-purpose Soroban indexer. It does not claim compatibility with arbitrary contracts or every Stellar asset.
- A payment processor that moves funds. MUXFLOW observes and attributes on-chain payments; it does not initiate payouts or hold balances.

## Protocol model

Stellar Protocol 30 / CAP-84 defines muxed contract addresses in the `W...` StrKey format. A `W...` address is **not** a separate wallet or contract. It is:

```text
W address payload (40 bytes)
├── 32 bytes: underlying contract ID (C...)
└──  8 bytes: unsigned 64-bit muxed ID (big-endian, 0 .. 2^64-1)
```

MUXFLOW stores the base contract and uint64 ID separately and enforces the protocol boundaries:

- TypeScript internals use `bigint`, never `number`, for muxed IDs.
- API/JSON values serialize IDs as decimal strings.
- PostgreSQL stores IDs as `NUMERIC(20, 0)` because `BIGINT` is signed and would truncate the upper half of the uint64 range.
- Allocations are atomic and monotonic per `(network, contract_id)` namespace. IDs are never reused; archiving a customer permanently reserves its destination.
- Amounts use exact integer arithmetic in the asset's smallest units; no floating-point arithmetic is used for money.
- Deduplication is by event identity `(network_id, contract_id, event_id)`, not by transaction hash, because one transaction can emit multiple relevant events.

**Important CAP-84 limitation:** CAP-84 does not make every Soroban contract accept `W...` destinations. A contract must use the appropriate `MuxedAddress` parameter type. MUXFLOW's verified path is the Stellar Asset Contract `transfer` function to a `W...` destination. `MUXFLOW_DESTINATION_CONTRACT_ID` must equal `MUXFLOW_ASSET_CONTRACT_ID`. See [docs/STELLAR_COMPATIBILITY.md](docs/STELLAR_COMPATIBILITY.md).

## Architecture

```text
                    ┌──────────────────────────────────────────────┐
                    │            Stellar RPC endpoint              │
                    │   (operator-run or independently selected)   │
                    └──────────────────────┬───────────────────────┘
                                           │ getEvents / getTransaction
                                           ▼
┌───────────────┐   HTTP    ┌──────────────────────────────┐
│  Your app /   │◄─────────►│  MUXFLOW API (Fastify)       │
│  SDK / CLI    │           │  customers, payments, hooks  │
└───────────────┘           └──────────────┬───────────────┘
                                           │
┌───────────────┐           ┌──────────────▼───────────────┐
│  MUXFLOW      │           │  MUXFLOW Indexer             │
│  Worker       │           │  decode → verify → attribute │
│  webhooks,    │           └──────────────┬───────────────┘
│  leases, jobs │                          │
└───────┬───────┘                          │
        │                                  │
        ▼                                  ▼
┌────────────────────────────────────────────────────────────┐
│              PostgreSQL (operator-controlled)              │
│ customers · destinations · chain_events · payments ·       │
│ ledger_entries · checkpoints · webhook_outbox · jobs       │
└────────────────────────────────────────────────────────────┘
```

The same topology as a Mermaid diagram, including the verification loop:

```mermaid
flowchart LR
    subgraph Operator["Operator-controlled infrastructure"]
        App["Your application / SDK / CLI"]
        API["MUXFLOW API"]
        IDX["MUXFLOW Indexer"]
        PE["Payment Engine"]
        W["MUXFLOW Worker"]
        DB[("PostgreSQL")]
    end

    RPC["Stellar RPC endpoint<br/>(operator-run or independently selected)"]
    Hook["Merchant webhook receiver"]

    App -->|"REST + API key"| API
    API --> DB
    RPC -->|"getEvents + getTransaction"| IDX
    IDX --> PE
    PE -->|"atomic event + payment + ledger + outbox"| DB
    DB --> W
    W -->|"HMAC-signed payment.confirmed"| Hook
    App -->|"read payments / reconciliation"| API
```

The indexer is the only component that needs outbound access to Stellar RPC. The API, indexer, and worker all use the same operator-owned PostgreSQL database. No MUXFLOW-controlled cloud service is in the path.

## Status and evidence

| Check | Status | Evidence |
| --- | --- | --- |
| Protocol 30+ RPC compatibility | PASS | `getNetwork` protocol 30, testnet `latestLedger` / `oldestLedger` recorded in `docs/evidence/asset-verify.json` |
| Verified testnet USDC SAC | PASS | [docs/evidence/asset-verify.json](docs/evidence/asset-verify.json) |
| 100-customer live testnet USDC attribution | PASS | [docs/evidence/testnet-usdc-100.json](docs/evidence/testnet-usdc-100.json) |
| 500-customer live testnet USDC attribution | PASS | [docs/evidence/testnet-usdc-500.json](docs/evidence/testnet-usdc-500.json) |
| 20 real funded wallets / 47 live testnet deposits | PASS | [docs/evidence/real-wallets-20261223.json](docs/evidence/real-wallets-20261223.json) |
| 100 real funded wallets / 212 live testnet deposits | PASS | [docs/evidence/real-wallets-100-20261223.json](docs/evidence/real-wallets-100-20261223.json) |
| 5-customer live testnet USDC attribution | PASS | [docs/evidence/testnet-usdc-5.json](docs/evidence/testnet-usdc-5.json) |
| 1-customer live testnet XLM attribution | PASS | [docs/evidence/testnet-xlm-1.json](docs/evidence/testnet-xlm-1.json) |
| 100-customer deterministic local simulation | PASS | [docs/evidence/sim-100-local.json](docs/evidence/sim-100-local.json) |
| 1,000-customer deterministic local simulation | PASS | [docs/evidence/sim-1000-local.json](docs/evidence/sim-1000-local.json) |
| Chaos / duplicate replay / restart recovery | PASS | [docs/evidence/sim-chaos-100.json](docs/evidence/sim-chaos-100.json) |
| M1–M4 verification harnesses | PASS | `docs/evidence/m1-verification-report.json` … `m4-verification-report.json` |
| M5 release harness | 25 passed, 0 failed, 2 Docker-blocked, 1 remote CI not tested | [docs/evidence/m5-verification-report.json](docs/evidence/m5-verification-report.json) |
| Remote GitHub Actions CI | Check the repository Actions tab | `.github/workflows/ci.yml` |

**Live testnet result (100 real USDC transfers):** 100 customers created, 100 unique muxed IDs and `W...` addresses, 100/100 valid transfers discovered and attributed to the exact customer, 100 append-only ledger credits, 100 webhooks delivered, 0 amount mismatches, 0 duplicate ledger entries, 0 duplicate credits, reconciliation passed with 0 unresolved issues. The full transaction list and ledger range are in [docs/evidence/testnet-usdc-100.json](docs/evidence/testnet-usdc-100.json) and summarized in [docs/TESTNET_EVIDENCE.md](docs/TESTNET_EVIDENCE.md).

**Largest live testnet result (500 real USDC transfers):** 500 customers created, 500 unique muxed IDs and `W...` addresses, 500/500 transfers submitted, discovered, and attributed to the exact customer, 500 ledger credits, 500 webhooks delivered, 0 amount mismatches, 0 duplicate credits, reconciliation passed. The 500 transactions landed in ledgers `6395169`–`6395193`. See [docs/evidence/testnet-usdc-500.json](docs/evidence/testnet-usdc-500.json).

**Real funded-wallet run (20 wallets, 47 transactions):** 20 independent Stellar testnet wallets were created, funded via friendbot with 10,000 XLM each, given USDC trustlines, and swapped 5 XLM → ~10.55 USDC each. They submitted 47 real transactions: 45 valid customer deposits (20 × 1 USDC, 20 × 0.25 USDC, 5 × 0.1234567 USDC), 1 deposit to an unallocated max-uint64 `W...` address (unmatched, no credit), and 1 non-muxed transfer (ignored). MUXFLOW attributed 45/45 valid deposits, posted 45 ledger credits totaling `25.6172835 USDC`, delivered 45 HMAC-signed webhooks, reconciled with 0 unresolved issues, and passed 455 verification checks. All wallet, customer, and transaction hashes are in [docs/evidence/real-wallets-20261223.json](docs/evidence/real-wallets-20261223.json).

**100-wallet funded deposition run (212 real testnet transactions):** 100 independent Stellar testnet keypairs were generated, funded through friendbot with 10,000 XLM each, given USDC trustlines, and swapped XLM → USDC. They submitted **212 real transactions** to the protocol-native Circle USDC SAC on Stellar testnet (`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`), landing in ledgers `6423412`–`6423484`:

| Mix | Count | Result |
| --- | ---: | --- |
| Primary 1.0000000 USDC deposits (one per customer) | 100 | Attributed |
| Secondary 0.2500000 USDC deposits (one per customer) | 100 | Attributed |
| Varied 0.1234567 USDC deposits (customers 001–010) | 10 | Attributed |
| Max-uint64 `18446744073709551615` `W...` destination (unallocated) | 1 | Unmatched, no credit |
| Non-muxed `G...` transfer | 1 | Ignored, no credit |
| **Total** | **212** | **210 attributed, 1 unmatched, 1 ignored** |

Measured outcome: 100 customers, 100 unique `W...` addresses, muxed IDs exactly `0..99` (allocated concurrently, therefore not sequential by customer number), 210 attributed payments, **210 ledger credits totaling `126.2345670 USDC`**, 210 HMAC-signed `payment.confirmed` webhooks delivered, 1 unmatched payment retained for investigation, 0 duplicate credits, 0 amount mismatches, 0 critical reconciliation issues, and **2,239/2,239 verification checks passed**. Archiving `customer_100` preserved its destination and payment history; the next customer received muxed ID `100`, proving IDs are never recycled. The full JSON evidence file, including every transaction hash, wallet public key, address, amount, ledger, and webhook verification, is [docs/evidence/real-wallets-100-20261223.json](docs/evidence/real-wallets-100-20261223.json). The 151 MB logical backup was restored into a fresh database with checksum verification and identical counts/totals.

### Judges’ proof: 100 real customer deposits

This section is written for reviewers who want to confirm that MUXFLOW does real work on Stellar. Every transaction below is a real Stellar **testnet** transaction, not a mocked result.

#### What happened, in plain English

1. **One contract, many virtual destinations.** MUXFLOW used the protocol-native Circle testnet USDC Stellar Asset Contract (`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`) as the single underlying contract.
2. **100 customers, 100 unique deposit addresses.** The API created `customer_001` through `customer_100`. Each customer received a unique uint64 muxed ID and a `W...` address that encodes the same contract ID plus that customer’s ID. The IDs are a permutation of `0..99` because creation was concurrent; they are unique and never reused.
3. **Real funded wallets paid real USDC.** 100 independent Stellar keypairs were created, funded with testnet XLM through friendbot, given a USDC trustline, and swapped XLM to USDC. Each wallet then submitted a real SAC `transfer` to its customer’s `W...` address.
4. **MUXFLOW observed the chain.** The indexer read the contract’s `transfer` events from Stellar RPC, decoded the event XDR, verified the transaction succeeded, extracted the contract address and `to_muxed_id`, and looked up the destination in its database.
5. **Attribution was atomic and exact.** For each valid customer deposit, MUXFLOW wrote one payment record, one append-only ledger credit, and one webhook outbox row in the same database transaction. The amount was stored as integer raw units (`10000000` = `1.0000000 USDC`), never as a floating-point number.
6. **Negative cases stayed negative.** A transfer to an unallocated max-uint64 `W...` address was stored as an unmatched payment with **no** customer credit. A non-muxed `G...` transfer was ignored and created no payment. Duplicate event delivery cannot create a second payment because event identity is unique at the database level.
7. **The books balanced.** Reconciliation compared on-chain events, payments, destination mappings, ledger entries, and webhook outbox rows. The run finished with 210 attributed customer payments, 210 ledger credits, 210 delivered HMAC-signed webhooks, 0 amount mismatches, 0 duplicate credits, 0 critical issues, and 1 unmatched payment retained for investigation.

#### How a judge can independently verify any row

Open any transaction hash in the Stellar testnet explorer:

```text
https://stellar.expert/explorer/testnet/tx/<transaction-hash>
```

Or query Stellar RPC directly. The response should show `status: SUCCESS`, the ledger number in the table, and a USDC SAC transfer event whose destination muxed ID matches the customer’s `Muxed ID`:

```bash
curl -sS https://soroban-testnet.stellar.org \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getTransaction","params":{"hash":"abeec3d3e90e6c9f6bbc8980fe696a1ab2a5987dc63d468e9a9477d0ce5f7c94"}}' \
  | jq '{status: .result.status, ledger: .result.ledger}'
```

The response for that example should include `"status": "SUCCESS"` and `"ledger": 6423412`.

#### All 100 primary customer deposits

Each row is the first `1.0000000 USDC` deposit for one customer. The `W...` address is the virtual destination MUXFLOW issued; the transaction hash is the real Stellar testnet transaction that paid it. The complete run also includes 100 secondary `0.2500000 USDC` deposits, 10 varied `0.1234567 USDC` deposits, 1 unmatched max-uint64 deposit, and 1 ignored non-muxed transfer. All 212 hashes are in [`docs/TESTNET_EVIDENCE.md`](docs/TESTNET_EVIDENCE.md) and [`docs/evidence/real-wallets-100-20261223.json`](docs/evidence/real-wallets-100-20261223.json).

| # | Customer | Muxed ID | W... deposit address | Amount (USDC) | Ledger | Transaction hash | MUXFLOW result |
| ---: | --- | ---: | --- | ---: | ---: | --- | --- |
| 1 | `customer_001` | `11` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAABPO4U` | 1.0000000 | 6423412 | `abeec3d3e90e6c9f6bbc8980fe696a1ab2a5987dc63d468e9a9477d0ce5f7c94` | Attributed |
| 2 | `customer_002` | `13` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAABUN2U` | 1.0000000 | 6423412 | `1fd976e635255209342f2438c28773368fd964b8c32db2a25a78197b5e7503ee` | Attributed |
| 3 | `customer_003` | `4` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAAQZDW` | 1.0000000 | 6423412 | `20ce10dcaed162507e3a3507cf7ebfe9d82a5f6d88e1fbd5883b622dd37f87af` | Attributed |
| 4 | `customer_004` | `8` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAABC7PU` | 1.0000000 | 6423415 | `9dcf0a26f38ead17e72ad278ff3e8df574ef7de4b90c4ab1aa75dd205c486b60` | Attributed |
| 5 | `customer_005` | `18` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAACLCUS` | 1.0000000 | 6423416 | `f89a860f62360ac20ad5696246f306e0822c2b9fe7bc9987239876bc575b65f0` | Attributed |
| 6 | `customer_006` | `3` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAAPKUW` | 1.0000000 | 6423416 | `3ae23814eea09db72f59714d154c0e23c41b94f67bf6f5c5fff84d184f930a07` | Attributed |
| 7 | `customer_007` | `0` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAAC3HW` | 1.0000000 | 6423418 | `6fb9a6052eb97b363de9647c215dfd5203c9c01902155f6717a0200cf454fe63` | Attributed |
| 8 | `customer_008` | `12` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAABQ5LU` | 1.0000000 | 6423419 | `29ae727e4cb23dbeb3c3880f733d48003ea781c4645e809d2413dbef197f6e78` | Attributed |
| 9 | `customer_009` | `2` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAAL2FW` | 1.0000000 | 6423419 | `34f18f4b5c630100bf3d9e20f2c540f76a69dce3f24a8430e923feca83945501` | Attributed |
| 10 | `customer_010` | `1` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAAGLWW` | 1.0000000 | 6423421 | `b8c01addc16b9b54d3c431ca0bab883a3f5c14b4f7519e6edeae979017ca88eb` | Attributed |
| 11 | `customer_011` | `7` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAA5IQW` | 1.0000000 | 6423422 | `68b1816055225b1a0d91b637c389029207b5a9238489826699327731b0edf9c0` | Attributed |
| 12 | `customer_012` | `17` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAACGTHS` | 1.0000000 | 6423422 | `0b400181c6eac24833eb1288735104f47745749a6d67284a2683fd726c2da564` | Attributed |
| 13 | `customer_013` | `5` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAAUJSW` | 1.0000000 | 6423424 | `a38b66d0bf915fb079ef3bae7181c4a8aaee3fec9e075a23956ed147ce935f62` | Attributed |
| 14 | `customer_014` | `14` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAABZ4JU` | 1.0000000 | 6423424 | `1043c1dd1e10bff0ea9b0e8ad7bae97d8fc0bd1df92d2bcea94966927c65f5c1` | Attributed |
| 15 | `customer_015` | `6` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAAZYBW` | 1.0000000 | 6423424 | `12c054521b4747a3e7c5e642885b6c544abf7356c23f06a7f4ed0131f99f17c5` | Attributed |
| 16 | `customer_016` | `19` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAACPSFS` | 1.0000000 | 6423426 | `0e7f830ab6a03e96ee1ac95128ddaab34d88833713aa99e5f54d3039f9811a1d` | Attributed |
| 17 | `customer_017` | `9` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAABGP6U` | 1.0000000 | 6423426 | `c454b206cfce3d291e11721de8e323a7742625af44085c4405a409b0b8f5b17e` | Attributed |
| 18 | `customer_018` | `10` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAABL6NU` | 1.0000000 | 6423426 | `c08ebfe7161d3fa5a256fa5f019ac216a8d24773deff7a2698478301be8c1e3c` | Attributed |
| 19 | `customer_019` | `16` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAACCDWS` | 1.0000000 | 6423428 | `0883b670ea0c3fe5b726b060d20bfbd5759d7029e2e48483782dcd3ea4221c52` | Attributed |
| 20 | `customer_020` | `31` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAD5UJQ` | 1.0000000 | 6423428 | `dfb4f67f763b8bac87ae733a9c11e1f5ad0ca783e173ceb59c1a2b9abffac9d2` | Attributed |
| 21 | `customer_021` | `20` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAACQBSS` | 1.0000000 | 6423428 | `83e93e32d0317f93138a5d47a4629faf21326355672a460a4e4c70d97f7bfafb` | Attributed |
| 22 | `customer_022` | `15` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAB5MYU` | 1.0000000 | 6423430 | `8e6cd2226dcc56e5f27ca4ae92ddc406b15ce4e10a56b94d157b6603869326b2` | Attributed |
| 23 | `customer_023` | `39` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAE4ZS6` | 1.0000000 | 6423430 | `8a99ea3230f8f8023d603e7c9279f2446e927846f1136e8bacf1bad3eb075b75` | Attributed |
| 24 | `customer_024` | `24` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAADCH6Q` | 1.0000000 | 6423430 | `b86546f33c122e28687a3adbb031a5481fd9da4cabbeafd432d195da4909fa76` | Attributed |
| 25 | `customer_025` | `25` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAADGXPQ` | 1.0000000 | 6423432 | `6bf0772311300d5f029e9fe0ddfa5892dcc7f61a3becf008d5950d77e5227779` | Attributed |
| 26 | `customer_026` | `22` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAACZAQS` | 1.0000000 | 6423432 | `3eb78631113543baf81a03d50efe992ece9a9f16a9d8f062826dcd94ef37acd0` | Attributed |
| 27 | `customer_027` | `30` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAADZEYQ` | 1.0000000 | 6423432 | `522da513bd7ce5e19f500fe19c5e01970d5d57885bb669069563f20a83bf23ee` | Attributed |
| 28 | `customer_028` | `33` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAEH2U6` | 1.0000000 | 6423434 | `5a9111ef81de7b5cf27b8db71b3b5fd9e592924086a5056d54fbddcdd52b8c97` | Attributed |
| 29 | `customer_029` | `21` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAACURDS` | 1.0000000 | 6423434 | `c557dfedd2470fa96ed448f5cf7d728515ff2ff77638c36cc6bc5f01cb533d2d` | Attributed |
| 30 | `customer_030` | `23` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAC5QBS` | 1.0000000 | 6423434 | `c168e80521e88f7c1d3c3ff484ccbbf0d1a6e8d598967509de613184f3e6d0c7` | Attributed |
| 31 | `customer_031` | `34` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAEKLH6` | 1.0000000 | 6423436 | `5aa564560fb0c62b2544525d500c8f6ab04c815e2989eb3daf01a89e77a3c3a4` | Attributed |
| 32 | `customer_032` | `26` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAADLG4Q` | 1.0000000 | 6423436 | `54dcda4b79504b5e194711914abdd9c912690862ba6d1072840b301ed0aa96cb` | Attributed |
| 33 | `customer_033` | `29` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAADUVLQ` | 1.0000000 | 6423436 | `b8f5bacc51c94c912f15fb6f168fed8db2fb2761a9b333c2bb10a91cbafdd4bf` | Attributed |
| 34 | `customer_034` | `27` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAADPWNQ` | 1.0000000 | 6423438 | `1f5419d85115569b6007bff2e95c9e3557864acc33800277de99a3d2480952fe` | Attributed |
| 35 | `customer_035` | `41` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAFH644` | 1.0000000 | 6423438 | `cf9ac06b1444ba6ea31b1e7d2c9b18f6fd90d65fac33a7aa75c22602db8b6c6a` | Attributed |
| 36 | `customer_036` | `28` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAADQF2Q` | 1.0000000 | 6423438 | `3abdff25f92071c6f06a4208e1e4f5fde222b3dd079f98bc551ca57beb59a484` | Attributed |
| 37 | `customer_037` | `40` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAFDON4` | 1.0000000 | 6423440 | `761ccb6f7e9f96fda7ebbb18b7b3e25149339eb43adf474582a5e38ececfede1` | Attributed |
| 38 | `customer_038` | `37` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAEVYQ6` | 1.0000000 | 6423440 | `3b6d0353dec9801e9ac2a5cf92edc61e41041d2a98d6274819444c6110ec09cc` | Attributed |
| 39 | `customer_039` | `32` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAEDKF6` | 1.0000000 | 6423440 | `a7111e776d5cbf00de841616ee9db14167eba6457618247fcba44dcb5600e1b9` | Attributed |
| 40 | `customer_040` | `56` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAHDW4Y` | 1.0000000 | 6423442 | `b03bfc920a27c58b590fc9801854c1af50c6b191d1615106b22512e8c46bf903` | Attributed |
| 41 | `customer_041` | `61` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAHVEJY` | 1.0000000 | 6423442 | `42f828c9f8890fa779b5be5b279634921e6a9d2929cc63ceea65a85c0ff5410b` | Attributed |
| 42 | `customer_042` | `36` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAERIB6` | 1.0000000 | 6423442 | `550a8ca6a33e126e521711cd30924dffd4261691ac798adb0a02664a30fd1eab` | Attributed |
| 43 | `customer_043` | `35` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAEO3W6` | 1.0000000 | 6423444 | `1768b24922d62b38edc533ba244c7ed6258e48f502c5e9edfadac02e6073d945` | Attributed |
| 44 | `customer_044` | `38` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAEYJD6` | 1.0000000 | 6423444 | `f5b2a7c43ad7805154a8c9d1f888e7f65daae9c55db27ba4b08fadbb710d3fa3` | Attributed |
| 45 | `customer_045` | `42` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAFKPP4` | 1.0000000 | 6423444 | `ffa3c900cd9ed4c720e679f21bde1b9c9f09ad6e318d5e1ae44e251e49980455` | Attributed |
| 46 | `customer_046` | `51` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAGODH2` | 1.0000000 | 6423446 | `e08f778e244bfc1111d35a3686921b006a805d67a37c0ca352e3fd44526eb5cd` | Attributed |
| 47 | `customer_047` | `52` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAGRQQ2` | 1.0000000 | 6423446 | `3d7a0586e577a81648f66fd9e7354b4eee8945197dab5ef93f76db16987c8c73` | Attributed |
| 48 | `customer_048` | `43` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAFO764` | 1.0000000 | 6423446 | `907cd1054933d822c562972b316c4663749ad0aac7c6738d5a5b7c33844b841e` | Attributed |
| 49 | `customer_049` | `44` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAFRMJ4` | 1.0000000 | 6423448 | `220f51bdbfe74b3fde0695db6b57344a24e5d27f2ccb5f280010a9f279b07b65` | Attributed |
| 50 | `customer_050` | `45` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAFV4Y4` | 1.0000000 | 6423448 | `0aa85954c8524b69d3c91118c4d7bbbb63ae4c29ae8ddded808c3a1f27ad272a` | Attributed |
| 51 | `customer_051` | `47` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAF4524` | 1.0000000 | 6423448 | `d6b829f776432f3f931f3f4236708f776d64bf3bdad3c123d62195be21aef8d4` | Attributed |
| 52 | `customer_052` | `46` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAFYNL4` | 1.0000000 | 6423450 | `368deeb0ddb8598de39d9f044fff7ef08278e6dccfebba6d9982fd5b8fc1ca4b` | Attributed |
| 53 | `customer_053` | `49` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAGHCF2` | 1.0000000 | 6423450 | `59e397c833bc70ba8923c8d40839651343370a66983cd8837ab08f96f9f07795` | Attributed |
| 54 | `customer_054` | `65` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAIFJSG` | 1.0000000 | 6423450 | `2ba02495c8e610a9f7324fd380a69129402d9ae21da070647ef3354fbd7456c1` | Attributed |
| 55 | `customer_055` | `48` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAGDSU2` | 1.0000000 | 6423452 | `c103eb3bfbc17bb2b1738871c52d2fd52a0503d9f82d772dd659fe0a39c617f3` | Attributed |
| 56 | `customer_056` | `50` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAGKTW2` | 1.0000000 | 6423452 | `76aabbf9965769bd9c35dfb7eb36cfe7431990365a19519dc92e97b2dc81cbbb` | Attributed |
| 57 | `customer_057` | `59` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAHOHPY` | 1.0000000 | 6423452 | `bffb624eef28e3ce1f240b6931803ba74fb7f66df7d5cb3f67ee3990ff51714d` | Attributed |
| 58 | `customer_058` | `55` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAG4BD2` | 1.0000000 | 6423454 | `a32ef16d387fc357b7f115a195a6acb6d65cbb74d32d9d3f4c624a90aed7a5a7` | Attributed |
| 59 | `customer_059` | `68` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAIT3HG` | 1.0000000 | 6423454 | `f2cce268f59a8a05d54d3dfefb3261f559dfa4fb5aa3d7ba482183fe860b0d9c` | Attributed |
| 60 | `customer_060` | `54` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAGYRS2` | 1.0000000 | 6423454 | `9b6ab96e1c69feda0d4bcca8a0ea7e835780b6e9a2580e4950756c35a1b2420f` | Attributed |
| 61 | `customer_061` | `53` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAGVAB2` | 1.0000000 | 6423456 | `e53094fa2e029151efd485265b7a25f05e8b09c15b46be3106d36ac192e14df5` | Attributed |
| 62 | `customer_062` | `67` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAIMIQG` | 1.0000000 | 6423456 | `041df3fb1393d8f330a71b5a71c73c5deb17375e1a87263e48cc3dcddc4e7d43` | Attributed |
| 63 | `customer_063` | `64` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAIBZDG` | 1.0000000 | 6423456 | `911ac777e319e7af6fb582bf019d103cea1652c2676e1e77cdef74fa1f08a36b` | Attributed |
| 64 | `customer_064` | `76` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAJT7PE` | 1.0000000 | 6423458 | `27d2858d109d2976e0af608244d2933c16b1b9534e2b31763e5ebaf28f63a0ea` | Attributed |
| 65 | `customer_065` | `57` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAHHGNY` | 1.0000000 | 6423458 | `faf317dd3ea0783b9f978d5b1068152804384a0325a19d86df828bf3672b1938` | Attributed |
| 66 | `customer_066` | `58` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAHKX6Y` | 1.0000000 | 6423458 | `a305eda350bf91d0ba736426522430efffa4c27ea5923124c4ca8e9975e62233` | Attributed |
| 67 | `customer_067` | `63` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAH4FLY` | 1.0000000 | 6423460 | `b118a902ebb005bff6e0f0f9a611252fb298c61bd9f7da4c4bbf988ed2e65652` | Attributed |
| 68 | `customer_068` | `71` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAI6KUG` | 1.0000000 | 6423460 | `5c10524ed5424a9184cc26e302e55fda64b5407b2fd3f1268c223ee69a94c965` | Attributed |
| 69 | `customer_069` | `60` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAHRUYY` | 1.0000000 | 6423461 | `f40d81db378f08c71222d2122cfccf8618f91ffef2fd29506b08605a22464b12` | Attributed |
| 70 | `customer_070` | `62` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAHYV2Y` | 1.0000000 | 6423462 | `f4e6c126dcd624da5fc425fa451038501b794dd7a1b536f0ab1fd02fd5ec4da2` | Attributed |
| 71 | `customer_071` | `69` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAIXLWG` | 1.0000000 | 6423462 | `0a2142a951bbd80e696027295bb01758755f89e732179d06cb4837e4a19bdbb5` | Attributed |
| 72 | `customer_072` | `77` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAJXP6E` | 1.0000000 | 6423463 | `f9bcf60ac9475fad2c3fd3364165b522d62fc6d2fcfdc736c372a3de28f9fb6f` | Attributed |
| 73 | `customer_073` | `81` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAKFRDC` | 1.0000000 | 6423464 | `0dc7209d143d909604618e7473b5300944ef64a76fd14b49a81c478ec93ba66f` | Attributed |
| 74 | `customer_074` | `66` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAIIYBG` | 1.0000000 | 6423464 | `037ec74d7f83689a4aef099a0693d3601f89be6a387ef8090450920332d28634` | Attributed |
| 75 | `customer_075` | `80` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAKBBSC` | 1.0000000 | 6423465 | `84895d860008b451d36352e2fd64ed1200dbdb69cb345bbddb106068ddbc2dcd` | Attributed |
| 76 | `customer_076` | `74` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAJI4JE` | 1.0000000 | 6423466 | `6aede30aab8899886c64f1a2c9d2f33a90acd803b6e76916541c4823317bbfd4` | Attributed |
| 77 | `customer_077` | `75` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAJMMYE` | 1.0000000 | 6423466 | `cd6d1d8edb5557d86d1c189ab3b1f5806e74232032a69f0cf6cdf3d53564ab25` | Attributed |
| 78 | `customer_078` | `70` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAI22FG` | 1.0000000 | 6423467 | `ad5739267dbfcfca8833fa914a0916cbd3ca5c45299a72d68b7cf902ce2dab9a` | Attributed |
| 79 | `customer_079` | `73` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAJFN2E` | 1.0000000 | 6423469 | `959ccc8cf9fe1bc02a8c74de7a97eddca5b77110de0e9c538ee3539773ef0de5` | Attributed |
| 80 | `customer_080` | `72` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAJB5LE` | 1.0000000 | 6423469 | `9b1d4539c2ff30e259fbd6ae31a5715c4fe0f35283c223ad03f3df0263e1ac99` | Attributed |
| 81 | `customer_081` | `95` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAL6WNA` | 1.0000000 | 6423469 | `97bfbda36b39a59c4704e8361d878a416bb743f67f54195f480d999428737378` | Attributed |
| 82 | `customer_082` | `78` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAJ26NE` | 1.0000000 | 6423471 | `2339817ba091e14f8a51ee2851dde6062900b8b98c55bcebed98a91be554d708` | Attributed |
| 83 | `customer_083` | `86` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAK2CUC` | 1.0000000 | 6423471 | `df994b78d5da30f88396fd52d884adc6a4cc9a497da826f0ad00e6276834e8d3` | Attributed |
| 84 | `customer_084` | `83` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAKMQBC` | 1.0000000 | 6423471 | `48f577d48efc8fd7367db12ff3148bee38a48118c36e6e60024ea228494bc001` | Attributed |
| 85 | `customer_085` | `85` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAKXTHC` | 1.0000000 | 6423473 | `73e7921b1a9a9974cee4ca2d1ce01f0ed15d5581f2b3b757d83a68a0bc27e732` | Attributed |
| 86 | `customer_086` | `90` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAALIEYA` | 1.0000000 | 6423473 | `c0722a7a4091a763d7cd84794c796296d9c23f4f6afd50d324db293381c15f36` | Attributed |
| 87 | `customer_087` | `89` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAALFVLA` | 1.0000000 | 6423473 | `c501cf07a09b544ffc5fecc23aecf5ff147de17e7a70122deda34662129252ec` | Attributed |
| 88 | `customer_088` | `79` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAJ6O4E` | 1.0000000 | 6423475 | `26a3610f4782de06ac7471823a14881024870e09c381d14b0c562b8d31f75748` | Attributed |
| 89 | `customer_089` | `82` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAKIAQC` | 1.0000000 | 6423475 | `45021c164e3e89f61d38706d48518cfd5fd1cfbfebb3a8dfb2098af0e1e26b18` | Attributed |
| 90 | `customer_090` | `88` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAALBF2A` | 1.0000000 | 6423475 | `bbe1404b5cf47e6b828218f8effb8b644f5927d1a4ec45b32ef2745b7207fcf6` | Attributed |
| 91 | `customer_091` | `87` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAK6SFC` | 1.0000000 | 6423477 | `5ff00edd19ecb589c70782e5d0f2def211cfce4a926e0bb3506d1fd1a65776c8` | Attributed |
| 92 | `customer_092` | `84` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAKTDWC` | 1.0000000 | 6423478 | `0a564a8f42b71fff515fb79413d33e6454fa6f21cb0f7f67b8f480eda009ad53` | Attributed |
| 93 | `customer_093` | `94` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAL2G4A` | 1.0000000 | 6423478 | `cebb0cc400eaf439722556c4ad8ed49f8a31aa3f438555533f2ac60404304e80` | Attributed |
| 94 | `customer_094` | `91` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAALMUJA` | 1.0000000 | 6423479 | `0d3c2b6fd6819d279aba7a25af7e5222c9ed069bd9ec346700bd636f0384449c` | Attributed |
| 95 | `customer_095` | `96` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAMAIBO` | 1.0000000 | 6423480 | `152f97f1f9be0c133799a51c3af01fac5f93de9a98edc5bebbd75a945a14e5c2` | Attributed |
| 96 | `customer_096` | `92` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAALTH6A` | 1.0000000 | 6423480 | `e807680b5323774af42e89e316212dcf84657e8f1aac338a5649d80560085c12` | Attributed |
| 97 | `customer_097` | `97` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAMEYQO` | 1.0000000 | 6423481 | `172a17e0e930af01f9629c462af781ddab27bb3ea4e0315054560efd50aaa7f1` | Attributed |
| 98 | `customer_098` | `98` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAMJJDO` | 1.0000000 | 6423482 | `936de05fc15ed63938e8ad9dcca5f0b09e1c85035bb470b8389df59d957926af` | Attributed |
| 99 | `customer_099` | `99` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAAMNZSO` | 1.0000000 | 6423482 | `c28a11b94de4d1bcd14b2384abf4593192837ef08a8743cd248d7a610ab28898` | Attributed |
| 100 | `customer_100` | `93` | `WBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQCAAAAAAAAAAALXXPA` | 1.0000000 | 6423483 | `4f6bb7f9bff576bfad4e6c9034b265fe009c7f16256a81c5326b55f1c9751e8c` | Attributed |


**Scale:** there is no hardcoded customer-count cap. The testnet harness batches temporary source-account creation/funding at Stellar's protocol limit of 100 operations per classic transaction, and the local simulator handles 1,000 customers / 3,000 valid payments with 1,011 passing assertions. The M1 harness independently verifies 10,000 unique allocations.

**Docker note:** `docker compose --env-file .env.example config -q` passes. Runtime Docker checks (`docker version`, Compose build/up, container restart persistence) are recorded as `BLOCKED` in this environment because the Docker daemon is not accessible. Do not treat the Compose file as runtime-verified until you run it on a host with Docker access.

## Prerequisites

- Node.js 22 or newer (verified with Node 26.13.1)
- pnpm 10.34.10
- PostgreSQL 17 (or Docker Compose, which provides PostgreSQL 17.6)
- A Stellar RPC endpoint supporting Protocol 30+ (`getHealth`, `getNetwork`, `getEvents`, `getTransaction`)
- Optional: Stellar CLI 30.x for testnet wallet setup and manual payments

## Quick start — Docker Compose

```bash
git clone https://github.com/TS-mfon/muxflow.git
cd muxflow
cp .env.example .env
# Edit .env:
#   MUXFLOW_ENCRYPTION_KEY is required for webhooks: openssl rand -hex 32
#   Verify the asset contract values in .env.example before using them.
docker compose up -d
docker compose ps
curl -sS http://localhost:3000/health
curl -sS http://localhost:3000/ready
```

Compose starts `postgres`, runs the one-shot `migrate` service, then starts `api`, `indexer`, and `worker`. The API listens on `http://localhost:3000` by default. PostgreSQL is bound to `127.0.0.1` by default. Containers run as the non-root `node` user with `no-new-privileges:true`.

Run the optional simulator profile:

```bash
docker compose --profile simulator run --rm simulator
```

Stop without deleting data:

```bash
docker compose down
```

Delete the volume only when intentionally starting over:

```bash
docker compose down -v
```

## Quick start — from source

### 1. Clone, install, and build

```bash
git clone https://github.com/TS-mfon/muxflow.git
cd muxflow
pnpm install --frozen-lockfile
pnpm build
```

### 2. Start PostgreSQL and configure `.env`

Use any PostgreSQL 17 instance you control. For a local database:

```bash
createdb muxflow
```

Copy the baseline configuration and edit it:

```bash
cp .env.example .env
```

Generate a stable 32-byte webhook encryption key:

```bash
openssl rand -hex 32
# Paste the result into MUXFLOW_ENCRYPTION_KEY in .env
```

The verified Stellar testnet USDC configuration is already the default in `.env.example`:

```dotenv
MUXFLOW_NETWORK=testnet
MUXFLOW_NETWORK_PASSPHRASE=Test SDF Network ; September 2015
MUXFLOW_RPC_URL=https://soroban-testnet.stellar.org
MUXFLOW_RPC_TIMEOUT_MS=15000
MUXFLOW_RPC_ALLOW_HTTP=false
MUXFLOW_ASSET_CODE=USDC
MUXFLOW_ASSET_ISSUER=GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
MUXFLOW_ASSET_CONTRACT_ID=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
MUXFLOW_DESTINATION_CONTRACT_ID=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
MUXFLOW_ASSET_DECIMALS=7
MUXFLOW_DATABASE_URL=postgres://muxflow:muxflow@127.0.0.1:5432/muxflow
```

For native XLM on testnet, use:

```dotenv
MUXFLOW_ASSET_CODE=XLM
MUXFLOW_ASSET_ISSUER=
MUXFLOW_ASSET_CONTRACT_ID=CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC
MUXFLOW_DESTINATION_CONTRACT_ID=CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC
MUXFLOW_ASSET_DECIMALS=7
```

Never guess a contract ID. Verify it against the network before creating customer addresses.

### 3. Apply migrations and verify the asset

```bash
pnpm migrate
pnpm --silent cli bootstrap --json
pnpm --silent cli asset verify --json
```

`pnpm migrate` loads `.env` and applies every SQL migration. `bootstrap` upserts the network, asset, and destination configuration. `asset verify` checks:

- the RPC passphrase matches `MUXFLOW_NETWORK_PASSPHRASE`;
- the RPC protocol version is 30 or newer;
- the configured contract exists and its executable is `stellar_asset`;
- `MUXFLOW_DESTINATION_CONTRACT_ID` equals `MUXFLOW_ASSET_CONTRACT_ID`.

Do not continue if `asset verify` fails. See [docs/STELLAR_COMPATIBILITY.md](docs/STELLAR_COMPATIBILITY.md).

### 4. Start the services

In three terminals (all load `.env` automatically):

```bash
# Terminal 1 — REST API
pnpm start

# Terminal 2 — Stellar RPC indexer
pnpm indexer

# Terminal 3 — webhook/reconciliation worker
pnpm worker
```

Or supervise the three built services with one command:

```bash
pnpm cli up
```

`pnpm cli up` expects `pnpm build` to have run and does not start PostgreSQL or run migrations.

Check health and readiness:

```bash
curl -sS http://localhost:3000/health
curl -sS http://localhost:3000/ready
```

`/health` checks PostgreSQL. `/ready` checks the database, runtime configuration, and checkpoint gaps. An HTTP 200 from a process alone is not treated as proof of progress.

### 5. Create an API key and a customer

```bash
pnpm --silent cli keys create local-dev --permissions read,write --json
```

Store the returned `apiKey` securely — it is printed once. Then:

```bash
pnpm --silent cli customer create customer_001 \
  --idempotency-key create-customer-001 \
  --json
```

The response includes the customer's internal UUID and destination:

```json
{
  "id": "uuid",
  "externalId": "customer_001",
  "destination": {
    "networkId": "testnet",
    "contractId": "C...",
    "muxedId": "0",
    "depositAddress": "W...",
    "status": "active"
  }
}
```

Use `depositAddress` as the customer's virtual deposit destination. Send the customer a payment through a verified SAC `transfer` to that `W...` address.

### 6. Inspect payments, reconcile, and verify

```bash
pnpm --silent cli customer list --limit 100 --json
pnpm --silent cli payments list --json
pnpm --silent cli payments list --attribution unmatched --json
pnpm --silent cli reconcile --json
pnpm --silent cli verify --json
```

- `payments list` shows payment, attribution, accounting, and webhook statuses.
- Unknown muxed IDs remain `unmatched` with no ledger credit; they are never auto-assigned.
- `reconcile` is read-only and exits non-zero when unresolved issues exist.
- `verify` runs database integrity invariants.

## Using the API and SDK

Create a customer with curl:

```bash
curl -sS -X POST http://localhost:3000/v1/customers \
  -H "Authorization: Bearer $MUXFLOW_API_KEY" \
  -H "Idempotency-Key: customer-001-create" \
  -H "content-type: application/json" \
  -d '{"externalId":"customer_001"}'
```

List payments for that customer:

```bash
curl -sS "http://localhost:3000/v1/payments?customerId=$CUSTOMER_ID&limit=100" \
  -H "Authorization: Bearer $MUXFLOW_API_KEY"
```

TypeScript SDK:

```ts
import { MuxFlow } from "@muxflow/sdk";

const mux = new MuxFlow({
  serverUrl: "http://localhost:3000",
  apiKey: process.env.MUXFLOW_API_KEY!,
});

const customer = await mux.customers.create({
  externalId: "customer_001",
  idempotencyKey: "customer-001-create",
});

console.log(customer.destination.depositAddress); // W...
console.log(customer.destination.muxedId);        // decimal string

const payments = await mux.payments.list({ customerId: customer.id });
const report = await mux.reconciliation.latest();
```

See [docs/INTEGRATION_GUIDE.md](docs/INTEGRATION_GUIDE.md) for the full integration flow, webhook signature verification, and production checklist.

## Sending a payment to a `W...` destination

A payment must be a verified SAC `transfer` whose destination is the `W...` address. On Stellar, a `W...` destination is a `MuxedAddress`; a contract that takes a normal `Address` will not accept it. The verified path is:

```text
SAC contract: transfer(from: address, to: muxed_address, amount: i128)
Event data:   { amount: i128, to_muxed_id: u64 }
```

The sender's transaction must:

1. Use the configured asset's SAC contract (for example the Circle testnet USDC SAC).
2. Use the `W...` deposit address as the destination.
3. Succeed on-chain. MUXFLOW verifies `getTransaction(txHash).status === "SUCCESS"` before crediting.
4. Be sent as its own Soroban operation. Stellar Core permits exactly one Soroban operation per transaction (`validateSorobanOpsConsistency`).
5. Have enough XLM for the Soroban resource fee (observed around 0.5 XLM per SAC transfer on testnet) in addition to account and trustline reserves.

Example with `@stellar/stellar-sdk` 17.5.0 (the same call the testnet simulator uses):

```ts
import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";

const server = new rpc.Server("https://soroban-testnet.stellar.org");
const source = Keypair.fromSecret(process.env.TESTNET_SECRET!);
const account = await server.getAccount(source.publicKey());
const asset = new Asset(
  "USDC",
  "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
);

const tx = new TransactionBuilder(new Account(source.publicKey(), account.sequenceNumber()), {
  fee: BASE_FEE,
  networkPassphrase: "Test SDF Network ; September 2015",
})
  .setTimeout(120)
  .addSacTransferOperation(
    customer.destination.depositAddress, // W...
    asset,
    1_000_000n, // raw units: 0.1 USDC with 7 decimals
  )
  .build();

tx.sign(source);
const result = await server.sendTransaction(tx);
console.log(result.hash);
```

The exact transaction shape is verified by the live testnet runs in [docs/evidence/testnet-usdc-100.json](docs/evidence/testnet-usdc-100.json). Never send to a `W...` address with a classic payment operation or an arbitrary contract function; those paths are not supported.

## Independent verification and simulation

The simulator is a standalone application, not a UI mock. It calls the same production decoder, attribution engine, ledger, webhook service/worker, reconciliation engine, and PostgreSQL schema as the service. Only the blockchain event source is replaceable in local mode.

```bash
# Deterministic local 100-customer run (370 inputs, 300 valid payments)
pnpm --silent cli simulate --customers 100 \
  --report-out docs/evidence/sim-100-local.json

# Fault injection: shuffled order, duplicate replay, restart, webhook failures
pnpm --silent cli chaos --scenario all --customers 100 \
  --report-out docs/evidence/sim-chaos-100.json

# Read-only reconciliation and database integrity
pnpm --silent cli reconcile --json
pnpm --silent cli verify --json

# Replay a retained ledger range without advancing the checkpoint
pnpm --silent cli replay --from-ledger 100000 --to-ledger 100100 --json
```

The local scenario expects:

| Input | Count | Expected outcome |
| --- | ---: | --- |
| Customer 001–100, payment 1 | 100 | 100 attributed |
| Customer 001–100, payment 2 | 100 | 100 attributed |
| Customer 001–100, payment 3 | 100 | 100 attributed |
| Duplicate event replay | 30 | 0 new payments / credits |
| Unknown muxed IDs | 10 | 10 unmatched, 0 credits |
| Non-muxed transfers | 10 | ignored, 0 credits |
| Incorrect asset events | 10 | rejected, 0 credits |
| Malformed events | 10 | rejected, 0 credits |
| **Total inputs** | **370** | **300 valid payments, 0 incorrect credits** |

The oracle independently computes each customer's expected amount and verifies every individual customer total, not just the aggregate.

## Live Stellar testnet simulation

Testnet mode submits real Stellar transactions to the generated `W...` addresses and observes them through the real indexer.

Prerequisites:

- A funded testnet account with `MUXFLOW_TESTNET_SECRET` set in `.env` (never commit it).
- For USDC: a USDC trustline and a positive testnet USDC balance on the source account.
- Enough XLM for Soroban resource fees and temporary source-account funding.
- A Protocol 30+ testnet RPC (`MUXFLOW_TESTNET_RPC_URL`).

Run:

```bash
# Native XLM
MUXFLOW_TESTNET_ASSET=XLM \
pnpm --silent cli simulate --network testnet --customers 1 \
  --report-out docs/evidence/testnet-xlm-1.json

# Circle testnet USDC
MUXFLOW_TESTNET_ASSET=USDC \
pnpm --silent cli simulate --network testnet --customers 100 \
  --report-out docs/evidence/testnet-usdc-100.json
```

The simulator uses a bounded pool of temporary source accounts (`MUXFLOW_TESTNET_CONCURRENCY`, default 20, capped at 50) and submits one SAC transfer per transaction. If the secret is missing, the account is unfunded, the trustline is absent, or the RPC is unreachable, the report status is `BLOCKED` — never `PASS`.

See [docs/TESTNET_EVIDENCE.md](docs/TESTNET_EVIDENCE.md) for the exact wallet setup, transaction hashes, ledger ranges, and full results.

## Testnet wallet setup (optional, for reproducing live evidence)

The verified testnet wallet used for the evidence is public-only in this repository. To create your own:

```bash
stellar keys generate muxflow-testnet --network testnet --fund
stellar keys address muxflow-testnet
```

Add a USDC trustline for Circle testnet USDC (`GBBD47IF...`):

```bash
stellar tx new change-trust \
  --source-account muxflow-testnet \
  --network testnet \
  --line "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"
```

Swap some testnet XLM to USDC with a strict-send path payment, or obtain testnet USDC from a faucet:

```bash
stellar tx new path-payment-strict-send \
  --source-account muxflow-testnet \
  --network testnet \
  --send-asset native \
  --send-amount 100000000 \
  --destination "$(stellar keys address muxflow-testnet)" \
  --dest-asset "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" \
  --dest-min 1000000
```

Then export the secret only in your shell:

```bash
export MUXFLOW_TESTNET_SECRET="$(stellar keys secret muxflow-testnet)"
```

Never write the secret into `.env.example`, documentation, git history, or logs.

## Supported and unsupported payment paths

**Supported:** a verified Stellar Asset Contract `transfer` with:

- the configured asset contract as emitter;
- four topics: `transfer`, source address, destination base contract, configured SEP-11 asset string;
- event data containing a positive `i128` `amount` and `scvU64` `to_muxed_id`;
- a successful source transaction (`getTransaction.status === "SUCCESS"`);
- a unique event identity under `(network_id, contract_id, event_id)`.

**Explicitly unsupported (rejected or ignored with a recorded reason):**

- arbitrary Soroban contracts, or any contract that takes a normal `Address` instead of `MuxedAddress`;
- `transfer_from`, `approve`, `mint`, `burn`, `clawback`, and non-`transfer` SAC events as customer deposits;
- classic muxed accounts (`M...`);
- missing/non-`scvU64` `to_muxed_id`, wrong asset string, invalid amount, malformed XDR, unexpected topic counts;
- failed transactions, even when their events appear in `getEvents`;
- muxed contract addresses in contract storage keys (prohibited by CAP-84);
- history outside the RPC's retained range, unless an archive-capable RPC is configured.

See [docs/STELLAR_COMPATIBILITY.md](docs/STELLAR_COMPATIBILITY.md) for the full matrix and asset-verification procedure.

## Self-hosting guarantees

MUXFLOW does not require a MUXFLOW account, MUXFLOW API key, MUXFLOW-hosted database, Redis, webhook relay, or telemetry service. Customer records, payment records, ledger entries, checkpoints, and webhook deliveries stay in the operator's PostgreSQL database. Webhooks are delivered directly from the operator's infrastructure.

The only external dependency is the Stellar RPC endpoint you configure. It can be an operator-run RPC node or an independently selected RPC provider. MUXFLOW does not require access to a customer's wallet or custody credentials.

## Testing

```bash
pnpm build
pnpm typecheck
pnpm test                  # full Vitest suite
pnpm test:unit
pnpm test:integration
pnpm test:adversarial
pnpm test:chaos
pnpm test:load
pnpm test:e2e

# Milestone verification harnesses (write evidence under docs/evidence/)
export MUXFLOW_TEST_ADMIN_DATABASE_URL=postgres://muxflow:muxflow@127.0.0.1:5432/postgres
export MUXFLOW_SIM_ADMIN_DATABASE_URL=postgres://muxflow:muxflow@127.0.0.1:5432/postgres
pnpm verify:m1
pnpm verify:m2
pnpm verify:m3
pnpm verify:m4
pnpm verify:m5
```

Milestone harnesses record `PASS`, `FAIL`, `BLOCKED`, or `NOT_TESTED` per assertion. External dependencies that are unavailable are recorded as `BLOCKED`, not hidden. See [docs/TESTING.md](docs/TESTING.md) and [docs/CHAOS_TESTING.md](docs/CHAOS_TESTING.md).

## Repository layout

```text
muxflow/
├── apps/
│   ├── api/              # Fastify REST API, OpenAPI, auth, health/metrics
│   ├── indexer/          # Stellar RPC ingestion and checkpointing
│   ├── worker/           # Webhook delivery, leases, jobs, heartbeats
│   └── simulator/        # Independent local/chaos/testnet verification harness
├── packages/
│   ├── core/             # Types, config, errors, exact money helpers
│   ├── stellar/          # W addresses, RPC client, resilient HTTP transport
│   ├── address-factory/  # Address generation and decoding
│   ├── customer-registry/# Atomic customer + uint64 ID allocation
│   ├── event-decoder/    # SAC event XDR decoding and rejection rules
│   ├── payment-engine/   # Atomic payment + ledger + outbox processing
│   ├── attribution/      # Deterministic customer attribution
│   ├── ledger/           # Append-only accounting ledger
│   ├── reconciliation/   # Read-only consistency checks
│   ├── webhooks/         # HMAC signing, SSRF policy, retries, dead letters
│   ├── recovery/         # Integrity checks, leases, backup/restore
│   ├── database/         # Schema access and migrations
│   ├── sdk/              # TypeScript client
│   └── cli/              # Commander CLI
├── migrations/           # SQL migrations
├── scripts/              # Milestone verifiers, migration, SBOM, packaging
├── tests/                # unit, integration, adversarial, chaos, load, e2e
├── docs/                 # Protocol, architecture, operations, evidence
├── docker/               # Non-root production image
├── docker-compose.yml
├── .env.example
└── README.md
```

## Documentation

- [docs/INTEGRATION_GUIDE.md](docs/INTEGRATION_GUIDE.md) — protocol-level integration: API, SDK, payment construction, idempotency, webhooks, reconciliation, security, scaling, and production rollout
- [docs/PROTOCOL_DEEP_DIVE.md](docs/PROTOCOL_DEEP_DIVE.md) — CAP-84, `W...` encoding, SAC event decoding, finality, RPC retention, checkpoints, accounting invariants, and recovery
- [docs/TESTNET_EVIDENCE.md](docs/TESTNET_EVIDENCE.md) — live testnet wallet, transactions, ledger ranges, and results
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — system architecture and data flow
- [docs/PRD.md](docs/PRD.md) — product requirements and acceptance milestones
- [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) — installation and operation
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — every environment variable
- [docs/STELLAR_COMPATIBILITY.md](docs/STELLAR_COMPATIBILITY.md) — Protocol 30 / CAP-84 / SAC compatibility
- [docs/ADDRESS_FORMAT.md](docs/ADDRESS_FORMAT.md) — `W...` address and uint64 handling
- [docs/PAYMENT_LIFECYCLE.md](docs/PAYMENT_LIFECYCLE.md) — payment state machine and finality
- [docs/INDEXER.md](docs/INDEXER.md) — RPC ingestion, pagination, checkpoints, gaps
- [docs/RECONCILIATION.md](docs/RECONCILIATION.md) — accounting consistency rules
- [docs/WEBHOOKS.md](docs/WEBHOOKS.md) — signing, retries, SSRF policy, delivery
- [docs/API.md](docs/API.md) — REST API reference
- [docs/SDK.md](docs/SDK.md) — TypeScript SDK usage
- [docs/CLI.md](docs/CLI.md) — CLI reference
- [docs/TESTING.md](docs/TESTING.md) — test architecture and commands
- [docs/SIMULATOR.md](docs/SIMULATOR.md) — independent 100-customer simulation
- [docs/CHAOS_TESTING.md](docs/CHAOS_TESTING.md) — fault-injection and recovery testing
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — logs, metrics, health, troubleshooting
- [docs/BACKUP_RESTORE.md](docs/BACKUP_RESTORE.md) — logical backup and restore
- [docs/SECURITY.md](docs/SECURITY.md) — security model and disclosure process
- [docs/RELEASE.md](docs/RELEASE.md) — packaging, SBOM, checks, evidence

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| RPC calls hang or time out | Slow/flaky DNS, IPv6 routing, or RPC outage | MUXFLOW resolves IPv4 explicitly and caches DNS for 60s. Check `MUXFLOW_RPC_URL`, raise `MUXFLOW_RPC_TIMEOUT_MS`, and verify `curl -sS <rpc>` from the host. For local HTTP RPC only, set `MUXFLOW_RPC_ALLOW_HTTP=true`. |
| `asset verify` fails with `UNSUPPORTED_PAYMENT_PATH` | Contract is not a SAC, or destination contract differs from asset contract | Use a verified SAC contract and set `MUXFLOW_DESTINATION_CONTRACT_ID` equal to `MUXFLOW_ASSET_CONTRACT_ID`. |
| `RPC_NETWORK_MISMATCH` | Passphrase does not match the RPC network | Correct `MUXFLOW_NETWORK_PASSPHRASE`; testnet is `Test SDF Network ; September 2015`. |
| `RPC_PROTOCOL_UNSUPPORTED` | RPC is below Protocol 30 | Point MUXFLOW at a Protocol 30+ RPC. |
| `tx_bad_seq` in testnet simulator | Stale sequence number | MUXFLOW queries the live sequence from RPC/Horizon; rerun. Do not reuse a stale sequence. |
| `tx_insufficient_balance` | Not enough XLM for Soroban fees/reserves or no asset balance | Fund the source account with XLM and the configured asset; add a trustline for USDC. |
| `tx_malformed` with multiple operations | Stellar Core permits one Soroban operation per transaction | Submit one SAC transfer per transaction. |
| `UNRECOVERABLE_RPC_GAP` / `/ready` 503 | Durable checkpoint is older than the RPC's `oldestLedger` (~7 days default) | Use an archive-capable RPC or restore the missing range from an archive source. Do not silently reset the checkpoint. |
| Payment stays `unmatched` | `to_muxed_id` is not registered for this network/contract | Inspect the customer registry and event. Never auto-assign an unknown ID. |
| Webhook is `dead_lettered` | Endpoint revoked, SSRF policy rejected URL, or retries exhausted | Inspect `muxflow webhook deliveries <id> --json`, endpoint status, and receiver health. |
| Webhook routes return `503 WEBHOOK_SECRET_UNAVAILABLE` | `MUXFLOW_ENCRYPTION_KEY` is missing | Set a stable 32-byte key and restart API/worker. |
| `pnpm migrate` cannot find the database | `.env` not present or `MUXFLOW_DATABASE_URL` wrong | Copy `.env.example` to `.env` and set `MUXFLOW_DATABASE_URL`. `pnpm migrate` loads `.env`. |
| Docker checks are `BLOCKED` | Docker daemon unavailable or socket permission denied | Run `docker compose up -d` on a host with Docker access; MUXFLOW will not report Docker runtime checks as PASS until then. |

## Security

- API keys are stored as SHA-256 hashes; plaintext is shown once.
- Webhook signing secrets are encrypted at rest with AES-256-GCM using `MUXFLOW_ENCRYPTION_KEY`.
- Webhook signatures are HMAC-SHA256 over `timestamp.raw_body` with constant-time comparison and a 300-second tolerance.
- Webhook target validation blocks private, loopback, link-local, metadata, reserved, and credential-bearing URLs by default.
- `muxflow config` redacts API keys, metrics tokens, encryption keys, and database passwords.
- MUXFLOW never stores private keys or seed phrases and never asks for custody credentials.
- Containers run as a non-root user with `no-new-privileges`.

See [docs/SECURITY.md](docs/SECURITY.md) for the security model and disclosure process.

## License

Apache-2.0. See [LICENSE](LICENSE).
