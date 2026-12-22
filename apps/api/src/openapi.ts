export function buildOpenApiDocument(): Record<string, unknown> {
  const envelope = {
    type: "object",
    properties: {
      success: { type: "boolean" },
      data: {},
      error: {
        type: "object",
        properties: {
          code: { type: "string" },
          message: { type: "string" },
          details: { type: "object" },
        },
      },
    },
    required: ["success"],
  };
  return {
    openapi: "3.0.3",
    info: {
      title: "MUXFLOW API",
      version: "0.1.0",
      description:
        "Self-hosted Stellar payment attribution and reconciliation API. All /v1 endpoints require a Bearer API key.",
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer" },
        metricsToken: {
          type: "apiKey",
          in: "header",
          name: "x-metrics-token",
          description: "Optional when MUXFLOW_METRICS_TOKEN is configured; Bearer auth is also accepted.",
        },
      },
      schemas: { Envelope: envelope },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      "/health": {
        get: {
          summary: "Liveness and database dependency check",
          security: [],
          responses: { "200": { description: "ok" }, "503": { description: "database unavailable" } },
        },
      },
      "/ready": {
        get: {
          summary: "Readiness check for database, runtime config and checkpoint gaps",
          security: [],
          responses: { "200": { description: "ready" }, "503": { description: "not ready" } },
        },
      },
      "/metrics": {
        get: {
          summary: "Prometheus metrics",
          security: [{}, { metricsToken: [] }, { bearerAuth: [] }],
          responses: { "200": { description: "text/plain metrics" }, "401": { description: "metrics token required" } },
        },
      },
      "/openapi.json": {
        get: {
          summary: "OpenAPI 3.0 description of the MUXFLOW API",
          security: [],
          responses: { "200": { description: "OpenAPI document" } },
        },
      },
      "/v1/customers": {
        post: {
          summary: "Create a customer and allocate a W address",
          parameters: [
            {
              name: "Idempotency-Key",
              in: "header",
              required: false,
              schema: { type: "string" },
            },
          ],
          responses: { "201": { description: "created" }, "409": { description: "conflict" } },
        },
        get: {
          summary: "List customers with cursor pagination",
          parameters: [
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500 } },
            { name: "cursor", in: "query", schema: { type: "string" } },
          ],
          responses: { "200": { description: "page" } },
        },
      },
      "/v1/customers/{id}": {
        get: { summary: "Get customer with deposit destination", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { "200": { description: "customer" }, "404": { description: "not found" } } },
      },
      "/v1/customers/{id}/deposit-address": {
        get: { summary: "Get deposit destination", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { "200": { description: "destination" } } },
      },
      "/v1/customers/{id}/payments": {
        get: { summary: "Get customer payment history", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { "200": { description: "page" } } },
      },
      "/v1/customers/{id}/archive": {
        post: { summary: "Archive a customer while preserving its destination reservation", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { "200": { description: "archived" } } },
      },
      "/v1/customers/{id}/suspend": {
        post: { summary: "Suspend a customer while preserving its destination reservation", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { "200": { description: "suspended" } } },
      },
      "/v1/payments": {
        get: {
          summary: "Search payments",
          parameters: [
            { name: "customerId", in: "query", schema: { type: "string", format: "uuid" } },
            { name: "paymentStatus", in: "query", schema: { type: "string" } },
            { name: "attributionStatus", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500 } },
            { name: "cursor", in: "query", schema: { type: "string" } },
          ],
          responses: { "200": { description: "page" } },
        },
      },
      "/v1/payments/{id}": {
        get: { summary: "Get payment details", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { "200": { description: "payment" }, "404": { description: "not found" } } },
      },
      "/v1/reconciliation/latest": {
        get: { summary: "Get the latest reconciliation report", responses: { "200": { description: "report" }, "404": { description: "no run" } } },
      },
      "/v1/reconciliation/run": {
        post: { summary: "Run read-only reconciliation", responses: { "200": { description: "report" } } },
      },
      "/v1/reconciliation/issues": {
        get: {
          summary: "List reconciliation issues",
          parameters: [
            { name: "runId", in: "query", schema: { type: "string", format: "uuid" } },
            { name: "severity", in: "query", schema: { type: "string", enum: ["info", "warning", "critical"] } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 2000 } },
          ],
          responses: { "200": { description: "issues" } },
        },
      },
      "/v1/webhooks": {
        post: { summary: "Register a webhook endpoint (secret returned once)", responses: { "201": { description: "created" }, "503": { description: "encryption key not configured" } } },
        get: { summary: "List webhook endpoints", responses: { "200": { description: "endpoints" } } },
      },
      "/v1/webhooks/{id}/deliveries": {
        get: { summary: "List webhook deliveries for an endpoint", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { "200": { description: "deliveries" } } },
      },
      "/v1/webhooks/{id}": {
        delete: { summary: "Revoke a webhook endpoint", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { "200": { description: "revoked" } } },
      },
    },
  };
}
