import "dotenv/config";
import { pathToFileURL } from "node:url";
import { parseEnv } from "@muxflow/core";
import { createDatabase } from "@muxflow/database";
import { bootstrapRuntimeConfig } from "@muxflow/customer-registry";
import { buildApiServer } from "./app.js";

async function main(): Promise<void> {
  const env = parseEnv(process.env);
  const database = createDatabase({
    connectionString: env.MUXFLOW_DATABASE_URL,
    applicationName: "muxflow-api",
  });
  const runtime = await bootstrapRuntimeConfig(database, env);
  const app = await buildApiServer({ database, runtime, env });
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "shutting down MUXFLOW API");
    await app.close();
    await database.close();
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  await app.listen({ host: env.MUXFLOW_API_HOST, port: env.MUXFLOW_API_PORT });
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
