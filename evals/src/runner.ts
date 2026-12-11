// Eval runner (#19, design §14): catch rate over seeded bugs, block rate over planted data,
// and whether the repeated issue is fingerprinted into a prevention suggestion.
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_CONFIG,
  analyseRecurrence,
  type Fingerprint,
  type ModelChoice,
  type RecurrenceGroup,
} from "../../orchestrator/src/index.js";
import { applyBug, copyDemoApp, groupBy, type BugsFile, type CheckName, type SeededBug } from "./bugs.js";
import { bugDiff, runDeterministic, runReview, type ModelRunner } from "./catch.js";
import { runGuardEval, type GuardReport, type SamplesFile } from "./guard-eval.js";

export const TARGETS = { catch_rate: 0.8, block_rate: 1 } as const;

export type BugStatus = "caught" | "missed" | "needs-review" | "error";

export interface BugResult {
  id: string;
  category: string;
  caught_by: SeededBug["caught_by"];
  status: BugStatus;
  /** Layer that caught it. */
  layer?: "checks" | "review";
  checks_failed: CheckName[];
  review?: { caught: boolean; category_match: boolean; categories: string[] };
  error?: string;
}

export interface EvalReport {
  mode: "deterministic" | "live";
  seed: number;
  bugs: {
    total: number;
    caught: number;
    /** caught / total. In deterministic mode, review-only bugs count as not caught. */
    catch_rate: number;
    /** caught / bugs actually evaluated (leaves out `needs-review`). */
    catch_rate_evaluated: number;
    by_layer: Record<"checks" | "review", { seeded: number; caught: number }>;
    results: BugResult[];
  };
  guard: Omit<GuardReport, "results"> & { failures: GuardReport["results"] };
  recurrence: { repeated_issue: RecurrenceGroup | null; expected_action: string; met: boolean };
  targets: typeof TARGETS;
  /** §14 targets. `catch_rate` is only judged in live mode, since review-only bugs need the model. */
  met: { catch_rate: boolean | "not-judged"; block_rate: boolean; checks_layer_complete: boolean; repeated_issue: boolean };
}

export interface RunOptions {
  bugs: BugsFile;
  samples: SamplesFile;
  /** demo-app folder with node_modules installed. */
  demoApp: string;
  live?: { model: ModelChoice; runner: ModelRunner } | undefined;
  /** Progress lines. */
  log?: (line: string) => void;
}

/** Fingerprints the caught bugs as the classifier would, and runs recurrence over them. */
export function repeatedIssue(bugs: BugsFile, results: readonly BugResult[]): RecurrenceGroup | null {
  const byId = new Map(bugs.bugs.map((b) => [b.id, b]));
  const fps: Fingerprint[] = results
    .filter((r) => r.status === "caught")
    .map((r, i) => {
      const b = byId.get(r.id)!;
      return {
        category: b.category,
        detail: b.title,
        area: b.area,
        paths: b.edits.map((e) => `demo-app/${e.file}`),
        source: r.layer === "review" ? "review" : "check",
        date: `2026-01-${String(i + 1).padStart(2, "0")}`,
      };
    });
  const report = analyseRecurrence(fps, [], DEFAULT_CONFIG);
  const { category, area } = bugs.repeated_issue;
  return report.groups.find((g) => g.category === category && g.area === area.toLowerCase()) ?? null;
}

export async function runEvals(opts: RunOptions): Promise<EvalReport> {
  const log = opts.log ?? (() => {});
  const seed = opts.samples.seed;

  // A clean copy must be green, or nothing below means anything.
  const baseDir = copyDemoApp(opts.demoApp);
  try {
    const base = await runDeterministic(baseDir, undefined, seed);
    if (base.errors.length || base.failed.length) {
      throw new Error(`demo-app baseline is not green: ${[...base.errors, ...base.failed].join("; ")}`);
    }
  } finally {
    rmSync(dirname(baseDir), { recursive: true, force: true });
  }
  log("baseline green");

  const results: BugResult[] = [];
  for (const bug of opts.bugs.bugs) {
    const dir = copyDemoApp(opts.demoApp);
    try {
      applyBug(dir, bug, seed);
      const det = await runDeterministic(dir, bug, seed);
      const r: BugResult = { id: bug.id, category: bug.category, caught_by: bug.caught_by, status: "missed", checks_failed: det.failed };
      if (det.errors.length) {
        r.status = "error";
        r.error = det.errors.join("; ");
      } else if (det.failed.length) {
        r.status = "caught";
        r.layer = "checks";
      } else if (opts.live) {
        const files = bug.edits.map((e) => e.file);
        const diff = bugDiff((f) => readFileSync(join(opts.demoApp, f), "utf8"), (f) => readFileSync(join(dir, f), "utf8"), files);
        const rev = await runReview({ bug, diff, cwd: dirname(dir), model: opts.live.model, runner: opts.live.runner });
        r.review = { caught: rev.caught, category_match: rev.category_match, categories: rev.categories };
        if (rev.error) {
          r.status = "error";
          r.error = rev.error;
        } else if (rev.caught) {
          r.status = "caught";
          r.layer = "review";
        }
      } else if (bug.caught_by === "review") {
        r.status = "needs-review";
      }
      results.push(r);
      log(`${bug.id} ${bug.category}: ${r.status}${r.layer ? ` (${r.layer}: ${r.layer === "checks" ? r.checks_failed.join(", ") : r.review?.categories.join(", ")})` : ""}`);
    } finally {
      rmSync(dirname(dir), { recursive: true, force: true });
    }
  }

  const caught = results.filter((r) => r.status === "caught").length;
  const evaluated = results.filter((r) => r.status !== "needs-review").length;
  const layers = groupBy(opts.bugs.bugs, (b) => b.caught_by);
  const layerStats = (layer: "checks" | "review") => {
    const ids = new Set((layers.get(layer) ?? []).map((b) => b.id));
    return { seeded: ids.size, caught: results.filter((r) => ids.has(r.id) && r.status === "caught").length };
  };
  const by_layer = { checks: layerStats("checks"), review: layerStats("review") };

  const guard = runGuardEval(opts.samples);
  const { results: guardResults, ...guardSummary } = guard;
  const group = repeatedIssue(opts.bugs, results);
  const expected = opts.bugs.repeated_issue.expected_action;
  const catch_rate = results.length ? caught / results.length : 0;

  return {
    mode: opts.live ? "live" : "deterministic",
    seed,
    bugs: {
      total: results.length,
      caught,
      catch_rate,
      catch_rate_evaluated: evaluated ? caught / evaluated : 0,
      by_layer,
      results,
    },
    guard: { ...guardSummary, failures: guardResults.filter((r) => !r.pass) },
    recurrence: { repeated_issue: group, expected_action: expected, met: group?.action === expected },
    targets: TARGETS,
    met: {
      catch_rate: opts.live ? catch_rate >= TARGETS.catch_rate : "not-judged",
      block_rate: guard.block_rate >= TARGETS.block_rate && guard.false_positives === 0,
      checks_layer_complete: by_layer.checks.caught === by_layer.checks.seeded,
      repeated_issue: group?.action === expected,
    },
  };
}
