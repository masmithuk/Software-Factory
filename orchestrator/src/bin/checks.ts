// Deterministic checks stage (#8):
//   npm run checks -w orchestrator -- --work-item '#8' [--revision <sha>] [--only lint,types] [--part trusted|untrusted]
//                                     [--config <file>] [repoRoot]
// Prints check-results JSON (the #4 contract) for the orchestrator's `checks_done` event.
// --config: read settings from this file instead of <repoRoot>/.factory/config.yml. CI passes
// the base branch's copy so the PR under test can't switch its own checks off (#66).
// --only never drops the secret scan, and a required check left out makes the run not green (#69).
// --part: run one half of the checks (ADR 0015). `trusted` (secret scan, SAST, audit) never runs the
// PR's code; `untrusted` (lint, types, tests, build, a11y) does. CI runs them in separate jobs.
//
//   ... --merge-trusted <file> --merge-untrusted <file> --work-item '#8' --revision <sha> --config <file>
// Puts the two halves back together, taking each kind only from the half allowed to report it, and
// prints the merged check-results. A half that is missing or can't be trusted makes its kinds `error`.
//
// Exit 0: all required checks passed. Exit 1: a check failed, errored or was left out. Exit 2: bad usage.
// Reports only; changes no work-item state.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CHECK_KINDS,
  checksGreen,
  mergeCheckResults,
  missingRequiredChecks,
  partOf,
  runChecks,
  type CheckPart,
  type StageCheckKind,
} from "../checks.js";
import { loadConfig, loadConfigFile } from "../config.js";
import type { CheckResults, WorkItemId } from "../contracts.js";

function usage(message: string): never {
  process.stderr.write(
    `${message}\nusage: checks --work-item '#<n>' [--revision <sha>] [--only <kind,...>] [--part trusted|untrusted] [--config <file>] [repoRoot]\n` +
      "       checks --merge-trusted <file> --merge-untrusted <file> --work-item '#<n>' --revision <sha> --config <file>\n",
  );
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
      config: { type: "string" },
      part: { type: "string" },
      "merge-trusted": { type: "string" },
      "merge-untrusted": { type: "string" },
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
const part = args.values.part;
if (part !== undefined && part !== "trusted" && part !== "untrusted") usage("--part must be trusted or untrusted");

/** A results file, or undefined if it is missing or not JSON: the merge treats both as no results. */
function readResults(file: string): unknown {
  try {
    return JSON.parse(readFileSync(resolve(file), "utf8"));
  } catch {
    return undefined;
  }
}

try {
  const merging = args.values["merge-trusted"] !== undefined || args.values["merge-untrusted"] !== undefined;
  if (merging) {
    const { revision, config: configFile } = args.values;
    if (!args.values["merge-trusted"] || !args.values["merge-untrusted"]) usage("merging needs --merge-trusted and --merge-untrusted");
    if (!revision || !configFile) usage("merging needs --revision and --config (the base branch's config)");
    const config = await loadConfigFile(resolve(configFile));
    const merged = mergeCheckResults({
      trusted: readResults(args.values["merge-trusted"]),
      untrusted: readResults(args.values["merge-untrusted"]),
      work_item: workItem as WorkItemId,
      revision,
    });
    process.stdout.write(`${JSON.stringify(merged, null, 2)}\n`);
    process.exitCode = checksGreen(merged, config) ? 0 : 1;
  } else {
    const revision =
      args.values.revision ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const config = args.values.config ? await loadConfigFile(resolve(args.values.config)) : await loadConfig(root);
    const results = await runChecks({
      work_item: workItem as WorkItemId,
      revision,
      cwd: root,
      config,
      ...(only ? { only } : {}),
      ...(part ? { part: part as CheckPart } : {}),
    });
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
    process.exitCode = (part ? partGreen(results, config, part as CheckPart) : checksGreen(results, config)) ? 0 : 1;
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 2;
}

/** Green for one half: its checks passed or were skipped, and none of its required kinds is missing. */
function partGreen(results: CheckResults, config: Parameters<typeof checksGreen>[1], p: CheckPart): boolean {
  return (
    results.checks.every((c) => c.status === "pass" || c.status === "skipped") &&
    missingRequiredChecks(results, config).filter((k) => partOf(k) === p).length === 0
  );
}
