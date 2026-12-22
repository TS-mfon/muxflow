import type { Queryable } from "../pool.js";
import type { WebhookAttemptRow, WebhookEndpointRow, WebhookOutboxRow } from "../types.js";

export async function insertWebhookEndpoint(
  db: Queryable,
  input: {
    tenantId: string;
    url: string;
    description: string | null;
    secretEncrypted: string;
    secretLast4: string;
    eventTypes: string[];
  },
): Promise<WebhookEndpointRow> {
  const result = await db.query<WebhookEndpointRow>(
    `INSERT INTO webhook_endpoints (
       tenant_id, url, description, secret_encrypted, secret_last4, event_types
     )
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [
      input.tenantId,
      input.url,
      input.description,
      input.secretEncrypted,
      input.secretLast4,
      input.eventTypes,
    ],
  );
  return result.rows[0]!;
}

export async function getWebhookEndpointById(
  db: Queryable,
  tenantId: string,
  endpointId: string,
): Promise<WebhookEndpointRow | null> {
  const result = await db.query<WebhookEndpointRow>(
    "SELECT * FROM webhook_endpoints WHERE tenant_id = $1 AND id = $2",
    [tenantId, endpointId],
  );
  return result.rows[0] ?? null;
}

export async function listWebhookEndpoints(
  db: Queryable,
  tenantId: string,
): Promise<WebhookEndpointRow[]> {
  const result = await db.query<WebhookEndpointRow>(
    "SELECT * FROM webhook_endpoints WHERE tenant_id = $1 ORDER BY created_at ASC, id ASC",
    [tenantId],
  );
  return result.rows;
}

export async function revokeWebhookEndpoint(
  db: Queryable,
  tenantId: string,
  endpointId: string,
): Promise<WebhookEndpointRow | null> {
  const result = await db.query<WebhookEndpointRow>(
    `UPDATE webhook_endpoints
     SET status = 'revoked', revoked_at = COALESCE(revoked_at, now()), updated_at = now()
     WHERE tenant_id = $1 AND id = $2
     RETURNING *`,
    [tenantId, endpointId],
  );
  return result.rows[0] ?? null;
}

export async function findActiveWebhookEndpoints(
  db: Queryable,
  tenantId: string,
  eventType: string,
): Promise<WebhookEndpointRow[]> {
  const result = await db.query<WebhookEndpointRow>(
    `SELECT * FROM webhook_endpoints
     WHERE tenant_id = $1
       AND status = 'active'
       AND $2 = ANY(event_types)
     ORDER BY created_at ASC, id ASC`,
    [tenantId, eventType],
  );
  return result.rows;
}

export async function insertWebhookOutbox(
  db: Queryable,
  input: {
    tenantId: string;
    endpointId: string;
    paymentId: string;
    eventId: string;
    eventType: string;
    payload: Record<string, unknown>;
    maxAttempts?: number;
  },
): Promise<{ outbox: WebhookOutboxRow; inserted: boolean }> {
  const result = await db.query<WebhookOutboxRow>(
    `INSERT INTO webhook_outbox (
       tenant_id, endpoint_id, payment_id, event_id, event_type, payload, max_attempts
     )
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     ON CONFLICT (endpoint_id, event_id, event_type) DO NOTHING
     RETURNING *`,
    [
      input.tenantId,
      input.endpointId,
      input.paymentId,
      input.eventId,
      input.eventType,
      JSON.stringify(input.payload),
      input.maxAttempts ?? 8,
    ],
  );
  if (result.rows[0]) {
    return { outbox: result.rows[0], inserted: true };
  }
  const existing = await db.query<WebhookOutboxRow>(
    `SELECT * FROM webhook_outbox
     WHERE endpoint_id = $1 AND event_id = $2 AND event_type = $3`,
    [input.endpointId, input.eventId, input.eventType],
  );
  return { outbox: existing.rows[0]!, inserted: false };
}

export async function listWebhookOutboxByPayment(
  db: Queryable,
  paymentId: string,
): Promise<WebhookOutboxRow[]> {
  const result = await db.query<WebhookOutboxRow>(
    "SELECT * FROM webhook_outbox WHERE payment_id = $1 ORDER BY created_at ASC, id ASC",
    [paymentId],
  );
  return result.rows;
}

export async function claimDueWebhookOutbox(
  db: Queryable,
  input: { workerId: string; limit: number; leaseMs: number },
): Promise<WebhookOutboxRow[]> {
  const result = await db.query<WebhookOutboxRow>(
    `WITH candidates AS (
       SELECT id
       FROM webhook_outbox
       WHERE (status IN ('pending', 'retrying') AND next_attempt_at <= now())
          OR (status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at < now())
       ORDER BY next_attempt_at ASC, created_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $2
     )
     UPDATE webhook_outbox o
     SET status = 'processing',
         lease_owner = $1,
         lease_expires_at = now() + ($3::int * interval '1 millisecond'),
         updated_at = now()
     FROM candidates c
     WHERE o.id = c.id
     RETURNING o.*`,
    [input.workerId, input.limit, input.leaseMs],
  );
  return result.rows;
}

export async function completeWebhookAttempt(
  db: Queryable,
  input: {
    outboxId: string;
    attemptNumber: number;
    success: boolean;
    httpStatus: number | null;
    responseBody: string | null;
    error: string | null;
    durationMs: number;
    startedAt: Date;
    finishedAt: Date;
    retryDelayMs: number;
    forceDeadLetter?: boolean;
  },
): Promise<{ outbox: WebhookOutboxRow; attempt: WebhookAttemptRow }> {
  const attemptResult = await db.query<WebhookAttemptRow>(
    `INSERT INTO webhook_attempts (
       outbox_id, attempt_number, status, http_status, response_body, error,
       duration_ms, started_at, finished_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      input.outboxId,
      input.attemptNumber,
      input.success ? "success" : "failure",
      input.httpStatus,
      input.responseBody,
      input.error,
      input.durationMs,
      input.startedAt,
      input.finishedAt,
    ],
  );

  const outboxResult = input.success
    ? await db.query<WebhookOutboxRow>(
        `UPDATE webhook_outbox
         SET status = 'delivered', attempts = $2, delivered_at = now(), lease_owner = NULL,
             lease_expires_at = NULL, last_error = NULL, updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [input.outboxId, input.attemptNumber],
      )
    : await db.query<WebhookOutboxRow>(
        `UPDATE webhook_outbox
         SET status = CASE WHEN $5::boolean OR $2 >= max_attempts THEN 'dead_lettered' ELSE 'retrying' END,
             attempts = $2,
             next_attempt_at = now() + ($3::int * interval '1 millisecond'),
             lease_owner = NULL,
             lease_expires_at = NULL,
             last_error = $4,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [input.outboxId, input.attemptNumber, input.retryDelayMs, input.error, input.forceDeadLetter ?? false],
      );

  const outbox = outboxResult.rows[0];
  if (!outbox) {
    throw new Error("webhook outbox row disappeared while recording attempt");
  }
  return { outbox, attempt: attemptResult.rows[0]! };
}

export async function listWebhookOutboxForEndpoint(
  db: Queryable,
  tenantId: string,
  endpointId: string,
  limit = 100,
): Promise<WebhookOutboxRow[]> {
  const result = await db.query<WebhookOutboxRow>(
    `SELECT * FROM webhook_outbox
     WHERE tenant_id = $1 AND endpoint_id = $2
     ORDER BY created_at DESC, id DESC
     LIMIT $3`,
    [tenantId, endpointId, Math.min(Math.max(limit, 1), 500)],
  );
  return result.rows;
}

export async function listWebhookAttempts(
  db: Queryable,
  outboxId: string,
): Promise<WebhookAttemptRow[]> {
  const result = await db.query<WebhookAttemptRow>(
    `SELECT * FROM webhook_attempts
     WHERE outbox_id = $1
     ORDER BY attempt_number ASC`,
    [outboxId],
  );
  return result.rows;
}

export async function updatePaymentWebhookAggregate(
  db: Queryable,
  paymentId: string,
): Promise<void> {
  await db.query(
    `UPDATE payments
     SET webhook_status = sub.status, updated_at = now()
     FROM (
       SELECT
         CASE
           WHEN count(*) = 0 THEN 'not_applicable'
           WHEN bool_and(status = 'delivered') THEN 'delivered'
           WHEN bool_or(status = 'dead_lettered') THEN 'dead_lettered'
           WHEN bool_or(status IN ('retrying', 'processing')) THEN 'retrying'
           ELSE 'pending'
         END AS status
       FROM webhook_outbox
       WHERE payment_id = $1
     ) sub
     WHERE id = $1`,
    [paymentId],
  );
}
