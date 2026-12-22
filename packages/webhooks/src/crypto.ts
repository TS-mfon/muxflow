import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { MuxFlowError } from "@muxflow/core";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

export function parseEncryptionKey(value: string): Buffer {
  const trimmed = value.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, "hex");
  } else {
    try {
      key = Buffer.from(trimmed, "base64");
    } catch (error) {
      throw new MuxFlowError("INVALID_CONFIG", "webhook encryption key is invalid", {
        cause: error,
      });
    }
  }
  if (key.length !== 32) {
    throw new MuxFlowError(
      "INVALID_CONFIG",
      "webhook encryption key must be 32 bytes encoded as 64 hex characters or base64",
    );
  }
  return key;
}

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export function encryptWebhookSecret(secret: string, encryptionKey: Buffer): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, encryptionKey, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    "v1",
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptWebhookSecret(encrypted: string, encryptionKey: Buffer): string {
  const parts = encrypted.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new MuxFlowError("WEBHOOK_SECRET_UNAVAILABLE", "unsupported webhook secret ciphertext");
  }
  const [, ivText, tagText, ciphertextText] = parts;
  try {
    const iv = Buffer.from(ivText!, "base64url");
    const tag = Buffer.from(tagText!, "base64url");
    const ciphertext = Buffer.from(ciphertextText!, "base64url");
    if (iv.length !== IV_LENGTH || tag.length !== AUTH_TAG_LENGTH) {
      throw new Error("invalid nonce or authentication tag length");
    }
    const decipher = createDecipheriv(ALGORITHM, encryptionKey, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (error) {
    throw new MuxFlowError(
      "WEBHOOK_SECRET_UNAVAILABLE",
      "webhook secret could not be decrypted with the configured key",
      { cause: error },
    );
  }
}

export function webhookSecretLast4(secret: string): string {
  return secret.slice(-4);
}
