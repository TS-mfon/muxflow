import { z } from "zod";

const optionalNonEmpty = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().min(1).optional(),
);

const booleanFromString = z.preprocess((value) => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
    if (normalized === "false" || normalized === "0" || normalized === "no" || normalized === "") {
      return false;
    }
  }
  return value;
}, z.boolean());

export const envSchema = z.object({
  MUXFLOW_NETWORK: z.string().min(1).default("testnet"),
  MUXFLOW_NETWORK_PASSPHRASE: z.string().min(1),
  MUXFLOW_RPC_URL: z.string().url(),
  MUXFLOW_RPC_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  MUXFLOW_RPC_ALLOW_HTTP: booleanFromString.default(false),
  MUXFLOW_ASSET_CODE: z.string().min(1),
  MUXFLOW_ASSET_ISSUER: optionalNonEmpty,
  MUXFLOW_ASSET_CONTRACT_ID: z.string().min(1),
  MUXFLOW_ASSET_DECIMALS: z.coerce.number().int().min(0).max(38),
  MUXFLOW_DESTINATION_CONTRACT_ID: z.string().min(1),
  MUXFLOW_DATABASE_URL: z.string().min(1),
  MUXFLOW_API_HOST: z.string().default("0.0.0.0"),
  MUXFLOW_API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  MUXFLOW_API_KEY: optionalNonEmpty,
  MUXFLOW_METRICS_TOKEN: optionalNonEmpty,
  MUXFLOW_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  MUXFLOW_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  MUXFLOW_LOG_LEVEL: z.string().default("info"),
  MUXFLOW_ENCRYPTION_KEY: optionalNonEmpty,
  MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES: booleanFromString.default(false),
  MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP: booleanFromString.default(false),
  MUXFLOW_WEBHOOK_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  MUXFLOW_INDEXER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(2_000),
  MUXFLOW_INDEXER_PAGE_LIMIT: z.coerce.number().int().min(1).max(10_000).default(1_000),
  MUXFLOW_INDEXER_MAX_PAGES_PER_POLL: z.coerce.number().int().min(1).max(1_000).default(100),
  MUXFLOW_INDEXER_METRICS_PORT: z.coerce.number().int().min(0).max(65535).default(0),
  MUXFLOW_WORKER_METRICS_PORT: z.coerce.number().int().min(0).max(65535).default(0),
  MUXFLOW_WORKER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1_000),
});

export type MuxFlowEnv = z.infer<typeof envSchema>;

export function parseEnv(input: NodeJS.ProcessEnv): MuxFlowEnv {
  return envSchema.parse(input);
}

export function getSep0011Asset(code: string, issuer?: string | null): string {
  if (code === "XLM" && !issuer) return "native";
  if (!issuer) {
    throw new Error(`asset ${code} requires an issuer`);
  }
  return `${code}:${issuer}`;
}

