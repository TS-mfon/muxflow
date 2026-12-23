import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  clearDnsCache,
  createStellarRpcHttpAdapter,
  requestBuffer,
  resolveIpv4,
} from "../src/index.js";

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  server = http.createServer((request, response) => {
    if (request.url === "/json") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, method: request.method }));
      return;
    }
    if (request.url === "/echo") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            body: Buffer.concat(chunks).toString("utf8"),
            header: request.headers["x-test"] ?? null,
          }),
        );
      });
      return;
    }
    if (request.url === "/error") {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "down" }));
      return;
    }
    if (request.url === "/slow") {
      setTimeout(() => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ late: true }));
      }, 200);
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test HTTP server did not expose a TCP port");
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe("resilient Stellar HTTP transport", () => {
  it("resolves loopback and IPv4 literals without external DNS", async () => {
    clearDnsCache();
    await expect(resolveIpv4("localhost")).resolves.toBe("127.0.0.1");
    await expect(resolveIpv4("127.0.0.1")).resolves.toBe("127.0.0.1");
  });

  it("performs a JSON GET request", async () => {
    const response = await requestBuffer({ url: `${baseUrl}/json`, timeoutMs: 2_000 });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body.toString("utf8"))).toEqual({ ok: true, method: "GET" });
  });

  it("serializes JSON bodies and headers for the SDK adapter", async () => {
    const adapter = createStellarRpcHttpAdapter(2_000);
    const response = await adapter({
      url: `${baseUrl}/echo`,
      method: "POST",
      headers: { "x-test": "adapter" },
      data: { hello: "world" },
    });
    expect(response.status).toBe(200);
    expect(response.data).toEqual({
      body: JSON.stringify({ hello: "world" }),
      header: "adapter",
    });
  });

  it("surfaces non-2xx responses with status and parsed body", async () => {
    const adapter = createStellarRpcHttpAdapter(2_000);
    await expect(
      adapter({ url: `${baseUrl}/error`, method: "GET" }),
    ).rejects.toMatchObject({
      response: {
        status: 503,
        data: { error: "down" },
      },
    });
  });

  it("aborts requests that exceed their timeout", async () => {
    await expect(
      requestBuffer({ url: `${baseUrl}/slow`, timeoutMs: 50 }),
    ).rejects.toThrow(/timed out/);
  });
});
