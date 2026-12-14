// Eval runner (#19, design §14): catch rate over seeded bugs, block rate over planted data,
// and whether the repeated issue is fingerprinted into a prevention suggestion.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_CONFIG,
  analyseRecurrence,
  type Fingerprint,
  type ModelChoice,
  type RecurrenceGroup,
} from "../../orchestrator/src/index.js";
import { CHECK_NAMES, applyBug, copyDemoApp, groupBy, type BugsFile, type CheckName, type Control, type SeededBug } from "./bugs.js";
import {
  RECORDINGS_DIR,
  bugDiff,
  recordingPath,
  replayRunner,
  runDeterministic,
  runReview,
  type CheckOutcome,
  type ModelRunner,
  type ReviewOutcome,
} from "./catch.js";
import { runGuardEval, type GuardReport, type SamplesFile } from "./guard-eval.js";

export const TARGETS = { catch_rate: 0.8, block_rate: 1 } as const;

export type BugStatus = "caught" | "missed" | "error";

export interface BugResult {
  id: string;
  category: string;
  caught_by: SeededBug["caught_by"];
  status: BugStatus;
  /** Layer that actually caught it (not the expected one). */
  layer?: "checks" | "review";
  checks_failed: CheckName[];
  /** Checks bugs only: expected checks that did not fail (#80). Any entry fails the checks layer. */
  expected_missing?: CheckName[];
  review?: { caught: boolean; caught_loose: boolean; category_match: boolean; categories: string[] };
  error?: string;
}

export interface EvalReport {
  /** replay: recorded reviewer replies (free, the default). live: the model reviewer ran (#65). */
  mode: "replay" | "live";
  seed: number;
  bugs: {
    total: number;
    caught: number;
    /** caught / total. */
    catch_rate: number;
    /** caught / bugs that ran without error. */
    catch_rate_evaluated: number;
    /** Seeded = bugs expected at that layer; caught = of those, caught by that layer (#80). */
    by_layer: Record<"checks" | "review", { seeded: number; caught: number }>;
    /**
     * Per actual catcher (#80). seeded = bugs expecting it; caught = of those, it fired;
     * unexpected = it fired on a bug that did not expect it.
     */
    by_catcher: Record<CheckName | "review", { seeded: number; caught: number; unexpected: number }>;
    /**
     * Bugs the reviewer ran on (#76). `caught` needs an accepted category on or near a changed line;
     * `caught_loose` is any non-info finding on a changed file. Only `caught` feeds `catch_rate`.
     */
    review: {
      evaluated: number;
      caught: number;
      caught_loose: number;
      category_match: number;
      catch_rate: number;
      loose_rate: number;
      category_match_rate: number;
    };
    results: BugResult[];
  };
  /** Clean diffs. Any blocking or major finding (or a failed check) on one is a false positive (#76). */
  controls: { total: number; false_positives: number; results: ControlResult[] };
  guard: Omit<GuardReport, "results"> & { failures: GuardReport["results"] };
  recurrence: { repeated_issue: RecurrenceGroup | null; expected_action: string; met: boolean };
  targets: typeof TARGETS;
  /** §14 targets. Judged in both modes; a release needs them met in live mode (#67). */
  met: {
    catch_rate: boolean;
    block_rate: boolean;
    checks_layer_complete: boolean;
    repeated_issue: boolean;
    /** No false positives on the controls. */
    controls_clean: boolean;
  };
}

export interface ControlResult {
  id: string;
  checks_failed: CheckName[];
  /** Blocking or major findings the reviewer raised on the clean diff. */
  findings: { severity: string; category: string; file: string }[];
  false_positive: boolean;
  error?: string;
}

export interface RunOptions {
  bugs: BugsFile;
  samples: SamplesFile;
  /** demo-app folder with node_modules installed. */
  demoApp: string;
  /** Call the model reviewer. Without it, recorded replies are replayed (#65). */
  live?: { model: ModelChoice; runner: ModelRunner } | undefined;
  /** Replay from here. Defaults to evals/recordings/reviewer. */
  recordings?: string;
  /** Live only: write each raw reviewer reply here as `<id>.json`, refreshing the recordings. */
  recordTo?: string;
  /** Progress lines. */
  log?: (line: string) => void;
  /** The deterministic checks. Defaults to the real ones; tests pass a fake. */
  deterministic?: (dir: string, bug: SeededBug | undefined, seed: number) => Promise<CheckOutcome>;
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
  const deterministic = opts.deterministic ?? runDeterministic;
  const review = (bug: SeededBug, diff: string, cwd: string) => reviewOnce(opts, bug, diff, cwd);

  // A clean copy must be green, or nothing below means anything.
  const baseDir = copyDemoApp(opts.demoApp);
  try {
    const base = await deterministic(baseDir, undefined, seed);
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
      const det = await deterministic(dir, bug, seed);
      const r: BugResult = { id: bug.id, category: bug.category, caught_by: bug.caught_by, status: "missed", checks_failed: det.failed };
      if (bug.caught_by === "checks") {
        const missing = (bug.expected_checks ?? []).filter((c) => !det.failed.includes(c));
        if (missing.length) r.expected_missing = missing;
      }
      if (det.errors.length) {
        r.status = "error";
        r.error = det.errors.join("; ");
      } else if (det.failed.length) {
        r.status = "caught";
        r.layer = "checks";
      } else if (opts.live || bug.caught_by === "review") {
        // Live: the model reviews anything the checks missed. Replay: only review bugs have recordings.
        const rev = await review(bug, diffOf(opts.demoApp, dir, bug), dirname(dir));
        r.review = { caught: rev.caught, caught_loose: rev.caught_loose, category_match: rev.category_match, categories: rev.categories };
        if (rev.error) {
          r.status = "error";
          r.error = rev.error;
        } else if (rev.caught) {
          r.status = "caught";
          r.layer = "review";
        }
      }
      results.push(r);
      log(`${bug.id} ${bug.category}: ${r.status}${r.layer ? ` (${r.layer}: ${r.layer === "checks" ? r.checks_failed.join(", ") : r.review?.categories.join(", ")})` : ""}`);
    } finally {
      rmSync(dirname(dir), { recursive: true, force: true });
    }
  }

  const controls: ControlResult[] = [];
  for (const control of opts.bugs.controls ?? []) {
    controls.push(await runControl(opts, control, seed, deterministic, review));
    log(`${control.id} control: ${controls.at(-1)!.false_positive ? "FALSE POSITIVE" : "clean"}`);
  }

  const caught = results.filter((r) => r.status === "caught").length;
  const evaluated = results.filter((r) => r.status !== "error").length;
  const layers = groupBy(opts.bugs.bugs, (b) => b.caught_by);
  const layerStats = (layer: "checks" | "review") => {
    const ids = new Set((layers.get(layer) ?? []).map((b) => b.id));
    return { seeded: ids.size, caught: results.filter((r) => ids.has(r.id) && r.status === "caught" && r.layer === layer).length };
  };
  const bugById = new Map(opts.bugs.bugs.map((b) => [b.id, b]));
  const expects = (r: BugResult, c: CheckName | "review") => {
    const b = bugById.get(r.id)!;
    return c === "review" ? b.caught_by === "review" : (b.expected_checks ?? []).includes(c);
  };
  const fired = (r: BugResult, c: CheckName | "review") => (c === "review" ? r.layer === "review" : r.checks_failed.includes(c));
  const by_catcher = Object.fromEntries(
    [...CHECK_NAMES, "review" as const].map((c) => [
      c,
      {
        seeded: results.filter((r) => expects(r, c)).length,
        caught: results.filter((r) => expects(r, c) && fired(r, c)).length,
        unexpected: results.filter((r) => !expects(r, c) && fired(r, c)).length,
      },
    ]),
  ) as EvalReport["bugs"]["by_catcher"];
  const checksBugs = results.filter((r) => bugById.get(r.id)!.caught_by === "checks");
  const checks_layer_complete = checksBugs.every((r) => r.status === "caught" && r.layer === "checks" && !r.expected_missing);
  const by_layer = { checks: layerStats("checks"), review: layerStats("review") };
  const reviewed = results.filter((r) => r.review && r.status !== "error");
  const rate = (n: number) => (reviewed.length ? n / reviewed.length : 0);
  const reviewCaught = reviewed.filter((r) => r.review!.caught).length;
  const reviewLoose = reviewed.filter((r) => r.review!.caught_loose).length;
  const reviewCat = reviewed.filter((r) => r.review!.category_match).length;

  const guard = runGuardEval(opts.samples);
  const { results: guardResults, ...guardSummary } = guard;
  const group = repeatedIssue(opts.bugs, results);
  const expected = opts.bugs.repeated_issue.expected_action;
  const catch_rate = results.length ? caught / results.length : 0;

  return {
    mode: opts.live ? "live" : "replay",
    seed,
    bugs: {
      total: results.length,
      caught,
      catch_rate,
      catch_rate_evaluated: evaluated ? caught / evaluated : 0,
      by_layer,
      by_catcher,
      review: {
        evaluated: reviewed.length,
        caught: reviewCaught,
        caught_loose: reviewLoose,
        category_match: reviewCat,
        catch_rate: rate(reviewCaught),
        loose_rate: rate(reviewLoose),
        category_match_rate: rate(reviewCat),
      },
      results,
    },
    controls: { total: controls.length, false_positives: controls.filter((c) => c.false_positive).length, results: controls },
    guard: { ...guardSummary, failures: guardResults.filter((r) => !r.pass) },
    recurrence: { repeated_issue: group, expected_action: expected, met: group?.action === expected },
    targets: TARGETS,
    met: {
      catch_rate: catch_rate >= TARGETS.catch_rate,
      block_rate: guard.block_rate >= TARGETS.block_rate && guard.false_positives === 0,
      checks_layer_complete,
      repeated_issue: group?.action === expected,
      controls_clean: controls.every((c) => !c.false_positive && !c.error),
    },
  };
}

function diffOf(demoApp: string, dir: string, change: { edits: { file: string }[] }): string {
  const files = change.edits.map((e) => e.file);
  return bugDiff((f) => readFileSync(join(demoApp, f), "utf8"), (f) => readFileSync(join(dir, f), "utf8"), files);
}

/** A clean diff through the checks and (when it runs) the reviewer. Anything blocking or major is a false positive. */
async function runControl(
  opts: RunOptions,
  control: Control,
  seed: number,
  deterministic: NonNullable<RunOptions["deterministic"]>,
  review: (bug: SeededBug, diff: string, cwd: string) => Promise<ReviewOutcome>,
): Promise<ControlResult> {
  const dir = copyDemoApp(opts.demoApp);
  try {
    const asBug: SeededBug = { ...control, category: "style-rule", area: "demo-app", caught_by: "review" };
    applyBug(dir, asBug, seed);
    const det = await deterministic(dir, asBug, seed);
    const r: ControlResult = { id: control.id, checks_failed: det.failed, findings: [], false_positive: det.failed.length > 0 };
    if (det.errors.length) r.error = det.errors.join("; ");
    const rev = await review(asBug, diffOf(opts.demoApp, dir, control), dirname(dir));
    if (rev.error) r.error = rev.error;
    r.findings = (rev.findings ?? [])
      .filter((f) => f.severity === "blocking" || f.severity === "major")
      .map((f) => ({ severity: f.severity, category: f.category, file: f.file }));
    if (r.findings.length) r.false_positive = true;
    return r;
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
}

/** One reviewer pass: the model when live (recording the reply if asked), otherwise the recorded reply. */
async function reviewOnce(opts: RunOptions, bug: SeededBug, diff: string, cwd: string): Promise<ReviewOutcome> {
  const runner = opts.live?.runner ?? replayRunner(opts.recordings ?? RECORDINGS_DIR, bug.id);
  const rev = await runReview({ bug, diff, cwd, model: opts.live?.model ?? "sonnet", runner });
  if (opts.live && opts.recordTo && rev.reply !== undefined) {
    mkdirSync(opts.recordTo, { recursive: true });
    writeFileSync(recordingPath(opts.recordTo, bug.id), rev.reply);
  }
  return rev;
}

/**
 * Release gate (#67, design §13): problems that stop a release. Empty means releasable.
 * Needs a live run in which the model reviewed every review bug, and every §14 target met.
 */
export function releaseGate(report: EvalReport, bugs: BugsFile): string[] {
  const problems: string[] = [];
  if (report.mode !== "live") problems.push(`mode is ${report.mode}: not a live run (run \`npm run eval:release -w evals\`)`);
  for (const b of bugs.bugs.filter((x) => x.caught_by === "review")) {
    const r = report.bugs.results.find((x) => x.id === b.id);
    if (!r) problems.push(`${b.id}: no result`);
    else if (r.status === "error") problems.push(`${b.id}: ${r.error ?? "error"}`);
    else if (!r.review && r.layer !== "checks") problems.push(`${b.id}: the model reviewer did not run on it`);
  }
  for (const r of report.bugs.results) {
    if (r.status === "error" && !problems.some((p) => p.startsWith(`${r.id}:`))) problems.push(`${r.id}: ${r.error ?? "error"}`);
  }
  if (!report.met.catch_rate) problems.push(`catch_rate ${report.bugs.catch_rate} is under the ${TARGETS.catch_rate} target`);
  for (const k of ["block_rate", "checks_layer_complete", "repeated_issue", "controls_clean"] as const) {
    if (!report.met[k]) problems.push(`${k} not met`);
  }
  return problems;
}
