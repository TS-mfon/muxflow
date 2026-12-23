import { promises as dns } from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

export interface ResilientRequestOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Uint8Array;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxRedirects?: number;
}

export interface ResilientResponse {
  status: number;
  statusText: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  url: string;
}

interface DnsCacheEntry {
  address: string;
  expiresAt: number;
}

const DNS_CACHE_TTL_MS = 60_000;
const MAX_DNS_CACHE_ENTRIES = 128;
const dnsCache = new Map<string, DnsCacheEntry>();

const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 16,
  keepAliveMsecs: 30_000,
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 16,
  keepAliveMsecs: 30_000,
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function cacheDnsAddress(hostname: string, address: string): void {
  if (dnsCache.size >= MAX_DNS_CACHE_ENTRIES) {
    const oldest = dnsCache.keys().next().value;
    if (oldest) dnsCache.delete(oldest);
  }
  dnsCache.set(hostname, { address, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
}

export function clearDnsCache(): void {
  dnsCache.clear();
}

export async function resolveIpv4(hostname: string): Promise<string> {
  const normalized = hostname.toLowerCase();
  if (net.isIP(normalized) === 4) return normalized;
  if (normalized === "localhost") return "127.0.0.1";

  const cached = dnsCache.get(normalized);
  if (cached && cached.expiresAt > Date.now()) return cached.address;

  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const addresses = await dns.resolve4(normalized);
      if (addresses.length > 0) {
        cacheDnsAddress(normalized, addresses[0]!);
        return addresses[0]!;
      }
    } catch (error) {
      lastError = error;
    }

    try {
      const result = await withTimeout(
        dns.lookup(normalized, { family: 4 }),
        2_500,
        `system DNS lookup for ${hostname}`,
      );
      if (result.address) {
        cacheDnsAddress(normalized, result.address);
        return result.address;
      }
    } catch (error) {
      lastError = error;
    }

    if (attempt < 2) await sleep(250 * 2 ** attempt);
  }

  throw new Error(`unable to resolve ${hostname} to an IPv4 address`, { cause: lastError });
}

function normalizeRequestHeaders(
  url: URL,
  headers: Record<string, string> | undefined,
  body: string | Buffer | Uint8Array | undefined,
): Record<string, string> {
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(headers ?? {})) {
    normalized.set(key.toLowerCase(), value);
  }
  if (!normalized.has("host")) normalized.set("host", url.host);
  if (
    body !== undefined &&
    !normalized.has("content-length") &&
    !normalized.has("transfer-encoding")
  ) {
    normalized.set("content-length", String(Buffer.byteLength(body)));
  }
  return Object.fromEntries(normalized);
}

async function requestOnce(
  url: URL,
  options: {
    method: string;
    headers: Record<string, string>;
    body?: string | Buffer | Uint8Array;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<ResilientResponse> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`unsupported protocol ${url.protocol}`);
  }
  const isHttps = url.protocol === "https:";
  const address = await resolveIpv4(url.hostname);
  const headers = normalizeRequestHeaders(url, options.headers, options.body);
  const transport = isHttps ? https : http;

  return await new Promise((resolve, reject) => {
    let settled = false;
    let onAbort: (() => void) | undefined;

    const cleanup = () => {
      if (options.signal && onAbort) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (response: ResilientResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(response);
    };

    const request = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: options.method,
        headers,
        agent: isHttps ? httpsAgent : httpAgent,
        lookup: (_hostname, lookupOptions, callback) => {
          if (lookupOptions.all) {
            callback(null, [{ address, family: 4 }]);
            return;
          }
          callback(null, address, 4);
        },
        servername: isHttps && !net.isIP(url.hostname) ? url.hostname : undefined,
        timeout: options.timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on("error", fail);
        response.on("end", () => {
          succeed({
            status: response.statusCode ?? 0,
            statusText: response.statusMessage ?? "",
            headers: response.headers,
            body: Buffer.concat(chunks),
            url: url.toString(),
          });
        });
      },
    );

    request.on("timeout", () => {
      request.destroy(new Error(`request timed out after ${options.timeoutMs}ms`));
    });
    request.on("error", (error) => {
      dnsCache.delete(url.hostname.toLowerCase());
      fail(error);
    });

    if (options.signal) {
      if (options.signal.aborted) {
        request.destroy(new Error("request aborted"));
        return;
      }
      onAbort = () => request.destroy(new Error("request aborted"));
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

export async function requestBuffer(
  input: ResilientRequestOptions,
): Promise<ResilientResponse> {
  let currentUrl: URL;
  try {
    currentUrl = new URL(input.url);
  } catch (error) {
    throw new Error(`invalid request URL: ${input.url}`, { cause: error });
  }

  let method = (input.method ?? "GET").toUpperCase();
  let body = input.body;
  const maxRedirects = input.maxRedirects ?? 0;

  for (let redirects = 0; ; redirects += 1) {
    const response = await requestOnce(currentUrl, {
      method,
      headers: input.headers ?? {},
      body,
      timeoutMs: input.timeoutMs ?? 15_000,
      signal: input.signal,
    });
    const location = response.headers.location;
    if (
      response.status >= 300 &&
      response.status < 400 &&
      typeof location === "string" &&
      redirects < maxRedirects
    ) {
      const nextUrl = new URL(location, currentUrl);
      if (currentUrl.protocol === "https:" && nextUrl.protocol === "http:") {
        throw new Error("refusing redirect from https to http");
      }
      if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
        throw new Error(`unsupported redirect protocol ${nextUrl.protocol}`);
      }
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) &&
          method !== "GET" &&
          method !== "HEAD")
      ) {
        method = "GET";
        body = undefined;
      }
      currentUrl = nextUrl;
      continue;
    }
    return response;
  }
}

export interface StellarHttpAdapterConfig {
  url?: string;
  baseURL?: string;
  method?: string;
  headers?: Headers | Record<string, string> | [string, string][];
  data?: unknown;
  timeout?: number;
  signal?: AbortSignal;
  maxRedirects?: number;
  maxContentLength?: number;
  params?: Record<string, unknown>;
}

export interface StellarHttpAdapterResponse {
  data: unknown;
  headers: Record<string, string | boolean | undefined>;
  config: StellarHttpAdapterConfig;
  status: number;
  statusText: string;
}

function headersToRecord(
  input: Headers | Record<string, string> | [string, string][] | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!input) return result;
  if (input instanceof Headers) {
    input.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) result[key] = value;
    return result;
  }
  for (const [key, value] of Object.entries(input)) result[key] = String(value);
  return result;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

function encodeAdapterBody(
  data: unknown,
  headers: Record<string, string>,
): string | Buffer | Uint8Array | undefined {
  if (data === undefined || data === null) return undefined;
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) return data;
  if (typeof data === "string") return data;
  if (data instanceof URLSearchParams) {
    if (!hasHeader(headers, "content-type")) {
      headers["content-type"] = "application/x-www-form-urlencoded";
    }
    return data.toString();
  }
  if (!hasHeader(headers, "content-type")) headers["content-type"] = "application/json";
  return JSON.stringify(data);
}

function normalizeResponseHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | boolean | undefined> {
  const result: Record<string, string | boolean | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) result[key] = value.join(", ");
    else result[key] = value;
  }
  return result;
}

function buildAdapterUrl(config: StellarHttpAdapterConfig): string {
  let rawUrl = config.url ?? "";
  if (config.baseURL && rawUrl && !/^https?:\/\//i.test(rawUrl)) {
    rawUrl = `${config.baseURL.replace(/\/$/, "")}/${rawUrl.replace(/^\//, "")}`;
  }
  const parsed = new URL(rawUrl);
  if (config.params) {
    for (const [key, value] of Object.entries(config.params)) {
      if (value !== undefined && value !== null) parsed.searchParams.set(key, String(value));
    }
  }
  return parsed.toString();
}

export function createStellarRpcHttpAdapter(
  defaultTimeoutMs = 15_000,
): (config: StellarHttpAdapterConfig) => Promise<StellarHttpAdapterResponse> {
  return async (config) => {
    const url = buildAdapterUrl(config);
    const headers = headersToRecord(config.headers);
    const body = encodeAdapterBody(config.data, headers);
    const response = await requestBuffer({
      url,
      method: config.method ?? "GET",
      headers,
      body,
      timeoutMs: config.timeout ?? defaultTimeoutMs,
      signal: config.signal,
      maxRedirects: config.maxRedirects ?? 0,
    });

    if (
      config.maxContentLength !== undefined &&
      response.body.byteLength > config.maxContentLength
    ) {
      throw new Error(`maxContentLength size of ${config.maxContentLength} exceeded`);
    }

    const text = response.body.toString("utf8");
    let data: unknown = text;
    if (text.length === 0) {
      data = null;
    } else {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    const adapterResponse: StellarHttpAdapterResponse = {
      data,
      headers: normalizeResponseHeaders(response.headers),
      config,
      status: response.status,
      statusText: response.statusText,
    };
    if (response.status < 200 || response.status >= 300) {
      const error = new Error(
        `Request failed with status code ${response.status}`,
      ) as Error & { response?: StellarHttpAdapterResponse };
      error.response = adapterResponse;
      throw error;
    }
    return adapterResponse;
  };
}
