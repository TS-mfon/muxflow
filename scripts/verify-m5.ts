import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { MuxFlowError, parseEnv } from "@muxflow/core";
import { bootstrapRuntimeConfig } from "@muxflow/customer-registry";
import { MuxFlow } from "@muxflow/sdk";
import { buildApiServer } from "@muxflow/server";
import {
  STELLAR_TESTNET_PASSPHRASE,
  VERIFIED_TESTNET_ASSETS,
} from "@muxflow/stellar";
import {
  MilestoneVerifier,
  assert,
  defaultAdminDatabaseUrl,
  ensureTestEnvironment,
  repoRoot,
  withVerificationDatabase,
} from "./lib/verification.js";

const execFileAsync = promisify(execFile);

ensureTestEnvironment();

const USDC = VERIFIED_TESTNET_ASSETS.USDC!;
const API_KEY = "muxflow-m5-verification-api-key";
const ENCRYPTION_KEY = "33".repeat(32);
const ADMIN_DATABASE_URL = defaultAdminDatabaseUrl();
const ALLOWED_LICENSES = new Set([
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "MIT",
  "MPL-2.0",
]);
const REQUIRED_SDK_DOC_TOKENS = [
  "new MuxFlow",
  "customers.create",
  "customers.list",
  "customers.get",
  "customers.getDepositAddress",
  "customers.suspend",
  "customers.archive",
  "payments.list",
  "payments.get",
  "reconciliation.latest",
  "reconciliation.run",
  "reconciliation.issues",
  "webhooks.create",
  "webhooks.list",
  "webhooks.deliveries",
  "webhooks.revoke",
  "health()",
  "ready()",
  "metrics()",
  "MuxFlowApiError",
];

interface CaptureResult {
  success: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
}

async function capture(
  command: string,
  args: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<CaptureResult> {
  try {
    const result = await execFileAsync(command, args, {
      cwd: options?.cwd ?? repoRoot,
      env: options?.env ?? process.env,
      timeout: options?.timeoutMs ?? 600_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { success: true, stdout: result.stdout, stderr: result.stderr, code: 0 };
  } catch (error) {
    const failure = error as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      message?: string;
    };
    return {
      success: false,
      stdout: failure.stdout ?? "",
      stderr: `${failure.stderr ?? ""}\n${failure.message ?? ""}`.trim(),
      code: typeof failure.code === "number" ? failure.code : null,
    };
  }
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function baseEnv(): Record<string, string> {
  return {
    MUXFLOW_NETWORK: "testnet",
    MUXFLOW_NETWORK_PASSPHRASE: STELLAR_TESTNET_PASSPHRASE,
    MUXFLOW_RPC_URL: "http://127.0.0.1:1",
    MUXFLOW_ASSET_CODE: USDC.code,
    MUXFLOW_ASSET_ISSUER: USDC.issuer ?? "",
    MUXFLOW_ASSET_CONTRACT_ID: USDC.contractId,
    MUXFLOW_ASSET_DECIMALS: String(USDC.decimals),
    MUXFLOW_DESTINATION_CONTRACT_ID: USDC.contractId,
    MUXFLOW_DATABASE_URL: ADMIN_DATABASE_URL,
    MUXFLOW_LOG_LEVEL: "silent",
  };
}

function envFor(databaseUrl: string) {
  return parseEnv({
    ...baseEnv(),
    MUXFLOW_DATABASE_URL: databaseUrl,
    MUXFLOW_API_HOST: "127.0.0.1",
    MUXFLOW_API_PORT: "3000",
    MUXFLOW_API_KEY: API_KEY,
    MUXFLOW_RATE_LIMIT_PER_MINUTE: "1000000",
    MUXFLOW_RATE_LIMIT_WINDOW_MS: "60000",
    MUXFLOW_ENCRYPTION_KEY: ENCRYPTION_KEY,
    MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES: "true",
    MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP: "true",
    MUXFLOW_WEBHOOK_TIMEOUT_MS: "5000",
    MUXFLOW_INDEXER_POLL_INTERVAL_MS: "50",
    MUXFLOW_INDEXER_PAGE_LIMIT: "1000",
    MUXFLOW_INDEXER_MAX_PAGES_PER_POLL: "100",
    MUXFLOW_INDEXER_METRICS_PORT: "0",
    MUXFLOW_WORKER_METRICS_PORT: "0",
    MUXFLOW_WORKER_POLL_INTERVAL_MS: "50",
  });
}

function cliEnv(databaseUrl: string): NodeJS.ProcessEnv {
  const parsed = envFor(databaseUrl);
  return {
    ...process.env,
    MUXFLOW_NETWORK: parsed.MUXFLOW_NETWORK,
    MUXFLOW_NETWORK_PASSPHRASE: parsed.MUXFLOW_NETWORK_PASSPHRASE,
    MUXFLOW_RPC_URL: parsed.MUXFLOW_RPC_URL,
    MUXFLOW_ASSET_CODE: parsed.MUXFLOW_ASSET_CODE,
    MUXFLOW_ASSET_ISSUER: parsed.MUXFLOW_ASSET_ISSUER ?? "",
    MUXFLOW_ASSET_CONTRACT_ID: parsed.MUXFLOW_ASSET_CONTRACT_ID,
    MUXFLOW_ASSET_DECIMALS: String(parsed.MUXFLOW_ASSET_DECIMALS),
    MUXFLOW_DESTINATION_CONTRACT_ID: parsed.MUXFLOW_DESTINATION_CONTRACT_ID,
    MUXFLOW_DATABASE_URL: databaseUrl,
    MUXFLOW_LOG_LEVEL: "silent",
    MUXFLOW_ENCRYPTION_KEY: ENCRYPTION_KEY,
    MUXFLOW_WEBHOOK_ALLOW_PRIVATE_ADDRESSES: "true",
    MUXFLOW_WEBHOOK_ALLOW_INSECURE_HTTP: "true",
    MUXFLOW_SIM_ADMIN_DATABASE_URL: ADMIN_DATABASE_URL,
    MUXFLOW_TEST_ADMIN_DATABASE_URL: ADMIN_DATABASE_URL,
  };
}

function parseJsonOutput(output: string): unknown {
  const trimmed = output.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    assert(start >= 0 && end > start, `no JSON object found in output: ${trimmed.slice(0, 200)}`);
    return JSON.parse(trimmed.slice(start, end + 1));
  }
}

function parseFastifyRoutes(output: string): Set<string> {
  const routes = new Set<string>();
  const stack: Array<{ depth: number; path: string }> = [];
  for (const rawLine of output.split("\n")) {
    const match = rawLine.match(/^((?:│   |    )*)[├└]── (.*)$/);
    if (!match) continue;
    const depth = match[1]!.length / 4;
    const body = match[2]!;
    const methodsMatch = body.match(/^(.*?)\s+\(([^)]+)\)$/);
    if (!methodsMatch) continue;
    const segment = methodsMatch[1]!.trim();
    const methods = methodsMatch[2]!
      .split(",")
      .map((item) => item.trim().toUpperCase());
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= depth) stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1]!.path : "";
    let fullPath: string;
    if (!parent) {
      fullPath = segment;
    } else if (segment === "/") {
      fullPath = parent;
    } else {
      fullPath = `${parent.replace(/\/$/, "")}${segment.startsWith("/") ? "" : "/"}${segment}`;
    }
    stack.push({ depth, path: fullPath });
    for (const method of methods) {
      if (method === "HEAD") continue;
      routes.add(`${method} ${fullPath.replace(/:([^/]+)/g, "{$1}")}`);
    }
  }
  return routes;
}

function assertLocalSimulationReport(report: any, label: string): void {
  assert(report?.status === "PASS", `${label}: status is ${String(report?.status)}`);
  assert(report.customers?.created === 100, `${label}: expected 100 customers`);
  assert(report.customers?.unique_ids === 100, `${label}: expected 100 unique IDs`);
  assert(report.customers?.unique_addresses === 100, `${label}: expected 100 unique addresses`);
  assert(report.payments?.valid_submitted === 300, `${label}: expected 300 valid submitted payments`);
  assert(report.payments?.valid_discovered === 300, `${label}: expected 300 valid discovered payments`);
  assert(report.payments?.valid_attributed === 300, `${label}: expected 300 valid attributed payments`);
  assert(report.payments?.duplicate_events === 30, `${label}: expected 30 duplicate events`);
  assert(report.payments?.duplicate_credits === 0, `${label}: duplicate credits must be zero`);
  assert(report.payments?.unmatched === 10, `${label}: expected 10 unmatched payments`);
  assert(report.payments?.invalid_rejected === 30, `${label}: expected 30 invalid/rejected inputs`);
  assert(report.accounting?.expected_credits === 300, `${label}: expected 300 credits`);
  assert(report.accounting?.actual_credits === 300, `${label}: expected 300 actual credits`);
  assert(report.accounting?.amount_mismatches === 0, `${label}: amount mismatches must be zero`);
  assert(
    report.accounting?.duplicate_ledger_entries === 0,
    `${label}: duplicate ledger entries must be zero`,
  );
  assert(report.reconciliation?.passed === true, `${label}: reconciliation did not pass`);
  assert(
    report.reconciliation?.unresolved_issues === 0,
    `${label}: unresolved reconciliation issues must be zero`,
  );
  assert(report.webhooks?.delivered === 300, `${label}: expected 300 webhook deliveries`);
  assert(report.webhooks?.failed === 0, `${label}: webhook failures must be zero`);
  assert(report.assertions?.failed === 0, `${label}: simulator assertion failures must be zero`);
  assert(report.assertions?.passed > 0, `${label}: no simulator assertions passed`);
}

function assertTestnetSimulationReport(report: any, label: string): void {
  assert(report?.status === "PASS", `${label}: status is ${String(report?.status)}`);
  assert(report.mode === "testnet", `${label}: expected testnet mode`);
  assert(report.customers?.created === 100, `${label}: expected 100 customers`);
  assert(report.customers?.unique_ids === 100, `${label}: expected 100 unique IDs`);
  assert(report.customers?.unique_addresses === 100, `${label}: expected 100 unique addresses`);
  assert(report.payments?.valid_submitted === 100, `${label}: expected 100 real transfers`);
  assert(report.payments?.valid_discovered === 100, `${label}: expected 100 discovered payments`);
  assert(report.payments?.valid_attributed === 100, `${label}: expected 100 attributed payments`);
  assert(report.payments?.duplicate_credits === 0, `${label}: duplicate credits must be zero`);
  assert(report.accounting?.expected_credits === 100, `${label}: expected 100 credits`);
  assert(report.accounting?.actual_credits === 100, `${label}: expected 100 actual credits`);
  assert(report.accounting?.amount_mismatches === 0, `${label}: amount mismatches must be zero`);
  assert(
    report.accounting?.duplicate_ledger_entries === 0,
    `${label}: duplicate ledger entries must be zero`,
  );
  assert(report.reconciliation?.passed === true, `${label}: reconciliation did not pass`);
  assert(
    report.reconciliation?.unresolved_issues === 0,
    `${label}: unresolved reconciliation issues must be zero`,
  );
  assert(report.webhooks?.delivered === 100, `${label}: expected 100 webhook deliveries`);
  assert(report.webhooks?.failed === 0, `${label}: webhook failures must be zero`);
  assert(report.assertions?.failed === 0, `${label}: simulator assertion failures must be zero`);
  assert(report.assertions?.passed > 0, `${label}: no simulator assertions passed`);
  assert(
    typeof report.extra?.asset_contract_id === "string" && report.extra.asset_contract_id.length > 0,
    `${label}: verified asset contract id missing`,
  );
  assert(
    Array.isArray(report.extra?.transactions) && report.extra.transactions.length === 100,
    `${label}: expected 100 submitted transaction hashes`,
  );
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "test") continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

async function packageManifests(): Promise<Array<Record<string, any>>> {
  const manifests: Array<Record<string, any>> = [
    JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")) as Record<string, any>,
  ];
  for (const parent of ["packages", "apps"]) {
    for (const entry of await readdir(path.join(repoRoot, parent), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(repoRoot, parent, entry.name, "package.json");
      if (!existsSync(manifestPath)) continue;
      manifests.push(JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, any>);
    }
  }
  return manifests;
}

async function main(): Promise<void> {
  const verifier = new MilestoneVerifier(
    "M5",
    "Release, self-hosting and independent verification",
  );
  const extra: Record<string, unknown> = {};
  let pkgDir: string | null = null;
  const temporaryFiles: string[] = [];

  try {
    const build = await verifier.runCommand("pnpm", ["-r", "build"], {
      timeoutMs: 300_000,
    });
    const typecheck = await verifier.runCommand("pnpm", ["typecheck"], {
      timeoutMs: 300_000,
    });
    const fullTest = await verifier.runCommand("pnpm", ["test"], {
      timeoutMs: 900_000,
      env: {
        ...process.env,
        MUXFLOW_TEST_ADMIN_DATABASE_URL: ADMIN_DATABASE_URL,
        MUXFLOW_SIM_ADMIN_DATABASE_URL: ADMIN_DATABASE_URL,
      },
    });

    await verifier.check("A5.6-BUILD", "Workspace builds from source", () => {
      assert(build.success, `pnpm -r build failed: ${build.outputTail}`);
    });
    await verifier.check("A5.6-TYPECHECK", "Workspace typechecks", () => {
      assert(typecheck.success, `pnpm typecheck failed: ${typecheck.outputTail}`);
    });
    await verifier.check("A5.18-TESTS", "Full test suite passes locally", () => {
      assert(fullTest.success, `pnpm test failed: ${fullTest.outputTail}`);
      assert(fullTest.outputTail.includes("Test Files"), "test summary missing");
    });

    const securitySuite = await verifier.runTests([
      "tests/adversarial/security.test.ts",
      "tests/adversarial/financial-invariants.test.ts",
      "tests/chaos/recovery.test.ts",
      "tests/unit/sdk.test.ts",
    ]);
    const sdkSuite = await verifier.runTests(["tests/unit/sdk.test.ts"]);

    const cleanDir = await mkdtemp(path.join(tmpdir(), "muxflow-clean-"));
    try {
      await cp(repoRoot, cleanDir, {
        recursive: true,
        filter: (source) => {
          const relative = path.relative(repoRoot, source);
          if (!relative) return true;
          const parts = relative.split(path.sep);
          if (
            parts.some(
              (part) =>
                part === "node_modules" || part === "dist" || part === "artifacts" || part === ".git",
            )
          ) {
            return false;
          }
          if (parts[parts.length - 1] === ".env") return false;
          return true;
        },
      });
      const cleanInstall = await verifier.runCommand(
        "pnpm",
        ["install", "--frozen-lockfile", "--prefer-offline"],
        { cwd: cleanDir, timeoutMs: 300_000 },
      );
      const cleanBuild = await verifier.runCommand("pnpm", ["-r", "build"], {
        cwd: cleanDir,
        timeoutMs: 300_000,
      });
      await verifier.check("A5.6", "Fresh source installation builds successfully", () => {
        assert(cleanInstall.success, `clean install failed: ${cleanInstall.outputTail}`);
        assert(cleanBuild.success, `clean build failed: ${cleanBuild.outputTail}`);
      });
      await verifier.check(
        "A5.16",
        "Clean checkout installs from lockfile with no undocumented dependency",
        async () => {
          const rootManifest = JSON.parse(
            await readFile(path.join(repoRoot, "package.json"), "utf8"),
          ) as Record<string, any>;
          assert(rootManifest.packageManager === "pnpm@10.34.10", "packageManager pin missing");
          assert(rootManifest.engines?.node === ">=22", "Node engine requirement missing");
          assert(existsSync(path.join(repoRoot, "pnpm-lock.yaml")), "pnpm-lock.yaml missing");
          const dockerfile = await readFile(path.join(repoRoot, "docker/Dockerfile"), "utf8");
          assert(
            dockerfile.includes("pnpm install --frozen-lockfile"),
            "Dockerfile does not use frozen lockfile",
          );
          assert(cleanInstall.success && cleanBuild.success, "clean copy install/build failed");
        },
      );
    } finally {
      await rm(cleanDir, { recursive: true, force: true });
    }

    const releaseDir = path.join(repoRoot, "artifacts/release");
    const pack1 = await verifier.runCommand("pnpm", ["pack:release"], { timeoutMs: 300_000 });
    const sumsFirst = pack1.success
      ? await readFile(path.join(releaseDir, "SHA256SUMS"), "utf8").catch(() => "")
      : "";
    const pack2 = await verifier.runCommand("pnpm", ["pack:release"], { timeoutMs: 300_000 });
    const sumsSecond = pack2.success
      ? await readFile(path.join(releaseDir, "SHA256SUMS"), "utf8").catch(() => "")
      : "";
    const releaseManifest = pack2.success
      ? (JSON.parse(
          await readFile(path.join(releaseDir, "manifest.json"), "utf8"),
        ) as Record<string, any>)
      : null;

    await verifier.check("A5.20", "Release artifacts are reproducible and versioned", async () => {
      assert(pack1.success, `pack:release failed: ${pack1.outputTail}`);
      assert(pack2.success, `second pack:release failed: ${pack2.outputTail}`);
      assert(sumsFirst.length > 0 && sumsFirst === sumsSecond, "SHA256SUMS changed between builds");
      assert(releaseManifest?.format === "muxflow-release-manifest", "manifest format missing");
      assert(releaseManifest?.version === "0.1.0", "manifest version mismatch");
      assert(
        Array.isArray(releaseManifest?.packages) && releaseManifest.packages.length === 19,
        `expected 19 packages, got ${releaseManifest?.packages?.length}`,
      );
      for (const pkg of releaseManifest!.packages) {
        const file = path.join(releaseDir, pkg.tarball);
        assert(existsSync(file), `missing tarball ${pkg.tarball}`);
        const bytes = await readFile(file);
        assert(sha256(bytes) === pkg.sha256, `sha256 mismatch for ${pkg.tarball}`);
        assert(bytes.length === pkg.bytes, `byte size mismatch for ${pkg.tarball}`);
        const listing = await capture("tar", ["-tzf", file]);
        assert(listing.success, `could not list ${pkg.tarball}`);
        assert(listing.stdout.includes("package/dist/"), `${pkg.tarball} does not include dist/`);
        assert(
          listing.stdout.includes("package/package.json"),
          `${pkg.tarball} does not include package.json`,
        );
      }
      const documentNames = (releaseManifest!.documents ?? [])
        .map((document: any) => document.name)
        .sort();
      assert(
        JSON.stringify(documentNames) ===
          JSON.stringify(["CHANGELOG.md", "LICENSE", "README.md"]),
        `release documents mismatch: ${documentNames.join(", ")}`,
      );
      const changelog = await readFile(path.join(repoRoot, "CHANGELOG.md"), "utf8");
      assert(changelog.includes("0.1.0"), "CHANGELOG.md does not mention 0.1.0");
      const license = await readFile(path.join(repoRoot, "LICENSE"), "utf8");
      assert(license.includes("Apache License"), "LICENSE is not Apache-2.0");
      const checksumLines = sumsFirst.trim().split("\n").filter(Boolean);
      assert(
        checksumLines.length ===
          releaseManifest!.packages.length + releaseManifest!.documents.length + 1,
        "SHA256SUMS entry count mismatch",
      );
      for (const line of checksumLines) {
        const [hash, file] = line.split(/\s+/);
        assert(hash && file, `invalid SHA256SUMS line: ${line}`);
        const bytes = await readFile(path.join(releaseDir, file));
        assert(sha256(bytes) === hash, `SHA256SUMS mismatch for ${file}`);
      }
    });

    pkgDir = await mkdtemp(path.join(tmpdir(), "muxflow-npm-install-"));
    await writeFile(
      path.join(pkgDir, "package.json"),
      `${JSON.stringify({ name: "muxflow-m5-package-smoke", private: true, type: "module" })}\n`,
      "utf8",
    );
    const npmInstall = await verifier.runCommand(
      "npm",
      [
        "install",
        "--prefer-offline",
        "--no-audit",
        "--no-fund",
        path.join(releaseDir, "muxflow-core-0.1.0.tgz"),
        path.join(releaseDir, "muxflow-sdk-0.1.0.tgz"),
      ],
      { cwd: pkgDir, timeoutMs: 300_000 },
    );
    const importSmoke = npmInstall.success
      ? await verifier.runCommand(
          "node",
          [
            "--input-type=module",
            "-e",
            "import { MuxFlow } from '@muxflow/sdk'; const mux = new MuxFlow({ serverUrl: 'http://127.0.0.1:1', apiKey: 'test' }); if (typeof mux.customers.create !== 'function') process.exit(1); console.log('sdk-import-ok');",
          ],
          { cwd: pkgDir, timeoutMs: 60_000 },
        )
      : { success: false, outputTail: "npm install failed" };

    const simPath = path.join(repoRoot, "docs/evidence/sim-100-local.json");
    const simCommand = await verifier.runCommand(
      "node",
      [
        "apps/simulator/dist/cli.js",
        "--customers",
        "100",
        "--admin-database-url",
        ADMIN_DATABASE_URL,
        "--report-out",
        simPath,
        "--json",
      ],
      {
        timeoutMs: 300_000,
        env: { ...process.env, MUXFLOW_SIM_ADMIN_DATABASE_URL: ADMIN_DATABASE_URL },
      },
    );
    let simReport: any = null;
    if (simCommand.success) {
      simReport = JSON.parse(await readFile(simPath, "utf8"));
    }

    const chaosPath = path.join(repoRoot, "docs/evidence/sim-chaos-100.json");
    const chaosCommand = await verifier.runCommand(
      "node",
      [
        "apps/simulator/dist/cli.js",
        "chaos",
        "--customers",
        "100",
        "--admin-database-url",
        ADMIN_DATABASE_URL,
        "--report-out",
        chaosPath,
        "--json",
      ],
      {
        timeoutMs: 300_000,
        env: { ...process.env, MUXFLOW_SIM_ADMIN_DATABASE_URL: ADMIN_DATABASE_URL },
      },
    );
    let chaosReport: any = null;
    if (chaosCommand.success) {
      chaosReport = JSON.parse(await readFile(chaosPath, "utf8"));
    }

    await verifier.check("A5.14", "Independent 100-customer local simulation passes", () => {
      assert(simCommand.success, `simulator failed: ${simCommand.outputTail}`);
      assert(simReport !== null, "simulation report was not written");
      assertLocalSimulationReport(simReport, "local simulation");
    });

    await verifier.check("A5.15", "Full end-to-end payment records reconcile", () => {
      assert(simReport !== null, "local simulation report missing");
      assertLocalSimulationReport(simReport, "local simulation");
      assert(
        simReport.input_totals?.totalInputs === 370,
        `expected 370 inputs, got ${simReport.input_totals?.totalInputs}`,
      );
      assert(simReport.extra?.database_integrity?.ok === true, "database integrity failed");
    });

    await verifier.check(
      "A5.15-CHAOS",
      "Chaos simulation recovers with zero duplicate credits",
      () => {
        assert(chaosCommand.success, `chaos simulator failed: ${chaosCommand.outputTail}`);
        assert(chaosReport !== null, "chaos report missing");
        assertLocalSimulationReport(chaosReport, "chaos simulation");
        assert(
          Array.isArray(chaosReport.chaos?.scenarios) && chaosReport.chaos.scenarios.length >= 3,
          "chaos scenarios missing",
        );
        assert(
          chaosReport.chaos.scenarios.every((scenario: any) => scenario.status === "PASS"),
          "a chaos scenario failed",
        );
      },
    );

    await verifier.check(
      "A5.2",
      "System operates without MUXFLOW cloud access or telemetry",
      async () => {
        assert(simReport?.status === "PASS", "local simulation did not pass");
        const forbidden = /MUXFLOW_CLOUD|TELEMETRY|POSTHOG|SEGMENT_IO|SENTRY_DSN|MUXFLOW_SAAS/i;
        for (const directory of [path.join(repoRoot, "apps"), path.join(repoRoot, "packages")]) {
          for (const file of await listFiles(directory)) {
            const content = await readFile(file, "utf8");
            const match = content.match(forbidden);
            assert(
              !match,
              `found cloud/telemetry reference ${match?.[0]} in ${path.relative(repoRoot, file)}`,
            );
          }
        }
      },
    );

    await verifier.check(
      "A5.4",
      "System uses operator-controlled PostgreSQL with no proprietary hosted database",
      async () => {
        assert(simReport?.status === "PASS", "local simulation did not pass");
        const forbidden = [
          "@supabase/supabase-js",
          "firebase",
          "mongodb",
          "mysql2",
          "ioredis",
          "redis",
          "@upstash/redis",
          "@planetscale/database",
        ];
        for (const manifest of await packageManifests()) {
          const dependencies = {
            ...(manifest.dependencies ?? {}),
            ...(manifest.devDependencies ?? {}),
          };
          for (const dependency of forbidden) {
            assert(
              !(dependency in dependencies),
              `${manifest.name} depends on non-PostgreSQL/proprietary store ${dependency}`,
            );
          }
        }
        const envExample = await readFile(path.join(repoRoot, ".env.example"), "utf8");
        assert(
          envExample.includes("MUXFLOW_DATABASE_URL=postgres://"),
          ".env.example does not use a standard PostgreSQL URL",
        );
      },
    );

    let keysCreateOutput = "";
    let backupPath = "";
    let cliResults: {
      version: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      bootstrap: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      keysCreate: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      customerCreate: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      cliTest: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      reconcile: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      report: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      verify: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      backup: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      cliSim: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      restore: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      targetVerify: Awaited<ReturnType<MilestoneVerifier["runCommand"]>>;
      cliSimPath: string;
    } | null = null;

    await withVerificationDatabase(async (_database, databaseUrl) => {
      const cliEnvForDatabase = cliEnv(databaseUrl);
      const runCli = (args: string[], env: NodeJS.ProcessEnv = cliEnvForDatabase) =>
        verifier.runCommand("node", ["packages/cli/dist/bin.js", ...args], {
          env,
          timeoutMs: 300_000,
        });
      const version = await runCli(["--version"]);
      const bootstrap = await runCli(["bootstrap", "--json"]);
      const keysCreate = await runCli(["keys", "create", "m5-cli", "--json"]);
      const customerCreate = await runCli(["customer", "create", "m5_cli_customer", "--json"]);
      const cliTest = await runCli(["test", "--json"]);
      const reconcile = await runCli(["reconcile", "--json"]);
      const report = await runCli(["report", "--format", "json"]);
      const verify = await runCli(["verify", "--json"]);
      backupPath = path.join(tmpdir(), `muxflow-m5-backup-${Date.now()}.jsonl`);
      temporaryFiles.push(backupPath, `${backupPath}.sha256`);
      const backup = await runCli(["backup", "--out", backupPath]);
      const cliSimPath = path.join(tmpdir(), `muxflow-m5-cli-sim-${Date.now()}.json`);
      temporaryFiles.push(cliSimPath);
      const cliSim = await runCli([
        "simulate",
        "--customers",
        "100",
        "--admin-database-url",
        ADMIN_DATABASE_URL,
        "--report-out",
        cliSimPath,
        "--json",
      ]);
      keysCreateOutput = keysCreate.outputTail;
      cliResults = {
        version,
        bootstrap,
        keysCreate,
        customerCreate,
        cliTest,
        reconcile,
        report,
        verify,
        backup,
        cliSim,
        restore: {
          command: "",
          success: false,
          durationMs: 0,
          outputTail: "",
        },
        targetVerify: {
          command: "",
          success: false,
          durationMs: 0,
          outputTail: "",
        },
        cliSimPath,
      };
    });

    await withVerificationDatabase(async (_database, targetUrl) => {
      const env = cliEnv(targetUrl);
      const restore = await verifier.runCommand(
        "node",
        ["packages/cli/dist/bin.js", "restore", "--in", backupPath],
        { env, timeoutMs: 300_000 },
      );
      const targetVerify = await verifier.runCommand(
        "node",
        ["packages/cli/dist/bin.js", "verify", "--json"],
        { env, timeoutMs: 300_000 },
      );
      if (cliResults) {
        cliResults.restore = restore;
        cliResults.targetVerify = targetVerify;
      }
    });

    await verifier.check("A5.8", "CLI commands execute from the built package", async () => {
      assert(cliResults !== null, "CLI results missing");
      const results = cliResults!;
      assert(
        results.version.success && results.version.outputTail.includes("0.1.0"),
        `CLI version failed: ${results.version.outputTail}`,
      );
      assert(results.bootstrap.success, `CLI bootstrap failed: ${results.bootstrap.outputTail}`);
      const bootstrapJson = parseJsonOutput(results.bootstrap.outputTail) as Record<string, any>;
      assert(
        bootstrapJson.destinationContractId === USDC.contractId,
        "bootstrap destination contract mismatch",
      );
      assert(results.keysCreate.success, `CLI keys create failed: ${results.keysCreate.outputTail}`);
      const keyJson = parseJsonOutput(results.keysCreate.outputTail) as Record<string, any>;
      assert(String(keyJson.apiKey).startsWith("mf_"), "CLI did not generate an operator-owned API key");
      assert(
        results.customerCreate.success,
        `CLI customer create failed: ${results.customerCreate.outputTail}`,
      );
      const customerJson = parseJsonOutput(results.customerCreate.outputTail) as Record<string, any>;
      assert(
        String(customerJson.destination?.depositAddress).startsWith("W"),
        "CLI customer create did not return a W address",
      );
      assert(results.cliTest.success, `CLI test failed: ${results.cliTest.outputTail}`);
      assert(
        (parseJsonOutput(results.cliTest.outputTail) as Record<string, any>).ok === true,
        "CLI test reported an integrity failure",
      );
      assert(results.reconcile.success, `CLI reconcile failed: ${results.reconcile.outputTail}`);
      const reconcileJson = parseJsonOutput(results.reconcile.outputTail) as Record<string, any>;
      assert(reconcileJson.summary?.passed === true, "CLI reconcile did not pass");
      assert(results.report.success, `CLI report failed: ${results.report.outputTail}`);
      const reportJson = parseJsonOutput(results.report.outputTail) as Record<string, any>;
      assert(reportJson.id === reconcileJson.id, "CLI report does not match latest reconciliation");
      assert(results.verify.success, `CLI verify failed: ${results.verify.outputTail}`);
      assert(
        (parseJsonOutput(results.verify.outputTail) as Record<string, any>).ok === true,
        "CLI verify reported an integrity failure",
      );
      assert(results.cliSim.success, `CLI simulate failed: ${results.cliSim.outputTail}`);
      const cliSimReport = JSON.parse(await readFile(results.cliSimPath, "utf8"));
      assertLocalSimulationReport(cliSimReport, "CLI simulate");
      const cliTarball = path.join(releaseDir, "muxflow-cli-0.1.0.tgz");
      const listing = await capture("tar", ["-tzf", cliTarball]);
      assert(
        listing.success && listing.stdout.includes("package/dist/bin.js"),
        "CLI tarball is missing dist/bin.js",
      );
      const binContent = await capture("tar", ["-xOzf", cliTarball, "package/dist/bin.js"]);
      assert(
        binContent.success && binContent.stdout.startsWith("#!/usr/bin/env node"),
        "CLI bin is missing its node shebang",
      );
    });

    await verifier.check(
      "A5.3",
      "System operates without a vendor-issued MUXFLOW API key",
      () => {
        const env = parseEnv({ ...baseEnv(), MUXFLOW_API_KEY: "" });
        assert(env.MUXFLOW_API_KEY === undefined, "MUXFLOW_API_KEY should be optional");
        assert(
          keysCreateOutput.length > 0 &&
            String((parseJsonOutput(keysCreateOutput) as Record<string, any>).apiKey).startsWith(
              "mf_",
            ),
          "operator-owned key generation failed",
        );
        assert(simReport?.status === "PASS", "local simulation did not pass without a vendor key");
      },
    );

    await verifier.check("A5.9", "Invalid environment configuration is rejected", async () => {
      const invalidCases = [
        {},
        { ...baseEnv(), MUXFLOW_RPC_URL: "not-a-url" },
        { ...baseEnv(), MUXFLOW_API_PORT: "70000" },
        { ...baseEnv(), MUXFLOW_ASSET_DECIMALS: "-1" },
        { ...baseEnv(), MUXFLOW_RATE_LIMIT_PER_MINUTE: "0" },
      ];
      for (const input of invalidCases) {
        let rejected = false;
        try {
          parseEnv(input);
        } catch {
          rejected = true;
        }
        assert(rejected, `invalid configuration was accepted: ${JSON.stringify(input)}`);
      }
      await withVerificationDatabase(async (database, databaseUrl) => {
        const wrongNetworkEnv = parseEnv({
          ...baseEnv(),
          MUXFLOW_DATABASE_URL: databaseUrl,
          MUXFLOW_NETWORK_PASSPHRASE: "wrong passphrase",
        });
        let errorCode: string | null = null;
        try {
          await bootstrapRuntimeConfig(database, wrongNetworkEnv);
        } catch (error) {
          if (error instanceof MuxFlowError) errorCode = error.code;
        }
        assert(
          errorCode === "WRONG_NETWORK",
          `wrong passphrase was not rejected with WRONG_NETWORK (got ${String(errorCode)})`,
        );
      });
    });

    await verifier.check(
      "A5.10",
      "Database backup creates a checksummed logical backup",
      async () => {
        assert(cliResults !== null, "CLI results missing");
        const backup = cliResults!.backup;
        assert(backup.success, `CLI backup failed: ${backup.outputTail}`);
        const backupJson = parseJsonOutput(backup.outputTail) as Record<string, any>;
        assert(
          typeof backupJson.checksum === "string" && backupJson.checksum.length === 64,
          "backup checksum missing",
        );
        assert(
          Number(backupJson.rowCounts?.customers ?? 0) >= 1,
          "backup did not include customers",
        );
        assert(existsSync(backupPath) && existsSync(`${backupPath}.sha256`), "backup files missing");
        const content = await readFile(backupPath, "utf8");
        assert(sha256(content) === backupJson.checksum, "backup checksum does not match file");
        const checksumFile = await readFile(`${backupPath}.sha256`, "utf8");
        assert(checksumFile.startsWith(backupJson.checksum), "backup .sha256 file mismatch");
      },
    );

    await verifier.check(
      "A5.11",
      "Database restore verifies checksum and preserves data integrity",
      () => {
        assert(cliResults !== null, "CLI results missing");
        const restore = cliResults!.restore;
        assert(restore.success, `CLI restore failed: ${restore.outputTail}`);
        const restoreJson = parseJsonOutput(restore.outputTail) as Record<string, any>;
        assert(restoreJson.checksumVerified === true, "restore did not verify the backup checksum");
        assert(Number(restoreJson.restoredRows ?? 0) > 0, "restore restored no rows");
        assert(
          cliResults!.targetVerify.success,
          `CLI verify after restore failed: ${cliResults!.targetVerify.outputTail}`,
        );
        assert(
          (parseJsonOutput(cliResults!.targetVerify.outputTail) as Record<string, any>).ok === true,
          "database integrity failed after restore",
        );
      },
    );

    await withVerificationDatabase(async (database, databaseUrl) => {
      const env = envFor(databaseUrl);
      const runtime = await bootstrapRuntimeConfig(database, env);
      const app = await buildApiServer({ database, runtime, env, logger: false });
      try {
        const openApiResponse = await app.inject({ method: "GET", url: "/openapi.json" });
        assert(openApiResponse.statusCode === 200, "OpenAPI endpoint failed");
        const openApi = (
          openApiResponse.json() as {
            data: { paths: Record<string, Record<string, unknown>> };
          }
        ).data;
        const documentedRoutes = new Set<string>();
        for (const [openApiPath, operations] of Object.entries(openApi.paths)) {
          for (const method of Object.keys(operations)) {
            const upper = method.toUpperCase();
            if (["GET", "POST", "PUT", "PATCH", "DELETE"].includes(upper)) {
              documentedRoutes.add(`${upper} ${openApiPath}`);
            }
          }
        }
        const actualRoutes = parseFastifyRoutes(app.printRoutes({ commonPrefix: false }));
        const actualRouteList = [...actualRoutes].sort();
        const documentedRouteList = [...documentedRoutes].sort();
        const missingInFastify = documentedRouteList.filter((route) => !actualRoutes.has(route));
        const missingInOpenApi = actualRouteList.filter((route) => !documentedRoutes.has(route));

        await verifier.check("A5.12", "OpenAPI documentation matches actual Fastify routes", async () => {
          assert(
            missingInFastify.length === 0,
            `documented but not implemented: ${missingInFastify.join(", ")}`,
          );
          assert(
            missingInOpenApi.length === 0,
            `implemented but not documented: ${missingInOpenApi.join(", ")}`,
          );
          const apiDoc = await readFile(path.join(repoRoot, "docs/API.md"), "utf8");
          for (const route of documentedRouteList) {
            const openApiPath = route.split(" ")[1]!;
            const docPath = openApiPath.replace(/\{([^}]+)\}/g, ":$1");
            assert(apiDoc.includes(docPath), `docs/API.md is missing ${docPath}`);
          }
        });

        await app.listen({ host: "127.0.0.1", port: 0 });
        const address = app.server.address();
        assert(
          address !== null && typeof address === "object" && "port" in address,
          "API server did not expose a listening port",
        );
        const serverUrl = `http://127.0.0.1:${address.port}`;

        await verifier.check(
          "A5.13",
          "SDK documentation covers every public API and SDK examples execute",
          async () => {
            const sdkDoc = await readFile(path.join(repoRoot, "docs/SDK.md"), "utf8");
            for (const token of REQUIRED_SDK_DOC_TOKENS) {
              assert(sdkDoc.includes(token), `docs/SDK.md is missing ${token}`);
            }
            assert(sdkSuite.success && sdkSuite.failedTests === 0, "SDK unit test suite failed");

            const mux = new MuxFlow({ serverUrl, apiKey: API_KEY });
            const health = await mux.health();
            assert((health as { success?: boolean }).success === true, "SDK health failed");
            const ready = await mux.ready();
            assert((ready as { success?: boolean }).success === true, "SDK ready failed");
            const metrics = await mux.metrics();
            assert(metrics.length > 0, "SDK metrics response was empty");

            const customer = await mux.customers.create({
              externalId: "sdk_smoke_customer",
              idempotencyKey: "sdk-smoke-1",
            });
            assert(
              customer.destination.depositAddress.startsWith("W"),
              "SDK customer create did not return a W address",
            );
            const fetched = await mux.customers.get(customer.id);
            assert(fetched.id === customer.id, "SDK customer get mismatch");
            const destination = await mux.customers.getDepositAddress(customer.id);
            assert(
              destination.depositAddress === customer.destination.depositAddress,
              "SDK deposit address mismatch",
            );
            const page = await mux.customers.list({ limit: 10 });
            assert(page.items.length >= 1, "SDK customer list was empty");
            const payments = await mux.payments.list({ customerId: customer.id });
            assert(payments.items.length === 0, "SDK payments list should be empty");

            const reconciliation = await mux.reconciliation.run();
            assert(reconciliation.summary.passed === true, "SDK reconciliation did not pass");
            const latest = await mux.reconciliation.latest();
            assert(latest.id === reconciliation.id, "SDK latest reconciliation mismatch");
            const issues = await mux.reconciliation.issues({ limit: 10 });
            assert(Array.isArray(issues), "SDK issues response was not an array");

            const webhook = await mux.webhooks.create({
              url: "https://127.0.0.1:9444/webhook",
              description: "SDK smoke",
              eventTypes: ["payment.confirmed"],
            });
            assert(
              webhook.endpoint.id.length > 0 && webhook.secret.length > 0,
              "SDK webhook create failed",
            );
            const endpoints = await mux.webhooks.list();
            assert(
              endpoints.some((endpoint) => endpoint.id === webhook.endpoint.id),
              "SDK webhook list is missing the created endpoint",
            );
            const deliveries = await mux.webhooks.deliveries(webhook.endpoint.id, { limit: 10 });
            assert(Array.isArray(deliveries), "SDK deliveries response was not an array");
            const revoked = await mux.webhooks.revoke(webhook.endpoint.id);
            assert(revoked.status === "revoked", "SDK webhook revoke failed");
            const suspended = await mux.customers.suspend(customer.id);
            assert(suspended.status === "suspended", "SDK customer suspend failed");
            const archived = await mux.customers.archive(customer.id);
            assert(archived.status === "archived", "SDK customer archive failed");
          },
        );

        await verifier.check(
          "A5.7",
          "Published npm tarballs install and the public SDK API works",
          async () => {
            assert(npmInstall.success, `npm install failed: ${npmInstall.outputTail}`);
            assert(
              importSmoke.success && importSmoke.outputTail.includes("sdk-import-ok"),
              `installed SDK import failed: ${importSmoke.outputTail}`,
            );
            assert(pkgDir !== null, "npm package temp directory missing");
            const script =
              'import { MuxFlow } from "@muxflow/sdk"; const mux = new MuxFlow({ serverUrl: process.env.MUXFLOW_TEST_SERVER_URL, apiKey: process.env.MUXFLOW_TEST_API_KEY }); const customer = await mux.customers.create({ externalId: "npm_package_smoke" }); const payments = await mux.payments.list({ customerId: customer.id }); console.log(JSON.stringify({ depositAddress: customer.destination.depositAddress, payments: payments.items.length }));';
            const live = await verifier.runCommand("node", ["--input-type=module", "-e", script], {
              cwd: pkgDir,
              env: {
                ...process.env,
                MUXFLOW_TEST_SERVER_URL: serverUrl,
                MUXFLOW_TEST_API_KEY: API_KEY,
              },
              timeoutMs: 60_000,
            });
            assert(live.success, `installed SDK live smoke failed: ${live.outputTail}`);
            const parsed = parseJsonOutput(live.outputTail) as Record<string, any>;
            assert(
              String(parsed.depositAddress).startsWith("W"),
              "installed SDK did not return a W address",
            );
            assert(parsed.payments === 0, "installed SDK payments list mismatch");
          },
        );
      } finally {
        await app.close();
      }
    });

    let audit: CaptureResult = {
      success: false,
      stdout: "",
      stderr: "",
      code: null,
    };
    let auditJson: Record<string, any> | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      audit = await capture("pnpm", ["audit", "--audit-level", "high", "--json"]);
      try {
        auditJson = JSON.parse(audit.stdout) as Record<string, any>;
      } catch {
        auditJson = null;
      }
      if (auditJson?.metadata?.vulnerabilities) break;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    const licenses = await capture("pnpm", ["licenses", "list", "--json"]);
    let licenseJson: Record<string, unknown> | null = null;
    try {
      licenseJson = JSON.parse(licenses.stdout) as Record<string, unknown>;
    } catch {
      licenseJson = null;
    }
    const sbom = await verifier.runCommand("pnpm", ["sbom"], { timeoutMs: 120_000 });

    await verifier.check(
      "A5.17",
      "No unresolved high or critical vulnerabilities and security tests pass",
      async () => {
        assert(
          auditJson !== null,
          `pnpm audit did not return JSON: ${audit.stderr.slice(-500)} stdout=${audit.stdout.slice(0, 500)}`,
        );
        const vulnerabilities = auditJson!.metadata?.vulnerabilities;
        assert(
          vulnerabilities &&
            vulnerabilities.high === 0 &&
            vulnerabilities.critical === 0,
          `high/critical vulnerabilities found: ${JSON.stringify(vulnerabilities)} stdout=${audit.stdout.slice(0, 500)}`,
        );
        assert(
          securitySuite.success && securitySuite.failedTests === 0,
          "adversarial/security/chaos test suite failed",
        );
        const envExample = await readFile(path.join(repoRoot, ".env.example"), "utf8");
        for (const key of [
          "MUXFLOW_API_KEY",
          "MUXFLOW_ENCRYPTION_KEY",
          "MUXFLOW_TESTNET_SECRET",
        ]) {
          const line = envExample
            .split("\n")
            .find((candidate) => candidate.startsWith(`${key}=`));
          assert(
            line !== undefined && line.trim() === `${key}=`,
            `${key} has a non-empty default in .env.example`,
          );
        }
      },
    );

    await verifier.check(
      "A5.19",
      "All dependencies have acceptable licenses and an SBOM is generated",
      async () => {
        assert(
          licenses.success && licenseJson !== null,
          `pnpm licenses failed: ${licenses.stderr.slice(-500)}`,
        );
        const licenseNames = Object.keys(licenseJson!);
        assert(licenseNames.length > 0, "license inventory is empty");
        const disallowed = licenseNames.filter((name) => !ALLOWED_LICENSES.has(name));
        assert(disallowed.length === 0, `disallowed licenses: ${disallowed.join(", ")}`);
        assert(sbom.success, `pnpm sbom failed: ${sbom.outputTail}`);
        const sbomPath = path.join(repoRoot, "artifacts/sbom.cdx.json");
        assert(existsSync(sbomPath), "SBOM file missing");
        const sbomJson = JSON.parse(await readFile(sbomPath, "utf8")) as Record<string, any>;
        assert(sbomJson.bomFormat === "CycloneDX", "SBOM format mismatch");
        assert(
          Array.isArray(sbomJson.components) && sbomJson.components.length >= 150,
          "SBOM components missing",
        );
        const workspaceComponents = sbomJson.components.filter((component: any) =>
          component.properties?.some(
            (property: any) =>
              property.name === "muxflow:workspacePackage" && property.value === "true",
          ),
        );
        assert(
          workspaceComponents.length === 19,
          `expected 19 workspace packages in SBOM, got ${workspaceComponents.length}`,
        );
      },
    );

    const ciPath = path.join(repoRoot, ".github/workflows/ci.yml");
    await verifier.check(
      "A5.18-LOCAL",
      "Local CI-equivalent build, typecheck, test and security steps pass",
      () => {
        assert(
          build.success && typecheck.success && fullTest.success,
          "build, typecheck or full test suite failed",
        );
        assert(
          securitySuite.success && securitySuite.failedTests === 0,
          "security/adversarial/chaos suite failed",
        );
      },
    );
    await verifier.check("A5.18-CI-FILE", "CI workflow contains the mandatory verification steps", async () => {
      assert(existsSync(ciPath), "CI workflow missing at .github/workflows/ci.yml");
      const ci = await readFile(ciPath, "utf8");
      assert(ci.trim().length > 0, "CI workflow is empty");
      for (const step of [
        "pnpm install --frozen-lockfile",
        "pnpm -r build",
        "pnpm typecheck",
        "pnpm test",
        "pnpm verify:m1",
        "pnpm verify:m2",
        "pnpm verify:m3",
        "pnpm verify:m4",
        "pnpm verify:m5",
        "pnpm pack:release",
        "pnpm sbom",
        "pnpm audit --audit-level high",
        "docker compose --env-file .env.example config -q",
      ]) {
        assert(ci.includes(step), `CI workflow missing step: ${step}`);
      }
    });
    verifier.notTested("A5.18", "Remote GitHub Actions CI execution");

    const composeConfig = await verifier.runCommand("docker", [
      "compose",
      "--env-file",
      ".env.example",
      "config",
      "-q",
    ]);
    await verifier.check("A5.1-COMPOSE", "Docker Compose configuration validates", () => {
      assert(composeConfig.success, `docker compose config failed: ${composeConfig.outputTail}`);
    });
    const dockerVersion = await verifier.runCommand("docker", ["version"]);
    if (!dockerVersion.success) {
      const reason =
        dockerVersion.outputTail ||
        "docker daemon unavailable; container runtime verification could not run";
      verifier.block("A5.1", "Fresh Docker Compose installation", reason);
      verifier.block("A5.5", "Restart containers and preserve data", reason);
    } else {
      verifier.notTested("A5.1", "Fresh Docker Compose installation");
      verifier.notTested("A5.5", "Restart containers and preserve data");
    }

    if (process.env.MUXFLOW_TESTNET_SECRET) {
      const testnetPath = path.join(repoRoot, "docs/evidence/sim-testnet-100.json");
      const testnetCommand = await verifier.runCommand(
        "node",
        [
          "apps/simulator/dist/cli.js",
          "--network",
          "testnet",
          "--customers",
          "100",
          "--report-out",
          testnetPath,
          "--json",
        ],
        { timeoutMs: 900_000 },
      );
      await verifier.check(
        "A5.14-TESTNET",
        "Live Stellar testnet 100-customer simulation passes",
        async () => {
          assert(
            testnetCommand.success,
            `testnet simulation failed: ${testnetCommand.outputTail}`,
          );
          const report = JSON.parse(await readFile(testnetPath, "utf8"));
          assertTestnetSimulationReport(report, "testnet simulation");
        },
      );
    } else {
      verifier.block(
        "A5.14-TESTNET",
        "Live Stellar testnet 100-customer simulation",
        "MUXFLOW_TESTNET_SECRET is not set; no real testnet transfers were submitted",
      );
    }

    extra.audit =
      auditJson?.metadata ??
      (audit.stdout.trim().length > 0
        ? { raw: audit.stdout.slice(0, 2_000) }
        : { stderr: audit.stderr.slice(0, 2_000) });
    extra.licenses = licenseJson ? Object.keys(licenseJson).sort() : null;
    extra.sbom = sbom.success ? path.join(repoRoot, "artifacts/sbom.cdx.json") : null;
    extra.release = releaseManifest
      ? {
          packages: releaseManifest.packages?.length ?? 0,
          documents: releaseManifest.documents?.map((document: any) => document.name) ?? [],
          deterministic: sumsFirst.length > 0 && sumsFirst === sumsSecond,
        }
      : null;
    extra.simulation = simReport
      ? {
          status: simReport.status,
          customers: simReport.customers,
          payments: simReport.payments,
          accounting: simReport.accounting,
          reconciliation: simReport.reconciliation,
          webhooks: simReport.webhooks,
          assertions: { passed: simReport.assertions?.passed, failed: simReport.assertions?.failed },
        }
      : null;
    extra.chaos = chaosReport
      ? {
          status: chaosReport.status,
          scenarios: chaosReport.chaos?.scenarios ?? [],
          duplicate_credits: chaosReport.payments?.duplicate_credits,
          reconciliation: chaosReport.reconciliation,
        }
      : null;
    extra.docker = {
      daemon_available: dockerVersion.success,
      compose_config_valid: composeConfig.success,
      daemon_output: dockerVersion.success ? null : dockerVersion.outputTail,
    };
    extra.testnet = {
      secret_configured: Boolean(process.env.MUXFLOW_TESTNET_SECRET),
    };
    extra.ci = {
      workflow: ciPath,
      remote_execution: "NOT_TESTED",
    };
  } finally {
    if (pkgDir) await rm(pkgDir, { recursive: true, force: true }).catch(() => undefined);
    for (const file of temporaryFiles) {
      await rm(file, { force: true }).catch(() => undefined);
    }
  }

  await verifier.finish(extra);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
