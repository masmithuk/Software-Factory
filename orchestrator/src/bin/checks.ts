// Deterministic checks stage (#8):
//   npm run checks -w orchestrator -- --work-item '#8' [--revision <sha>] [--only lint,types] [repoRoot]
// Prints check-results JSON (the #4 contract) for the orchestrator's `checks_done` event.
// Exit 0: all passed or skipped. Exit 1: a check failed or errored. Exit 2: bad usage.
// Reports only; changes no work-item state.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { CHECK_KINDS, checksGreen, runChecks, type StageCheckKind } from "../checks.js";
import { loadConfig } from "../config.js";

function usage(message: string): never {
  process.stderr.write(`${message}\nusage: checks --work-item '#<n>' [--revision <sha>] [--only <kind,...>] [repoRoot]\n`);
  process.exit(2);
}

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      "work-item": { type: "string" },
      revision: { type: "string" },
      only: { type: "string" },
    },
  });
} catch (err) {
  usage((err as Error).message);
}

const workItem = args.values["work-item"];
if (!workItem || !/^#[0-9]+$/.test(workItem)) usage("--work-item must look like #8");
const root = resolve(args.positionals[0] ?? process.cwd());

let only: StageCheckKind[] | undefined;
if (args.values.only) {
  only = args.values.only.split(",").map((k) => k.trim()) as StageCheckKind[];
  const bad = only.filter((k) => !(CHECK_KINDS as readonly string[]).includes(k));
  if (bad.length) usage(`unknown check kind(s): ${bad.join(", ")}; allowed: ${CHECK_KINDS.join(", ")}`);
}

try {
  const revision =
    args.values.revision ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const config = await loadConfig(root);
  const results = await runChecks({
    work_item: workItem as `#${number}`,
    revision,
    cwd: root,
    config,
    ...(only ? { only } : {}),
  });
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  process.exitCode = checksGreen(results) ? 0 : 1;
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 2;
}
