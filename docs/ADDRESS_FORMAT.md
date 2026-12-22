# Address Format and uint64 IDs

MUXFLOW uses Stellar **muxed contract addresses** (`W...`) as virtual customer deposit destinations. A `W...` value is not a separate wallet or contract: it is a single Stellar contract address plus a 64-bit unsigned integer ID, encoded together using the StrKey format defined by CAP-84 / SEP-23.

## Binary layout

The decoded StrKey payload is exactly 40 bytes:

| Offset | Length | Meaning |
| --- | --- | --- |
| `0` | 32 bytes | The underlying contract ID (`C...`) |
| `32` | 8 bytes | The unsigned 64-bit muxed ID, big-endian |

The string form is a canonical StrKey value beginning with `W` (69 characters total, matching `^W[A-Z2-7]{68}$`). MUXFLOW validates the checksum and re-encodes every decoded address to ensure it is canonical.

## ID range

The protocol ID is an unsigned 64-bit integer:

```text
0 <= muxed_id <= 18446744073709551615
```

`18446744073709551615` is `2^64 - 1`. JavaScript `number` cannot represent every value in this range exactly, so MUXFLOW never uses `number` for an ID:

- TypeScript internals use `bigint`.
- JSON and API responses serialize IDs as decimal strings.
- PostgreSQL stores IDs as `NUMERIC(20, 0)` because PostgreSQL `BIGINT` is signed and would truncate the upper half of the protocol range.
- The allocation counter is `muxed_id_counters.next_id NUMERIC(20, 0)`.

## Allocation rules

Each `(network_id, contract_id)` namespace has a monotonic database-backed allocator:

1. `allocateMuxedId` atomically increments `muxed_id_counters.next_id` with `UPDATE ... RETURNING`.
2. The first allocation in a namespace returns `0`; subsequent allocations return `1`, `2`, and so on.
3. If the counter is not present, it is inserted and the atomic update is retried.
4. If the next ID would exceed `2^64 - 1`, allocation fails with `ID_SPACE_EXHAUSTED`.
5. IDs are never recycled. Archiving or suspending a customer changes status only; the `deposit_destinations` row and its reserved ID remain in place.

The database enforces the important invariants:

- `UNIQUE (network_id, contract_id, muxed_id)` on `deposit_destinations`.
- `UNIQUE (deposit_address)` on `deposit_destinations`.
- `UNIQUE (customer_id, network_id, contract_id)` on `deposit_destinations`.
- A trigger makes the destination identity (`tenant_id`, `customer_id`, `network_id`, `contract_id`, `muxed_id`, `deposit_address`, `created_at`) immutable.
- A check constraint limits `muxed_id` to `0 .. 18446744073709551615`.

## Generating and decoding

The public address factory is in `@muxflow/address-factory` and re-exports the Stellar helpers from `@muxflow/stellar`:

```ts
import { AddressFactory, decodeMuxedContractAddress } from "@muxflow/address-factory";

const factory = new AddressFactory({
  networkId: "testnet",
  contractId: "C...your-verified-destination-contract...",
});

const generated = factory.generate(100001n);
console.log(generated.depositAddress); // W...
console.log(generated.muxedIdDecimal); // "100001"

const decoded = decodeMuxedContractAddress(generated.depositAddress);
console.log(decoded.contractId);      // C...
console.log(decoded.muxedIdDecimal);  // "100001"
```

The CLI exposes the same decode operation without requiring a database:

```bash
muxflow customer decode W... --json
```

The customer API and SDK return `destination.muxedId` as a decimal string. Do not convert it to a JavaScript `number` before sending it back to MUXFLOW.

## Network and contract binding

Every customer destination is bound to a configured network and destination contract. MUXFLOW rejects:

- a request whose network does not match the configured runtime network (`WRONG_NETWORK`);
- a request whose destination contract does not match the configured destination contract (`WRONG_DESTINATION_CONTRACT`);
- malformed contract IDs (`INVALID_CONTRACT_ID`);
- malformed or non-canonical `W...` addresses (`INVALID_ADDRESS`);
- IDs below `0`, above `2^64 - 1`, non-decimal strings, or values that lose precision (`INVALID_MUXED_ID`).

The address is only a destination. MUXFLOW never asks for, stores, or uses a private key, seed phrase, or custody credential.

## Scope and limitations

A `W...` address is supported only when the underlying contract is a verified Stellar Asset Contract (SAC) that accepts a `MuxedAddress` destination for the `transfer` path. CAP-84 does not make arbitrary Soroban contracts accept muxed destinations. See [`STELLAR_COMPATIBILITY.md`](STELLAR_COMPATIBILITY.md) for the verified payment path and the explicit list of unsupported contracts and events.
