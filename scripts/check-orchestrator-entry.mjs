// Builds the orchestrator, then imports it by package name so its declared
// entry points (main/exports/types) must match what the build emits (#38).
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const pkgDir = "orchestrator";
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));

execSync("npm run build -w orchestrator", { stdio: "inherit" });

const declared = [
  ["main", pkg.main],
  ["types", pkg.types],
  ['exports["."].import', pkg.exports?.["."]?.import],
  ['exports["."].types', pkg.exports?.["."]?.types],
];
for (const [field, rel] of declared) {
  if (!rel) { console.error(`✗ orchestrator package.json: missing ${field}`); process.exitCode = 1; continue; }
  if (!existsSync(join(pkgDir, rel))) { console.error(`✗ ${field} → ${rel} not emitted by build`); process.exitCode = 1; }
}

if (existsSync(join(pkgDir, "dist", "test"))) {
  console.error("✗ build emitted dist/test — tests must not ship in the package");
  process.exitCode = 1;
}

const mod = await import("@software-factory/orchestrator");
for (const name of ["describe", "FACTORY_VERSION", "curate", "loadEntries", "planKnowledgePr", "readFingerprints", "renderPrBody", "resolveOwner"]) {
  if (!(name in mod)) { console.error(`✗ @software-factory/orchestrator does not export ${name}`); process.exitCode = 1; }
}

if (!process.exitCode) console.log("✓ @software-factory/orchestrator imports via its declared entry point");
