// Fails if a hooks package's committed dist/ does not match a fresh build of its src/ (ADR 0012).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

// Every hook package that builds to dist/: plugins/<plugin>/hooks/<package>/tsconfig.build.json
const packages = readdirSync("plugins")
  .map((p) => join("plugins", p, "hooks"))
  .filter((dir) => existsSync(dir))
  .flatMap((dir) => readdirSync(dir).map((name) => join(dir, name)))
  .filter((dir) => existsSync(join(dir, "tsconfig.build.json")));

const walk = (dir) =>
  existsSync(dir)
    ? readdirSync(dir).flatMap((name) => {
        const full = join(dir, name);
        return statSync(full).isDirectory() ? walk(full) : [full];
      })
    : [];

let failed = false;
for (const pkg of packages) {
  const tmp = mkdtempSync(join(tmpdir(), "hooks-dist-"));
  try {
    execFileSync("npx", ["tsc", "-p", join(pkg, "tsconfig.build.json"), "--outDir", tmp], { stdio: "inherit" });
    const built = new Map(walk(tmp).map((f) => [relative(tmp, f), readFileSync(f, "utf8")]));
    const committed = new Map(walk(join(pkg, "dist")).map((f) => [relative(join(pkg, "dist"), f), readFileSync(f, "utf8")]));
    for (const [file, text] of built) {
      if (committed.get(file) !== text) {
        console.error(`✗ ${pkg}/dist/${file} is missing or stale`);
        failed = true;
      }
    }
    for (const file of committed.keys()) {
      if (!built.has(file)) {
        console.error(`✗ ${pkg}/dist/${file} has no source`);
        failed = true;
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
if (failed) {
  console.error("Run `npm run build --workspaces --if-present` and commit dist/.");
  process.exitCode = 1;
} else {
  console.log(`✓ hooks dist up to date (${packages.length} package${packages.length === 1 ? "" : "s"})`);
}
