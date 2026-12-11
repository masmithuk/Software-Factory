// Render a PR body with provenance (#15, design §10):
//   npm run provenance -w orchestrator -- render <input.json> [--rota @a,@b] [repoRoot]
// <input.json> is a ProvenanceInput. If it has no `provenance.owner`, the owner comes from
// <repoRoot>/CODEOWNERS for `changedPaths`, then the rota. Prints the markdown body.
// Exit 0: printed. Exit 2: bad usage, invalid provenance or no named owner.
// Reads orchestrator data only; spends no tokens and changes no work-item state.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildPrBody, type ProvenanceInput } from "../provenance.js";

const HELP = "usage: provenance render <input.json> [--rota @a,@b] [repoRoot]";

try {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: { rota: { type: "string" } },
    allowPositionals: true,
  });
  const [command, inputPath, repoRoot] = positionals;
  if (command !== "render" || !inputPath) throw new Error(command ? `unknown or incomplete command: ${command}` : "missing command");
  const root = resolve(repoRoot ?? process.cwd());
  const input = JSON.parse(readFileSync(resolve(inputPath), "utf8")) as ProvenanceInput;
  const codeownersPath = join(root, "CODEOWNERS");
  const codeowners = existsSync(codeownersPath) ? readFileSync(codeownersPath, "utf8") : "";
  const rota = (values.rota ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  process.stdout.write(buildPrBody(input, codeowners, rota));
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${HELP}\n`);
  process.exitCode = 2;
}
