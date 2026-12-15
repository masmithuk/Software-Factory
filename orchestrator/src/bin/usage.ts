// Usage logging and the cost cap (#16, #71, design §11).
//
//   npm run usage -w orchestrator -- check --task '#16' [--config <file>] [repoRoot]
// Run before every agent call. Reads the repo's usage log (usage-log.ts; including rows
// the usage-recorder hook wrote) and prints JSON: the work item's total and the cap,
// plus the `guard_tripped` cost-cap event when the call must not go ahead.
// Exit 0: under cap, go ahead. Exit 1: at or over cap, or the log can't be read
// (fails closed): don't call; send the event to the orchestrator. Exit 2: bad usage.
// The cap is the one merged on origin's default branch, as the cost-cap hook reads it (#142), never the
// working copy's. --config: take it from this file instead (CI: the base branch's config, #114).
// --store issue --repo <owner/name> [--factory-logins a,b]: count the runs recorded on the work item's issue
// by the factory's own accounts instead of the log (#132, ADR 0015; needs GITHUB_TOKEN). In GitHub Actions
// this is required: the only log there is the PR's own copy.
//
//   usage record-reply --task '#16' --stage review --model sonnet --reply <reply.json> --store issue --repo <owner/name>
// Records one CI agent run on the work item's issue, with the tokens from its `--output-format json` reply.
// A missing or unreadable reply is recorded as usage_unknown. Exit 0: recorded. Exit 2: bad usage or not recorded.
//
//   npm run usage -w orchestrator -- record --task '#16' --stage build --model sonnet \
//     --input 1200 --output 300 --outcome ok [--name implement] [--cache-read N] \
//     [--cache-write N] [--context docs/INDEX.md,docs/design.md#11] [--cost-usd 0.02] [repoRoot]
// `--task` is the work-item id; the cap counts all its runs. `--name` is a short id,
// not free text (#75). Appends to the repo's usage log using the library's
// contract check and cap check, then prints JSON: the entry written, the work item's
// total, the cap and, if the cap is hit, the `guard_tripped` event for the orchestrator.
// Exit 0: under cap. Exit 1: cap hit. Exit 2: bad usage or error.
//
// Reports only; changes no work-item state.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONFIG_PATH, DEFAULT_CONFIG, loadConfig, loadConfigFile, parseConfig, type FactoryConfig } from "../config.js";
import { issueStoreOptions, refuseFileStoreInCi } from "../issue-state.js";
import {
  USAGE_CHECK_HELP, USAGE_RECORD_HELP, USAGE_RECORD_REPLY_HELP, parseCheckArgs, parseRecordArgs, parseRecordReplyArgs, type UsageStoreArgs,
} from "../usage-args.js";
import { issueCommentUsageStore, replyUsage, type UsageStore } from "../usage-store.js";
import { readTrusted } from "../trusted-file.js";
import { usageLogFile, usageRoot } from "../usage-log.js";
import { assertUnderCap, checkSpend, recordUsage } from "../usage.js";

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE_CHECK_HELP}\n${USAGE_RECORD_HELP}\n${USAGE_RECORD_REPLY_HELP}\n`);
  process.exit(2);
}

function issueStore(args: UsageStoreArgs): UsageStore {
  try {
    return issueCommentUsageStore(issueStoreOptions({
      ...(args.repo ? { repo: args.repo } : {}),
      ...(process.env.GITHUB_TOKEN ? { token: process.env.GITHUB_TOKEN } : {}),
      ...(process.env.GITHUB_API_URL ? { apiUrl: process.env.GITHUB_API_URL } : {}),
      factoryLogins: args.factoryLogins ?? [],
    }));
  } catch (err) {
    fail((err as Error).message);
  }
}

function readReply(file: string): string | undefined {
  try {
    return readFileSync(resolve(file), "utf8");
  } catch {
    return undefined; // The run left no reply (killed, timed out): still recorded, as usage_unknown.
  }
}

function mergedConfig(root: string): FactoryConfig {
  const text = readTrusted(usageRoot(root), CONFIG_PATH);
  return text === undefined ? DEFAULT_CONFIG : parseConfig(text, `${CONFIG_PATH} on origin's default branch`);
}

const [command, ...rest] = process.argv.slice(2);

if (command === "check") {
  const parsed = parseCheckArgs(rest);
  if (!parsed.ok) fail(parsed.error);
  try {
    refuseFileStoreInCi(parsed.store);
  } catch (err) {
    fail((err as Error).message);
  }
  const store = parsed.store === "issue" ? issueStore(parsed) : undefined;
  const root = resolve(parsed.repoRoot ?? process.cwd());
  let result;
  try {
    const config = parsed.config ? await loadConfigFile(resolve(parsed.config)) : mergedConfig(root);
    const id = parsed.work_item;
    result = store
      ? await checkSpend(() => store.list(id), `the usage records on issue ${id}`, id, config)
      : await assertUnderCap(root, id, config);
  } catch (err) {
    // Config unreadable: we can't tell what the cap is, so refuse the call.
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
} else if (command === "record-reply") {
  const parsed = parseRecordReplyArgs(rest);
  if (!parsed.ok) fail(parsed.error);
  const store = issueStore(parsed);
  try {
    const entry = { timestamp: new Date().toISOString(), ...parsed.run, task: parsed.run.stage, ...replyUsage(readReply(parsed.reply)) };
    await store.append(entry);
    process.stdout.write(`${JSON.stringify({ entry }, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
} else if (command === "record") {
  const parsed = parseRecordArgs(rest);
  if (!parsed.ok) fail(parsed.error);
  try {
    const root = resolve(parsed.repoRoot ?? process.cwd());
    const config = await loadConfig(root);
    const result = await recordUsage(usageLogFile(usageRoot(root)), parsed.entry, config);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.event ? 1 : 0;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
} else {
  fail(command ? `unknown command: ${command}` : "missing command");
}
