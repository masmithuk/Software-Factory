// Recorded reviewer replies (#65): the free default run replays them through the real
// prompt → parse → judge path, so a reviewer/contract change that breaks parsing or matching fails here.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import samples from "../data-samples.json" with { type: "json" };
import bugsJson from "../seeded-bugs.json" with { type: "json" };
import { fillPlaceholders, type BugsFile, type SeededBug } from "../src/bugs.js";
import { RECORDINGS_DIR, bugDiff, recordingPath, replayRunner, runReview } from "../src/catch.js";
import type { SamplesFile } from "../src/guard-eval.js";
import { runEvals } from "../src/runner.js";

const here = dirname(fileURLToPath(import.meta.url));
const demoApp = join(here, "..", "..", "demo-app");
const file = bugsJson as BugsFile;
const SEED = (samples as SamplesFile).seed;
const reviewBugs = file.bugs.filter((b) => b.caught_by === "review");

/** The bug's diff, built in memory from demo-app's source (no copy, no node_modules). */
function diffFor(change: { id: string; edits: SeededBug["edits"] }): string {
  const after = new Map<string, string>();
  for (const e of change.edits) {
    const text = after.get(e.file) ?? readFileSync(join(demoApp, e.file), "utf8");
    after.set(e.file, text.replace(e.find, () => fillPlaceholders(e.replace, SEED, change.id)));
  }
  return bugDiff((f) => readFileSync(join(demoApp, f), "utf8"), (f) => after.get(f)!, change.edits.map((e) => e.file));
}

const asBug = (c: { id: string; title: string; edits: SeededBug["edits"] }): SeededBug => ({ ...c, category: "style-rule", area: "demo-app", caught_by: "review" });

describe("recorded reviewer replies", () => {
  it.each(reviewBugs.map((b) => [b.id, b] as const))("%s has a recording that replays as caught", async (_id, bug) => {
    expect(existsSync(recordingPath(RECORDINGS_DIR, bug.id)), `missing ${recordingPath(RECORDINGS_DIR, bug.id)}`).toBe(true);
    const out = await runReview({ bug, diff: diffFor(bug), cwd: demoApp, model: "sonnet", runner: replayRunner(RECORDINGS_DIR, bug.id) });
    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ caught: true, category_match: true });
  });

  it.each((file.controls ?? []).map((c) => [c.id, c] as const))("control %s has a recording with nothing blocking or major", async (_id, c) => {
    const out = await runReview({ bug: asBug(c), diff: diffFor(c), cwd: demoApp, model: "sonnet", runner: replayRunner(RECORDINGS_DIR, c.id) });
    expect(out.error).toBeUndefined();
    expect((out.findings ?? []).filter((f) => f.severity === "blocking" || f.severity === "major")).toEqual([]);
  });

  it("a missing recording is an error, never a pass", async () => {
    const bug = reviewBugs[0]!;
    const out = await runReview({ bug, diff: diffFor(bug), cwd: demoApp, model: "sonnet", runner: replayRunner("/nonexistent", bug.id) });
    expect(out).toMatchObject({ caught: false, error: expect.stringMatching(/no recorded reviewer reply/) });
  });
});

describe("default run (#65)", () => {
  const checks = async (_d: string, bug: SeededBug | undefined) => ({ failed: bug?.caught_by === "checks" ? [...(bug.expected_checks ?? [])] : [], errors: [] });

  it("replays the reviewer for review bugs and judges the catch rate against the target", async () => {
    const report = await runEvals({ bugs: file, samples: samples as SamplesFile, demoApp, deterministic: checks });
    expect(report.mode).toBe("replay");
    expect(report.bugs.results.filter((r) => r.status === "error")).toEqual([]);
    for (const b of reviewBugs) expect(report.bugs.results.find((r) => r.id === b.id)?.review?.caught, b.id).toBe(true);
    expect(report.bugs.by_layer.review).toEqual({ seeded: reviewBugs.length, caught: reviewBugs.length });
    expect(report.met.catch_rate).toBe(true);
    expect(report.met.controls_clean).toBe(true);
  });

  it("live runs refresh the recordings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eval-record-"));
    try {
      const replay = (id: string) => readFileSync(recordingPath(RECORDINGS_DIR, id), "utf8");
      let calls = 0;
      await runEvals({
        bugs: { ...file, bugs: reviewBugs.slice(0, 1), controls: [] },
        samples: samples as SamplesFile,
        demoApp,
        deterministic: checks,
        live: { model: "sonnet", runner: async () => (calls++, replay(reviewBugs[0]!.id)) },
        recordTo: dir,
      });
      expect(calls).toBe(1);
      expect(readFileSync(recordingPath(dir, reviewBugs[0]!.id), "utf8")).toBe(replay(reviewBugs[0]!.id));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
