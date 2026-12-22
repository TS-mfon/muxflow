import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import {
  MuxFlowError,
  extractApiKeyPrefix,
  hashApiKey,
  verifyApiKey,
} from "@muxflow/core";
import {
  findApiKeyByPrefix,
  insertApiKey,
  type Database,
} from "@muxflow/database";

export interface ApiAuthContext {
  apiKeyId: string;
  tenantId: string;
  name: string;
  permissions: string[];
}

declare module "fastify" {
  interface FastifyRequest {
    muxflowAuth?: ApiAuthContext;
  }
}

export function envApiKeyPrefix(key: string): string {
  return `env_${hashApiKey(key).slice(0, 16)}`;
}

export function apiKeyLookupPrefix(key: string): string {
  return extractApiKeyPrefix(key) ?? envApiKeyPrefix(key);
}

export async function bootstrapEnvApiKey(
  database: Database,
  tenantId: string,
  key: string,
): Promise<void> {
  const prefix = apiKeyLookupPrefix(key);
  const existing = await findApiKeyByPrefix(database, prefix);
  if (existing) {
    if (!verifyApiKey(key, existing.key_hash)) {
      throw new MuxFlowError(
        "INVALID_CONFIG",
        "MUXFLOW_API_KEY matches an existing key prefix but not its hash",
      );
    }
    return;
  }
  await insertApiKey(database, {
    tenantId,
    name: "MUXFLOW_API_KEY bootstrap",
    keyPrefix: prefix,
    keyHash: hashApiKey(key),
    permissions: ["read", "write"],
  });
}

export function extractApiKey(request: FastifyRequest): string | null {
  const authorization = request.headers.authorization;
  if (typeof authorization === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1]) return match[1].trim();
  }
  const headerKey = request.headers["x-api-key"];
  if (typeof headerKey === "string" && headerKey.trim().length > 0) {
    return headerKey.trim();
  }
  return null;
}

export async function authenticateApiKey(
  database: Database,
  tenantId: string,
  key: string,
): Promise<ApiAuthContext> {
  const prefix = apiKeyLookupPrefix(key);
  const row = await findApiKeyByPrefix(database, prefix);
  if (
    !row ||
    row.status !== "active" ||
    row.tenant_id !== tenantId ||
    !verifyApiKey(key, row.key_hash)
  ) {
    throw new MuxFlowError("UNAUTHORIZED", "a valid MUXFLOW API key is required");
  }
  return {
    apiKeyId: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    permissions: row.permissions,
  };
}

export function assertPermission(auth: ApiAuthContext, permission: "read" | "write"): void {
  if (auth.permissions.includes("*") || auth.permissions.includes(permission)) return;
  throw new MuxFlowError(
    "FORBIDDEN",
    `API key does not have the required ${permission} permission`,
    { details: { required: permission, granted: auth.permissions } },
  );
}

export function requestAuth(request: FastifyRequest): ApiAuthContext {
  if (!request.muxflowAuth) {
    throw new MuxFlowError("UNAUTHORIZED", "request is not authenticated");
  }
  return request.muxflowAuth;
}

export function hashApiKeyForTests(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}
