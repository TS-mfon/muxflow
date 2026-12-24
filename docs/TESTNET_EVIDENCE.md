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

## Real funded-wallet deposit run (100 wallets, 212 transactions) — PASS

Report: [`docs/evidence/real-wallets-100-20261223.json`](evidence/real-wallets-100-20261223.json)

This run created 100 independent Stellar testnet wallets with `Keypair.random()`. Each wallet was funded through friendbot with 10,000 XLM, received a USDC trustline, and swapped 5 XLM to USDC before depositing. All 212 deposits are real Stellar testnet transactions; no simulated event source was used.

| Metric | Measured |
| --- | ---: |
| Independent wallets created and funded | 100 |
| Wallet trustline + XLM→USDC swap transactions | 200 |
| MUXFLOW customers created | 100 |
| Unique muxed IDs | 100 |
| Unique W... deposit addresses | 100 |
| Muxed ID range (concurrent allocation) | 0..99 |
| Real deposit transactions submitted | 212 |
| Valid customer deposits attributed | 210 |
| Unmatched max-uint64 deposit (no credit) | 1 |
| Non-muxed transfer ignored | 1 |
| Ledger credits | 210 |
| Total credited | `126.2345670 USDC` (`1262345670` raw units) |
| Amount mismatches / duplicate credits | 0 / 0 |
| HMAC-signed webhooks delivered | 210 / 210 valid signatures |
| Reconciliation | PASS (0 unresolved, 0 critical, 0 warning) |
| Verification checks | 2239 passed, 0 failed |
| Backup/restore | checksum verified; 20 tables, 82,146 rows restored; counts and totals matched source |

Deposit mix:

- 100 × `1.0000000 USDC` primary deposits, one from each wallet to its customer.
- 100 × `0.2500000 USDC` secondary deposits, proving multiple deposits per customer.
- 10 × `0.1234567 USDC` varied-amount deposits for `customer_001`–`customer_010`, proving exact integer accounting.
- 1 × `0.5000000 USDC` to a `W...` address with muxed ID `18446744073709551615` (uint64 max), which remained unmatched with no ledger credit.
- 1 × `0.5000000 USDC` non-muxed transfer to a `G...` address, which was ignored and created no payment.

The 212 deposit transactions landed in ledgers **`6423412`–`6423484`**. All transaction hashes, wallet public keys, customer IDs, muxed IDs, deposit addresses, and amounts are recorded in [`evidence/real-wallets-100-20261223.json`](evidence/real-wallets-100-20261223.json). No wallet secret keys or webhook signing secrets are included.

Bugs found and fixed during this run:

- Reconciliation previously copied every historical rejected/ignored chain event into `reconciliation_issues` on each run. That produced 80,569 informational rows and hid the one unmatched payment behind the API limit. It now emits one bounded `rejected_transfer_summary` issue with counts by reason, with migration `0002_reconciliation_issue_summary.sql` and a regression test.
- Logical restore previously failed on a fresh database because it truncated tables before running migrations. Restore now applies schema migrations first and has a regression test for restoring into an empty, unmigrated database.

Feature checks exercised by this run:

- customer creation, idempotent retry, pagination, detail, and deposit-address endpoints;
- W-address decode round-trip for every customer and uint64 max;
- per-customer payment history and exact amount totals;
- payment detail, unmatched-payment filtering, and non-muxed rejection;
- HMAC-SHA256 webhook delivery and constant-time signature verification;
- read-only vs read-write API key permissions;
- reconciliation run/latest/issues with bounded summary reporting;
- customer archive with permanent ID reservation (next customer received muxed ID `100`);
- database integrity verification and checksummed backup/restore.

### Transaction hashes (all 212)

| # | Label | Kind | Amount (USDC) | Ledger | Transaction hash |
| ---: | --- | --- | ---: | ---: | --- |
| 1 | `non-muxed:wallet3` | non-muxed | 0.5000000 | 6423415 | `740e8b41c932ad96bb2dbcac4181a429c1d6dddba0fdb49ff38f6d5ff0ecc89b` |
| 2 | `primary:customer_001` | customer | 1.0000000 | 6423412 | `abeec3d3e90e6c9f6bbc8980fe696a1ab2a5987dc63d468e9a9477d0ce5f7c94` |
| 3 | `primary:customer_002` | customer | 1.0000000 | 6423412 | `1fd976e635255209342f2438c28773368fd964b8c32db2a25a78197b5e7503ee` |
| 4 | `primary:customer_003` | customer | 1.0000000 | 6423412 | `20ce10dcaed162507e3a3507cf7ebfe9d82a5f6d88e1fbd5883b622dd37f87af` |
| 5 | `primary:customer_004` | customer | 1.0000000 | 6423415 | `9dcf0a26f38ead17e72ad278ff3e8df574ef7de4b90c4ab1aa75dd205c486b60` |
| 6 | `primary:customer_005` | customer | 1.0000000 | 6423416 | `f89a860f62360ac20ad5696246f306e0822c2b9fe7bc9987239876bc575b65f0` |
| 7 | `primary:customer_006` | customer | 1.0000000 | 6423416 | `3ae23814eea09db72f59714d154c0e23c41b94f67bf6f5c5fff84d184f930a07` |
| 8 | `primary:customer_007` | customer | 1.0000000 | 6423418 | `6fb9a6052eb97b363de9647c215dfd5203c9c01902155f6717a0200cf454fe63` |
| 9 | `primary:customer_008` | customer | 1.0000000 | 6423419 | `29ae727e4cb23dbeb3c3880f733d48003ea781c4645e809d2413dbef197f6e78` |
| 10 | `primary:customer_009` | customer | 1.0000000 | 6423419 | `34f18f4b5c630100bf3d9e20f2c540f76a69dce3f24a8430e923feca83945501` |
| 11 | `primary:customer_010` | customer | 1.0000000 | 6423421 | `b8c01addc16b9b54d3c431ca0bab883a3f5c14b4f7519e6edeae979017ca88eb` |
| 12 | `primary:customer_011` | customer | 1.0000000 | 6423422 | `68b1816055225b1a0d91b637c389029207b5a9238489826699327731b0edf9c0` |
| 13 | `primary:customer_012` | customer | 1.0000000 | 6423422 | `0b400181c6eac24833eb1288735104f47745749a6d67284a2683fd726c2da564` |
| 14 | `primary:customer_013` | customer | 1.0000000 | 6423424 | `a38b66d0bf915fb079ef3bae7181c4a8aaee3fec9e075a23956ed147ce935f62` |
| 15 | `primary:customer_014` | customer | 1.0000000 | 6423424 | `1043c1dd1e10bff0ea9b0e8ad7bae97d8fc0bd1df92d2bcea94966927c65f5c1` |
| 16 | `primary:customer_015` | customer | 1.0000000 | 6423424 | `12c054521b4747a3e7c5e642885b6c544abf7356c23f06a7f4ed0131f99f17c5` |
| 17 | `primary:customer_016` | customer | 1.0000000 | 6423426 | `0e7f830ab6a03e96ee1ac95128ddaab34d88833713aa99e5f54d3039f9811a1d` |
| 18 | `primary:customer_017` | customer | 1.0000000 | 6423426 | `c454b206cfce3d291e11721de8e323a7742625af44085c4405a409b0b8f5b17e` |
| 19 | `primary:customer_018` | customer | 1.0000000 | 6423426 | `c08ebfe7161d3fa5a256fa5f019ac216a8d24773deff7a2698478301be8c1e3c` |
| 20 | `primary:customer_019` | customer | 1.0000000 | 6423428 | `0883b670ea0c3fe5b726b060d20bfbd5759d7029e2e48483782dcd3ea4221c52` |
| 21 | `primary:customer_020` | customer | 1.0000000 | 6423428 | `dfb4f67f763b8bac87ae733a9c11e1f5ad0ca783e173ceb59c1a2b9abffac9d2` |
| 22 | `primary:customer_021` | customer | 1.0000000 | 6423428 | `83e93e32d0317f93138a5d47a4629faf21326355672a460a4e4c70d97f7bfafb` |
| 23 | `primary:customer_022` | customer | 1.0000000 | 6423430 | `8e6cd2226dcc56e5f27ca4ae92ddc406b15ce4e10a56b94d157b6603869326b2` |
| 24 | `primary:customer_023` | customer | 1.0000000 | 6423430 | `8a99ea3230f8f8023d603e7c9279f2446e927846f1136e8bacf1bad3eb075b75` |
| 25 | `primary:customer_024` | customer | 1.0000000 | 6423430 | `b86546f33c122e28687a3adbb031a5481fd9da4cabbeafd432d195da4909fa76` |
| 26 | `primary:customer_025` | customer | 1.0000000 | 6423432 | `6bf0772311300d5f029e9fe0ddfa5892dcc7f61a3becf008d5950d77e5227779` |
| 27 | `primary:customer_026` | customer | 1.0000000 | 6423432 | `3eb78631113543baf81a03d50efe992ece9a9f16a9d8f062826dcd94ef37acd0` |
| 28 | `primary:customer_027` | customer | 1.0000000 | 6423432 | `522da513bd7ce5e19f500fe19c5e01970d5d57885bb669069563f20a83bf23ee` |
| 29 | `primary:customer_028` | customer | 1.0000000 | 6423434 | `5a9111ef81de7b5cf27b8db71b3b5fd9e592924086a5056d54fbddcdd52b8c97` |
| 30 | `primary:customer_029` | customer | 1.0000000 | 6423434 | `c557dfedd2470fa96ed448f5cf7d728515ff2ff77638c36cc6bc5f01cb533d2d` |
| 31 | `primary:customer_030` | customer | 1.0000000 | 6423434 | `c168e80521e88f7c1d3c3ff484ccbbf0d1a6e8d598967509de613184f3e6d0c7` |
| 32 | `primary:customer_031` | customer | 1.0000000 | 6423436 | `5aa564560fb0c62b2544525d500c8f6ab04c815e2989eb3daf01a89e77a3c3a4` |
| 33 | `primary:customer_032` | customer | 1.0000000 | 6423436 | `54dcda4b79504b5e194711914abdd9c912690862ba6d1072840b301ed0aa96cb` |
| 34 | `primary:customer_033` | customer | 1.0000000 | 6423436 | `b8f5bacc51c94c912f15fb6f168fed8db2fb2761a9b333c2bb10a91cbafdd4bf` |
| 35 | `primary:customer_034` | customer | 1.0000000 | 6423438 | `1f5419d85115569b6007bff2e95c9e3557864acc33800277de99a3d2480952fe` |
| 36 | `primary:customer_035` | customer | 1.0000000 | 6423438 | `cf9ac06b1444ba6ea31b1e7d2c9b18f6fd90d65fac33a7aa75c22602db8b6c6a` |
| 37 | `primary:customer_036` | customer | 1.0000000 | 6423438 | `3abdff25f92071c6f06a4208e1e4f5fde222b3dd079f98bc551ca57beb59a484` |
| 38 | `primary:customer_037` | customer | 1.0000000 | 6423440 | `761ccb6f7e9f96fda7ebbb18b7b3e25149339eb43adf474582a5e38ececfede1` |
| 39 | `primary:customer_038` | customer | 1.0000000 | 6423440 | `3b6d0353dec9801e9ac2a5cf92edc61e41041d2a98d6274819444c6110ec09cc` |
| 40 | `primary:customer_039` | customer | 1.0000000 | 6423440 | `a7111e776d5cbf00de841616ee9db14167eba6457618247fcba44dcb5600e1b9` |
| 41 | `primary:customer_040` | customer | 1.0000000 | 6423442 | `b03bfc920a27c58b590fc9801854c1af50c6b191d1615106b22512e8c46bf903` |
| 42 | `primary:customer_041` | customer | 1.0000000 | 6423442 | `42f828c9f8890fa779b5be5b279634921e6a9d2929cc63ceea65a85c0ff5410b` |
| 43 | `primary:customer_042` | customer | 1.0000000 | 6423442 | `550a8ca6a33e126e521711cd30924dffd4261691ac798adb0a02664a30fd1eab` |
| 44 | `primary:customer_043` | customer | 1.0000000 | 6423444 | `1768b24922d62b38edc533ba244c7ed6258e48f502c5e9edfadac02e6073d945` |
| 45 | `primary:customer_044` | customer | 1.0000000 | 6423444 | `f5b2a7c43ad7805154a8c9d1f888e7f65daae9c55db27ba4b08fadbb710d3fa3` |
| 46 | `primary:customer_045` | customer | 1.0000000 | 6423444 | `ffa3c900cd9ed4c720e679f21bde1b9c9f09ad6e318d5e1ae44e251e49980455` |
| 47 | `primary:customer_046` | customer | 1.0000000 | 6423446 | `e08f778e244bfc1111d35a3686921b006a805d67a37c0ca352e3fd44526eb5cd` |
| 48 | `primary:customer_047` | customer | 1.0000000 | 6423446 | `3d7a0586e577a81648f66fd9e7354b4eee8945197dab5ef93f76db16987c8c73` |
| 49 | `primary:customer_048` | customer | 1.0000000 | 6423446 | `907cd1054933d822c562972b316c4663749ad0aac7c6738d5a5b7c33844b841e` |
| 50 | `primary:customer_049` | customer | 1.0000000 | 6423448 | `220f51bdbfe74b3fde0695db6b57344a24e5d27f2ccb5f280010a9f279b07b65` |
| 51 | `primary:customer_050` | customer | 1.0000000 | 6423448 | `0aa85954c8524b69d3c91118c4d7bbbb63ae4c29ae8ddded808c3a1f27ad272a` |
| 52 | `primary:customer_051` | customer | 1.0000000 | 6423448 | `d6b829f776432f3f931f3f4236708f776d64bf3bdad3c123d62195be21aef8d4` |
| 53 | `primary:customer_052` | customer | 1.0000000 | 6423450 | `368deeb0ddb8598de39d9f044fff7ef08278e6dccfebba6d9982fd5b8fc1ca4b` |
| 54 | `primary:customer_053` | customer | 1.0000000 | 6423450 | `59e397c833bc70ba8923c8d40839651343370a66983cd8837ab08f96f9f07795` |
| 55 | `primary:customer_054` | customer | 1.0000000 | 6423450 | `2ba02495c8e610a9f7324fd380a69129402d9ae21da070647ef3354fbd7456c1` |
| 56 | `primary:customer_055` | customer | 1.0000000 | 6423452 | `c103eb3bfbc17bb2b1738871c52d2fd52a0503d9f82d772dd659fe0a39c617f3` |
| 57 | `primary:customer_056` | customer | 1.0000000 | 6423452 | `76aabbf9965769bd9c35dfb7eb36cfe7431990365a19519dc92e97b2dc81cbbb` |
| 58 | `primary:customer_057` | customer | 1.0000000 | 6423452 | `bffb624eef28e3ce1f240b6931803ba74fb7f66df7d5cb3f67ee3990ff51714d` |
| 59 | `primary:customer_058` | customer | 1.0000000 | 6423454 | `a32ef16d387fc357b7f115a195a6acb6d65cbb74d32d9d3f4c624a90aed7a5a7` |
| 60 | `primary:customer_059` | customer | 1.0000000 | 6423454 | `f2cce268f59a8a05d54d3dfefb3261f559dfa4fb5aa3d7ba482183fe860b0d9c` |
| 61 | `primary:customer_060` | customer | 1.0000000 | 6423454 | `9b6ab96e1c69feda0d4bcca8a0ea7e835780b6e9a2580e4950756c35a1b2420f` |
| 62 | `primary:customer_061` | customer | 1.0000000 | 6423456 | `e53094fa2e029151efd485265b7a25f05e8b09c15b46be3106d36ac192e14df5` |
| 63 | `primary:customer_062` | customer | 1.0000000 | 6423456 | `041df3fb1393d8f330a71b5a71c73c5deb17375e1a87263e48cc3dcddc4e7d43` |
| 64 | `primary:customer_063` | customer | 1.0000000 | 6423456 | `911ac777e319e7af6fb582bf019d103cea1652c2676e1e77cdef74fa1f08a36b` |
| 65 | `primary:customer_064` | customer | 1.0000000 | 6423458 | `27d2858d109d2976e0af608244d2933c16b1b9534e2b31763e5ebaf28f63a0ea` |
| 66 | `primary:customer_065` | customer | 1.0000000 | 6423458 | `faf317dd3ea0783b9f978d5b1068152804384a0325a19d86df828bf3672b1938` |
| 67 | `primary:customer_066` | customer | 1.0000000 | 6423458 | `a305eda350bf91d0ba736426522430efffa4c27ea5923124c4ca8e9975e62233` |
| 68 | `primary:customer_067` | customer | 1.0000000 | 6423460 | `b118a902ebb005bff6e0f0f9a611252fb298c61bd9f7da4c4bbf988ed2e65652` |
| 69 | `primary:customer_068` | customer | 1.0000000 | 6423460 | `5c10524ed5424a9184cc26e302e55fda64b5407b2fd3f1268c223ee69a94c965` |
| 70 | `primary:customer_069` | customer | 1.0000000 | 6423461 | `f40d81db378f08c71222d2122cfccf8618f91ffef2fd29506b08605a22464b12` |
| 71 | `primary:customer_070` | customer | 1.0000000 | 6423462 | `f4e6c126dcd624da5fc425fa451038501b794dd7a1b536f0ab1fd02fd5ec4da2` |
| 72 | `primary:customer_071` | customer | 1.0000000 | 6423462 | `0a2142a951bbd80e696027295bb01758755f89e732179d06cb4837e4a19bdbb5` |
| 73 | `primary:customer_072` | customer | 1.0000000 | 6423463 | `f9bcf60ac9475fad2c3fd3364165b522d62fc6d2fcfdc736c372a3de28f9fb6f` |
| 74 | `primary:customer_073` | customer | 1.0000000 | 6423464 | `0dc7209d143d909604618e7473b5300944ef64a76fd14b49a81c478ec93ba66f` |
| 75 | `primary:customer_074` | customer | 1.0000000 | 6423464 | `037ec74d7f83689a4aef099a0693d3601f89be6a387ef8090450920332d28634` |
| 76 | `primary:customer_075` | customer | 1.0000000 | 6423465 | `84895d860008b451d36352e2fd64ed1200dbdb69cb345bbddb106068ddbc2dcd` |
| 77 | `primary:customer_076` | customer | 1.0000000 | 6423466 | `6aede30aab8899886c64f1a2c9d2f33a90acd803b6e76916541c4823317bbfd4` |
| 78 | `primary:customer_077` | customer | 1.0000000 | 6423466 | `cd6d1d8edb5557d86d1c189ab3b1f5806e74232032a69f0cf6cdf3d53564ab25` |
| 79 | `primary:customer_078` | customer | 1.0000000 | 6423467 | `ad5739267dbfcfca8833fa914a0916cbd3ca5c45299a72d68b7cf902ce2dab9a` |
| 80 | `primary:customer_079` | customer | 1.0000000 | 6423469 | `959ccc8cf9fe1bc02a8c74de7a97eddca5b77110de0e9c538ee3539773ef0de5` |
| 81 | `primary:customer_080` | customer | 1.0000000 | 6423469 | `9b1d4539c2ff30e259fbd6ae31a5715c4fe0f35283c223ad03f3df0263e1ac99` |
| 82 | `primary:customer_081` | customer | 1.0000000 | 6423469 | `97bfbda36b39a59c4704e8361d878a416bb743f67f54195f480d999428737378` |
| 83 | `primary:customer_082` | customer | 1.0000000 | 6423471 | `2339817ba091e14f8a51ee2851dde6062900b8b98c55bcebed98a91be554d708` |
| 84 | `primary:customer_083` | customer | 1.0000000 | 6423471 | `df994b78d5da30f88396fd52d884adc6a4cc9a497da826f0ad00e6276834e8d3` |
| 85 | `primary:customer_084` | customer | 1.0000000 | 6423471 | `48f577d48efc8fd7367db12ff3148bee38a48118c36e6e60024ea228494bc001` |
| 86 | `primary:customer_085` | customer | 1.0000000 | 6423473 | `73e7921b1a9a9974cee4ca2d1ce01f0ed15d5581f2b3b757d83a68a0bc27e732` |
| 87 | `primary:customer_086` | customer | 1.0000000 | 6423473 | `c0722a7a4091a763d7cd84794c796296d9c23f4f6afd50d324db293381c15f36` |
| 88 | `primary:customer_087` | customer | 1.0000000 | 6423473 | `c501cf07a09b544ffc5fecc23aecf5ff147de17e7a70122deda34662129252ec` |
| 89 | `primary:customer_088` | customer | 1.0000000 | 6423475 | `26a3610f4782de06ac7471823a14881024870e09c381d14b0c562b8d31f75748` |
| 90 | `primary:customer_089` | customer | 1.0000000 | 6423475 | `45021c164e3e89f61d38706d48518cfd5fd1cfbfebb3a8dfb2098af0e1e26b18` |
| 91 | `primary:customer_090` | customer | 1.0000000 | 6423475 | `bbe1404b5cf47e6b828218f8effb8b644f5927d1a4ec45b32ef2745b7207fcf6` |
| 92 | `primary:customer_091` | customer | 1.0000000 | 6423477 | `5ff00edd19ecb589c70782e5d0f2def211cfce4a926e0bb3506d1fd1a65776c8` |
| 93 | `primary:customer_092` | customer | 1.0000000 | 6423478 | `0a564a8f42b71fff515fb79413d33e6454fa6f21cb0f7f67b8f480eda009ad53` |
| 94 | `primary:customer_093` | customer | 1.0000000 | 6423478 | `cebb0cc400eaf439722556c4ad8ed49f8a31aa3f438555533f2ac60404304e80` |
| 95 | `primary:customer_094` | customer | 1.0000000 | 6423479 | `0d3c2b6fd6819d279aba7a25af7e5222c9ed069bd9ec346700bd636f0384449c` |
| 96 | `primary:customer_095` | customer | 1.0000000 | 6423480 | `152f97f1f9be0c133799a51c3af01fac5f93de9a98edc5bebbd75a945a14e5c2` |
| 97 | `primary:customer_096` | customer | 1.0000000 | 6423480 | `e807680b5323774af42e89e316212dcf84657e8f1aac338a5649d80560085c12` |
| 98 | `primary:customer_097` | customer | 1.0000000 | 6423481 | `172a17e0e930af01f9629c462af781ddab27bb3ea4e0315054560efd50aaa7f1` |
| 99 | `primary:customer_098` | customer | 1.0000000 | 6423482 | `936de05fc15ed63938e8ad9dcca5f0b09e1c85035bb470b8389df59d957926af` |
| 100 | `primary:customer_099` | customer | 1.0000000 | 6423482 | `c28a11b94de4d1bcd14b2384abf4593192837ef08a8743cd248d7a610ab28898` |
| 101 | `primary:customer_100` | customer | 1.0000000 | 6423483 | `4f6bb7f9bff576bfad4e6c9034b265fe009c7f16256a81c5326b55f1c9751e8c` |
| 102 | `secondary:customer_001` | customer | 0.2500000 | 6423413 | `220367054479e81a679c6b836b7a4fee63a1e124227df20a2c3e7c0db053593a` |
| 103 | `secondary:customer_002` | customer | 0.2500000 | 6423413 | `08c5a3bad984b7d5295fa5067e7db71a33522c645ea03d6d87d0089b9bb6b92e` |
| 104 | `secondary:customer_003` | customer | 0.2500000 | 6423413 | `b3426e0e8e078fc4f9076e1a565716986ca8354bb2dad4ff99b909fe21262309` |
| 105 | `secondary:customer_004` | customer | 0.2500000 | 6423416 | `c12812cdfc6ad40b1ce91f1b6da1878eeae3700c943202ca7c810cad2dea33b3` |
| 106 | `secondary:customer_005` | customer | 0.2500000 | 6423417 | `e822f200b999cfa852905f3f4e64abb513ec084dddef389365a7e9ad718af284` |
| 107 | `secondary:customer_006` | customer | 0.2500000 | 6423417 | `d443ef3fc43881290618780f652614af74a4fb9d5e26958712b7c424b73c740a` |
| 108 | `secondary:customer_007` | customer | 0.2500000 | 6423419 | `6ab0171f117c5900754e74005750e4ef11513dd1c8274bc942ef8d153197df53` |
| 109 | `secondary:customer_008` | customer | 0.2500000 | 6423420 | `e52974361ff17ff813d750d57750149eee4e303b63515cc4fac43f7dcc7ef018` |
| 110 | `secondary:customer_009` | customer | 0.2500000 | 6423420 | `b324fe0a4d1bf6f79c1cc869ef0ea4f9a0101a20336708913a17917db827ac5c` |
| 111 | `secondary:customer_010` | customer | 0.2500000 | 6423422 | `b4a0b4c836e17c1fbafa3e1e6566f3b60b849d456842923c3661ad28b3aa214e` |
| 112 | `secondary:customer_011` | customer | 0.2500000 | 6423423 | `51b3b7a6e350d7c12a7814f47a1c524d95637b56fd98c2366b89ecb494e240e3` |
| 113 | `secondary:customer_012` | customer | 0.2500000 | 6423423 | `3ac3186e398be743725e48f7f6d3817bc2152f8e405c2043e551a58c941fb8a6` |
| 114 | `secondary:customer_013` | customer | 0.2500000 | 6423425 | `4657291034dc91aa99d004f31e29877b3571a5ecf0a79ac0077217de4909654e` |
| 115 | `secondary:customer_014` | customer | 0.2500000 | 6423425 | `fd55301a7469682aad3cd80d291177a963cd15f79e6bcf8f580a100c15ce78f7` |
| 116 | `secondary:customer_015` | customer | 0.2500000 | 6423425 | `61ec9abbcff555d6d1481a5a1d38cb4ff81a76ea10550177680d23e33abe7715` |
| 117 | `secondary:customer_016` | customer | 0.2500000 | 6423427 | `8e59e146c470a74e8e97dbaad2d2b9b16f604cd72cd34f3dbd40d8541854a7d2` |
| 118 | `secondary:customer_017` | customer | 0.2500000 | 6423427 | `10c07d7d619d57ca8cecdc614c5f16f091a1b211f5b29b2baecf59cddadab0e5` |
| 119 | `secondary:customer_018` | customer | 0.2500000 | 6423427 | `a636fbc2ebc68dbaa8c1d27f7b4393fc07d805472995a5634a724414c396b4ea` |
| 120 | `secondary:customer_019` | customer | 0.2500000 | 6423429 | `c6a073d53740a25c95511dcb2b79cbf1f0285852582c5b8cfa5e0a058ea5f91a` |
| 121 | `secondary:customer_020` | customer | 0.2500000 | 6423429 | `c8120f7c86e6429167837b4ec9f3d89e1b18f7f9e572ee8399851b889ff0ba10` |
| 122 | `secondary:customer_021` | customer | 0.2500000 | 6423429 | `adf1bb91920c66c1ebfaff42d4b37bc00e2faca2be6eb9365fc098c372f4f102` |
| 123 | `secondary:customer_022` | customer | 0.2500000 | 6423431 | `dc7355bedf364bbad9ffe82145eb21e1506907b7f59ac064a0e1db67a239ef8b` |
| 124 | `secondary:customer_023` | customer | 0.2500000 | 6423431 | `ce0171abf234d49785d52bb241526694343e5443a1e6a1effa5519664d95f499` |
| 125 | `secondary:customer_024` | customer | 0.2500000 | 6423431 | `7e9cb400fbb0fe85b092240d7a62cfc2e61bcd66117d05776de0b418e72c5114` |
| 126 | `secondary:customer_025` | customer | 0.2500000 | 6423433 | `1ef7d3b26471cdfe783ede4a084d5b3160eb1eb57da3e6074baffae3444ef2a0` |
| 127 | `secondary:customer_026` | customer | 0.2500000 | 6423433 | `faca243357e9e0525ea219a3f916102f7a4ea70ad964f0850351d7fa38cca981` |
| 128 | `secondary:customer_027` | customer | 0.2500000 | 6423433 | `5dde1f61dfcf9d0ee97b642995ddb1ee666ba3330d74c628cb7597f9013e1cfa` |
| 129 | `secondary:customer_028` | customer | 0.2500000 | 6423435 | `c67e31a8672dbd0f2c687358f1b09ed178c859eb2b3262386d07ecfb93240f6e` |
| 130 | `secondary:customer_029` | customer | 0.2500000 | 6423435 | `05bdddb811b198f4d3dc147eda0d9822c0063a690c8a046a6ab7ee471e6674fa` |
| 131 | `secondary:customer_030` | customer | 0.2500000 | 6423435 | `1747a79a2cead5a24f6c13ffbaea1773f14035dc7751942b87aff3f53e84adb5` |
| 132 | `secondary:customer_031` | customer | 0.2500000 | 6423437 | `6bd5bcd23bf3769799a319879615757fc41b1b670e2db55f350ef8538aa6079b` |
| 133 | `secondary:customer_032` | customer | 0.2500000 | 6423437 | `5d5346886dde145273b6e6b8b82571f45c3072c6bd73fc3ce764f2bc854900c5` |
| 134 | `secondary:customer_033` | customer | 0.2500000 | 6423437 | `1dc9bf69486396a29e97a1fcb45acd1e7a09e21045885c749f60a066b13ed0b2` |
| 135 | `secondary:customer_034` | customer | 0.2500000 | 6423439 | `898845bcd47a1b1aedcc802adb1dea30f79401e3219b37983785d234b9a2b0a0` |
| 136 | `secondary:customer_035` | customer | 0.2500000 | 6423439 | `4c8952c0e37d24ced763f363cf3d71063725f34f63702434179efba17d7194a4` |
| 137 | `secondary:customer_036` | customer | 0.2500000 | 6423439 | `9efb2d9e3b2f408be3ebb119eb14a2aee8d093f4e811850048d6717c9ecf3a54` |
| 138 | `secondary:customer_037` | customer | 0.2500000 | 6423441 | `7b076caedc0ab59e87a929a5fddd7c1e71cd4caec61412d50dfd165a606bcb71` |
| 139 | `secondary:customer_038` | customer | 0.2500000 | 6423441 | `7d5a9b7a582d874dff4dc7b86a4d8403c7575db6e68c00a00b07f5ff274af963` |
| 140 | `secondary:customer_039` | customer | 0.2500000 | 6423441 | `4819f982af2e356f0be17a677c4038fbc377234fc88ace517e015b5dbf894686` |
| 141 | `secondary:customer_040` | customer | 0.2500000 | 6423443 | `734cb5349ebd9be135f382dc3ff3718dd91d00cb4644136359aeb1bfc26ea238` |
| 142 | `secondary:customer_041` | customer | 0.2500000 | 6423443 | `95fa118a734ca0059f541f300c724a505e1ebe83ea05642d38635c0b550787a9` |
| 143 | `secondary:customer_042` | customer | 0.2500000 | 6423443 | `2897259c1a95f501826ddb3398b1609f90da1da1020058ff615ee587d87ecdce` |
| 144 | `secondary:customer_043` | customer | 0.2500000 | 6423445 | `9e7ae0a167570060983ed2dfdc9564f479ffaa37497ad7fdb4f7bf5530d87f07` |
| 145 | `secondary:customer_044` | customer | 0.2500000 | 6423445 | `e5b9565554946a8bc3d6b0be84cecd284d6438d9413b550ed870306057b8d42a` |
| 146 | `secondary:customer_045` | customer | 0.2500000 | 6423445 | `f46aae58e1241ce69bb5b9544d10c3f961932b19964c12c973580de3c41aa588` |
| 147 | `secondary:customer_046` | customer | 0.2500000 | 6423447 | `af7a8f81b11430ab37a72beb7a0129fb9fceaed59bb7e750ffc1ccf3605f0c95` |
| 148 | `secondary:customer_047` | customer | 0.2500000 | 6423447 | `ce30530ca74e0a4e0880b9662ff714b33de493695491d97ac634cd3473f6f54c` |
| 149 | `secondary:customer_048` | customer | 0.2500000 | 6423447 | `538a208b0863c9e0c428f0ad8aa2c5153f3523812c09a2699f4c9689187e4e1e` |
| 150 | `secondary:customer_049` | customer | 0.2500000 | 6423449 | `ec60c2140c2f1f2c0f07be4d6a285d0cd94e1994b2afa6107a79d1523382b322` |
| 151 | `secondary:customer_050` | customer | 0.2500000 | 6423449 | `7ccf9a9fe2c44b09e830f6596825ac366fe063dbfb2dcd431de3e3887bb89055` |
| 152 | `secondary:customer_051` | customer | 0.2500000 | 6423449 | `510b6e99f68a59662b2d0a11b9f36f4fa7021a1fe01b57e444021ab4cc1c032b` |
| 153 | `secondary:customer_052` | customer | 0.2500000 | 6423451 | `6a66e6c7ca8292aebd060e49e5b6fb07f155025173111c2f083124231b459375` |
| 154 | `secondary:customer_053` | customer | 0.2500000 | 6423451 | `7e184956ae3ba3117a4509e05e7c15fb1f377511c957a653715bec11a390acf8` |
| 155 | `secondary:customer_054` | customer | 0.2500000 | 6423451 | `109ae584c9e84b15014a7558ff4c246a590224d95ce031bb5f1ed129c20110af` |
| 156 | `secondary:customer_055` | customer | 0.2500000 | 6423453 | `26676cb2e4097e039e56781b67026c94c1c9a237944cf691f7ff0c7d1af97caf` |
| 157 | `secondary:customer_056` | customer | 0.2500000 | 6423453 | `ab37c74e2c87d3b19d6f0aa5eee81257073fcf5e3fc66079a0d2439775cc5c0d` |
| 158 | `secondary:customer_057` | customer | 0.2500000 | 6423453 | `f6b684e4a8933476b10675929f7d165485ceaadcc3de1751926b368ca4bc217b` |
| 159 | `secondary:customer_058` | customer | 0.2500000 | 6423455 | `cea4f655b1a44c2bba78c523b3b62ecc7a147d8446afb5cd2169327bd5f89f45` |
| 160 | `secondary:customer_059` | customer | 0.2500000 | 6423455 | `a7ce91160ead3b0ec5c88df1cf2f4a122001e45d6af3face9bbd544ca4a570c9` |
| 161 | `secondary:customer_060` | customer | 0.2500000 | 6423455 | `5ad88ac00abe6256fb8fd3e6a85cf06fe30234549279b8b3910370a89918b465` |
| 162 | `secondary:customer_061` | customer | 0.2500000 | 6423457 | `bc0a028c113d2b2365f7278364c238434a6c8bf49db3dbf35ef5c18651442475` |
| 163 | `secondary:customer_062` | customer | 0.2500000 | 6423457 | `8957ff2686c55156545e45f45c0a73340ddfbc8506e7196070359129d81ba747` |
| 164 | `secondary:customer_063` | customer | 0.2500000 | 6423457 | `b0c32b4b5e11b6d24a7d7e1046357ace4be61e319a5ae2915469244a0159d9f1` |
| 165 | `secondary:customer_064` | customer | 0.2500000 | 6423459 | `fbfdec9ce872d89fcf26f342f9511427208f634373057a2d35bb6418d989d1bf` |
| 166 | `secondary:customer_065` | customer | 0.2500000 | 6423459 | `958f1313b35cc8df950eca9afa1c1efb9fa68f77393dc2f4013b1b506b27406f` |
| 167 | `secondary:customer_066` | customer | 0.2500000 | 6423459 | `688097e402dd4edf5b34a101d4ce2c0b1dfef6bf09aa620841123b9b57539621` |
| 168 | `secondary:customer_067` | customer | 0.2500000 | 6423461 | `7011fd115cd95296a63afb496e92f38001a166ca9a4caa17cba9d5ff425ef704` |
| 169 | `secondary:customer_068` | customer | 0.2500000 | 6423461 | `03968e16beeabc5ece21a0a690e08b0a3abdb3f3dba1a1a7da53eac288eea711` |
| 170 | `secondary:customer_069` | customer | 0.2500000 | 6423462 | `147ebbcacfad07ccc3e6f4fb0cfd8caa0364d44c3e4b9d382f16e85729680c2b` |
| 171 | `secondary:customer_070` | customer | 0.2500000 | 6423463 | `11a8c1567570c16f437cb88c8eea2b886c9b08cf1755b5ac3996104410101d15` |
| 172 | `secondary:customer_071` | customer | 0.2500000 | 6423463 | `8385872a84f797e7599cbabc907a03ab3e3cff560df8fd5955795ac0104a35d4` |
| 173 | `secondary:customer_072` | customer | 0.2500000 | 6423464 | `40487303f57e786a36d53e3c0aa97e8f2ea45e4289b1c2556046693d7cfa5ef1` |
| 174 | `secondary:customer_073` | customer | 0.2500000 | 6423465 | `036d88c2254cae08371623365d65d04a767742f787c8bf16ebb563baea4841c6` |
| 175 | `secondary:customer_074` | customer | 0.2500000 | 6423465 | `ee0d1f07adab802953132b7d5703ca1529c05aeb048caebf4d2deb59bdae03b4` |
| 176 | `secondary:customer_075` | customer | 0.2500000 | 6423466 | `0b476a48510f18349cd461b8df97a6b6fa79baf82b07bb577dcd05c281762985` |
| 177 | `secondary:customer_076` | customer | 0.2500000 | 6423467 | `0a70ff0e5289a5fe762e15fc9277eb8abed98152b4f02899a0cfd66f2915e4a2` |
| 178 | `secondary:customer_077` | customer | 0.2500000 | 6423467 | `d790f3aaad879fc584873c46a530e4296343310ffc2c60e0010f11db732e91bd` |
| 179 | `secondary:customer_078` | customer | 0.2500000 | 6423468 | `b411d88951fcb80b21274a045d47fe0f8fb89c1e3f41fcdb87036f59e1e81a96` |
| 180 | `secondary:customer_079` | customer | 0.2500000 | 6423470 | `4fcca01c20115937819584f6ee5e4b024d2f83a8f87802180a1d785df040870f` |
| 181 | `secondary:customer_080` | customer | 0.2500000 | 6423470 | `f94f9131934415013e796909c842c4727d87b9aa1249009a9df0b4208c57c654` |
| 182 | `secondary:customer_081` | customer | 0.2500000 | 6423470 | `ddb6b4b9bc029f024a7fff655ef1f4c9d7fc60bba62336adcb208df10f3c59f8` |
| 183 | `secondary:customer_082` | customer | 0.2500000 | 6423472 | `48cfa23a3cb398e51b07421d07cc4bad8f11a686d69a1564492eec2ba7a54f44` |
| 184 | `secondary:customer_083` | customer | 0.2500000 | 6423472 | `a738d2523001281fdde93db146c7e80edeacbc830467a168d1ccffaefcc66151` |
| 185 | `secondary:customer_084` | customer | 0.2500000 | 6423472 | `5b58ecbab3d68891745369975527a5fb046c6c0f4ea7f6ace8e3b29da56eb740` |
| 186 | `secondary:customer_085` | customer | 0.2500000 | 6423474 | `6f39ded3a0c637e112844f7f1f1efa86c3b8a7dfea0c2c7b503ffaae4b6e10ae` |
| 187 | `secondary:customer_086` | customer | 0.2500000 | 6423474 | `3df50806c0be3d34222160d0c9ec3c895aebda33dfcd5e514290315169001185` |
| 188 | `secondary:customer_087` | customer | 0.2500000 | 6423474 | `87033b066009795191558a9285a6d3b61d1002275deee85f65ac18d4d651f9bd` |
| 189 | `secondary:customer_088` | customer | 0.2500000 | 6423476 | `5166d010e0e82ed1ea9de07e97e8a940b200e3e5725c0ba2dbe95aa3452b5458` |
| 190 | `secondary:customer_089` | customer | 0.2500000 | 6423476 | `49f611c516833360a161d9b8c2b8ab4dd9fe5726365964434f9ee82b6596c88b` |
| 191 | `secondary:customer_090` | customer | 0.2500000 | 6423476 | `a24635bcb230931ada26422c3759d8bd8580546c82cecd0ea47d84ca1dfcd3ae` |
| 192 | `secondary:customer_091` | customer | 0.2500000 | 6423478 | `39266facd0bbe607248009817b56d0a0c8982e312dc189d717ca330e81ea0348` |
| 193 | `secondary:customer_092` | customer | 0.2500000 | 6423479 | `d09fc6b63513403e0aa419bad7b314846106abe2141cebf83d1e94d8567bcc68` |
| 194 | `secondary:customer_093` | customer | 0.2500000 | 6423479 | `0990e70d861aeef8ccf93602318cd5ebbadf8005261525bd9ad2c8f99fab33dd` |
| 195 | `secondary:customer_094` | customer | 0.2500000 | 6423480 | `a5c28cc8eb933610472edb6e0801df6fd295a07caccc7ae1323cb78adf9df0cd` |
| 196 | `secondary:customer_095` | customer | 0.2500000 | 6423481 | `63e377daff3e5f2dc037273f99956f5bd67afab6eedfe79e2115cc072d36c909` |
| 197 | `secondary:customer_096` | customer | 0.2500000 | 6423481 | `a09cc717e47977fd6069806c36bcd26a4ad01cf3ba08b09b4cc24fd686f080cd` |
| 198 | `secondary:customer_097` | customer | 0.2500000 | 6423482 | `7952cc6b15f72f8335e025bc4f768eebfd2e37a0c9d2c38894cd5769c37e9c9f` |
| 199 | `secondary:customer_098` | customer | 0.2500000 | 6423483 | `6ded250aacd42f502172b5d40df8556c41af5247088fbcfeb105db12509c4607` |
| 200 | `secondary:customer_099` | customer | 0.2500000 | 6423483 | `d4d78b30d78eb97a62dc2096f9a897e38649a908b506cf71a6f9bae0b76e7eaa` |
| 201 | `secondary:customer_100` | customer | 0.2500000 | 6423484 | `f153e6f07d99879237462a3505406750fc9a222bccca7b358ca5e590085ae615` |
| 202 | `unknown:max-uint64` | unknown | 0.5000000 | 6423415 | `f3499d9b4d47fed01eb0a4fb8357dc58d14e52efefb3d674e7e27892eb739a6a` |
| 203 | `varied:customer_001` | customer | 0.1234567 | 6423414 | `86e588b6fd5d88cc104699a447536851deacfd08f7d3f63534e72279bba141b9` |
| 204 | `varied:customer_002` | customer | 0.1234567 | 6423414 | `c0f82559a151fd38d5672508445eeb01c61e5bc7c038b9460f01fd985089edc4` |
| 205 | `varied:customer_003` | customer | 0.1234567 | 6423414 | `0c2ea565d51774cea993d640ec8f703545bb41562c122caf504251a92d54fbd5` |
| 206 | `varied:customer_004` | customer | 0.1234567 | 6423417 | `c8d52e7c73fd02a07570aa25779706f673f765c065263f2cc42c0c70396eb2d9` |
| 207 | `varied:customer_005` | customer | 0.1234567 | 6423418 | `611e8f2823ba30702e6b5b58d2eecfac076873ba2395101a8b085dcefff5aef3` |
| 208 | `varied:customer_006` | customer | 0.1234567 | 6423418 | `993ee90dff6d43db7800eea879bc64c5dbeac5fcd4d89940cf14d92bd91ca377` |
| 209 | `varied:customer_007` | customer | 0.1234567 | 6423420 | `7cf170f0c32087afe9c3db57d2cc6f3bf0d218c1e19f569cab1a32d7843b8143` |
| 210 | `varied:customer_008` | customer | 0.1234567 | 6423421 | `806eb09249d454771e7205a550484896b873f97f1039ba38f255fd82fc43432e` |
| 211 | `varied:customer_009` | customer | 0.1234567 | 6423421 | `f09edc673c18b412ffa0d5f0ead1073263123bfc7de81e40e212bcc57ca1e765` |
| 212 | `varied:customer_010` | customer | 0.1234567 | 6423423 | `76ce5bfed5e39984d561f91f6095fae3066ef3aeace28e1e6513b0e47a273c06` |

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
