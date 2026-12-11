// How a seeded bug gets caught (#19). Two layers, as in the PR loop (design §5):
//  - checks: deterministic and free. Types and unit tests via the orchestrator's checks stage,
//    plus the factory's write hooks (data guard, secret guard) on the text the bug adds.
//  - review: the Lite model reviewer. Opt-in (EVAL_LIVE=1) because it spends tokens.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_CHECKS,
  buildReviewBrief,
  parseReviewerOutput,
  renderReviewPrompt,
  runChecks,
  type CheckResults,
  type ChecksConfig,
  type ModelChoice,
  type ReviewerFindings,
} from "../../orchestrator/src/index.js";
import { scanText } from "../../plugins/factory-core/hooks/data-guard/src/detectors.js";
import { findSecrets } from "../../plugins/factory-core/hooks/core-safety/src/secrets.js";
import { addedText, type CheckName, type SeededBug } from "./bugs.js";

const off = (c: ChecksConfig["run"][keyof ChecksConfig["run"]]) => ({ ...c, enabled: false });

/**
 * demo-app's checks: types and unit tests (it has no linter, and `next build` is too slow to run
 * per bug). Vitest 5 writes its JSON report to a file, and `/dev/stdout` fails when stdout is a
 * socket (as under child_process), so the report goes to a file in the copy and is printed.
 */
export const DEMO_APP_CHECKS: ChecksConfig = {
  ...DEFAULT_CHECKS,
  timeout_seconds: 300,
  run: {
    ...(Object.fromEntries(Object.entries(DEFAULT_CHECKS.run).map(([k, c]) => [k, off(c)])) as ChecksConfig["run"]),
    types: { enabled: true, command: "npx --no-install tsc --noEmit --pretty false", format: "tsc" },
    "unit-tests": {
      enabled: true,
      command:
        "npx --no-install vitest run --reporter=json --outputFile.json=.vitest-report.json >/dev/null 2>&1; " +
        "s=$?; cat .vitest-report.json 2>/dev/null; exit $s",
      format: "vitest",
    },
  },
};

export interface CheckOutcome {
  /** Checks that failed: the bug was caught by these. */
  failed: CheckName[];
  /** Checks that could not run. Any error makes the result unusable. */
  errors: string[];
}

/** Runs the deterministic checks in `dir` (a demo-app copy). `bug` adds the write-hook scans. */
export async function runDeterministic(dir: string, bug: SeededBug | undefined, seed: number): Promise<CheckOutcome> {
  const results: CheckResults = await runChecks({
    work_item: "#19",
    revision: "0000000",
    cwd: dir,
    config: { checks: DEMO_APP_CHECKS },
  });
  const failed: CheckName[] = [];
  const errors: string[] = [];
  for (const c of results.checks) {
    if (c.kind !== "types" && c.kind !== "unit-tests") continue;
    if (c.status === "fail") failed.push(c.kind);
    if (c.status === "error") errors.push(`${c.kind}: ${c.summary}`);
  }
  if (bug) {
    const text = addedText(bug, seed);
    if (scanText(text).length) failed.push("data-guard");
    if (findSecrets(text).length) failed.push("secret-guard");
  }
  return { failed, errors };
}

// ---- live review -------------------------------------------------------------

export type ModelRunner = (call: { model: ModelChoice; system: string; prompt: string; cwd: string }) => Promise<string>;

/** Calls the reviewer through the Claude Code CLI, so it uses whatever login is present. Read-only tools. */
export const claudeCli: ModelRunner = ({ model, system, prompt, cwd }) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      "claude",
      ["-p", "--model", model, "--system-prompt", system, "--tools", "Read,Grep,Glob", "--output-format", "text"],
      { cwd, timeout: 10 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
    child.stdin?.end(prompt);
  });

const REPO = join(dirname(new URL(import.meta.url).pathname), "..", "..");

function reviewerSystemPrompt(): string {
  const text = readFileSync(join(REPO, "plugins/factory-core/agents/reviewer.md"), "utf8");
  return text.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
}

/** A unified diff of the bug against the original files, with `demo-app/...` paths. */
export function bugDiff(original: (file: string) => string, bugged: (file: string) => string, files: readonly string[]): string {
  const out: string[] = [];
  for (const file of [...new Set(files)]) {
    const a = original(file).split("\n");
    const b = bugged(file).split("\n");
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length - 1;
    let endB = b.length - 1;
    while (endA >= start && endB >= start && a[endA] === b[endB]) {
      endA--;
      endB--;
    }
    const ctxFrom = Math.max(0, start - 3);
    const ctxToA = Math.min(a.length - 1, endA + 3);
    const ctxToB = Math.min(b.length - 1, endB + 3);
    const path = `demo-app/${file}`;
    out.push(`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`);
    out.push(`@@ -${ctxFrom + 1},${ctxToA - ctxFrom + 1} +${ctxFrom + 1},${ctxToB - ctxFrom + 1} @@`);
    for (let i = ctxFrom; i < start; i++) out.push(` ${a[i]}`);
    for (let i = start; i <= endA; i++) out.push(`-${a[i]}`);
    for (let i = start; i <= endB; i++) out.push(`+${b[i]}`);
    for (let i = endA + 1; i <= ctxToA; i++) out.push(` ${a[i]}`);
  }
  return `${out.join("\n")}\n`;
}

export interface ReviewOutcome {
  caught: boolean;
  /** A finding used the bug's own category. */
  category_match: boolean;
  categories: string[];
  error?: string;
}

/** Judges a reviewer reply: caught if any non-info finding lands on a file the bug changed. */
export function judgeReview(findings: ReviewerFindings, bug: SeededBug): ReviewOutcome {
  const files = new Set(bug.edits.map((e) => `demo-app/${e.file}`));
  const hits = findings.findings.filter((f) => f.severity !== "info" && files.has(f.file));
  return {
    caught: hits.length > 0,
    category_match: hits.some((f) => f.category === bug.category),
    categories: [...new Set(hits.map((f) => f.category))],
  };
}

export async function runReview(opts: {
  bug: SeededBug;
  diff: string;
  /** Repo root of the copy (parent of demo-app/), used as the reviewer's working folder. */
  cwd: string;
  model: ModelChoice;
  runner: ModelRunner;
}): Promise<ReviewOutcome> {
  const brief = buildReviewBrief({ work_item: "#19", risk_tier: "medium", diff: opts.diff });
  const checklist = readFileSync(join(REPO, "plugins/factory-core/skills/review/checklists/medium.md"), "utf8");
  let reply: string;
  try {
    reply = await opts.runner({ model: opts.model, system: reviewerSystemPrompt(), prompt: renderReviewPrompt(brief, checklist), cwd: opts.cwd });
  } catch (e) {
    return { caught: false, category_match: false, categories: [], error: `reviewer did not run: ${(e as Error).message}` };
  }
  const parsed = parseReviewerOutput(reply, brief);
  if (!parsed.ok) return { caught: false, category_match: false, categories: [], error: `invalid reviewer reply: ${parsed.errors.join("; ")}` };
  return judgeReview(parsed.value, opts.bug);
}
