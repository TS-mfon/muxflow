import { describe, expect, it } from "vitest";
import { parseEnv } from "@muxflow/core";
import { AddressFactory } from "@muxflow/address-factory";
import {
  decodeMuxedContractAddress,
  encodeMuxedContractAddress,
  isValidContractId,
  isValidMuxedContractAddress,
} from "@muxflow/stellar";
import {
  computeWebhookSignature,
  isPrivateOrReservedAddress,
  validateWebhookTarget,
  verifyWebhookRequest,
  verifyWebhookSignature,
} from "@muxflow/webhooks";
import { buildApiServer } from "@muxflow/server";
import { VERIFIED_TESTNET_ASSETS, STELLAR_TESTNET_PASSPHRASE } from "@muxflow/stellar";
import {
  bootstrapTestRuntime,
  testEnv,
  withTestDatabase,
} from "../helpers/db.js";

const USDC = VERIFIED_TESTNET_ASSETS.USDC!;
const SECRET = "whsec_test_secret_value_that_must_never_leak";

function baseEnv(): Record<string, string> {
  return {
    MUXFLOW_NETWORK: "testnet",
    MUXFLOW_NETWORK_PASSPHRASE: STELLAR_TESTNET_PASSPHRASE,
    MUXFLOW_RPC_URL: "https://soroban-testnet.stellar.org",
    MUXFLOW_ASSET_CODE: "USDC",
    MUXFLOW_ASSET_ISSUER: USDC.issuer ?? "",
    MUXFLOW_ASSET_CONTRACT_ID: USDC.contractId,
    MUXFLOW_ASSET_DECIMALS: "7",
    MUXFLOW_DESTINATION_CONTRACT_ID: USDC.contractId,
    MUXFLOW_DATABASE_URL: "postgres://muxflow@127.0.0.1:55432/muxflow",
  };
}

describe("security hardening", () => {
  it("validates environment configuration and rejects unsafe values", () => {
    expect(() => parseEnv({})).toThrow();
    expect(() => parseEnv({ ...baseEnv(), MUXFLOW_RPC_URL: "not-a-url" })).toThrow();
    expect(() => parseEnv({ ...baseEnv(), MUXFLOW_API_PORT: "70000" })).toThrow();
    expect(() => parseEnv({ ...baseEnv(), MUXFLOW_ASSET_DECIMALS: "-1" })).toThrow();
    expect(() => parseEnv({ ...baseEnv(), MUXFLOW_RATE_LIMIT_PER_MINUTE: "0" })).toThrow();

    const parsed = parseEnv({
      ...baseEnv(),
      MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES: "yes",
      MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP: "0",
    });
    expect(parsed.MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES).toBe(true);
    expect(parsed.MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP).toBe(false);
    expect(typeof parsed.MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES).toBe("boolean");
  });

  it("rejects forged, malformed and non-canonical W addresses", () => {
    const factory = new AddressFactory({
      networkId: "testnet",
      contractId: USDC.contractId,
    });
    const generated = factory.generate(42n);
    expect(isValidMuxedContractAddress(generated.depositAddress)).toBe(true);
    expect(isValidContractId(USDC.contractId)).toBe(true);

    const address = generated.depositAddress;
    const tamperedChecksum = `${address.slice(0, -1)}${address.endsWith("A") ? "B" : "A"}`;
    expect(isValidMuxedContractAddress(tamperedChecksum)).toBe(false);
    expect(() => decodeMuxedContractAddress(tamperedChecksum)).toThrow(
      /valid Stellar muxed contract address/,
    );

    expect(isValidMuxedContractAddress(`G${address.slice(1)}`)).toBe(false);
    expect(isValidMuxedContractAddress(`C${address.slice(1)}`)).toBe(false);
    expect(isValidMuxedContractAddress(address.slice(0, -2))).toBe(false);
    expect(isValidMuxedContractAddress(`${address}AA`)).toBe(false);
    expect(isValidMuxedContractAddress("")).toBe(false);
    expect(() => encodeMuxedContractAddress("not-a-contract", 1n)).toThrow(
      /valid Stellar contract address/,
    );
    expect(() => encodeMuxedContractAddress(USDC.contractId, -1n)).toThrow(
      /unsigned 64-bit integer/,
    );
    expect(() => encodeMuxedContractAddress(USDC.contractId, 2n ** 64n)).toThrow(
      /unsigned 64-bit integer/,
    );

    const maxAddress = encodeMuxedContractAddress(USDC.contractId, 18446744073709551615n);
    const decoded = decodeMuxedContractAddress(maxAddress);
    expect(decoded.muxedId).toBe(18446744073709551615n);
    expect(decoded.contractId).toBe(USDC.contractId);
  });

  it("rejects webhook signature forgery, tampering and replay windows", () => {
    const timestamp = "1767225600";
    const body = JSON.stringify({ id: "evt_1", type: "payment.confirmed" });
    const now = Number(timestamp);
    const signature = computeWebhookSignature(SECRET, timestamp, body);

    expect(verifyWebhookSignature({ secret: SECRET, timestamp, rawBody: body, signature, nowSeconds: now })).toBe(true);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp, rawBody: `${body} `, signature, nowSeconds: now })).toBe(false);
    expect(verifyWebhookSignature({ secret: `${SECRET}x`, timestamp, rawBody: body, signature, nowSeconds: now })).toBe(false);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp: "1767225601", rawBody: body, signature, nowSeconds: now })).toBe(false);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp: "1767225300", rawBody: body, signature, nowSeconds: now })).toBe(false);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp: "1767225900", rawBody: body, signature, nowSeconds: now })).toBe(false);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp, rawBody: body, signature: signature.slice(3), nowSeconds: now })).toBe(false);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp: "abc", rawBody: body, signature, nowSeconds: now })).toBe(false);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp: "999999999999999999999", rawBody: body, signature, nowSeconds: now })).toBe(false);

    const headers = {
      "muxflow-timestamp": timestamp,
      "muxflow-signature": signature,
      "muxflow-signature-version": "v1",
    };
    expect(verifyWebhookRequest({ headers, rawBody: body, secret: SECRET, nowSeconds: now })).toBe(true);
    expect(
      verifyWebhookRequest({
        headers: { ...headers, "muxflow-signature-version": "v2" },
        rawBody: body,
        secret: SECRET,
        nowSeconds: now,
      }),
    ).toBe(false);
    expect(verifyWebhookRequest({ headers: {}, rawBody: body, secret: SECRET, nowSeconds: now })).toBe(false);
  });

  it("blocks SSRF targets and unsafe webhook URL schemes", async () => {
    for (const address of [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.0.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fc00::1",
      "fd12::1",
      "fe80::1",
      "ff02::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
    ]) {
      expect(isPrivateOrReservedAddress(address), address).toBe(true);
    }
    expect(isPrivateOrReservedAddress("93.184.216.34")).toBe(false);
    expect(isPrivateOrReservedAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);

    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "ftp://example.com/hook",
      "gopher://example.com/hook",
      "data:text/plain,hello",
      "https://localhost/hook",
      "https://app.localhost/hook",
      "https://metadata.google.internal/latest",
      "https://user:pass@example.com/hook",
    ]) {
      await expect(
        validateWebhookTarget(url, { skipDnsResolution: true }),
      ).rejects.toMatchObject({ code: "WEBHOOK_URL_REJECTED" });
    }

    for (const url of [
      "https://127.0.0.1/hook",
      "https://10.0.0.5/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
    ]) {
      await expect(validateWebhookTarget(url)).rejects.toMatchObject({ code: "WEBHOOK_URL_REJECTED" });
    }

    await expect(
      validateWebhookTarget("http://example.com/hook", { skipDnsResolution: true }),
    ).rejects.toMatchObject({ code: "WEBHOOK_URL_REJECTED" });
    const allowed = await validateWebhookTarget("https://93.184.216.34/hook");
    expect(allowed.addresses).toEqual(["93.184.216.34"]);
  });

  it("hardens API payload handling against oversized and prototype-polluting input", async () => {
    await withTestDatabase(async (database) => {
      const env = testEnv("postgres://unused", {
        MUXFLOW_API_KEY: "mf_security_test_key",
      });
      const runtime = await bootstrapTestRuntime(database, env);
      const app = await buildApiServer({ database, runtime, env, logger: false });
      try {
        const headers = { authorization: "Bearer mf_security_test_key" };
        const oversized = await app.inject({
          method: "POST",
          url: "/v1/customers",
          headers: { ...headers, "content-type": "application/json" },
          payload: JSON.stringify({ externalId: "x".repeat(300 * 1024) }),
        });
        expect(oversized.statusCode).toBe(413);
        expect(JSON.parse(oversized.body).success).toBe(false);

        const polluted = await app.inject({
          method: "POST",
          url: "/v1/customers",
          headers: { ...headers, "content-type": "application/json" },
          payload: '{"externalId":"pollute","__proto__":{"isAdmin":true}}',
        });
        expect(polluted.statusCode).toBe(400);
        expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();

        const longId = await app.inject({
          method: "POST",
          url: "/v1/customers",
          headers,
          payload: { externalId: "x".repeat(256) },
        });
        expect(longId.statusCode).toBe(400);

        const responseText = await app.inject({
          method: "GET",
          url: "/v1/customers/00000000-0000-4000-8000-000000000000",
          headers,
        });
        expect(responseText.statusCode).toBe(404);
        expect(responseText.body).not.toContain("mf_security_test_key");
        expect(responseText.body).not.toContain("stack");
        expect(responseText.body).not.toContain("SELECT");
      } finally {
        await app.close();
      }
    });
  });
});
