import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { MuxFlowError } from "@muxflow/core";
import type { Database } from "./pool.js";

export interface MigrationResult {
  applied: string[];
  skipped: string[];
  migrationsDir: string;
}

interface MigrationRow {
  version: string;
  name: string;
  checksum: string;
}

const MIGRATION_LOCK_KEY = "muxflow_schema_migrations";

async function ensureMigrationTable(database: Database): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

function checksumOf(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

export async function runMigrations(
  database: Database,
  options?: { migrationsDir?: string },
): Promise<MigrationResult> {
  const migrationsDir = options?.migrationsDir ?? path.resolve(process.cwd(), "migrations");
  await ensureMigrationTable(database);

  const entries = (await readdir(migrationsDir))
    .filter((entry) => entry.endsWith(".sql"))
    .sort((left, right) => left.localeCompare(right));

  const applied: string[] = [];
  const skipped: string[] = [];

  const client = await database.pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [MIGRATION_LOCK_KEY]);

    const existingResult = await client.query<MigrationRow>(
      "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
    );
    const existing = new Map(existingResult.rows.map((row) => [row.version, row]));

    for (const entry of entries) {
      const fullPath = path.join(migrationsDir, entry);
      const sql = await readFile(fullPath, "utf8");
      const checksum = checksumOf(sql);
      const version = entry.replace(/\.sql$/, "");

      const previous = existing.get(version);
      if (previous) {
        if (previous.checksum !== checksum) {
          throw new MuxFlowError(
            "DATABASE_ERROR",
            `migration ${version} checksum mismatch; applied migrations are immutable`,
            {
              details: {
                version,
                expectedChecksum: previous.checksum,
                actualChecksum: checksum,
              },
            },
          );
        }
        skipped.push(version);
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
          [version, entry, checksum],
        );
        await client.query("COMMIT");
        applied.push(version);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new MuxFlowError("DATABASE_ERROR", `migration ${version} failed`, {
          cause: error,
          details: { version, file: fullPath },
        });
      }
    }
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [MIGRATION_LOCK_KEY]);
    } catch {
      // The connection is released below; a failed unlock is not actionable here.
    }
    client.release();
  }

  return { applied, skipped, migrationsDir };
}
