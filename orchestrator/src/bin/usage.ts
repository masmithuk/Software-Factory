// Record one run's usage (#16, design §11):
//   npm run usage -w orchestrator -- --work-item '#16' --stage build --task implement \
//     --model sonnet --input 1200 --output 300 [--cache-read N] [--cache-write N] \
//     [--context docs/INDEX.md,docs/design.md#11] [--cost-usd 0.02] [--outcome ok] [repoRoot]
// Appends to <repoRoot>/.factory/usage.jsonl and prints JSON: the entry written,
// the work item's total, the cap and, if the cap is hit, the `guard_tripped` event
// for the orchestrator. Exit 0: under cap. Exit 1: cap hit. Exit 2: bad usage or error.
// Reports only; changes no work-item state.
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../config.js";
import type { UsageEntry } from "../contracts.js";
import { USAGE_LOG, recordUsage } from "../usage.js";

function usage(message: string): never {
  process.stderr.write(
    `${message}\nusage: usage --work-item '#<n>' --stage <stage> --task <task> --model <model> ` +
      `--input <n> --output <n> [--cache-read <n>] [--cache-write <n>] [--context <a,b>] ` +
      `[--cost-usd <x>] [--outcome <outcome>] [repoRoot]\n`,
  );
  process.exit(2);
}

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      "work-item": { type: "string" },
      stage: { type: "string" },
      task: { type: "string" },
      model: { type: "string" },
      input: { type: "string" },
      output: { type: "string" },
      "cache-read": { type: "string" },
      "cache-write": { type: "string" },
      context: { type: "string" },
      "cost-usd": { type: "string" },
      outcome: { type: "string" },
    },
  });
} catch (err) {
  usage((err as Error).message);
}
const v = args.values;

function int(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/.test(raw)) usage(`--${name} must be a whole number`);
  return Number(raw);
}

for (const name of ["work-item", "stage", "task", "model", "input", "output"] as const) {
  if (v[name] === undefined) usage(`--${name} is required`);
}

const cacheRead = int("cache-read", v["cache-read"]);
const cacheWrite = int("cache-write", v["cache-write"]);
const cost = v["cost-usd"] === undefined ? undefined : Number(v["cost-usd"]);
const entry = {
  timestamp: new Date().toISOString(),
  work_item: v["work-item"],
  stage: v.stage,
  task: v.task,
  model: v.model,
  tokens: {
    input: int("input", v.input),
    output: int("output", v.output),
    ...(cacheRead !== undefined ? { cache_read: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_write: cacheWrite } : {}),
  },
  ...(v.context ? { context_loaded: v.context.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
  ...(cost !== undefined ? { cost_usd: cost } : {}),
  outcome: v.outcome ?? "ok",
} as UsageEntry; // recordUsage validates against the usage-entry contract.

try {
  const root = resolve(args.positionals[0] ?? process.cwd());
  const config = await loadConfig(root);
  const result = await recordUsage(join(root, USAGE_LOG), entry, config);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.event ? 1 : 0;
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 2;
}
