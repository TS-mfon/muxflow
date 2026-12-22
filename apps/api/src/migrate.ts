import "dotenv/config";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createDatabase, runMigrations } from "@muxflow/database";

async function main(): Promise<void> {
  const connectionString = process.env.MUXFLOW_DATABASE_URL;
  if (!connectionString) {
    throw new Error("MUXFLOW_DATABASE_URL is required");
  }
  const migrationsDir =
    process.env.MUXFLOW_MIGRATIONS_DIR ?? path.resolve(process.cwd(), "migrations");
  const database = createDatabase({
    connectionString,
    applicationName: "muxflow-migrate",
  });
  try {
    const result = await runMigrations(database, { migrationsDir });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await database.close();
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
