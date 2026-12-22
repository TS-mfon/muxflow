import { MuxFlowError, type Payment } from "@muxflow/core";
import {
  findActiveWebhookEndpoints,
  getWebhookEndpointById,
  insertWebhookEndpoint,
  insertWebhookOutbox,
  listWebhookAttempts,
  listWebhookEndpoints,
  listWebhookOutboxForEndpoint,
  revokeWebhookEndpoint,
  updatePaymentWebhookAggregate,
  type Database,
  type Queryable,
  type WebhookAttemptRow,
  type WebhookEndpointRow,
  type WebhookOutboxRow,
} from "@muxflow/database";
import { decryptWebhookSecret, encryptWebhookSecret, generateWebhookSecret, parseEncryptionKey, webhookSecretLast4 } from "./crypto.js";
import { buildPaymentConfirmedPayload } from "./payload.js";
import { validateWebhookTarget, type WebhookUrlPolicy } from "./url-policy.js";

export interface PublicWebhookEndpoint {
  id: string;
  tenantId: string;
  url: string;
  description: string | null;
  status: WebhookEndpointRow["status"];
  eventTypes: string[];
  secretLast4: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface WebhookDeliveryRecord {
  id: string;
  paymentId: string;
  eventId: string;
  eventType: string;
  status: WebhookOutboxRow["status"];
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string;
  attemptsHistory: Array<{
    attemptNumber: number;
    status: WebhookAttemptRow["status"];
    httpStatus: number | null;
    error: string | null;
    durationMs: number;
    startedAt: string;
    finishedAt: string;
  }>;
}

export interface WebhookServiceOptions {
  database: Database;
  encryptionKey: string | Buffer;
  urlPolicy?: WebhookUrlPolicy;
}

function mapEndpoint(row: WebhookEndpointRow): PublicWebhookEndpoint {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    url: row.url,
    description: row.description,
    status: row.status,
    eventTypes: row.event_types,
    secretLast4: row.secret_last4,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
  };
}

export class WebhookService {
  readonly database: Database;
  readonly encryptionKey: Buffer;
  readonly urlPolicy: WebhookUrlPolicy;

  constructor(options: WebhookServiceOptions) {
    this.database = options.database;
    this.encryptionKey =
      Buffer.isBuffer(options.encryptionKey)
        ? options.encryptionKey
        : parseEncryptionKey(options.encryptionKey);
    if (this.encryptionKey.length !== 32) {
      throw new MuxFlowError("INVALID_CONFIG", "webhook encryption key must be 32 bytes");
    }
    this.urlPolicy = options.urlPolicy ?? {};
  }

  async createEndpoint(input: {
    tenantId: string;
    url: string;
    description?: string | null;
    eventTypes?: string[];
  }): Promise<{ endpoint: PublicWebhookEndpoint; secret: string }> {
    await validateWebhookTarget(input.url, this.urlPolicy);
    const secret = generateWebhookSecret();
    const encrypted = encryptWebhookSecret(secret, this.encryptionKey);
    const row = await insertWebhookEndpoint(this.database, {
      tenantId: input.tenantId,
      url: input.url,
      description: input.description ?? null,
      secretEncrypted: encrypted,
      secretLast4: webhookSecretLast4(secret),
      eventTypes: input.eventTypes ?? ["payment.confirmed"],
    });
    return { endpoint: mapEndpoint(row), secret };
  }

  async listEndpoints(tenantId: string): Promise<PublicWebhookEndpoint[]> {
    const rows = await listWebhookEndpoints(this.database, tenantId);
    return rows.map(mapEndpoint);
  }

  async revokeEndpoint(tenantId: string, endpointId: string): Promise<PublicWebhookEndpoint> {
    const row = await revokeWebhookEndpoint(this.database, tenantId, endpointId);
    if (!row) {
      throw new MuxFlowError("WEBHOOK_NOT_FOUND", `webhook endpoint ${endpointId} was not found`);
    }
    return mapEndpoint(row);
  }

  async getEndpointSecret(tenantId: string, endpointId: string): Promise<string> {
    const row = await getWebhookEndpointById(this.database, tenantId, endpointId);
    if (!row) {
      throw new MuxFlowError("WEBHOOK_NOT_FOUND", `webhook endpoint ${endpointId} was not found`);
    }
    return decryptWebhookSecret(row.secret_encrypted, this.encryptionKey);
  }

  async getDeliveries(
    tenantId: string,
    endpointId: string,
    limit = 100,
  ): Promise<WebhookDeliveryRecord[]> {
    const endpoint = await getWebhookEndpointById(this.database, tenantId, endpointId);
    if (!endpoint) {
      throw new MuxFlowError("WEBHOOK_NOT_FOUND", `webhook endpoint ${endpointId} was not found`);
    }
    const outboxRows = await listWebhookOutboxForEndpoint(
      this.database,
      tenantId,
      endpointId,
      limit,
    );
    const records: WebhookDeliveryRecord[] = [];
    for (const row of outboxRows) {
      const attempts = await listWebhookAttempts(this.database, row.id);
      records.push({
        id: row.id,
        paymentId: row.payment_id,
        eventId: row.event_id,
        eventType: row.event_type,
        status: row.status,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        nextAttemptAt: row.next_attempt_at.toISOString(),
        lastError: row.last_error,
        deliveredAt: row.delivered_at ? row.delivered_at.toISOString() : null,
        createdAt: row.created_at.toISOString(),
        attemptsHistory: attempts.map((attempt) => ({
          attemptNumber: attempt.attempt_number,
          status: attempt.status,
          httpStatus: attempt.http_status,
          error: attempt.error,
          durationMs: attempt.duration_ms,
          startedAt: attempt.started_at.toISOString(),
          finishedAt: attempt.finished_at.toISOString(),
        })),
      });
    }
    return records;
  }

  async enqueuePaymentConfirmed(
    client: Queryable,
    input: {
      payment: Payment;
      externalCustomerId: string;
      assetCode: string;
    },
  ): Promise<{ enqueued: number }> {
    const endpoints = await findActiveWebhookEndpoints(
      client,
      input.payment.tenantId,
      "payment.confirmed",
    );
    if (endpoints.length === 0) {
      await updatePaymentWebhookAggregate(client, input.payment.id);
      return { enqueued: 0 };
    }

    const payload = buildPaymentConfirmedPayload(input);
    let enqueued = 0;
    for (const endpoint of endpoints) {
      const result = await insertWebhookOutbox(client, {
        tenantId: input.payment.tenantId,
        endpointId: endpoint.id,
        paymentId: input.payment.id,
        eventId: payload.id,
        eventType: payload.type,
        payload: payload as unknown as Record<string, unknown>,
      });
      if (result.inserted) enqueued += 1;
    }
    await updatePaymentWebhookAggregate(client, input.payment.id);
    return { enqueued };
  }
}

export function mapWebhookEndpointForTests(row: WebhookEndpointRow): PublicWebhookEndpoint {
  return mapEndpoint(row);
}
