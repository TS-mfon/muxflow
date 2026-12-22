import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export interface GeneratedApiKey {
  key: string;
  keyPrefix: string;
  keyHash: string;
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function generateApiKey(): GeneratedApiKey {
  const identifier = randomBytes(6).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const keyPrefix = `mf_${identifier}`;
  const key = `${keyPrefix}_${secret}`;
  return { key, keyPrefix, keyHash: hashApiKey(key) };
}

export function extractApiKeyPrefix(key: string): string | null {
  const match = /^(mf_[0-9a-f]{12})_/.exec(key);
  return match?.[1] ?? null;
}

export function verifyApiKey(key: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashApiKey(key), "hex");
  let expected: Buffer;
  try {
    expected = Buffer.from(expectedHash, "hex");
  } catch {
    return false;
  }
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
