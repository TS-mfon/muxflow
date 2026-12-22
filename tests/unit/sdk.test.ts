import { describe, expect, it, vi } from "vitest";
import { MuxFlow, MuxFlowApiError } from "@muxflow/sdk";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("MUXFLOW TypeScript SDK", () => {
  it("sends authenticated, idempotent customer creation requests", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ success: true, data: { id: "cus_1", externalId: "customer_001" } }, 201),
    );
    const mux = new MuxFlow({
      serverUrl: "http://localhost:3000/",
      apiKey: "mfk_test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const customer = await mux.customers.create({
      externalId: "customer_001",
      idempotencyKey: "idem-1",
    });

    expect(customer).toEqual({ id: "cus_1", externalId: "customer_001" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://localhost:3000/v1/customers");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer mfk_test");
    expect((init?.headers as Record<string, string>)["idempotency-key"]).toBe("idem-1");
    expect(JSON.parse(String(init?.body))).toEqual({ externalId: "customer_001" });
  });

  it("encodes query parameters for paginated reads", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ success: true, data: { items: [], nextCursor: null } }),
    );
    const mux = new MuxFlow({
      serverUrl: "http://localhost:3000",
      apiKey: "mfk_test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await mux.payments.list({ customerId: "cus_1", limit: 25, cursor: "abc" });
    const [url] = fetchImpl.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.pathname).toBe("/v1/payments");
    expect(parsed.searchParams.get("customerId")).toBe("cus_1");
    expect(parsed.searchParams.get("limit")).toBe("25");
    expect(parsed.searchParams.get("cursor")).toBe("abc");
  });

  it("maps error envelopes to MuxFlowApiError", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        {
          success: false,
          error: { code: "UNAUTHORIZED", message: "missing key", details: { reason: "auth" } },
        },
        401,
      ),
    );
    const mux = new MuxFlow({
      serverUrl: "http://localhost:3000",
      apiKey: "bad",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(mux.customers.list()).rejects.toMatchObject({
      name: "MuxFlowApiError",
      status: 401,
      code: "UNAUTHORIZED",
      details: { reason: "auth" },
    });
  });

  it("rejects non-JSON error responses", async () => {
    const fetchImpl = vi.fn(async () => new Response("gateway down", { status: 502 }));
    const mux = new MuxFlow({
      serverUrl: "http://localhost:3000",
      apiKey: "mfk_test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(mux.health()).rejects.toThrow();
    await expect(mux.customers.list()).rejects.toBeInstanceOf(MuxFlowApiError);
  });

  it("exposes reconciliation and webhook resources", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/v1/reconciliation/run")) {
        return jsonResponse({ success: true, data: { id: "run_1" } });
      }
      if (url.endsWith("/v1/webhooks")) {
        return jsonResponse({ success: true, data: { endpoint: { id: "wh_1" }, secret: "s" } });
      }
      return jsonResponse({ success: true, data: [] });
    });
    const mux = new MuxFlow({
      serverUrl: "http://localhost:3000",
      apiKey: "mfk_test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(mux.reconciliation.run()).resolves.toEqual({ id: "run_1" });
    await expect(
      mux.webhooks.create({ url: "https://example.com/hook", eventTypes: ["payment.confirmed"] }),
    ).resolves.toMatchObject({ endpoint: { id: "wh_1" } });
    await expect(mux.reconciliation.issues({ severity: "critical" })).resolves.toEqual([]);
  });

  it("suspends a customer through the suspend endpoint", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ success: true, data: { id: "cus_1", status: "suspended" } }),
    );
    const mux = new MuxFlow({
      serverUrl: "http://localhost:3000",
      apiKey: "mfk_test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(mux.customers.suspend("cus_1")).resolves.toMatchObject({
      status: "suspended",
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://localhost:3000/v1/customers/cus_1/suspend");
    expect(init?.method).toBe("POST");
  });
});
