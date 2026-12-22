import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { openDatabase, printJson } from "../context.js";
import { verifyDatabaseIntegrity } from "@muxflow/recovery";

function repositoryRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
}

function runCommand(
  command: string,
  args: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options?.cwd,
      env: options?.env ?? process.env,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}

export function registerRuntimeCommands(program: Command): void {
  program
    .command("up")
    .description("Start the self-hosted API, indexer, and worker from built artifacts")
    .action(async () => {
      const root = repositoryRoot();
      const services = [
        ["api", path.join(root, "apps/api/dist/server.js")],
        ["indexer", path.join(root, "apps/indexer/dist/index.js")],
        ["worker", path.join(root, "apps/worker/dist/index.js")],
      ] as const;
      const missing = services.filter(([, file]) => !existsSync(file));
      if (missing.length > 0) {
        throw new Error(
          `missing built services (${missing.map(([name]) => name).join(", ")}); run \`pnpm build\` first`,
        );
      }

      let shuttingDown = false;
      const children: ReturnType<typeof spawn>[] = [];
      const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        for (const child of children) {
          if (!child.killed) child.kill("SIGTERM");
        }
      };

      for (const [name, file] of services) {
        const child = spawn(process.execPath, [file], {
          cwd: root,
          env: process.env,
          stdio: "inherit",
        });
        children.push(child);
        child.on("exit", (code, signal) => {
          if (!shuttingDown && code !== 0) {
            process.stderr.write(`muxflow ${name} exited with ${signal ?? code}\n`);
            process.exitCode = code ?? 1;
            shutdown();
          }
        });
      }
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);

      await Promise.all(
        children.map(
          (child) =>
            new Promise<void>((resolve) => {
              child.on("exit", () => resolve());
            }),
        ),
      );
    });

  program
    .command("test")
    .description("Run local integrity checks; --full runs the workspace test suite")
    .option("--full", "run pnpm test")
    .option("--json", "print JSON")
    .action(async (options: { full?: boolean; json?: boolean }) => {
      if (options.full) {
        const code = await runCommand("pnpm", ["test"], { cwd: repositoryRoot() });
        if (code !== 0) process.exitCode = code;
        return;
      }
      const database = openDatabase();
      try {
        const report = await verifyDatabaseIntegrity(database);
        if (options.json) printJson(report);
        else {
          for (const check of report.checks) {
            process.stdout.write(`${check.passed ? "PASS" : "FAIL"} ${check.name}\n`);
          }
        }
        if (!report.ok) process.exitCode = 1;
      } finally {
        await database.close();
      }
    });
}
