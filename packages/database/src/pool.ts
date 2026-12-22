import pg from "pg";

const { Pool } = pg;

export interface Queryable {
  query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<pg.QueryResult<T>>;
}

export interface DatabaseOptions {
  connectionString: string;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  applicationName?: string;
}

export interface Database extends Queryable {
  readonly pool: pg.Pool;
  query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<pg.QueryResult<T>>;
  transaction<T>(
    callback: (client: pg.PoolClient) => Promise<T>,
    options?: { isolationLevel?: "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE" },
  ): Promise<T>;
  close(): Promise<void>;
}

export function createDatabase(options: DatabaseOptions): Database {
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.max ?? 20,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
    application_name: options.applicationName ?? "muxflow",
  });

  pool.on("error", () => {
    // Pool-level errors are surfaced on the next query. Pino logging is wired
    // by the applications so the database package has no logging dependency.
  });

  return {
    pool,
    query<T extends pg.QueryResultRow = pg.QueryResultRow>(
      text: string,
      values?: readonly unknown[],
    ): Promise<pg.QueryResult<T>> {
      return pool.query<T>(text, values as unknown[] | undefined);
    },
    async transaction<T>(
      callback: (client: pg.PoolClient) => Promise<T>,
      transactionOptions?: { isolationLevel?: "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE" },
    ): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        if (transactionOptions?.isolationLevel) {
          await client.query(
            `SET TRANSACTION ISOLATION LEVEL ${transactionOptions.isolationLevel}`,
          );
        }
        const result = await callback(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // The original error is more useful than a rollback failure.
        }
        throw error;
      } finally {
        client.release();
      }
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}

export async function withTransaction<T>(
  database: Database,
  callback: (client: pg.PoolClient) => Promise<T>,
  options?: { isolationLevel?: "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE" },
): Promise<T> {
  return database.transaction(callback, options);
}
