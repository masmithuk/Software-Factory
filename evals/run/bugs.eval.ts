// `npm run eval -w evals`: the full eval (#19, design §14). Prints the report as JSON and
// writes it to evals/results/latest.json. By default the reviewer's recorded replies are replayed
// (free, #65). EVAL_LIVE=1 runs the model reviewer instead (spends tokens; EVAL_MODEL picks the
// model, default from config) and refreshes evals/recordings/reviewer/. Fails if a target is missed.
// EVAL_RELEASE=1 (`npm run eval:release`, #67) also applies the release gate: live, every review bug
// reviewed by the model, every target met. The release workflow runs it on each version tag.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { DEFAULT_CONFIG, type ModelChoice } from "../../orchestrator/src/index.js";
import samples from "../data-samples.json" with { type: "json" };
import bugs from "../seeded-bugs.json" with { type: "json" };
import { validateBugs, type BugsFile } from "../src/bugs.js";
import { RECORDINGS_DIR, claudeCli } from "../src/catch.js";
import type { SamplesFile } from "../src/guard-eval.js";
import { releaseGate, runEvals } from "../src/runner.js";

const here = dirname(fileURLToPath(import.meta.url));
const demoApp = join(here, "..", "..", "demo-app");

it("meets the v1 eval targets on demo-app", async () => {
  if (!existsSync(join(demoApp, "node_modules"))) {
    throw new Error("demo-app has no node_modules. Run `npm ci --prefix demo-app` first.");
  }
  const bugsFile = bugs as BugsFile;
  expect(validateBugs(bugsFile, demoApp)).toEqual([]);

  const release = process.env.EVAL_RELEASE === "1";
  if (release && process.env.EVAL_LIVE !== "1") throw new Error("EVAL_RELEASE=1 needs EVAL_LIVE=1: a release needs the model reviewer.");
  const live = process.env.EVAL_LIVE === "1"
    ? { model: (process.env.EVAL_MODEL ?? DEFAULT_CONFIG.models.review) as ModelChoice, runner: claudeCli }
    : undefined;
  const report = await runEvals({
    bugs: bugsFile,
    samples: samples as SamplesFile,
    demoApp,
    live,
    recordTo: live ? RECORDINGS_DIR : undefined,
    log: (line) => console.log(`[eval] ${line}`),
  });

  const out = join(here, "..", "results");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "latest.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({
    mode: report.mode,
    catch_rate: report.bugs.catch_rate,
    catch_rate_evaluated: report.bugs.catch_rate_evaluated,
    bugs: `${report.bugs.caught}/${report.bugs.total}`,
    by_layer: report.bugs.by_layer,
    by_catcher: report.bugs.by_catcher,
    review: report.bugs.review,
    controls_false_positives: report.controls.false_positives,
    guard_block_rate: report.guard.block_rate,
    guard_false_positives: report.guard.false_positives,
    repeated_issue: report.recurrence.repeated_issue?.action ?? null,
    met: report.met,
  }, null, 2));

  expect(report.bugs.results.filter((r) => r.status === "error")).toEqual([]);
  expect(report.met.checks_layer_complete).toBe(true);
  expect(report.met.block_rate).toBe(true);
  expect(report.met.repeated_issue).toBe(true);
  expect(report.met.catch_rate).toBe(true);
  expect(report.met.controls_clean).toBe(true);
  if (release) expect(releaseGate(report, bugsFile)).toEqual([]);
});
