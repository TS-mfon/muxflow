# TypeScript SDK

`@muxflow/sdk` is the TypeScript client for the MUXFLOW REST API. It has no MUXFLOW-hosted dependency; it talks only to the `serverUrl` you configure.

## Installation

From a source checkout, build release tarballs first:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm pack:release
```

Install the SDK and its core dependency from the generated tarballs:

```bash
npm install ./artifacts/release/muxflow-core-0.1.0.tgz \
            ./artifacts/release/muxflow-sdk-0.1.0.tgz
```

The package is not automatically published to a public registry by this repository.

## Construction

```ts
import { MuxFlow } from "@muxflow/sdk";

const mux = new MuxFlow({
  serverUrl: process.env.MUXFLOW_SERVER_URL ?? "http://localhost:3000",
  apiKey: process.env.MUXFLOW_API_KEY!,
});
```

The constructor requires `serverUrl` and `apiKey`. You may pass `fetchImpl` for a custom HTTP implementation and `defaultHeaders` for additional headers. The client sends `Authorization: Bearer <apiKey>` unless a header is already supplied.

## Error handling

Non-success envelopes and non-2xx responses throw `MuxFlowApiError`:

```ts
import { MuxFlowApiError } from "@muxflow/sdk";

try {
  await mux.customers.get("not-a-customer");
} catch (error) {
  if (error instanceof MuxFlowApiError) {
    console.error(error.status, error.code, error.message, error.details);
  }
}
```

`MuxFlowApiError` exposes `status`, `code`, `message`, and optional `details`.

## Customers

```ts
const customer = await mux.customers.create({
  externalId: "customer_001",
  idempotencyKey: "customer-001-create",
});

console.log(customer.id);
console.log(customer.destination.depositAddress); // W...
console.log(customer.destination.muxedId);        // decimal string

const page = await mux.customers.list({ limit: 100 });
const same = await mux.customers.get(customer.id);
const destination = await mux.customers.getDepositAddress(customer.id);

await mux.customers.suspend(customer.id);
await mux.customers.archive(customer.id);
```

Available methods:

| Method | HTTP operation |
| --- | --- |
| `customers.create({ externalId, idempotencyKey? })` | `POST /v1/customers` |
| `customers.list({ limit?, cursor? })` | `GET /v1/customers` |
| `customers.get(id)` | `GET /v1/customers/:id` |
| `customers.getDepositAddress(id)` | `GET /v1/customers/:id/deposit-address` |
| `customers.suspend(id)` | `POST /v1/customers/:id/suspend` |
| `customers.archive(id)` | `POST /v1/customers/:id/archive` |

The list methods return `Page<T>`:

```ts
interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
```

## Payments

```ts
const payments = await mux.payments.list({
  customerId: customer.id,
  limit: 100,
});

for (const payment of payments.items) {
  console.log(payment.id, payment.amount, payment.amountRaw, payment.attributionStatus);
}

const one = await mux.payments.get(payments.items[0]!.id);
```

`payments.list` accepts `customerId`, `paymentStatus`, `attributionStatus`, `limit`, and `cursor`. `muxedId`, `amountRaw`, and other exact values are decimal strings; never convert a muxed ID to a JavaScript `number`.

## Reconciliation

```ts
const report = await mux.reconciliation.run();
console.log(report.status, report.summary.issues.unresolved);

const latest = await mux.reconciliation.latest();
const issues = await mux.reconciliation.issues({
  severity: "critical",
  limit: 100,
});
```

Reconciliation is read-only. `run()` creates a new audit run; `latest()` returns the latest report; `issues()` returns findings, optionally filtered by `runId`, `severity`, or `limit`.

## Webhooks

```ts
const created = await mux.webhooks.create({
  url: "https://merchant.example/webhooks/muxflow",
  description: "Production",
  eventTypes: ["payment.confirmed"],
});

// Store created.secret securely now. It is returned only once.
console.log(created.endpoint.id, created.secret);

const endpoints = await mux.webhooks.list();
const deliveries = await mux.webhooks.deliveries(created.endpoint.id, { limit: 50 });
await mux.webhooks.revoke(created.endpoint.id);
```

Webhook endpoint management requires the server to have `MUXFLOW_ENCRYPTION_KEY` configured.

## Health, readiness, and metrics

```ts
console.log(await mux.health());
console.log(await mux.ready());
console.log(await mux.metrics());
```

`health()` and `ready()` return the parsed JSON response. `metrics()` returns Prometheus text; when `MUXFLOW_METRICS_TOKEN` is configured on the server, call the metrics endpoint with your own authorized fetch/headers rather than relying on the API key.

## Types

The SDK re-exports `Customer`, `CustomerWithDestination`, `DepositDestination`, `Payment`, and `ReconciliationIssue` from `@muxflow/core`, plus `MuxFlowApiError`, `Page`, `ReconciliationReport`, `WebhookEndpoint`, and `WebhookDelivery`.
