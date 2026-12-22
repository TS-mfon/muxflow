import {
  claimDueWebhookOutbox,
  completeWebhookAttempt,
  getWebhookEndpointById,
  updatePaymentWebhookAggregate,
  type Database,
  type WebhookOutboxRow,
} from "@muxflow/database";
import { decryptWebhookSecret, parseEncryptionKey } from "./crypto.js";
import {
  SIGNATURE_VERSION,
  WEBHOOK_HEADERS,
  computeWebhookSignature,
} from "./signing.js";
import { validateWebhookTarget, type WebhookUrlPolicy } from "./url-policy.js";

export interface WebhookDeliverySummary {
  claimed: number;
  delivered: number;
  failed: number;
  deadLettered: number;
}

export interface WebhookDeliveryWorkerOptions {
  database: Database;
  encryptionKey: string | Buffer;
  workerId: string;
  urlPolicy?: WebhookUrlPolicy;
  batchSize?: number;
  leaseMs?: number;
  timeoutMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  jitterRatio?: number;
  fetchImpl?: typeof fetch;
  random?: () => number;
  logger?: { info: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function computeRetryDelayMs(input: {
  attemptNumber: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
  random: () => number;
}): number {
  const exponent = Math.max(0, input.attemptNumber - 1);
  const base = Math.min(input.maxDelayMs, input.baseDelayMs * 2 ** exponent);
  const jitter = 1 + input.jitterRatio * (input.random() * 2 - 1);
  return Math.max(0, Math.round(base * jitter));
}

export class WebhookDeliveryWorker {
  private readonly database: Database;
  private readonly encryptionKey: Buffer;
  private readonly workerId: string;
  private readonly urlPolicy: WebhookUrlPolicy;
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly timeoutMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly jitterRatio: number;
  private readonly fetchImpl: typeof fetch;
  private readonly random: () => number;
  private readonly logger?: WebhookDeliveryWorkerOptions["logger"];
  private running = false;
  private loopPromise: Promise<void> | null = null;

  constructor(options: WebhookDeliveryWorkerOptions) {
    this.database = options.database;
    this.encryptionKey =
      Buffer.isBuffer(options.encryptionKey)
        ? options.encryptionKey
        : parseEncryptionKey(options.encryptionKey);
    this.workerId = options.workerId;
    this.urlPolicy = options.urlPolicy ?? {};
    this.batchSize = options.batchSize ?? 20;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 60_000;
    this.jitterRatio = options.jitterRatio ?? 0.2;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.random = options.random ?? Math.random;
    this.logger = options.logger;
  }

  async processBatch(): Promise<WebhookDeliverySummary> {
    const rows = await claimDueWebhookOutbox(this.database, {
      workerId: this.workerId,
      limit: this.batchSize,
      leaseMs: this.leaseMs,
    });
    const summary: WebhookDeliverySummary = {
      claimed: rows.length,
      delivered: 0,
      failed: 0,
      deadLettered: 0,
    };
    for (const row of rows) {
      const result = await this.deliverOne(row);
      if (result === "delivered") summary.delivered += 1;
      else if (result === "dead_lettered") summary.deadLettered += 1;
      else summary.failed += 1;
    }
    return summary;
  }

  private async deliverOne(
    row: WebhookOutboxRow,
  ): Promise<"delivered" | "failed" | "dead_lettered"> {
    const attemptNumber = row.attempts + 1;
    const startedAt = new Date();

    const endpoint = await getWebhookEndpointById(
      this.database,
      row.tenant_id,
      row.endpoint_id,
    );
    if (!endpoint || endpoint.status !== "active") {
      return this.recordFailure(row, {
        attemptNumber,
        startedAt,
        httpStatus: null,
        responseBody: null,
        error: "endpoint_inactive",
        durationMs: 0,
        forceDeadLetter: true,
      });
    }

    let secret: string;
    let target: URL;
    try {
      secret = decryptWebhookSecret(endpoint.secret_encrypted, this.encryptionKey);
      const validated = await validateWebhookTarget(endpoint.url, this.urlPolicy);
      target = validated.url;
    } catch (error) {
      const message = error instanceof Error ? error.message : "webhook target validation failed";
      return this.recordFailure(row, {
        attemptNumber,
        startedAt,
        httpStatus: null,
        responseBody: null,
        error: message,
        durationMs: Date.now() - startedAt.getTime(),
        forceDeadLetter: true,
      });
    }

    const rawBody = JSON.stringify(row.payload);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = computeWebhookSignature(secret, timestamp, rawBody);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    let httpStatus: number | null = null;
    let responseBody: string | null = null;
    let errorMessage: string | null = null;
    let success = false;

    try {
      const response = await this.fetchImpl(target.toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "MuxFlow-Webhook/0.1",
          [WEBHOOK_HEADERS.eventId]: row.event_id,
          [WEBHOOK_HEADERS.eventType]: row.event_type,
          [WEBHOOK_HEADERS.deliveryId]: row.id,
          [WEBHOOK_HEADERS.timestamp]: timestamp,
          [WEBHOOK_HEADERS.signature]: signature,
          [WEBHOOK_HEADERS.signatureVersion]: SIGNATURE_VERSION,
        },
        body: rawBody,
        redirect: "manual",
        signal: controller.signal,
      });
      httpStatus = response.status;
      const text = await response.text();
      responseBody = text.slice(0, 4096);
      success = response.status >= 200 && response.status < 300;
      if (!success) {
        errorMessage = `webhook returned HTTP ${response.status}`;
      }
    } catch (error) {
      errorMessage =
        error instanceof Error
          ? error.name === "AbortError"
            ? `webhook timed out after ${this.timeoutMs}ms`
            : error.message
          : "webhook request failed";
    } finally {
      clearTimeout(timeout);
    }

    const finishedAt = new Date();
    const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());

    if (success) {
      await this.database.transaction(async (client) => {
        await completeWebhookAttempt(client, {
          outboxId: row.id,
          attemptNumber,
          success: true,
          httpStatus,
          responseBody,
          error: null,
          durationMs,
          startedAt,
          finishedAt,
          retryDelayMs: 0,
        });
        await updatePaymentWebhookAggregate(client, row.payment_id);
      });
      return "delivered";
    }

    return this.recordFailure(row, {
      attemptNumber,
      startedAt,
      finishedAt,
      httpStatus,
      responseBody,
      error: errorMessage ?? "webhook delivery failed",
      durationMs,
    });
  }

  private async recordFailure(
    row: WebhookOutboxRow,
    input: {
      attemptNumber: number;
      startedAt: Date;
      finishedAt?: Date;
      httpStatus: number | null;
      responseBody: string | null;
      error: string;
      durationMs: number;
      forceDeadLetter?: boolean;
    },
  ): Promise<"failed" | "dead_lettered"> {
    const finishedAt = input.finishedAt ?? new Date();
    const retryDelayMs = computeRetryDelayMs({
      attemptNumber: input.attemptNumber,
      baseDelayMs: this.retryBaseDelayMs,
      maxDelayMs: this.retryMaxDelayMs,
      jitterRatio: this.jitterRatio,
      random: this.random,
    });
    const outbox = await this.database.transaction(async (client) => {
      const result = await completeWebhookAttempt(client, {
        outboxId: row.id,
        attemptNumber: input.attemptNumber,
        success: false,
        httpStatus: input.httpStatus,
        responseBody: input.responseBody,
        error: input.error,
        durationMs: input.durationMs,
        startedAt: input.startedAt,
        finishedAt,
        retryDelayMs,
        forceDeadLetter: input.forceDeadLetter,
      });
      await updatePaymentWebhookAggregate(client, row.payment_id);
      return result.outbox;
    });
    return outbox.status === "dead_lettered" ? "dead_lettered" : "failed";
  }

  async runUntilIdle(maxBatches = 1000): Promise<WebhookDeliverySummary> {
    const total: WebhookDeliverySummary = {
      claimed: 0,
      delivered: 0,
      failed: 0,
      deadLettered: 0,
    };
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const summary = await this.processBatch();
      total.claimed += summary.claimed;
      total.delivered += summary.delivered;
      total.failed += summary.failed;
      total.deadLettered += summary.deadLettered;
      if (summary.claimed === 0) break;
    }
    return total;
  }

  start(intervalMs = 1000): void {
    if (this.running) return;
    this.running = true;
    this.loopPromise = (async () => {
      while (this.running) {
        try {
          const summary = await this.processBatch();
          if (summary.claimed === 0) await sleep(intervalMs);
        } catch (error) {
          this.logger?.error({ error, workerId: this.workerId }, "webhook worker loop error");
          await sleep(intervalMs);
        }
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.loopPromise) await this.loopPromise;
    this.loopPromise = null;
  }
}
