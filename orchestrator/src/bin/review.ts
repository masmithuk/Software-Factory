// CI review (#20), automatic for high-tier PRs (#148) or on the `factory:review` label: the deterministic halves around one reviewer run.
//   review prompt --base <ref> --work-item '#n' --out <dir> [--config <f>] [repoRoot]
//     Computes the risk tier from `git diff <base>...HEAD` and the repo's .factory/config.yml, then writes
//     <dir>/prompt.md (author-blind reviewer prompt), <dir>/system.md (reviewer agent instructions) and
//     <dir>/brief.json. Prints the risk result JSON. For a PR, the work item comes from `pr-link show` (#163).
//   review parse --brief <dir>/brief.json --reply <reply.json> [--markdown <out.md>] [--rejected-dir <dir>]
//                [--repair-of <reply.json>] [--saved-at <text>]
//     Checks the reviewer's reply (Claude Code `--output-format json`, or raw JSON) against the contract and
//     the brief, writes the PR comment markdown, prints the reviewer-findings JSON.
//     --rejected-dir: a rejected reply is kept there in full (reply.txt). If only its format was wrong, the prompt
//     for one repair is written next to it (repair-prompt.md, repair-system.md) (#164).
//     --repair-of: <reply> is the repair of this first reply, and must say what it said (kept as repair-reply.txt if
//     not). --saved-at: where the PR comment says that rejected replies are.
//   review record --brief <dir>/brief.json --findings <findings.json> [--store file|issue] [--state-dir <dir>]
//                 [--repo <owner/name>] [--factory-logins a,b] [--config <f>] [repoRoot]
//     Applies the review to the stored work item (#98): `review_done` through the gate, saved back to the
//     store (`--store issue`: the state comment on the work item's issue, ADR 0013). Prints a
//     RecordReviewResult JSON. Skipped if the item has no stored state or isn't waiting for review.
//     In GitHub Actions only `--store issue` is accepted: the file store would read the PR under test (#133).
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
} from "../ci-review.js";
import { REPAIR_SYSTEM, repairPrompt } from "../review-repair.js";
import { loadConfig, loadConfigFile, type FactoryConfig } from "../config.js";
import type { RiskResult, RiskTier, WorkItemId } from "../contracts.js";
import { refuseFileStoreInCi, selectStateStore } from "../issue-state.js";
import { STATE_DIR } from "../store.js";
import type { ReviewBrief } from "../review.js";

const HELP = [
  "usage: review prompt --base <ref> --work-item '#n' --out <dir> [--config <f>] [repoRoot]",
  "       review parse --brief <brief.json> --reply <reply.json> [--markdown <out.md>] [--rejected-dir <dir>] [--repair-of <reply.json>] [--saved-at <text>]",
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

function workItemArg(values: Record<string, string | undefined>): WorkItemId {
  if (!/^#[0-9]+$/.test(values["work-item"] ?? "")) throw new UsageError("--work-item must look like #20");
  return values["work-item"] as WorkItemId;
}

async function prompt(values: Record<string, string | undefined>, root: string): Promise<number> {
  const { base, out } = values;
  if (!base || !out) throw new UsageError("prompt needs --base and --out");
  const workItem = workItemArg(values);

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
  const outcome = summariseReview(readFileSync(resolve(values.reply), "utf8"), saved.brief, saved.risk.tier, {
    ...(values["repair-of"] ? { repairOf: readFileSync(resolve(values["repair-of"]), "utf8") } : {}),
    ...(values["saved-at"] ? { savedAt: values["saved-at"] } : {}),
  });
  if (values.markdown) writeFileSync(resolve(values.markdown), outcome.markdown);
  if (!outcome.ok) {
    process.stderr.write(`${outcome.errors.join("\n")}\n`);
    if (values["rejected-dir"] && outcome.rejected) {
      const { reply, repair } = outcome.rejected;
      const dir = resolve(values["rejected-dir"]);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, values["repair-of"] ? "repair-reply.txt" : "reply.txt"), reply);
      if (repair) {
        writeFileSync(join(dir, "repair-prompt.md"), repairPrompt(reply, repair, saved.brief));
        writeFileSync(join(dir, "repair-system.md"), REPAIR_SYSTEM);
      }
    }
    return 2;
  }
  process.stdout.write(`${JSON.stringify(outcome.findings, null, 2)}\n`);
  return outcome.blocking > 0 ? 1 : 0;
}

async function record(values: Record<string, string | undefined>, root: string): Promise<number> {
  if (!values.brief || !values.findings) throw new UsageError("record needs --brief and --findings");
  const saved = JSON.parse(readFileSync(resolve(values.brief), "utf8")) as { risk: RiskResult };
  const findings: unknown = JSON.parse(readFileSync(resolve(values.findings), "utf8"));
  let store;
  try {
    refuseFileStoreInCi(values.store);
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
      brief: { type: "string" },
      reply: { type: "string" },
      markdown: { type: "string" },
      "rejected-dir": { type: "string" },
      "repair-of": { type: "string" },
      "saved-at": { type: "string" },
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
  if (command === "prompt") process.exitCode = await prompt(values, root);
  else if (command === "parse") process.exitCode = parse(values);
  else if (command === "record") process.exitCode = await record(values, root);
  else throw new UsageError(command ? `unknown command: ${command}` : "missing command");
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${err instanceof UsageError ? `${HELP}\n` : ""}`);
  process.exitCode = 2;
}
