import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { MuxFlowError } from "@muxflow/core";

export interface WebhookUrlPolicy {
  allowPrivateAddresses?: boolean;
  allowInsecureHttp?: boolean;
  skipDnsResolution?: boolean;
}

export interface ValidatedWebhookTarget {
  url: URL;
  addresses: string[];
}

function parseIpv4(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
  return octets;
}

export function isPrivateOrReservedAddress(address: string): boolean {
  const normalized = address.toLowerCase().split("%")[0]!;
  const ipVersion = isIP(normalized);

  if (ipVersion === 4) {
    const octets = parseIpv4(normalized);
    if (!octets) return true;
    const [a, b] = octets as [number, number, number, number];
    if (a === 0) return true;
    if (a === 10) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51) return true;
    if (a === 203 && b === 0) return true;
    if (a >= 224) return true;
    return false;
  }

  if (ipVersion === 6) {
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
    if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) {
      return true;
    }
    if (normalized.startsWith("ff")) return true;
    if (normalized.startsWith("2001:db8:")) return true;
    const mapped = normalized.match(/^::ffff:([0-9.]+)$/);
    if (mapped) return isPrivateOrReservedAddress(mapped[1]!);
    return false;
  }

  return true;
}

export async function validateWebhookTarget(
  rawUrl: string,
  policy: WebhookUrlPolicy = {},
): Promise<ValidatedWebhookTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch (error) {
    throw new MuxFlowError("WEBHOOK_URL_REJECTED", "webhook URL is not a valid URL", {
      cause: error,
    });
  }

  if (url.username || url.password) {
    throw new MuxFlowError(
      "WEBHOOK_URL_REJECTED",
      "webhook URLs must not contain embedded credentials",
    );
  }

  const allowedProtocols = policy.allowInsecureHttp ? ["http:", "https:"] : ["https:"];
  if (!allowedProtocols.includes(url.protocol)) {
    throw new MuxFlowError(
      "WEBHOOK_URL_REJECTED",
      `webhook URL protocol ${url.protocol} is not allowed`,
    );
  }

  const hostname = url.hostname.toLowerCase();
  if (hostname === "metadata.google.internal" || hostname === "metadata") {
    throw new MuxFlowError("WEBHOOK_URL_REJECTED", "webhook URL targets a metadata service");
  }

  const literalIpVersion = isIP(hostname);
  let addresses: string[];
  if (literalIpVersion) {
    addresses = [hostname];
  } else if (policy.skipDnsResolution) {
    addresses = [];
  } else {
    try {
      const resolved = await lookup(hostname, { all: true, verbatim: true });
      addresses = resolved.map((entry) => entry.address);
    } catch (error) {
      throw new MuxFlowError("WEBHOOK_URL_REJECTED", "webhook hostname could not be resolved", {
        cause: error,
        details: { hostname },
      });
    }
  }

  if (!policy.allowPrivateAddresses) {
    if (hostname === "localhost" || hostname.endsWith(".localhost")) {
      throw new MuxFlowError(
        "WEBHOOK_URL_REJECTED",
        "webhook URL targets a private or loopback address",
      );
    }
    for (const address of addresses) {
      if (isPrivateOrReservedAddress(address)) {
        throw new MuxFlowError(
          "WEBHOOK_URL_REJECTED",
          "webhook URL resolves to a private or reserved address",
          { details: { hostname, address } },
        );
      }
    }
  }

  return { url, addresses };
}
