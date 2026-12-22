import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const outputPath = path.join(repoRoot, "artifacts/sbom.cdx.json");

interface LicensedPackage {
  name: string;
  versions: string[];
  license: string;
  homepage?: string;
  description?: string;
}

interface WorkspaceManifest {
  name: string;
  version: string;
  description?: string;
  private?: boolean;
}

function encodePurlName(name: string): string {
  return encodeURIComponent(name).replace(/^%40/, "%40");
}

function purl(name: string, version: string): string {
  return `pkg:npm/${encodePurlName(name)}@${encodeURIComponent(version)}`;
}

async function main(): Promise<void> {
  const { stdout } = await execFileAsync("pnpm", ["licenses", "list", "--json"], {
    cwd: repoRoot,
    maxBuffer: 20 * 1024 * 1024,
  });
  const licensed = JSON.parse(stdout) as Record<string, LicensedPackage[]>;

  const components = new Map<string, Record<string, unknown>>();
  for (const [license, entries] of Object.entries(licensed)) {
    for (const entry of entries) {
      for (const version of entry.versions) {
        const reference = purl(entry.name, version);
        components.set(reference, {
          type: "library",
          "bom-ref": reference,
          name: entry.name,
          version,
          purl: reference,
          licenses: [{ license: { id: license } }],
          ...(entry.description ? { description: entry.description } : {}),
          ...(entry.homepage
            ? { externalReferences: [{ type: "website", url: entry.homepage }] }
            : {}),
        });
      }
    }
  }

  for (const parent of ["packages", "apps"]) {
    const parentDir = path.join(repoRoot, parent);
    for (const entry of await readdir(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(parentDir, entry.name, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as WorkspaceManifest;
      if (manifest.private === true) continue;
      const reference = purl(manifest.name, manifest.version);
      components.set(reference, {
        type: parent === "apps" ? "application" : "library",
        "bom-ref": reference,
        name: manifest.name,
        version: manifest.version,
        purl: reference,
        licenses: [{ license: { id: "Apache-2.0" } }],
        ...(manifest.description ? { description: manifest.description } : {}),
        properties: [{ name: "muxflow:workspacePackage", value: "true" }],
      });
    }
  }

  const rootManifest = JSON.parse(
    await readFile(path.join(repoRoot, "package.json"), "utf8"),
  ) as WorkspaceManifest;
  const sbom = {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      tools: {
        components: [
          {
            type: "application",
            name: "muxflow-sbom-generator",
            version: rootManifest.version,
          },
        ],
      },
      component: {
        type: "application",
        name: rootManifest.name,
        version: rootManifest.version,
        licenses: [{ license: { id: "Apache-2.0" } }],
      },
      properties: [
        { name: "muxflow:licenseSource", value: "pnpm licenses list --json" },
        { name: "muxflow:deterministic", value: "true" },
      ],
    },
    components: [...components.values()].sort((left, right) =>
      String(left["bom-ref"]).localeCompare(String(right["bom-ref"])),
    ),
  };

  await mkdir(path.dirname(outputPath), { recursive: true });
  const text = `${JSON.stringify(sbom, null, 2)}\n`;
  await writeFile(outputPath, text, "utf8");
  const digest = createHash("sha256").update(text, "utf8").digest("hex");
  process.stdout.write(
    `${JSON.stringify(
      {
        path: outputPath,
        components: sbom.components.length,
        licenses: Object.keys(licensed).sort(),
        sha256: digest,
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
