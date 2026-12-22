# REST API

The MUXFLOW API is a Fastify service backed by the operator's PostgreSQL database. It exposes customer, payment, reconciliation, webhook, health, readiness, metrics, and OpenAPI endpoints.

## Base URL and authentication

Default local base URL: `http://localhost:3000`.

All `/v1/*` routes require an API key. Send either:

```http
Authorization: Bearer mf_<prefix>_<secret>
```

or:

```http
x-api-key: mf_<prefix>_<secret>
```

API keys are stored as SHA-256 hashes. Each key has `read` and/or `write` permissions; `GET` routes require `read` and mutating routes require `write`. A key issued for another tenant is rejected. Keys can be rotated or revoked with the CLI; rotation atomically revokes the previous key and returns the replacement once.

`/health`, `/ready`, and `/openapi.json` do not require authentication. `/metrics` is unauthenticated unless `MUXFLOW_METRICS_TOKEN` is configured, in which case send `Authorization: Bearer <token>` or `x-metrics-token: <token>`.

## Response envelope

Successful responses:

```json
{ "success": true, "data": {} }
```

Errors:

```json
{
  "success": false,
  "error": {
    "code": "CUSTOMER_NOT_FOUND",
    "message": "customer ... was not found",
    "details": {}
  }
}
```

Common HTTP statuses: `400` validation/domain input error, `401` missing/invalid API key, `403` insufficient permission, `404` not found, `409` conflict/idempotency/state error, `422` rejected webhook URL, `429` rate limited, `503` unavailable dependency/configuration.

The API applies a per-API-key in-process rate limit (`MUXFLOW_RATE_LIMIT_PER_MINUTE`, default 600 per window). A limited response includes `retry-after`.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | none | Liveness plus database connectivity check |
| `GET` | `/ready` | none | Database, runtime config, and checkpoint-gap readiness check |
| `GET` | `/metrics` | optional token | Prometheus metrics |
| `GET` | `/openapi.json` | none | OpenAPI 3.0 description |
| `POST` | `/v1/customers` | write | Create a customer and allocate a `W...` address |
| `GET` | `/v1/customers` | read | List customers with cursor pagination |
| `GET` | `/v1/customers/:id` | read | Get a customer and destination |
| `GET` | `/v1/customers/:id/deposit-address` | read | Get the customer destination |
| `GET` | `/v1/customers/:id/payments` | read | Get a customer's payment page |
| `POST` | `/v1/customers/:id/archive` | write | Archive customer and reserve destination |
| `POST` | `/v1/customers/:id/suspend` | write | Suspend customer and reserve destination |
| `GET` | `/v1/payments` | read | Search payments |
| `GET` | `/v1/payments/:id` | read | Get one payment |
| `GET` | `/v1/reconciliation/latest` | read | Latest reconciliation report |
| `POST` | `/v1/reconciliation/run` | write | Run read-only reconciliation |
| `GET` | `/v1/reconciliation/issues` | read | List issues, optionally filtered |
| `POST` | `/v1/webhooks` | write | Register a webhook endpoint |
| `GET` | `/v1/webhooks` | read | List webhook endpoints |
| `GET` | `/v1/webhooks/:id/deliveries` | read | Delivery history for an endpoint |
| `DELETE` | `/v1/webhooks/:id` | write | Revoke a webhook endpoint |

## Customers

### Create

```bash
curl -X POST http://localhost:3000/v1/customers \
  -H "Authorization: Bearer $MUXFLOW_API_KEY" \
  -H "Idempotency-Key: customer-001-create" \
  -H "content-type: application/json" \
  -d '{"externalId":"customer_001"}'
```

Request body:

```json
{ "externalId": "customer_001" }
```

The response is `201` with a customer and destination:

```json
{
  "success": true,
  "data": {
    "id": "uuid",
    "tenantId": "uuid",
    "externalId": "customer_001",
    "status": "active",
    "createdAt": "2026-01-01T00:00:00.000Z",
    "updatedAt": "2026-01-01T00:00:00.000Z",
    "archivedAt": null,
    "destination": {
      "id": "uuid",
      "tenantId": "uuid",
      "customerId": "uuid",
      "networkId": "testnet",
      "contractId": "C...",
      "muxedId": "100001",
      "depositAddress": "W...",
      "status": "active",
      "createdAt": "2026-01-01T00:00:00.000Z",
      "archivedAt": null
    }
  }
}
```

`externalId` must be 1-255 characters and unique within the tenant. Repeating the same `externalId` returns the existing customer/destination. Reusing an idempotency key with a different request payload returns `409 IDEMPOTENCY_CONFLICT`.

### List and pagination

`GET /v1/customers?limit=100&cursor=<nextCursor>` returns:

```json
{
  "success": true,
  "data": {
    "items": [],
    "nextCursor": "base64url-cursor-or-null"
  }
}
```

`limit` is 1-500. Use the returned `nextCursor` unchanged for the next page.

### Get, deposit address, archive, suspend

- `GET /v1/customers/:id` returns the customer with destination.
- `GET /v1/customers/:id/deposit-address` returns only the destination.
- `POST /v1/customers/:id/archive` sets the customer and destination to `archived`; the ID remains reserved forever.
- `POST /v1/customers/:id/suspend` sets the customer and destination to `suspended`; the ID remains reserved.

The customer ID in these routes is the internal UUID, not `externalId`.

## Payments

`GET /v1/payments` supports:

| Query | Meaning |
| --- | --- |
| `customerId` | Internal customer UUID |
| `paymentStatus` | `observed`, `validating`, `confirmed`, `rejected` |
| `attributionStatus` | `unmatched`, `attributed`, `rejected` |
| `limit` | 1-500 |
| `cursor` | Opaque next-page cursor |

`GET /v1/customers/:id/payments` returns the same page shape restricted to one customer.

`GET /v1/payments/:id` returns one payment or `404 PAYMENT_NOT_FOUND`. Amounts are returned both as exact raw integer strings (`amountRaw`) and formatted decimal strings (`amount`). Unknown muxed IDs remain `unmatched` with `customerId: null` and no ledger credit.

## Reconciliation

- `POST /v1/reconciliation/run` executes a read-only reconciliation run and returns the report.
- `GET /v1/reconciliation/latest` returns the latest run or `404 RECONCILIATION_RUN_NOT_FOUND`.
- `GET /v1/reconciliation/issues` supports `runId`, `severity` (`info`, `warning`, `critical`), and `limit` (1-2000). Without `runId`, it returns issues from the latest run.

Reconciliation never edits financial records. See [`RECONCILIATION.md`](RECONCILIATION.md).

## Webhooks

`POST /v1/webhooks` accepts:

```json
{
  "url": "https://merchant.example/webhooks/muxflow",
  "description": "Production",
  "eventTypes": ["payment.confirmed"]
}
```

The response includes the endpoint metadata and the plaintext `secret` exactly once. `GET /v1/webhooks/:id/deliveries` returns outbox rows and attempt history. `DELETE /v1/webhooks/:id` revokes the endpoint. Webhook routes return `503 WEBHOOK_SECRET_UNAVAILABLE` when `MUXFLOW_ENCRYPTION_KEY` is not configured. See [`WEBHOOKS.md`](WEBHOOKS.md).

## Health, readiness, metrics, and OpenAPI

- `/health` returns `200` only when the API can query PostgreSQL; otherwise `503 DATABASE_ERROR`.
- `/ready` verifies the database, loads the runtime configuration, and fails with `503` if a checkpoint has an unrecoverable gap.
- `/metrics` returns Prometheus text format with API request counters/histograms and process metrics.
- `/openapi.json` returns the OpenAPI 3.0 document generated by `apps/api/src/openapi.ts`. The M5 verifier checks that the documented paths match the actual Fastify routes.

## Validation and limits

- Request bodies are limited to 256 KiB.
- All request bodies, query parameters, and UUID path parameters are validated with Zod.
- Unknown fields in customer/webhook create bodies are rejected.
- SQL queries use parameter binding; user input is never interpolated into SQL.
- Error messages do not include API keys or webhook signing secrets.
