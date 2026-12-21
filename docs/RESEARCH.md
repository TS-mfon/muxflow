# MUXFLOW M0 Protocol Research

Status: **PASS** (evidence captured 2026-12-21)

This document records the protocol, SDK, contract, event, and RPC facts that MUXFLOW is allowed to depend on. It is the evidence base for Milestone 0. Anything not verified here must not be assumed by the implementation.

## Official sources inspected

| Source | Version / revision | What was verified |
| --- | --- | --- |
| [CAP-84: Muxed Contract Addresses](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md) | Protocol 30, Implemented | `SC_ADDRESS_TYPE_MUXED_CONTRACT = 5`; `MuxedContract { uint64 id; ContractID contractId; }`; destination-only `transfer` support; `to_muxed_id` event convention; `MuxedAddressObject` requirement |
| [CAP-67: Asset Transfer Events](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0067.md) | Active | Unified asset event format; `transfer` and `mint` data maps; `to_muxed_id`; event ordering rules |
| [SEP-23: Strkeys](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0023.md) | v1.4.0, updated 2026-09-18 | `STRKEY_MUXED_CONTRACT = 22 << 3` (`0xb0`, prefix `W`); 32-byte contract ID + 8-byte big-endian uint64 ID; CRC16; valid and invalid test vectors |
| [`@stellar/stellar-sdk`](https://github.com/stellar/js-stellar-sdk) | `17.5.0`, commit `c5707a80284619de8553501dd5f9b4407fecbb8b` | W-address encode/decode/validation APIs; `Address.muxedContract`; `encodeMuxedContractAddress`; `extractBaseAddress`; `TransactionBuilder.addSacTransferOperation`; BigInt ID handling |
| [JS SDK v17.3.0 release](https://github.com/stellar/js-stellar-sdk/releases/tag/v17.3.0) | v17.3.0 | Protocol 30 / CAP-84 release that introduced W address support |
| [`stellar-asset-contract-spec`](https://github.com/stellar/stellar-asset-contract-spec) | commit `c7b51a8`; `stellar-asset-spec` `30.0.0-rc.1` | SAC `transfer(from: address, to: muxed_address, amount: i128)`; event declarations |
| [Stellar RPC `getEvents`](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getEvents) | Docs captured 2026-12-21 | Bounded ledger retention; default 120,960 ledgers; event IDs; cursor rules; ordering; 1..10000 page limit; `getHealth` fields |
| [`stellar/stellar-rpc`](https://github.com/stellar/stellar-rpc) | commit `c5b039d` | Event ingestion source; failed-transaction events are indexed; cursor construction; removal of `inSuccessfulContractCall` |
| [Stellar RPC PR #1050](https://github.com/stellar/stellar-rpc/pull/1050) | Merged | Newer RPC servers no longer return `inSuccessfulContractCall` |
| [Circle USDC contract addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses) | Captured 2026-12-21 | Stellar testnet USDC issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` |
| Stellar testnet RPC `https://soroban-testnet.stellar.org` | Live at 2026-12-21 | Protocol 30; passphrase `Test SDF Network ; September 2015`; live W-address transfer; live USDC SAC metadata and events |

## Verified protocol facts

### W address encoding

CAP-84 adds:

```text
enum SCAddressType {
    ...
    SC_ADDRESS_TYPE_MUXED_CONTRACT = 5
}

struct MuxedContract {
    uint64 id;
    ContractID contractId;
}
```

SEP-23 defines the textual form:

- Version byte: `22 << 3 = 0xb0`, prefix `W`.
- Payload: 32-byte contract ID followed by the 8-byte uint64 ID in network byte order (big-endian).
- Checksum: 2-byte CRC16 over `[version byte][payload]`.
- Encoding: RFC4648 base32 without padding.
- Length: 40-byte payload produces 43 bytes including version and checksum, encoded as 69 characters.
- Decoding must reject invalid lengths, non-zero trailing bits, invalid algorithm bits, and bad checksums. A round-trip check is required by SEP-23.

Valid SEP-23 vectors verified with the installed SDK:

```text
W address: WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC
id:        0
contract:  CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA

W address: WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAACWJY
id:        9223372036854775808
contract:  CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA
```

Rejected invalid vectors include:

```text
WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWD
WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWCA
WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAAIOUI
W47QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAADXHW
WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWA
GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ
```

The installed SDK (`@stellar/stellar-sdk@17.5.0`) exposes:

- `StrKey.encodeMuxedContract(data: Uint8Array): string`
- `StrKey.decodeMuxedContract(address: string): Uint8Array`
- `StrKey.isValidMuxedContract(address: string): boolean`
- `Address.muxedContract(buffer: Uint8Array): Address`
- `Address.fromString(address)` with `Address.type === "muxedContract"`
- `Address.toScAddress()` and `Address.toScVal()`
- `encodeMuxedContractAddress(contractId, id: string): string`
- `extractBaseAddress(address): string`
- `TransactionBuilder.addSacTransferOperation(destination, asset, amount)`

The SDK uses `bigint` internally for the 64-bit ID. MUXFLOW will use `bigint` internally and decimal strings at API/JSON boundaries.

### SAC transfer interface

The protocol 30 SAC specification declares:

```text
transfer(
    from: address,
    to: muxed_address,
    amount: i128
)
```

The `to` parameter is `muxed_address`, not `address`. A normal `address` parameter rejects a `W...` value; a contract that declares `address` cannot be assumed to accept muxed contract destinations. CAP-84 deliberately limits muxed contract destinations to the SAC `transfer` path (plus issuer-side `mint` semantics). It does not provide universal Soroban contract support.

The installed SDK's `TransactionBuilder.addSacTransferOperation` accepts a `W...` destination, resolves the base `C...` for ledger footprint construction, and submits the `W...` value as the contract argument. This was verified with a real testnet transaction.

### SAC event representation

The SAC spec declares two transfer event forms:

1. Muxed destination:

```text
topics: ["transfer", from: Address, to: Address, sep0011_asset: String]
data:   { amount: i128, to_muxed_id: Option<u64> }
```

2. Non-muxed destination (`TransferWithAmountOnly`):

```text
topics: ["transfer", from: Address, to: Address, sep0011_asset: String]
data:   amount: i128
```

CAP-84's prose shows the topics without `sep0011_asset`, but the protocol 30 SAC specification and the live testnet events both include it. MUXFLOW therefore treats the four-topic form as the canonical SAC event:

- topic 0: `ScVal` symbol `transfer`
- topic 1: `ScVal` address for `from`
- topic 2: `ScVal` address for the base `to` (`C...` for muxed contract destinations)
- topic 3: `ScVal` string containing the SEP-11 asset identifier (`native` or `CODE:ISSUER`)
- data: `ScVal` map with `amount` (`scvI128`) and, for muxed destinations, `to_muxed_id` (`scvU64`)

For a muxed contract destination, CAP-84 requires `to_muxed_id` to be an `SCV_U64`. It is never inferred from a memo or from the transaction hash.

### Live W-address transfer evidence

Evidence file: [`docs/evidence/m0-testnet-transfer.json`](evidence/m0-testnet-transfer.json)

Observed on Stellar testnet:

- Protocol: 30
- Network passphrase: `Test SDF Network ; September 2015`
- SAC contract: `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` (native XLM SAC)
- Destination W address: `WDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGD7777777777777AZS`
- Muxed ID: `18446744073709551615` (`2^64 - 1`)
- Transaction status: `SUCCESS`
- Transaction ledger: `6360467`
- Transaction hash: `c2bea3ff0adc9336dd2c8dc597956897abef3e146403ce68362b7f480d44399b`
- Event ID: `0027317997752352768-0000000000`
- Raw event topics:

```text
AAAADwAAAAh0cmFuc2Zlcg==
AAAAEgAAAAAAAAAAbnqqBRgtinJzsdFI9hTme1H5tPRAq4POQbna0LubhOo=
AAAAEgAAAAHXkotywnA8z+r365/0701QSlWouXn8m0UOoshCtNHOYQ==
AAAADgAAAAZuYXRpdmUAAA==
```

- Raw event value:

```text
AAAAEQAAAAEAAAACAAAADwAAAAZhbW91bnQAAAAAAAoAAAAAAAAAAAAAAAAAD0JAAAAADwAAAAt0b19tdXhlZF9pZAAAAAAF//////////8=
```

- Decoded topics: `scvSymbol("transfer")`, `scvAddress(source G...)`, `scvAddress(base C...)`, `scvString("native")`
- Decoded value map:
  - `amount` = `scvI128` `1000000`
  - `to_muxed_id` = `scvU64` `18446744073709551615`

The same transaction also produced native-SAC fee events (`topics[0] = "fee"`). A contract-ID filter alone is therefore insufficient; the decoder must require the `transfer` symbol and the expected SAC event shape.

### Live testnet USDC evidence

Evidence file: [`docs/evidence/m0-usdc-sac-evidence.json`](evidence/m0-usdc-sac-evidence.json)

Verified against Stellar testnet:

- Code: `USDC`
- Issuer: `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`
- Computed and on-chain SAC contract: `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`
- Contract instance executable: `stellar_asset`
- Metadata: symbol `USDC`, name `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, decimal `7`
- Asset info: `AlphaNum4`, code `USDC`, issuer bytes `423e7d05f2ecafbfec192b215a3f1be96aedb8d8e70254abe3413e0207de56b2`
- Live transfer event `sep0011_asset` topic: `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`
- Live non-muxed transfer event data: `scvI128`

This proves the configured USDC contract is a SAC with the expected metadata and event asset string. It does not prove that Circle provides a programmatic testnet faucet; the simulator must label a test-only asset when USDC cannot be obtained.

### Stellar RPC semantics

Verified from the `getEvents` documentation and the `stellar-rpc` source:

- RPC history is bounded and ledger-denominated. The stock default retention window is `120960` ledgers (approximately 7 days depending on ledger cadence). `getHealth` exposes `ledgerRetentionWindow`, `oldestLedger`, and `latestLedger`.
- Clients must deduplicate using the event's unique `id`. MUXFLOW will also persist its own durable event identity.
- `startLedger` is inclusive; `endLedger` is exclusive.
- A request cannot mix `cursor` with `startLedger` or `endLedger`.
- The cursor's ledger must remain within the RPC's retained range.
- Page limit is `1..10000`, default `100`.
- Events are returned in deterministic execution order. A transaction can emit multiple events; the transaction hash alone is not a unique payment identity.
- Event IDs are derived from the ledger/transaction/operation/event position and are unique within the RPC stream.
- `getEvents` indexes events from failed transactions. The RPC source explicitly does not skip failed transactions when inserting events, and the differential test corpus contains a failed transaction whose events are indexed.
- Newer RPC servers no longer return `inSuccessfulContractCall`. The JS SDK types mark it deprecated/optional.
- `getTransaction(hash)` returns `SUCCESS`, `FAILED`, or `NOT_FOUND` with the landed transaction metadata.

## Consequential implementation rules

1. Every candidate event must be verified by calling `getTransaction(txHash)` and requiring `status === "SUCCESS"`. `inSuccessfulContractCall` must never be used as proof.
2. The event identity stored by MUXFLOW is scoped by network and contract, for example `(network, contract_id, event_id)`. Transaction hashes are not sufficient.
3. The indexer stores both the RPC pagination cursor and its own durable checkpoint. A cursor is a transport detail, not the recovery record of truth.
4. If the local checkpoint is older than the RPC's `oldestLedger`, the RPC cannot supply the missing history. MUXFLOW must raise an explicit unrecoverable-gap alert and document archive recovery instead of silently skipping.
5. The decoder must accept only the verified SAC transfer path: contract allowlist, `transfer` symbol, expected `sep0011_asset` string, valid `from`/`to` address types, positive `i128` amount, and a `to_muxed_id` of type `scvU64` for muxed contract attribution.
6. Non-muxed transfers, wrong-asset events, unsupported contracts, malformed XDR, failed transactions, and missing/invalid muxed IDs must never create customer credits.
7. MUXFLOW must not claim universal Soroban contract compatibility. Only verified SAC-compatible payment paths are supported.

## Resolved M0 questions

| Question | Resolution |
| --- | --- |
| Does the SAC event include `sep0011_asset`? | Yes. Live protocol 30 events and the SAC spec show four topics. CAP-84 prose omitted the fourth topic; the implementation must use the four-topic form. |
| Is `to_muxed_id` an `SCV_U64`? | Yes, for muxed contract destinations. CAP-84 requires `SCV_U64`. |
| Are failed-transaction events returned by `getEvents`? | Yes. Transaction verification via `getTransaction` is mandatory. |
| Does `inSuccessfulContractCall` still exist? | No on newer RPCs. It is deprecated/optional and must not be relied on. |
| Can the RPC cursor alone guarantee recovery? | No. Persist a durable local checkpoint and alert when the RPC retention window has moved past it. |
| Is native XLM a SAC? | Yes. Native XLM SAC on testnet is `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`. |
| Is testnet USDC a verified SAC? | Yes. Its SAC contract and metadata were verified on-chain; its asset event string is `USDC:GBBD...`. |

