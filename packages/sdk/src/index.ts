import type {
  Customer,
  CustomerWithDestination,
  DepositDestination,
  Payment,
  ReconciliationIssue,
} from "@muxflow/core";

export interface MuxFlowClientOptions {
  serverUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  defaultHeaders?: Record<string, string>;
}

export interface ApiEnvelope<T> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export class MuxFlowApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(input: {
    status: number;
    code: string;
    message: string;
    details?: Record<string, unknown>;
  }) {
    super(input.message);
    this.name = "MuxFlowApiError";
    this.status = input.status;
    this.code = input.code;
    this.details = input.details;
  }
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ReconciliationReport {
  id: string;
  tenantId: string;
  status: "running" | "passed" | "failed";
  startedAt: string;
  finishedAt: string | null;
  summary: {
    counts: {
      chainEvents: number;
      payments: number;
      ledgerEntries: number;
      webhookOutbox: number;
    };
    issues: {
      total: number;
      info: number;
      warning: number;
      critical: number;
      unresolved: number;
    };
    unmatchedPayments: number;
    rejectedEvents: number;
    passed: boolean;
  };
  issues: ReconciliationIssue[];
}

export interface WebhookEndpoint {
  id: string;
  tenantId: string;
  url: string;
  description: string | null;
  status: "active" | "disabled" | "revoked";
  eventTypes: string[];
  secretLast4: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface WebhookDelivery {
  id: string;
  paymentId: string;
  eventId: string;
  eventType: string;
  status: "pending" | "processing" | "delivered" | "retrying" | "dead_lettered";
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string;
  attemptsHistory: Array<{
    attemptNumber: number;
    status: "success" | "failure";
    httpStatus: number | null;
    error: string | null;
    durationMs: number;
    startedAt: string;
    finishedAt: string;
  }>;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
}

export class MuxFlow {
  readonly serverUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultHeaders: Record<string, string>;

  readonly customers: CustomersResource;
  readonly payments: PaymentsResource;
  readonly reconciliation: ReconciliationResource;
  readonly webhooks: WebhooksResource;

  constructor(options: MuxFlowClientOptions) {
    if (!options.serverUrl) throw new Error("serverUrl is required");
    if (!options.apiKey) throw new Error("apiKey is required");
    this.serverUrl = options.serverUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.defaultHeaders = options.defaultHeaders ?? {};
    this.customers = new CustomersResource(this);
    this.payments = new PaymentsResource(this);
    this.reconciliation = new ReconciliationResource(this);
    this.webhooks = new WebhooksResource(this);
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(`${this.serverUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }

    const headers: Record<string, string> = {
      accept: "application/json",
      ...this.defaultHeaders,
      ...(options.headers ?? {}),
    };
    if (!headers.authorization && !headers.Authorization) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    const response = await this.fetchImpl(url.toString(), {
      method,
      headers,
      body,
    });

    const text = await response.text();
    let envelope: ApiEnvelope<T> | null = null;
    if (text) {
      try {
        envelope = JSON.parse(text) as ApiEnvelope<T>;
      } catch {
        if (!response.ok) {
          throw new MuxFlowApiError({
            status: response.status,
            code: "INVALID_RESPONSE",
            message: `MUXFLOW API returned HTTP ${response.status} with a non-JSON body`,
          });
        }
      }
    }

    if (!response.ok || envelope?.success === false) {
      throw new MuxFlowApiError({
        status: response.status,
        code: envelope?.error?.code ?? "HTTP_ERROR",
        message: envelope?.error?.message ?? `MUXFLOW API returned HTTP ${response.status}`,
        details: envelope?.error?.details,
      });
    }
    if (!envelope || envelope.success !== true) {
      throw new MuxFlowApiError({
        status: response.status,
        code: "INVALID_RESPONSE",
        message: "MUXFLOW API response did not include a valid success envelope",
      });
    }
    return envelope.data as T;
  }

  async health(): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(`${this.serverUrl}/health`);
    return (await response.json()) as Record<string, unknown>;
  }

  async ready(): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(`${this.serverUrl}/ready`);
    return (await response.json()) as Record<string, unknown>;
  }

  async metrics(): Promise<string> {
    const response = await this.fetchImpl(`${this.serverUrl}/metrics`);
    return response.text();
  }
}

export class CustomersResource {
  constructor(private readonly client: MuxFlow) {}

  async create(input: {
    externalId: string;
    idempotencyKey?: string;
  }): Promise<CustomerWithDestination> {
    return this.client.request<CustomerWithDestination>("POST", "/v1/customers", {
      body: { externalId: input.externalId },
      headers: input.idempotencyKey ? { "idempotency-key": input.idempotencyKey } : undefined,
    });
  }

  async list(input?: { limit?: number; cursor?: string }): Promise<Page<CustomerWithDestination>> {
    return this.client.request<Page<CustomerWithDestination>>("GET", "/v1/customers", {
      query: input,
    });
  }

  async get(customerId: string): Promise<CustomerWithDestination> {
    return this.client.request<CustomerWithDestination>(
      "GET",
      `/v1/customers/${encodeURIComponent(customerId)}`,
    );
  }

  async getDepositAddress(customerId: string): Promise<DepositDestination> {
    return this.client.request<DepositDestination>(
      "GET",
      `/v1/customers/${encodeURIComponent(customerId)}/deposit-address`,
    );
  }

  async archive(customerId: string): Promise<CustomerWithDestination> {
    return this.client.request<CustomerWithDestination>(
      "POST",
      `/v1/customers/${encodeURIComponent(customerId)}/archive`,
    );
  }

  async suspend(customerId: string): Promise<CustomerWithDestination> {
    return this.client.request<CustomerWithDestination>(
      "POST",
      `/v1/customers/${encodeURIComponent(customerId)}/suspend`,
    );
  }
}

export class PaymentsResource {
  constructor(private readonly client: MuxFlow) {}

  async list(input?: {
    customerId?: string;
    paymentStatus?: string;
    attributionStatus?: string;
    limit?: number;
    cursor?: string;
  }): Promise<Page<Payment>> {
    return this.client.request<Page<Payment>>("GET", "/v1/payments", { query: input });
  }

  async get(paymentId: string): Promise<Payment> {
    return this.client.request<Payment>(
      "GET",
      `/v1/payments/${encodeURIComponent(paymentId)}`,
    );
  }
}

export class ReconciliationResource {
  constructor(private readonly client: MuxFlow) {}

  async latest(): Promise<ReconciliationReport> {
    return this.client.request<ReconciliationReport>("GET", "/v1/reconciliation/latest");
  }

  async run(): Promise<ReconciliationReport> {
    return this.client.request<ReconciliationReport>("POST", "/v1/reconciliation/run");
  }

  async issues(input?: {
    runId?: string;
    severity?: "info" | "warning" | "critical";
    limit?: number;
  }): Promise<ReconciliationIssue[]> {
    return this.client.request<ReconciliationIssue[]>("GET", "/v1/reconciliation/issues", {
      query: input,
    });
  }
}

export class WebhooksResource {
  constructor(private readonly client: MuxFlow) {}

  async create(input: {
    url: string;
    description?: string;
    eventTypes?: string[];
  }): Promise<{ endpoint: WebhookEndpoint; secret: string }> {
    return this.client.request<{ endpoint: WebhookEndpoint; secret: string }>(
      "POST",
      "/v1/webhooks",
      { body: input },
    );
  }

  async list(): Promise<WebhookEndpoint[]> {
    return this.client.request<WebhookEndpoint[]>("GET", "/v1/webhooks");
  }

  async deliveries(endpointId: string, input?: { limit?: number }): Promise<WebhookDelivery[]> {
    return this.client.request<WebhookDelivery[]>(
      "GET",
      `/v1/webhooks/${encodeURIComponent(endpointId)}/deliveries`,
      { query: input },
    );
  }

  async revoke(endpointId: string): Promise<WebhookEndpoint> {
    return this.client.request<WebhookEndpoint>(
      "DELETE",
      `/v1/webhooks/${encodeURIComponent(endpointId)}`,
    );
  }
}

export type { Customer, CustomerWithDestination, DepositDestination, Payment, ReconciliationIssue };
