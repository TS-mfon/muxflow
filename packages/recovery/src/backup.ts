import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { runMigrations, type Database } from "@muxflow/database";

export const BACKUP_TABLES = [
  "schema_migrations",
  "tenants",
  "networks",
  "assets",
  "runtime_configs",
  "customers",
  "muxed_id_counters",
  "deposit_destinations",
  "chain_events",
  "payments",
  "ledger_entries",
  "checkpoints",
  "webhook_endpoints",
  "webhook_outbox",
  "webhook_attempts",
  "idempotency_keys",
  "reconciliation_runs",
  "reconciliation_issues",
  "system_locks",
  "jobs",
  "api_keys",
  "worker_heartbeats",
] as const;

const RESTORE_TRUNCATE_TABLES = [...BACKUP_TABLES].reverse();

export interface BackupResult {
  path: string;
  checksum: string;
  rowCounts: Record<string, number>;
  createdAt: string;
}

export interface RestoreResult {
  path: string;
  restoredTables: number;
  restoredRows: number;
  checksumVerified: boolean;
}

function serializeValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  return value;
}

export async function createLogicalBackup(
  database: Database,
  outputPath: string,
): Promise<BackupResult> {
  const createdAt = new Date().toISOString();
  const lines: string[] = [];
  const rowCounts: Record<string, number> = {};
  const metadata = { format: "muxflow-logical-backup", version: 1, createdAt, tables: BACKUP_TABLES };
  lines.push(JSON.stringify({ type: "metadata", ...metadata }));

  for (const table of BACKUP_TABLES) {
    const result = await database.query(`SELECT * FROM ${table} ORDER BY 1`);
    rowCounts[table] = result.rows.length;
    for (const row of result.rows) {
      const serialized: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) {
        serialized[key] = serializeValue(value);
      }
      lines.push(JSON.stringify({ type: "row", table, row: serialized }));
    }
  }

  const content = `${lines.join("\n")}\n`;
  const checksum = createHash("sha256").update(content, "utf8").digest("hex");
  await writeFile(outputPath, content, "utf8");
  await writeFile(`${outputPath}.sha256`, `${checksum}  ${outputPath}\n`, "utf8");
  return { path: outputPath, checksum, rowCounts, createdAt };
}

async function columnTypes(database: Database): Promise<Map<string, Map<string, string>>> {
  const result = await database.query<{ table_name: string; column_name: string; data_type: string }>(
    `SELECT table_name, column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public'`,
  );
  const map = new Map<string, Map<string, string>>();
  for (const row of result.rows) {
    if (!map.has(row.table_name)) map.set(row.table_name, new Map());
    map.get(row.table_name)!.set(row.column_name, row.data_type);
  }
  return map;
}

function fileChecksum(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function restoreLogicalBackup(
  database: Database,
  inputPath: string,
): Promise<RestoreResult> {
  const expectedChecksum = (await readFile(`${inputPath}.sha256`, "utf8").catch(() => null))?.split(/\s+/)[0];
  const actualChecksum = await fileChecksum(inputPath);
  if (expectedChecksum && expectedChecksum !== actualChecksum) {
    throw new Error(`backup checksum mismatch: expected ${expectedChecksum}, got ${actualChecksum}`);
  }

  await runMigrations(database);

  const types = await columnTypes(database);
  let restoredRows = 0;
  const restoredTables = new Set<string>();

  await database.transaction(async (client) => {
    await client.query(`TRUNCATE TABLE ${RESTORE_TRUNCATE_TABLES.join(", ")} CASCADE`);

    const reader = createInterface({ input: createReadStream(inputPath), crlfDelay: Infinity });
    for await (const line of reader) {
      if (!line.trim()) continue;
      const record = JSON.parse(line) as
        | { type: "metadata" }
        | { type: "row"; table: string; row: Record<string, unknown> };
      if (record.type !== "row") continue;
      const columns = Object.keys(record.row);
      if (columns.length === 0) continue;
      const tableTypes = types.get(record.table) ?? new Map<string, string>();
      const placeholders = columns.map((column, index) => {
        const dataType = tableTypes.get(column);
        const cast = dataType === "jsonb" || dataType === "json" ? `::${dataType}` : "";
        return `$${index + 1}${cast}`;
      });
      const values = columns.map((column) => {
        const value = record.row[column];
        const dataType = tableTypes.get(column);
        if (value !== null && (dataType === "jsonb" || dataType === "json") && typeof value === "object") {
          return JSON.stringify(value);
        }
        return value;
      });
      await client.query(
        `INSERT INTO ${record.table} (${columns.map((column) => `"${column}"`).join(", ")})
         VALUES (${placeholders.join(", ")})`,
        values,
      );
      restoredRows += 1;
      restoredTables.add(record.table);
    }

  });

  return {
    path: inputPath,
    restoredTables: restoredTables.size,
    restoredRows,
    checksumVerified: expectedChecksum !== undefined,
  };
}
