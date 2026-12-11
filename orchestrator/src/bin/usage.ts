// Record one run's usage (#16, design §11):
//   npm run usage -w orchestrator -- record --task '#16' --stage build --model sonnet \
//     --input 1200 --output 300 --outcome ok [--name implement] [--cache-read N] \
//     [--cache-write N] [--context docs/INDEX.md,docs/design.md#11] [--cost-usd 0.02] [repoRoot]
// `--task` is the work-item id; the cap counts all its runs. Appends to
// <repoRoot>/.factory/usage.jsonl using the library's contract check and cap check,
// then prints JSON: the entry written, the work item's total, the cap and, if the
// cap is hit, the `guard_tripped` event for the orchestrator.
// Exit 0: under cap. Exit 1: cap hit. Exit 2: bad usage or error.
// Reports only; changes no work-item state.
import { join, resolve } from "node:path";
import { loadConfig } from "../config.js";
import { USAGE_RECORD_HELP, parseRecordArgs } from "../usage-args.js";
import { USAGE_LOG, recordUsage } from "../usage.js";

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE_RECORD_HELP}\n`);
  process.exit(2);
}

const [command, ...rest] = process.argv.slice(2);
if (command !== "record") fail(command ? `unknown command: ${command}` : "missing command");

const parsed = parseRecordArgs(rest);
if (!parsed.ok) fail(parsed.error);

try {
  const root = resolve(parsed.repoRoot ?? process.cwd());
  const config = await loadConfig(root);
  const result = await recordUsage(join(root, USAGE_LOG), parsed.entry, config);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.event ? 1 : 0;
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 2;
}
