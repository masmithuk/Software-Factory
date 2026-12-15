// Label-triggered CI review (#20): the deterministic halves around one reviewer run.
//   review work-item --pr-number <n> [--pr-body-file <f>]
//     Prints the work item id (`#n`) for a PR: its first `Closes #n`, else the PR number.
//   review prompt --base <ref> (--work-item '#n' | --pr-number <n> [--pr-body-file <f>]) --out <dir> [--config <f>] [repoRoot]
//     Computes the risk tier from `git diff <base>...HEAD` and the repo's .factory/config.yml, then writes
//     <dir>/prompt.md (author-blind reviewer prompt), <dir>/system.md (reviewer agent instructions) and
//     <dir>/brief.json. Prints the risk result JSON.
//   review parse --brief <dir>/brief.json --reply <reply.json> [--markdown <out.md>]
//     Checks the reviewer's reply (Claude Code `--output-format json`, or raw JSON) against the contract and
//     the brief, writes the PR comment markdown, prints the reviewer-findings JSON.
//   review record --brief <dir>/brief.json --findings <findings.json> [--store file|issue] [--state-dir <dir>]
//                 [--repo <owner/name>] [--factory-logins a,b] [--config <f>] [repoRoot]
//     Applies the review to the stored work item (#98): `review_done` through the gate, saved back to the
//     store (`--store issue`: the state comment on the work item's issue, ADR 0013). Prints a
//     RecordReviewResult JSON. Skipped if the item has no stored state or isn't waiting for review.
//     `--store file` (the default) is for local runs: in GitHub Actions it's refused, because the folder
//     it reads is the PR head, so the PR would supply its own state (#133, ADR 0015).
// --config: read settings from this file instead of <repoRoot>/.factory/config.yml. CI passes the base
// branch's copy, so the PR under review can't set its own tier rules or escalation (#114, ADR 0015).
// Exit 0: no blocking findings (record: recorded or skipped). Exit 1: blocking findings (record: the gate
// rejected the review). Exit 2: bad usage, or a reply or stored state that can't be trusted (fails closed).
// Spends no tokens. Only `record` changes work-item state, and only through the orchestrator's gate.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  addedDependencies,
  agentInstructions,
  prepareCiReview,
  recordCiReview,
  summariseReview,
  workItemFromPr,
} from "../ci-review.js";
import { loadConfig, loadConfigFile, type FactoryConfig } from "../config.js";
import type { RiskResult, RiskTier, WorkItemId } from "../contracts.js";
import { selectStateStore } from "../issue-state.js";
import { STATE_DIR } from "../store.js";
import type { ReviewBrief } from "../review.js";

const HELP = [
  "usage: review work-item --pr-number <n> [--pr-body-file <f>]",
  "       review prompt --base <ref> (--work-item '#n' | --pr-number <n> [--pr-body-file <f>]) --out <dir> [--config <f>] [repoRoot]",
  "       review parse --brief <brief.json> --reply <reply.json> [--markdown <out.md>]",
  "       review record --brief <brief.json> --findings <findings.json> [--store file|issue] [--state-dir <dir>] [--repo <owner/name>] [--factory-logins a,b] [--config <f>] [repoRoot]",
].join("\n");

// dist/src/bin → repo root, where the factory-core plugin lives.
const FACTORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PLUGIN = join(FACTORY_ROOT, "plugins/factory-core");

class UsageError extends Error {}

/** The trusted config given with --config, else the repo's own (local runs). */
const configFor = (values: Record<string, string | undefined>, root: string): Promise<FactoryConfig> =>
  values.config ? loadConfigFile(resolve(values.config)) : loadConfig(root);

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function gitShow(root: string, spec: string): string | undefined {
  try {
    return execFileSync("git", ["show", spec], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
}

function resolveWorkItem(values: Record<string, string | undefined>): WorkItemId {
  if (values["work-item"]) {
    if (!/^#[0-9]+$/.test(values["work-item"])) throw new UsageError("--work-item must look like #20");
    return values["work-item"] as WorkItemId;
  }
  if (values["pr-number"] && /^[0-9]+$/.test(values["pr-number"])) {
    const body = values["pr-body-file"] ? readFileSync(resolve(values["pr-body-file"]), "utf8") : "";
    return workItemFromPr(body, Number(values["pr-number"]));
  }
  throw new UsageError("needs --work-item or a numeric --pr-number");
}

async function prompt(values: Record<string, string | undefined>, root: string): Promise<number> {
  const { base, out } = values;
  if (!base || !out) throw new UsageError("prompt needs --base and --out");
  const workItem = resolveWorkItem(values);

  const range = `${base}...HEAD`;
  const diff = git(root, ["diff", "--no-color", range]);
  const numstat = git(root, ["diff", "--numstat", "--no-color", range]);
  const mergeBase = git(root, ["merge-base", base, "HEAD"]).trim();
  const manifests = numstat
    .split("\n")
    .map((l) => l.split("\t")[2])
    .filter((p): p is string => !!p && /(^|\/)package\.json$/.test(p));
  const added = manifests.flatMap((p) => addedDependencies(gitShow(root, `${mergeBase}:${p}`), gitShow(root, `HEAD:${p}`)));

  const prepared = prepareCiReview({
    work_item: workItem,
    diff,
    numstat,
    added_dependencies: added,
    config: await configFor(values, root),
    readChecklist: (f) => readFileSync(join(PLUGIN, "skills/review/checklists", f), "utf8"),
  });

  const dir = resolve(out);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "prompt.md"), prepared.prompt);
  writeFileSync(join(dir, "system.md"), agentInstructions(readFileSync(join(PLUGIN, "agents/reviewer.md"), "utf8")));
  writeFileSync(join(dir, "brief.json"), `${JSON.stringify({ brief: prepared.brief, risk: prepared.risk }, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(prepared.risk, null, 2)}\n`);
  return 0;
}

function parse(values: Record<string, string | undefined>): number {
  if (!values.brief || !values.reply) throw new UsageError("parse needs --brief and --reply");
  const saved = JSON.parse(readFileSync(resolve(values.brief), "utf8")) as {
    brief: ReviewBrief;
    risk: { tier: RiskTier };
  };
  const outcome = summariseReview(readFileSync(resolve(values.reply), "utf8"), saved.brief, saved.risk.tier);
  if (values.markdown) writeFileSync(resolve(values.markdown), outcome.markdown);
  if (!outcome.ok) {
    process.stderr.write(`${outcome.errors.join("\n")}\n`);
    return 2;
  }
  process.stdout.write(`${JSON.stringify(outcome.findings, null, 2)}\n`);
  return outcome.blocking > 0 ? 1 : 0;
}

async function record(values: Record<string, string | undefined>, root: string): Promise<number> {
  if (!values.brief || !values.findings) throw new UsageError("record needs --brief and --findings");
  // Refused whatever --state-dir says: a path check could be fooled by a symlink in the PR (#133).
  if (process.env.GITHUB_ACTIONS === "true" && (values.store || "file") === "file") {
    throw new UsageError("record can't use file state in GitHub Actions: the PR under review could supply it. Use --store issue");
  }
  const saved = JSON.parse(readFileSync(resolve(values.brief), "utf8")) as { risk: RiskResult };
  const findings: unknown = JSON.parse(readFileSync(resolve(values.findings), "utf8"));
  let store;
  try {
    store = selectStateStore({
      ...(values.store ? { kind: values.store } : {}),
      stateDir: resolve(root, values["state-dir"] ?? STATE_DIR),
      ...(values.repo ? { repo: values.repo } : {}),
      ...(process.env.GITHUB_TOKEN ? { token: process.env.GITHUB_TOKEN } : {}),
      ...(process.env.GITHUB_API_URL ? { apiUrl: process.env.GITHUB_API_URL } : {}),
      factoryLogins: (values["factory-logins"] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const result = await recordCiReview({ store, risk: saved.risk, findings, config: await configFor(values, root) });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.outcome === "rejected" ? 1 : 0;
}

try {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      base: { type: "string" },
      out: { type: "string" },
      "work-item": { type: "string" },
      "pr-number": { type: "string" },
      "pr-body-file": { type: "string" },
      brief: { type: "string" },
      reply: { type: "string" },
      markdown: { type: "string" },
      findings: { type: "string" },
      store: { type: "string" },
      "state-dir": { type: "string" },
      repo: { type: "string" },
      "factory-logins": { type: "string" },
      config: { type: "string" },
    },
  });
  const [command, repoRoot] = positionals;
  const root = resolve(repoRoot ?? process.cwd());
  if (command === "work-item") process.stdout.write(`${resolveWorkItem(values)}\n`);
  else if (command === "prompt") process.exitCode = await prompt(values, root);
  else if (command === "parse") process.exitCode = parse(values);
  else if (command === "record") process.exitCode = await record(values, root);
  else throw new UsageError(command ? `unknown command: ${command}` : "missing command");
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${err instanceof UsageError ? `${HELP}\n` : ""}`);
  process.exitCode = 2;
}
