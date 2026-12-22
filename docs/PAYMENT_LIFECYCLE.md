# Payment Lifecycle

MUXFLOW keeps four independent status dimensions for every payment record. A single status cannot accurately represent blockchain observation, attribution, accounting, and notification, so the database stores them separately.

## Status dimensions

| Dimension | Values | Meaning |
| --- | --- | --- |
| `payment_status` | `observed`, `validating`, `confirmed`, `rejected` | Blockchain/payment finality |
| `attribution_status` | `unmatched`, `attributed`, `rejected` | Whether a customer destination matched |
| `accounting_status` | `not_applicable`, `pending`, `posted`, `reversed`, `failed` | Ledger state for the payment |
| `webhook_status` | `not_applicable`, `pending`, `delivered`, `retrying`, `dead_lettered` | Notification state aggregate |

The state transition rules are defined in `packages/core/src/payment-state.ts`:

```text
payment_status:      observed -> validating -> confirmed
                     observed -> rejected
                     validating -> rejected
                     confirmed and rejected are terminal

attribution_status:  unmatched -> attributed
                     unmatched -> rejected
                     attributed and rejected are terminal

accounting_status:   not_applicable -> pending | posted
                     pending -> posted | failed
                     failed -> pending
                     posted -> reversed
                     reversed is terminal
```

Webhook delivery is deliberately separate. A webhook failure, retry, or dead-letter changes only `webhook_status`; it never changes `payment_status`, `attribution_status`, or the ledger.

## Finality

For MUXFLOW, a payment is **confirmed** only when all of the following are true:

1. A contract event was observed in a closed Stellar ledger.
2. The event is a verified SAC `transfer` event for the configured asset contract and destination contract.
3. The event carries a valid `to_muxed_id` (`scvU64`) and a positive `i128` amount.
4. `getTransaction(transactionHash)` reports `status === "SUCCESS"` for the transaction.
5. The event has not already been processed under `(network, contract_id, event_id)`.
6. The database transaction containing the chain event, payment, ledger credit, and webhook outbox row commits.

These are distinct operational stages and must not be conflated:

```text
transaction submitted
  != transaction accepted for processing
  != transaction included in a ledger
  != successful transaction with a verified transfer event
  != MUXFLOW database commit
  != downstream webhook delivery
```

Only the verified event plus the committed database transaction makes a payment financially confirmed.

## Processing paths

### Valid muxed payment to a known customer

The payment engine runs one database transaction that:

1. inserts the raw `chain_events` row with its decode result and transaction status;
2. resolves the destination by `(tenant, network, destination contract, muxed_id)`;
3. inserts one `payments` row with `payment_status = confirmed`;
4. inserts one append-only `ledger_entries` credit referencing the payment, chain event, customer, asset, network, contract, transaction hash, event ID, ledger sequence, and exact raw amount;
5. inserts webhook outbox rows for active `payment.confirmed` endpoints, if webhook delivery is configured.

The payment is `attributed` and its accounting is `posted`.

### Unknown muxed ID

The event is still a valid observed payment, but attribution returns `unmatched`. MUXFLOW inserts a payment with:

- `attribution_status = unmatched`;
- `customer_id = NULL`;
- `accounting_status = not_applicable`;
- no ledger entry.

An unmatched payment is preserved for investigation. It is never assigned to the nearest customer, inferred from the amount, or auto-mapped to a new customer.

### Invalid, unsupported, or failed event

Events with a wrong asset contract, wrong destination contract, unsupported signature, missing or invalid muxed ID, invalid amount, malformed XDR, or a failed/not-found transaction are stored in `chain_events` with an explicit decode/rejection reason. They do not create a customer payment or ledger credit.

Non-muxed transfers are recorded as ignored with reason `NON_MUXED_TRANSFER`; they are not customer payments.

### Duplicate event

The canonical event identity is scoped by network and contract:

```text
(network_id, contract_id, event_id)
```

`chain_events`, `payments`, and `ledger_entries` each have unique source identities derived from that event. A duplicate RPC delivery returns the existing record; it does not create a second payment, a second ledger entry, or a second webhook outbox row. A transaction hash alone is not sufficient because one transaction can emit multiple relevant transfer events.

## Partial and multiple payments

MUXFLOW records the exact received amount for each transfer. It does not infer invoice settlement or silently mark an invoice paid when the received amount is lower than expected. Multiple transfers to the same customer create multiple payment records and multiple ledger credits; customer totals are the exact integer sum of those credits.

Amounts are stored in the asset's smallest units as exact integer strings (`amountRaw`) and formatted using the configured asset decimals (`amount`). Floating-point arithmetic is never used for money.

## Immutability and corrections

- `ledger_entries` is append-only. A database trigger rejects updates and deletes.
- Once `payments.payment_status = confirmed`, a trigger rejects changes to the amount, customer, muxed ID, network, asset, contracts, chain event, event ID, transaction hash, ledger, or `confirmed_at`.
- Financial corrections must use compensating ledger entries (`entry_type = compensation`), never destructive edits.
- Reconciliation is read-only by default and proposes or records issues; it does not rewrite financial history.
- Webhook failures do not alter financial records.

## Payment record fields

The API returns payments with the following core fields:

```json
{
  "id": "uuid",
  "tenantId": "uuid",
  "networkId": "testnet",
  "assetId": "uuid",
  "assetContractId": "C...",
  "destinationContractId": "C...",
  "chainEventId": "uuid",
  "eventId": "0000000100...",
  "transactionHash": "64-hex-characters",
  "ledger": 100000,
  "customerId": "uuid-or-null",
  "muxedId": "100001",
  "amountRaw": "25000000",
  "amount": "2.5000000",
  "paymentStatus": "confirmed",
  "attributionStatus": "attributed",
  "accountingStatus": "posted",
  "webhookStatus": "delivered",
  "rejectionReason": null,
  "createdAt": "2026-01-01T00:00:00.000Z",
  "confirmedAt": "2026-01-01T00:00:00.000Z"
}
```

The actual `amount` precision follows the configured asset decimals. For USDC with 7 decimals, `25000000` raw units formats as `2.5000000`, not `25.000000`.
