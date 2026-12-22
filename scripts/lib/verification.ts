import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createDatabase, runMigrations, type Database } from "@muxflow/database";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "../..");

export type CheckStatus = "PASS" | "FAIL" | "BLOCKED" | "NOT_TESTED";

export interface AssertionResult {
  id: string;
  description: string;
  status: CheckStatus;
  detail?: string;
}

export interface SuiteResult {
  files: string[];
  totalTests: number;
  passedTests: number;
  failedTests: number;
  testTitles: string[];
  success: boolean;
  durationMs: number;
  error?: string;
}

export interface CommandResult {
  command: string;
  success: boolean;
  durationMs: number;
  outputTail: string;
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function defaultAdminDatabaseUrl(): string {
  return (
    process.env.MUXFLOW_TEST_ADMIN_DATABASE_URL ??
    process.env.MUXFLOW_SIM_ADMIN_DATABASE_URL ??
    "postgres://muxflow@127.0.0.1:55432/postgres"
  );
}

export function ensureTestEnvironment(): void {
  process.env.MUXFLOW_TEST_ADMIN_DATABASE_URL ??= defaultAdminDatabaseUrl();
  process.env.MUXFLOW_SIM_ADMIN_DATABASE_URL ??= defaultAdminDatabaseUrl();
}

export async function withVerificationDatabase<T>(
  callback: (database: Database, databaseUrl: string) => Promise<T>,
): Promise<T> {
  const adminUrl = defaultAdminDatabaseUrl();
  const admin = createDatabase({
    connectionString: adminUrl,
    applicationName: "muxflow-verify-admin",
  });
  const name = `muxflow_verify_${Date.now()}_${randomBytes(4).toString("hex")}`;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.close();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const database = createDatabase({
    connectionString: url.toString(),
    applicationName: "muxflow-verify",
    max: 20,
    connectionTimeoutMillis: 60_000,
  });
  try {
    await runMigrations(database, { migrationsDir: path.join(repoRoot, "migrations") });
    return await callback(database, url.toString());
  } finally {
    await database.close().catch(() => undefined);
    const dropAdmin = createDatabase({
      connectionString: adminUrl,
      applicationName: "muxflow-verify-admin",
    });
    try {
      await dropAdmin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await dropAdmin.close();
    }
  }
}

export async function runCommand(
  command: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<CommandResult> {
  const startedAt = Date.now();
  try {
    const result = await execFileAsync(command, args, {
      cwd: options?.cwd ?? repoRoot,
      env: options?.env ?? process.env,
      timeout: options?.timeoutMs ?? 600_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    return {
      command: [command, ...args].join(" "),
      success: true,
      durationMs: Date.now() - startedAt,
      outputTail: `${result.stdout}\n${result.stderr}`.trim().slice(-4_000),
    };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    return {
      command: [command, ...args].join(" "),
      success: false,
      durationMs: Date.now() - startedAt,
      outputTail: `${failure.stdout ?? ""}\n${failure.stderr ?? ""}\n${failure.message ?? ""}`
        .trim()
        .slice(-4_000),
    };
  }
}

export class MilestoneVerifier {
  readonly milestone: string;
  readonly title: string;
  private readonly assertions: AssertionResult[] = [];
  private readonly suites: SuiteResult[] = [];
  private readonly commands: CommandResult[] = [];

  constructor(milestone: string, title: string) {
    this.milestone = milestone;
    this.title = title;
  }

  async check(id: string, description: string, fn: () => void | Promise<void>): Promise<void> {
    try {
      await fn();
      this.assertions.push({ id, description, status: "PASS" });
    } catch (error) {
      this.assertions.push({
        id,
        description,
        status: "FAIL",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  block(id: string, description: string, reason: string): void {
    this.assertions.push({ id, description, status: "BLOCKED", detail: reason });
  }

  notTested(id: string, description: string): void {
    this.assertions.push({ id, description, status: "NOT_TESTED" });
  }

  async runTests(files: string[]): Promise<SuiteResult> {
    ensureTestEnvironment();
    const workdir = await mkdtemp(path.join(tmpdir(), "muxflow-verify-"));
    const outputFile = path.join(workdir, "vitest.json");
    const startedAt = Date.now();
    try {
      await execFileAsync(
        "pnpm",
        [
          "exec",
          "vitest",
          "run",
          ...files,
          "--reporter=json",
          `--outputFile=${outputFile}`,
        ],
        {
          cwd: repoRoot,
          env: process.env,
          timeout: 600_000,
          maxBuffer: 20 * 1024 * 1024,
        },
      ).catch(() => undefined);

      let parsed: {
        success?: boolean;
        numTotalTests?: number;
        numPassedTests?: number;
        numFailedTests?: number;
        testResults?: Array<{
          assertionResults?: Array<{
            title?: string;
            fullName?: string;
            status?: string;
          }>;
        }>;
      };
      try {
        parsed = JSON.parse(await readFile(outputFile, "utf8"));
      } catch (error) {
        const suite: SuiteResult = {
          files,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          testTitles: [],
          success: false,
          durationMs: Date.now() - startedAt,
          error: `could not read vitest report: ${error instanceof Error ? error.message : String(error)}`,
        };
        this.suites.push(suite);
        return suite;
      }

      const testTitles = (parsed.testResults ?? []).flatMap((result) =>
        (result.assertionResults ?? [])
          .filter((assertion) => assertion.status === "passed")
          .map((assertion) => assertion.fullName ?? assertion.title ?? "")
          .filter((title) => title.length > 0),
      );
      const suite: SuiteResult = {
        files,
        totalTests: parsed.numTotalTests ?? 0,
        passedTests: parsed.numPassedTests ?? 0,
        failedTests: parsed.numFailedTests ?? 0,
        testTitles,
        success: parsed.success === true,
        durationMs: Date.now() - startedAt,
      };
      this.suites.push(suite);
      return suite;
    } finally {
      await rm(workdir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async runCommand(
    command: string,
    args: string[],
    options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; cwd?: string },
  ): Promise<CommandResult> {
    const result = await runCommand(command, args, options);
    this.commands.push(result);
    return result;
  }

  async finish(extra: Record<string, unknown> = {}): Promise<void> {
    const failedAssertions = this.assertions.filter((item) => item.status === "FAIL");
    const blockedAssertions = this.assertions.filter((item) => item.status === "BLOCKED");
    const failedSuites = this.suites.filter((suite) => !suite.success);
    const notTestedAssertions = this.assertions.filter((item) => item.status === "NOT_TESTED");
    const status: CheckStatus =
      failedAssertions.length > 0 || failedSuites.length > 0
        ? "FAIL"
        : blockedAssertions.length > 0
          ? "BLOCKED"
          : notTestedAssertions.length > 0
            ? "NOT_TESTED"
            : "PASS";

    const report = {
      scenario: `${this.milestone}-verification`,
      milestone: this.milestone,
      title: this.title,
      status,
      generatedAt: new Date().toISOString(),
      assertions: {
        total: this.assertions.length,
        passed: this.assertions.filter((item) => item.status === "PASS").length,
        failed: failedAssertions.length,
        blocked: blockedAssertions.length,
        notTested: notTestedAssertions.length,
        results: this.assertions,
      },
      suites: this.suites,
      commands: this.commands,
      extra,
    };

    const evidenceDir = path.join(repoRoot, "docs/evidence");
    fs.mkdirSync(evidenceDir, { recursive: true });
    const outputPath = path.join(evidenceDir, `${this.milestone.toLowerCase()}-verification-report.json`);
    fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report, null, 2));
    if (status === "FAIL") process.exitCode = 1;
  }
}
