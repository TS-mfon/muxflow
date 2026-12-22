import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const releaseDir = path.join(repoRoot, "artifacts/release");

interface PackageManifest {
  name: string;
  version: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

interface ReleasePackage {
  name: string;
  version: string;
  tarball: string;
  sha256: string;
  bytes: number;
}

interface ReleaseDocument {
  name: string;
  file: string;
  sha256: string;
  bytes: number;
}

function run(command: string, args: string[], cwd: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout));
        return;
      }
      reject(
        new Error(
          `${command} ${args.join(" ")} failed with exit code ${code}: ${Buffer.concat(stderr)
            .toString("utf8")
            .trim()}`,
        ),
      );
    });
  });
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function sortDependencyMaps(manifest: PackageManifest): PackageManifest {
  const sorted: PackageManifest = { ...manifest };
  for (const key of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const) {
    const map = manifest[key];
    if (!map) continue;
    sorted[key] = Object.fromEntries(
      Object.entries(map).sort(([left], [right]) => left.localeCompare(right)),
    );
  }
  return sorted;
}

async function workspacePackages(): Promise<Array<{ dir: string; manifest: PackageManifest }>> {
  const result: Array<{ dir: string; manifest: PackageManifest }> = [];
  for (const parent of ["packages", "apps"]) {
    const parentDir = path.join(repoRoot, parent);
    const entries = await readdir(parentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(parentDir, entry.name);
      const manifestPath = path.join(dir, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as PackageManifest;
      if (manifest.private === true) continue;
      result.push({ dir, manifest });
    }
  }
  return result.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
}

async function normalizeTarball(
  sourceTarball: string,
  destinationTarball: string,
): Promise<string[]> {
  const workDir = await mkdtemp(path.join(tmpdir(), "muxflow-pack-normalize-"));
  try {
    await run("tar", ["-xzf", sourceTarball, "-C", workDir], repoRoot);
    const packageJsonPath = path.join(workDir, "package/package.json");
    const manifest = JSON.parse(await readFile(packageJsonPath, "utf8")) as PackageManifest;
    await writeFile(
      packageJsonPath,
      `${JSON.stringify(sortDependencyMaps(manifest), null, 2)}\n`,
      "utf8",
    );

    const tarBuffer = await run(
      "tar",
      [
        "--sort=name",
        "--mtime=@0",
        "--owner=0",
        "--group=0",
        "--numeric-owner",
        "--format=ustar",
        "-cf",
        "-",
        "-C",
        workDir,
        "package",
      ],
      repoRoot,
    );
    const archive = gzipSync(tarBuffer, { level: 9 });
    await writeFile(destinationTarball, archive);
    const listing = (await run("tar", ["-tzf", destinationTarball], repoRoot))
      .toString("utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    return listing;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await rm(releaseDir, { recursive: true, force: true });
  await mkdir(releaseDir, { recursive: true });

  const packages = await workspacePackages();
  if (packages.length === 0) throw new Error("no publishable workspace packages found");

  const releasePackages: ReleasePackage[] = [];
  for (const pkg of packages) {
    const packDir = await mkdtemp(path.join(tmpdir(), "muxflow-pack-"));
    try {
      await run("pnpm", ["pack", "--pack-destination", packDir], pkg.dir);
      const tarballs = (await readdir(packDir)).filter((file) => file.endsWith(".tgz"));
      if (tarballs.length !== 1) {
        throw new Error(
          `expected one tarball for ${pkg.manifest.name}, found ${tarballs.length}`,
        );
      }
      const tarball = tarballs[0]!;
      const destination = path.join(releaseDir, tarball);
      const listing = await normalizeTarball(path.join(packDir, tarball), destination);
      const forbidden = listing.filter(
        (entry) =>
          entry.startsWith("package/src/") ||
          entry.startsWith("package/test/") ||
          entry.startsWith("package/node_modules/") ||
          entry.includes("/.env"),
      );
      if (forbidden.length > 0) {
        throw new Error(
          `${pkg.manifest.name} tarball contains forbidden files: ${forbidden.join(", ")}`,
        );
      }
      if (!listing.some((entry) => entry.startsWith("package/dist/"))) {
        throw new Error(`${pkg.manifest.name} tarball does not contain dist/`);
      }
      const bytes = await readFile(destination);
      releasePackages.push({
        name: pkg.manifest.name,
        version: pkg.manifest.version,
        tarball,
        sha256: sha256(bytes),
        bytes: bytes.length,
      });
    } finally {
      await rm(packDir, { recursive: true, force: true });
    }
  }

  const releaseDocuments: ReleaseDocument[] = [];
  for (const document of ["README.md", "CHANGELOG.md", "LICENSE"]) {
    const source = path.join(repoRoot, document);
    if (!existsSync(source)) continue;
    const destination = path.join(releaseDir, document);
    await copyFile(source, destination);
    const bytes = await readFile(destination);
    releaseDocuments.push({
      name: document,
      file: document,
      sha256: sha256(bytes),
      bytes: bytes.length,
    });
  }

  const rootManifest = JSON.parse(
    await readFile(path.join(repoRoot, "package.json"), "utf8"),
  ) as PackageManifest;
  const manifest = {
    format: "muxflow-release-manifest",
    formatVersion: 1,
    name: rootManifest.name,
    version: rootManifest.version,
    packages: releasePackages,
    documents: releaseDocuments,
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(path.join(releaseDir, "manifest.json"), manifestText, "utf8");

  const checksumEntries = [
    ...releasePackages.map((pkg) => ({ file: pkg.tarball, sha256: pkg.sha256 })),
    ...releaseDocuments.map((doc) => ({ file: doc.file, sha256: doc.sha256 })),
    { file: "manifest.json", sha256: sha256(Buffer.from(manifestText, "utf8")) },
  ].sort((left, right) => left.file.localeCompare(right.file));
  await writeFile(
    path.join(releaseDir, "SHA256SUMS"),
    `${checksumEntries.map((entry) => `${entry.sha256}  ${entry.file}`).join("\n")}\n`,
    "utf8",
  );

  process.stdout.write(
    `${JSON.stringify(
      {
        releaseDir,
        packages: releasePackages.length,
        documents: releaseDocuments.length,
        manifest: path.join(releaseDir, "manifest.json"),
      },
      null,
      2,
    )}\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
