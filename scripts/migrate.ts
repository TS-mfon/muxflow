import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase } from "@muxflow/database";
import { runMigrations } from "@muxflow/database";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

async function main(): Promise<void> {
  const connectionString = process.env.MUXFLOW_DATABASE_URL;
  if (!connectionString) {
    throw new Error("MUXFLOW_DATABASE_URL is required");
  }
  const database = createDatabase({ connectionString });
  try {
    const result = await runMigrations(database, {
      migrationsDir: path.join(repoRoot, "migrations"),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await database.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
