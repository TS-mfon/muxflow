import { createHmac, timingSafeEqual } from "node:crypto";
import { MuxFlowError } from "@muxflow/core";

export const SIGNATURE_VERSION = "v1";
export const DEFAULT_TIMESTAMP_TOLERANCE_SECONDS = 300;

export const WEBHOOK_HEADERS = {
  eventId: "muxflow-event-id",
  eventType: "muxflow-event-type",
  deliveryId: "muxflow-delivery-id",
  timestamp: "muxflow-timestamp",
  signature: "muxflow-signature",
  signatureVersion: "muxflow-signature-version",
} as const;

export function signingInput(timestamp: string, rawBody: string): string {
  return `${timestamp}.${rawBody}`;
}

export function computeWebhookSignature(
  secret: string,
  timestamp: string,
  rawBody: string,
): string {
  const digest = createHmac("sha256", secret)
    .update(signingInput(timestamp, rawBody), "utf8")
    .digest("hex");
  return `${SIGNATURE_VERSION}=${digest}`;
}

export interface VerifyWebhookOptions {
  secret: string;
  timestamp: string | number;
  rawBody: string;
  signature: string;
  toleranceSeconds?: number;
  nowSeconds?: number;
}

export function verifyWebhookSignature(options: VerifyWebhookOptions): boolean {
  const timestamp = String(options.timestamp).trim();
  if (!/^[0-9]+$/.test(timestamp)) return false;
  const timestampSeconds = Number(timestamp);
  if (!Number.isSafeInteger(timestampSeconds)) return false;

  const tolerance = options.toleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestampSeconds) > tolerance) return false;

  const expected = computeWebhookSignature(options.secret, timestamp, options.rawBody);
  const actualBuffer = Buffer.from(options.signature, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (actualBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(actualBuffer, expectedBuffer);
}

export function assertWebhookSignature(options: VerifyWebhookOptions): void {
  if (!verifyWebhookSignature(options)) {
    throw new MuxFlowError(
      "WEBHOOK_SIGNATURE_INVALID",
      "webhook signature or timestamp is invalid",
    );
  }
}

export function getHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

export function verifyWebhookRequest(input: {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  secret: string;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): boolean {
  const timestamp = getHeader(input.headers, WEBHOOK_HEADERS.timestamp);
  const signature = getHeader(input.headers, WEBHOOK_HEADERS.signature);
  const version = getHeader(input.headers, WEBHOOK_HEADERS.signatureVersion);
  if (!timestamp || !signature || (version && version !== SIGNATURE_VERSION)) return false;
  return verifyWebhookSignature({
    secret: input.secret,
    timestamp,
    rawBody: input.rawBody,
    signature,
    toleranceSeconds: input.toleranceSeconds,
    nowSeconds: input.nowSeconds,
  });
}
