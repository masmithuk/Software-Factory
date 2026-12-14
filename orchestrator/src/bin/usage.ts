// Usage logging and the cost cap (#16, #71, design §11).
//
//   npm run usage -w orchestrator -- check --task '#16' [--config <file>] [repoRoot]
// Run before every agent call. Reads <repoRoot>/.factory/usage.jsonl (including rows
// the usage-recorder hook wrote) and prints JSON: the work item's total and the cap,
// plus the `guard_tripped` cost-cap event when the call must not go ahead.
// Exit 0: under cap, go ahead. Exit 1: at or over cap, or the log can't be read
// (fails closed): don't call; send the event to the orchestrator. Exit 2: bad usage.
// --config: take the cap from this file (CI: the base branch's config), not from the PR's (#114).
//
//   npm run usage -w orchestrator -- record --task '#16' --stage build --model sonnet \
//     --input 1200 --output 300 --outcome ok [--name implement] [--cache-read N] \
//     [--cache-write N] [--context docs/INDEX.md,docs/design.md#11] [--cost-usd 0.02] [repoRoot]
// `--task` is the work-item id; the cap counts all its runs. `--name` is a short id,
// not free text (#75). Appends to <repoRoot>/.factory/usage.jsonl using the library's
// contract check and cap check, then prints JSON: the entry written, the work item's
// total, the cap and, if the cap is hit, the `guard_tripped` event for the orchestrator.
// Exit 0: under cap. Exit 1: cap hit. Exit 2: bad usage or error.
//
// Reports only; changes no work-item state.
import { join, resolve } from "node:path";
import { loadConfig, loadConfigFile } from "../config.js";
import { USAGE_CHECK_HELP, USAGE_RECORD_HELP, parseCheckArgs, parseRecordArgs } from "../usage-args.js";
import { USAGE_LOG, assertUnderCap, recordUsage } from "../usage.js";

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE_CHECK_HELP}\n${USAGE_RECORD_HELP}\n`);
  process.exit(2);
}

const [command, ...rest] = process.argv.slice(2);

if (command === "check") {
  const parsed = parseCheckArgs(rest);
  if (!parsed.ok) fail(parsed.error);
  const root = resolve(parsed.repoRoot ?? process.cwd());
  let result;
  try {
    const config = parsed.config ? await loadConfigFile(resolve(parsed.config)) : await loadConfig(root);
    result = await assertUnderCap(root, parsed.work_item, config);
  } catch (err) {
    // Config unreadable: we can't tell what the cap is, so refuse the call.
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
} else if (command === "record") {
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
} else {
  fail(command ? `unknown command: ${command}` : "missing command");
}
