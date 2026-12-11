// Keeps CLAUDE.md files lean: they load into every session (design §11, context discipline).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX = 50;
const skip = new Set(["node_modules", ".git", "dist"]);
const found = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (name === "CLAUDE.md") found.push(p);
  }
})(".");

for (const f of found) {
  const lines = readFileSync(f, "utf8").trimEnd().split("\n").length;
  if (lines > MAX) { console.error(`✗ ${f}: ${lines} lines (max ${MAX})`); process.exitCode = 1; }
}
if (!process.exitCode) console.log(`✓ ${found.length} CLAUDE.md file(s) within ${MAX} lines`);
