// Release gate (#67, design §13–14): a release needs a live eval that meets every target.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import samples from "../data-samples.json" with { type: "json" };
import bugsJson from "../seeded-bugs.json" with { type: "json" };
import type { BugsFile, SeededBug } from "../src/bugs.js";
import { RECORDINGS_DIR, recordingPath } from "../src/catch.js";
import type { SamplesFile } from "../src/guard-eval.js";
import { releaseGate, runEvals, type EvalReport } from "../src/runner.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const demoApp = join(root, "demo-app");
const file = bugsJson as BugsFile;
const checks = async (_d: string, bug: SeededBug | undefined) => ({ failed: bug?.caught_by === "checks" ? [...(bug.expected_checks ?? [])] : [], errors: [] });
const replayAsLive = async ({ prompt }: { prompt: string }) => {
  // The fake "model" answers from the recordings, keyed by the changed file list in the prompt.
  const files = [...prompt.matchAll(/^- (demo-app\/\S+)$/gm)].map((m) => m[1]).join(",");
  for (const id of [...file.bugs.map((b) => b.id), ...(file.controls ?? []).map((c) => c.id)]) {
    try {
      const rec = readFileSync(recordingPath(RECORDINGS_DIR, id), "utf8");
      if ((JSON.parse(rec) as { files_reviewed: string[] }).files_reviewed.join(",") === files && prompt.includes(expectedLine(id))) return rec;
    } catch {
      /* no recording for this id */
    }
  }
  throw new Error("no answer");
};
const expectedLine = (id: string) => {
  const b = [...file.bugs, ...(file.controls ?? [])].find((x) => x.id === id)!;
  return b.edits[b.edits.length - 1]!.replace.split("\n").find((l) => l.trim())!.trim();
};
const run = (live: boolean) =>
  runEvals({ bugs: file, samples: samples as SamplesFile, demoApp, deterministic: checks, live: live ? { model: "sonnet", runner: replayAsLive } : undefined });

describe("releaseGate", () => {
  it("refuses a replay run, even one that meets every target", async () => {
    const report = await run(false);
    expect(report.met.catch_rate).toBe(true);
    expect(releaseGate(report, file)).toContainEqual(expect.stringMatching(/not a live run/));
  });

  it("passes a live run where the model reviewed every review bug and every target is met", async () => {
    expect(releaseGate(await run(true), file)).toEqual([]);
  });

  it("refuses a live run where a review bug was not reviewed by the model", async () => {
    const report = await run(true);
    const broken: EvalReport = structuredClone(report);
    const b = broken.bugs.results.find((r) => r.id === "B08")!;
    delete b.review;
    b.status = "error";
    b.error = "reviewer did not run";
    expect(releaseGate(broken, file)).toContainEqual(expect.stringMatching(/B08/));
  });

  it("refuses a live run under the catch-rate target", async () => {
    const report = structuredClone(await run(true));
    report.bugs.catch_rate = 0.5;
    report.met.catch_rate = false;
    expect(releaseGate(report, file)).toContainEqual(expect.stringMatching(/catch_rate/));
  });
});

describe("release workflow", () => {
  const read = (p: string) => readFileSync(join(root, p), "utf8");

  // Trigger, tagging and pinning: orchestrator/test/release-workflow.test.ts (#118).
  it("runs the live release eval, and tags and releases only after it passes", () => {
    const wf = read(".github/workflows/release.yml");
    expect(wf).toContain("npm run eval:release -w evals");
    expect(wf).toMatch(/needs: \[preflight, release-eval\]/);
    expect(wf).toMatch(/gh release create[^\n]*evals-latest\.json/);
  });

  it("eval:release forces live mode and the gate", () => {
    const pkg = JSON.parse(read("evals/package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["eval:release"]).toMatch(/EVAL_LIVE=1/);
    expect(pkg.scripts["eval:release"]).toMatch(/EVAL_RELEASE=1/);
  });

  it("CI runs the full (replayed, free) eval on every PR", () => {
    expect(read(".github/workflows/ci.yml")).toContain("npm run eval -w evals");
  });
});
