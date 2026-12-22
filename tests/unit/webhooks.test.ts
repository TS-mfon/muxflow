import { describe, expect, it } from "vitest";
import {
  computeRetryDelayMs,
  computeWebhookSignature,
  decryptWebhookSecret,
  encryptWebhookSecret,
  generateWebhookSecret,
  isPrivateOrReservedAddress,
  parseEncryptionKey,
  SIGNATURE_VERSION,
  verifyWebhookRequest,
  verifyWebhookSignature,
  WEBHOOK_HEADERS,
} from "@muxflow/webhooks";

describe("webhook signing", () => {
  const secret = "whsec_test_secret";
  const timestamp = "1766300000";
  const body = JSON.stringify({ id: "evt_1", type: "payment.confirmed" });

  it("computes and verifies HMAC-SHA256 v1 signatures", () => {
    const signature = computeWebhookSignature(secret, timestamp, body);
    expect(signature.startsWith(`${SIGNATURE_VERSION}=`)).toBe(true);
    expect(
      verifyWebhookSignature({ secret, timestamp, rawBody: body, signature, nowSeconds: 1766300000 }),
    ).toBe(true);
  });

  it("rejects tampered bodies, wrong secrets, and stale timestamps", () => {
    const signature = computeWebhookSignature(secret, timestamp, body);
    expect(
      verifyWebhookSignature({
        secret,
        timestamp,
        rawBody: `${body} `,
        signature,
        nowSeconds: 1766300000,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature({
        secret: "wrong",
        timestamp,
        rawBody: body,
        signature,
        nowSeconds: 1766300000,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature({
        secret,
        timestamp,
        rawBody: body,
        signature,
        nowSeconds: 1766300301,
      }),
    ).toBe(false);
  });

  it("verifies full request headers and rejects a forged signature", () => {
    const signature = computeWebhookSignature(secret, timestamp, body);
    const headers = {
      [WEBHOOK_HEADERS.timestamp]: timestamp,
      [WEBHOOK_HEADERS.signature]: signature,
      [WEBHOOK_HEADERS.signatureVersion]: SIGNATURE_VERSION,
    };
    expect(
      verifyWebhookRequest({ headers, rawBody: body, secret, nowSeconds: 1766300000 }),
    ).toBe(true);
    expect(
      verifyWebhookRequest({
        headers: { ...headers, [WEBHOOK_HEADERS.signature]: "v1=deadbeef" },
        rawBody: body,
        secret,
        nowSeconds: 1766300000,
      }),
    ).toBe(false);
  });

  it("encrypts and decrypts webhook secrets with AES-256-GCM", () => {
    const key = parseEncryptionKey("22".repeat(32));
    const generated = generateWebhookSecret();
    const encrypted = encryptWebhookSecret(generated, key);
    expect(encrypted).not.toContain(generated);
    expect(decryptWebhookSecret(encrypted, key)).toBe(generated);
    expect(() => decryptWebhookSecret(encrypted, parseEncryptionKey("33".repeat(32)))).toThrow();
  });
});

describe("webhook URL policy", () => {
  it("classifies private, loopback, link-local, and reserved IPs", () => {
    for (const address of [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "0.0.0.0",
      "100.64.0.1",
      "198.18.0.1",
      "224.0.0.1",
      "::1",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
    ]) {
      expect(isPrivateOrReservedAddress(address), address).toBe(true);
    }
    for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(isPrivateOrReservedAddress(address), address).toBe(false);
    }
  });
});

describe("webhook retry backoff", () => {
  it("grows exponentially and respects the maximum delay", () => {
    const delays = [1, 2, 3, 4, 20].map((attemptNumber) =>
      computeRetryDelayMs({
        attemptNumber,
        baseDelayMs: 500,
        maxDelayMs: 60_000,
        jitterRatio: 0,
        random: () => 0.5,
      }),
    );
    expect(delays).toEqual([500, 1_000, 2_000, 4_000, 60_000]);
  });

  it("applies bounded jitter", () => {
    const low = computeRetryDelayMs({
      attemptNumber: 1,
      baseDelayMs: 1_000,
      maxDelayMs: 60_000,
      jitterRatio: 0.2,
      random: () => 0,
    });
    const high = computeRetryDelayMs({
      attemptNumber: 1,
      baseDelayMs: 1_000,
      maxDelayMs: 60_000,
      jitterRatio: 0.2,
      random: () => 1,
    });
    expect(low).toBe(800);
    expect(high).toBe(1_200);
  });
});
