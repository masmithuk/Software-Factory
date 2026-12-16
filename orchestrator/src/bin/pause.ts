// Pause and carry on when tokens run out (#138).
//   pause run --limit-out <f> [--failure-out <f>] [--attempts <n>] -- <command…>
//     Runs an agent command with stdin passed through and its reply on stdout, retrying a busy API (429, 529) a few
//     times with backoff. If it still stopped on a limit, writes { limit } to <f> and exits 75. Otherwise exits as
//     the command did. If it failed for any reason, --failure-out gets { reason, http_status }, never its text (#164).
//   pause check --task '#n' [--markdown <f>] <github>
//     Is the item paused already? Exit 75 if so: don't call a model.
//   pause apply --task '#n' --limit <f> [--run <id>] [--pr <n>] [--markdown <f>] [--config <f>] <github>
//     Pauses the item. <f> is what `run` wrote, or the output of a `usage check` that refused on the monthly budget.
//     Labels the item's issue and writes its one pause comment; --markdown gets the text for the PR.
//   pause resume --event <event.json> <github> [repoRoot]     A person added `factory:resume`.
//   pause resume-due <github> [repoRoot]                       The hourly check.
//   pause status [--config <f>] <github> [repoRoot]            Updates the status issue.
// <github>: --repo <owner/name> [--factory-logins a,b], with GITHUB_TOKEN. State and usage come only from comments
// the factory's own accounts wrote on the item's issue (ADR 0013, 0015). --config: the base branch's config in CI.
// Exit 0: done. Exit 1: refused. Exit 75: on a limit, or paused. Exit 2: bad usage or an internal error.
// Never picks or changes a model. State changes only through the orchestrator's gate.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, loadConfigFile } from "../config.js";
import type { WorkItemId } from "../contracts.js";
import { githubIssuesApi } from "../github-issues.js";
import { githubPermissionLookup, type IssuesEvent } from "../issue-resolution.js";
import { DEFAULT_TRUSTED_AUTHORS, issueCommentStateStore } from "../issue-state.js";
import { BACKOFF, classifyFailure, runWithBackoff, type AgentRun } from "../limits.js";
import { applyResumeLabel, listPaused, pauseItem, resumeDue, updateStatus, type PauseDeps, type PauseLimit } from "../pause.js";
import { PAUSE_CAUSES } from "../state.js";
import { issueCommentUsageStore } from "../usage-store.js";

const HELP = [
  "usage: pause run --limit-out <f> [--failure-out <f>] [--attempts <n>] -- <command…>",
  "       pause check --task '#n' [--markdown <f>] --repo <owner/name> [--factory-logins a,b]",
  "       pause apply --task '#n' --limit <f> [--run <id>] [--pr <n>] [--markdown <f>] [--config <f>] --repo <owner/name> [--factory-logins a,b]",
  "       pause resume --event <event.json> --repo <owner/name> [--factory-logins a,b] [repoRoot]",
  "       pause resume-due|status [--config <f>] --repo <owner/name> [--factory-logins a,b] [repoRoot]",
].join("\n");
/** EX_TEMPFAIL: try again later. */
const PAUSED = 75;

class UsageError extends Error {}
type Values = Record<string, string | undefined>;

const print = (v: unknown) => process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);

// ---- run ----

function runOnce(command: string, args: string[], stdin: Buffer): Promise<AgentRun> {
  return new Promise((done) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => { err.push(d); process.stderr.write(d); });
    child.stdin.on("error", () => undefined); // it may exit without reading its input
    child.on("error", (e) => done({ code: 127, stdout: "", stderr: e.message }));
    child.on("close", (code) => done({ code: code ?? 1, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }));
    child.stdin.end(stdin);
  });
}

async function run(values: Values, command: string[]): Promise<number> {
  const [program, ...args] = command;
  if (!values["limit-out"] || !program) throw new UsageError("run needs --limit-out and a command after --");
  const attempts = values.attempts === undefined ? BACKOFF.attempts : Number(values.attempts);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > BACKOFF.max_attempts) throw new UsageError(`--attempts must be 1 to ${BACKOFF.max_attempts}`);
  // The environment may only shorten the waits (used by tests), never lengthen them.
  const asked = Number(process.env.FACTORY_BACKOFF_BASE_MS);
  const baseMs = asked > 0 && asked < BACKOFF.base_ms ? asked : BACKOFF.base_ms;
  const stdin = process.stdin.isTTY ? Buffer.alloc(0) : readFileSync(0);
  const r = await runWithBackoff(() => runOnce(program, args, stdin), { attempts, baseMs });
  const last = r.runs.at(-1)!;
  process.stdout.write(last.stdout);
  if (r.runs.length > 1) process.stderr.write(`The API was busy: ${r.runs.length} attempts made.\n`);
  const failure = classifyFailure(last);
  if (failure && values["failure-out"]) writeFileSync(resolve(values["failure-out"]), `${JSON.stringify(failure)}\n`);
  if (!r.limit) return last.code;
  writeFileSync(resolve(values["limit-out"]), `${JSON.stringify({ limit: r.limit })}\n`);
  process.stderr.write(`Stopped on a limit: ${r.limit.cause}.\n`);
  return PAUSED;
}

// ---- GitHub ----

async function githubDeps(values: Values, root: string) {
  const [owner, repo, extra] = (values.repo ?? "").split("/");
  if (!owner || !repo || extra !== undefined) throw new UsageError("--repo must look like owner/name");
  const token = process.env.GITHUB_TOKEN ?? "";
  if (!token) throw new UsageError("GITHUB_TOKEN is needed");
  const connection = { owner, repo, token, ...(process.env.GITHUB_API_URL ? { apiUrl: process.env.GITHUB_API_URL } : {}) };
  const factoryLogins = (values["factory-logins"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const github = githubIssuesApi(connection);
  const trustedAuthors = [...DEFAULT_TRUSTED_AUTHORS, ...factoryLogins];
  const deps: PauseDeps = {
    store: issueCommentStateStore({ api: github, trustedAuthors }),
    usage: issueCommentUsageStore({ api: github, trustedAuthors }),
    trustedAuthors,
    github,
    config: values.config ? await loadConfigFile(resolve(values.config)) : await loadConfig(root),
    now: new Date(),
  };
  return { deps, factoryLogins, lookup: githubPermissionLookup(connection) };
}

function taskOf(values: Values): WorkItemId {
  if (!values.task || !/^#[0-9]+$/.test(values.task)) throw new UsageError("--task must be a work-item id like '#138'");
  return values.task as WorkItemId;
}

function positive(values: Values, key: string): number | undefined {
  const v = values[key];
  if (v === undefined || v === "") return undefined;
  if (!/^[1-9][0-9]*$/.test(v)) throw new UsageError(`--${key} must be a number`);
  return Number(v);
}

/** The limit in what `run` or `usage check` wrote. */
function readLimit(file: string): PauseLimit {
  const data = JSON.parse(readFileSync(resolve(file), "utf8")) as { limit?: PauseLimit; event?: PauseLimit & { type?: string } };
  const limit = data.limit ?? (data.event?.type === "pause" ? data.event : undefined);
  if (!limit || !(PAUSE_CAUSES as readonly unknown[]).includes(limit.cause)) throw new Error(`${file} holds no limit`);
  return limit;
}

const prComment = (lines: string[]) => ["## Factory review: paused", "", "The review hasn't failed, and nothing is wrong with this PR. It just isn't reviewed yet.", "", ...lines, ""].join("\n");

async function check(values: Values, deps: PauseDeps): Promise<number> {
  const id = taskOf(values);
  const item = await deps.store.load(id);
  if (item?.state !== "paused") {
    print({ paused: false });
    return 0;
  }
  const lines = listPaused([item], deps.config.time_zone);
  print({ paused: true, ...item.paused });
  if (values.markdown) writeFileSync(resolve(values.markdown), prComment([...lines, "", `To carry on sooner, see the options on ${id}.`]));
  return PAUSED;
}

async function apply(values: Values, deps: PauseDeps): Promise<number> {
  const id = taskOf(values);
  if (!values.limit) throw new UsageError("apply needs --limit");
  const limit = readLimit(values.limit);
  const pr = positive(values, "pr");
  const runId = positive(values, "run");
  // An unlinked PR is its own work item (ADR 0018): there is no ticket to keep state or take labels on.
  const result = pr !== undefined && id === `#${pr}`
    ? { outcome: "not-paused" as const, work_item: id, why: "the PR is not linked to a ticket" }
    : await pauseItem(id, limit, { stage: "review", ...(runId ? { run: runId } : {}), ...(pr ? { pr } : {}) }, deps);
  print(result);
  if (result.outcome === "paused") for (const w of result.warnings) process.stderr.write(`warning: ${w}\n`);
  if (values.markdown) {
    const item = result.outcome === "paused" ? result.item : {
      id, state: "paused" as const, fix_rounds: 0, seen_fingerprints: [], history: [],
      paused: { cause: limit.cause, from: "review" as const, at: deps.now.toISOString(), ...(limit.resume_at ? { resume_at: limit.resume_at } : {}), ...(limit.estimated ? { estimated: true as const } : {}) },
    };
    writeFileSync(resolve(values.markdown), prComment([
      ...listPaused([item], deps.config.time_zone),
      "",
      result.outcome === "paused"
        ? `It will carry on by itself if it can. Your options are on ${id}.`
        : `It can't carry on by itself (${result.why}). Add the \`factory:review\` label again once the limit has cleared.`,
    ]));
  }
  return 0;
}

try {
  const argv = process.argv.slice(2);
  const split = argv.indexOf("--");
  const { values, positionals } = parseArgs({
    args: split < 0 ? argv : argv.slice(0, split),
    allowPositionals: true,
    options: {
      "limit-out": { type: "string" }, "failure-out": { type: "string" }, attempts: { type: "string" }, task: { type: "string" }, limit: { type: "string" },
      run: { type: "string" }, pr: { type: "string" }, markdown: { type: "string" }, config: { type: "string" },
      repo: { type: "string" }, "factory-logins": { type: "string" }, event: { type: "string" },
    },
  });
  const [command, rootArg] = positionals;
  const root = resolve(rootArg ?? process.cwd());
  if (command === "run") {
    process.exitCode = await run(values, split < 0 ? [] : argv.slice(split + 1));
  } else if (command === "check" || command === "apply" || command === "resume" || command === "resume-due" || command === "status") {
    const { deps, factoryLogins, lookup } = await githubDeps(values, root);
    if (command === "check") process.exitCode = await check(values, deps);
    else if (command === "apply") process.exitCode = await apply(values, deps);
    else if (command === "status") print(await updateStatus(deps));
    else if (command === "resume-due") {
      const r = await resumeDue(deps);
      print(r);
      if (r.errors.length) process.exitCode = 1;
    } else {
      if (!values.event || !existsSync(values.event)) throw new UsageError("resume needs --event <file>");
      const event = JSON.parse(readFileSync(values.event, "utf8")) as IssuesEvent;
      const r = await applyResumeLabel(event, lookup, deps, { factoryLogins });
      print(r);
      if (r.outcome === "rejected") process.exitCode = 1;
    }
  } else throw new UsageError(command ? `unknown command: ${command}` : "missing command");
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${err instanceof UsageError ? `${HELP}\n` : ""}`);
  process.exitCode = 2;
}
