import { z } from "zod";

const optionalNonEmpty = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().min(1).optional(),
);

export const envSchema = z.object({
  MUXFLOW_NETWORK: z.string().min(1).default("testnet"),
  MUXFLOW_NETWORK_PASSPHRASE: z.string().min(1),
  MUXFLOW_RPC_URL: z.string().url(),
  MUXFLOW_ASSET_CODE: z.string().min(1),
  MUXFLOW_ASSET_ISSUER: optionalNonEmpty,
  MUXFLOW_ASSET_CONTRACT_ID: z.string().min(1),
  MUXFLOW_ASSET_DECIMALS: z.coerce.number().int().min(0).max(38),
  MUXFLOW_DESTINATION_CONTRACT_ID: z.string().min(1),
  MUXFLOW_DATABASE_URL: z.string().min(1),
  MUXFLOW_API_HOST: z.string().default("0.0.0.0"),
  MUXFLOW_API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  MUXFLOW_API_KEY: optionalNonEmpty,
  MUXFLOW_LOG_LEVEL: z.string().default("info"),
  MUXFLOW_WEBHOOK_SECRET: optionalNonEmpty,
  MUXFLOW_WEBHOOK_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  MUXFLOW_INDEXER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(2_000),
  MUXFLOW_INDEXER_PAGE_LIMIT: z.coerce.number().int().min(1).max(10_000).default(1_000),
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

