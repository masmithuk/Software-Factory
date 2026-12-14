// Runner logic with the demo-app checks and the model faked (free, fast). All data is synthetic.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import samples from "../data-samples.json" with { type: "json" };
import bugsJson from "../seeded-bugs.json" with { type: "json" };
import type { BugsFile, CheckName, SeededBug } from "../src/bugs.js";
import type { CheckOutcome, ModelRunner } from "../src/catch.js";
import type { SamplesFile } from "../src/guard-eval.js";
import { runEvals, type RunOptions } from "../src/runner.js";

const here = dirname(fileURLToPath(import.meta.url));
const demoApp = join(here, "..", "..", "demo-app");
const file = bugsJson as BugsFile;

/** Fake checks: each checks bug trips exactly its expected checks, unless `override` says otherwise. */
function fakeChecks(override: Record<string, CheckName[]> = {}): NonNullable<RunOptions["deterministic"]> {
  return async (_dir: string, bug: SeededBug | undefined): Promise<CheckOutcome> => {
    if (!bug) return { failed: [], errors: [] };
    if (bug.id in override) return { failed: override[bug.id]!, errors: [] };
    return { failed: bug.caught_by === "checks" ? [...(bug.expected_checks ?? [])] : [], errors: [] };
  };
}

/** A fake reviewer that leaves one finding of the given shape on the first changed file of every diff. */
function nitter(severity: "minor" | "major", category = "style-rule"): ModelRunner {
  return async ({ prompt }) => {
    // files_reviewed must cover the whole brief (#68); the nit goes on the first file.
    const files = [...prompt.matchAll(/^- (demo-app\/\S+)$/gm)].map((m) => m[1]!);
    const path = files[0]!;
    return JSON.stringify({
      work_item: "#19",
      reviewer: "reviewer-lite",
      model: "sonnet",
      risk_tier: "medium",
      files_reviewed: files,
      findings: [
        {
          id: "R1",
          severity,
          file: path,
          line: 1,
          category,
          message: "Consider adding a comment here.",
          fingerprint_candidate: { category, detail: "General nit", area: "demo-app", paths: [path], source: "review", date: "2026-12-14" },
        },
      ],
    });
  };
}

const base = (over: Partial<RunOptions>): RunOptions => ({
  bugs: file,
  samples: samples as SamplesFile,
  demoApp,
  deterministic: fakeChecks(),
  ...over,
});

describe("review judging in the report (#76)", () => {
  it("a reviewer that only nits every file catches no review bug, and the loose rate shows it", async () => {
    const report = await runEvals(base({ live: { model: "sonnet", runner: nitter("minor") } }));
    const reviewBugs = file.bugs.filter((b) => b.caught_by === "review").length;
    expect(report.bugs.by_layer.review.caught).toBe(0);
    expect(report.bugs.review).toMatchObject({ evaluated: reviewBugs, caught: 0, caught_loose: reviewBugs, catch_rate: 0, loose_rate: 1 });
    expect(report.met.catch_rate).toBe(false);
  });

  it("has at least one clean-diff control, and counts a major finding on it as a false positive", async () => {
    expect(file.controls?.length).toBeGreaterThan(0);
    const report = await runEvals(base({ live: { model: "sonnet", runner: nitter("major") } }));
    expect(report.controls.total).toBe(file.controls!.length);
    expect(report.controls.false_positives).toBe(file.controls!.length);
    expect(report.met.controls_clean).toBe(false);
  });

  it("a minor finding on a control is not a false positive", async () => {
    const report = await runEvals(base({ live: { model: "sonnet", runner: nitter("minor") } }));
    expect(report.controls.false_positives).toBe(0);
    expect(report.met.controls_clean).toBe(true);
  });
});

describe("catch attribution (#80)", () => {
  it("a review bug that trips a check is not credited to the reviewer", async () => {
    const report = await runEvals(base({ deterministic: fakeChecks({ B04: ["types"] }) }));
    const b04 = report.bugs.results.find((r) => r.id === "B04")!;
    expect(b04).toMatchObject({ status: "caught", layer: "checks", checks_failed: ["types"] });
    expect(b04.review).toBeUndefined();
    const reviewBugs = file.bugs.filter((b) => b.caught_by === "review").length;
    expect(report.bugs.by_layer.review).toEqual({ seeded: reviewBugs, caught: reviewBugs - 1 });
    expect(report.bugs.by_catcher.types.unexpected).toBe(1);
  });

  it("a checks bug caught by a different check than expected fails the checks layer", async () => {
    const report = await runEvals(base({ deterministic: fakeChecks({ B13: ["types"] }) }));
    const b13 = report.bugs.results.find((r) => r.id === "B13")!;
    expect(b13.status).toBe("caught");
    expect(b13.expected_missing).toEqual(["data-guard"]);
    expect(report.bugs.by_catcher["data-guard"]).toMatchObject({ seeded: 1, caught: 0 });
    expect(report.met.checks_layer_complete).toBe(false);
  });

  it("reports caught/seeded for each catcher", async () => {
    const report = await runEvals(base({}));
    const expected = (c: CheckName) => file.bugs.filter((b) => b.expected_checks?.includes(c)).length;
    for (const c of ["types", "unit-tests", "data-guard", "secret-guard"] as const) {
      expect(report.bugs.by_catcher[c], c).toEqual({ seeded: expected(c), caught: expected(c), unexpected: 0 });
    }
    expect(report.bugs.by_catcher.review.seeded).toBe(file.bugs.filter((b) => b.caught_by === "review").length);
    expect(report.met.checks_layer_complete).toBe(true);
  });
});
