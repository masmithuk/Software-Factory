// Label-triggered CI review (#20): the deterministic halves around one reviewer run.
//   review work-item --pr-number <n> [--pr-body-file <f>]
//     Prints the work item id (`#n`) for a PR: its first `Closes #n`, else the PR number.
//   review prompt --base <ref> (--work-item '#n' | --pr-number <n> [--pr-body-file <f>]) --out <dir> [repoRoot]
//     Computes the risk tier from `git diff <base>...HEAD` and the repo's .factory/config.yml, then writes
//     <dir>/prompt.md (author-blind reviewer prompt), <dir>/system.md (reviewer agent instructions) and
//     <dir>/brief.json. Prints the risk result JSON.
//   review parse --brief <dir>/brief.json --reply <reply.json> [--markdown <out.md>]
//     Checks the reviewer's reply (Claude Code `--output-format json`, or raw JSON) against the contract and
//     the brief, writes the PR comment markdown, prints the reviewer-findings JSON.
// Exit 0: no blocking findings. Exit 1: blocking findings. Exit 2: bad usage, or a reply that can't be
// trusted (fails closed: the PR is treated as unreviewed).
// Spends no tokens and changes no work-item state.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  addedDependencies,
  agentInstructions,
  prepareCiReview,
  summariseReview,
  workItemFromPr,
} from "../ci-review.js";
import { loadConfig } from "../config.js";
import type { RiskTier, WorkItemId } from "../contracts.js";
import type { ReviewBrief } from "../review.js";

const HELP = [
  "usage: review work-item --pr-number <n> [--pr-body-file <f>]",
  "       review prompt --base <ref> (--work-item '#n' | --pr-number <n> [--pr-body-file <f>]) --out <dir> [repoRoot]",
  "       review parse --brief <brief.json> --reply <reply.json> [--markdown <out.md>]",
].join("\n");

// dist/src/bin → repo root, where the factory-core plugin lives.
const FACTORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PLUGIN = join(FACTORY_ROOT, "plugins/factory-core");

class UsageError extends Error {}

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
    config: await loadConfig(root),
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
    },
  });
  const [command, repoRoot] = positionals;
  const root = resolve(repoRoot ?? process.cwd());
  if (command === "work-item") process.stdout.write(`${resolveWorkItem(values)}\n`);
  else if (command === "prompt") process.exitCode = await prompt(values, root);
  else if (command === "parse") process.exitCode = parse(values);
  else throw new UsageError(command ? `unknown command: ${command}` : "missing command");
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${err instanceof UsageError ? `${HELP}\n` : ""}`);
  process.exitCode = 2;
}
