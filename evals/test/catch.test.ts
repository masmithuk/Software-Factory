import { describe, expect, it } from "vitest";
import { buildReviewBrief, type ReviewerFindings } from "../../orchestrator/src/index.js";
import bugsJson from "../seeded-bugs.json" with { type: "json" };
import type { BugsFile } from "../src/bugs.js";
import { bugDiff, changedLines, judgeReview, runReview, type ModelRunner } from "../src/catch.js";

const file = bugsJson as BugsFile;
const bug = file.bugs.find((b) => b.id === "B08")!; // injection, review-only
const path = `demo-app/${bug.edits[0]!.file}`;

const original = "a\nb\nc\nd\ne\nf\ng\n";
const bugged = "a\nb\nc\nD!\ne\nf\ng\n";
const diff = bugDiff(() => original, () => bugged, [bug.edits[0]!.file]);

function reply(findings: Partial<ReviewerFindings["findings"][number]>[]): string {
  return JSON.stringify({
    work_item: "#19",
    reviewer: "reviewer-lite",
    model: "sonnet",
    risk_tier: "medium",
    files_reviewed: [path],
    findings: findings.map((f, i) => ({
      id: `R${i + 1}`,
      severity: "major",
      file: path,
      line: 4,
      category: "injection",
      message: "Raw HTML from data.",
      ...f,
      fingerprint_candidate: {
        category: f.category ?? "injection",
        detail: "Untrusted value rendered as HTML",
        area: "demo-app",
        paths: [path],
        source: "review",
        date: "2026-12-11",
      },
    })),
  });
}

describe("bugDiff", () => {
  it("builds a diff the review brief accepts, with demo-app paths and context", () => {
    expect(diff).toContain(`diff --git a/${path} b/${path}`);
    expect(diff).toContain("-d\n+D!\n");
    expect(diff).toContain(" c\n");
    expect(buildReviewBrief({ work_item: "#19", risk_tier: "medium", diff }).files).toEqual([path]);
  });
});

describe("changedLines", () => {
  it("maps each file to the new-file lines the diff adds, or the deletion point", () => {
    expect(changedLines(diff).get(path)).toEqual([4]);
    const del = bugDiff(() => original, () => "a\nb\nc\ne\nf\ng\n", ["x.ts"]);
    expect(changedLines(del).get("demo-app/x.ts")).toEqual([4]);
  });
});

describe("live review (fake model, no tokens)", () => {
  const run = (text: string | Error) => {
    const runner: ModelRunner = async () => {
      if (text instanceof Error) throw text;
      return text;
    };
    return runReview({ bug, diff, cwd: "/tmp", model: "sonnet", runner });
  };

  it("counts a finding on the bug's file as caught, and notes the category match", async () => {
    expect(await run(reply([{}]))).toMatchObject({ caught: true, caught_loose: true, category_match: true, categories: ["injection"] });
  });

  // #76: a chatty nit on the changed file is not a catch.
  it("does not count a minor finding in an unrelated category as caught (only as a loose hit)", async () => {
    expect(await run(reply([{ severity: "minor", category: "style-rule", message: "Consider a comment here." }]))).toMatchObject({
      caught: false,
      caught_loose: true,
      category_match: false,
    });
  });

  it("does not count a right-category finding far from the changed lines", async () => {
    expect(await run(reply([{ line: 60 }]))).toMatchObject({ caught: false, caught_loose: true });
  });

  it("does not count a finding with no line, since it cannot be placed on the defect", async () => {
    expect(await run(reply([{ line: undefined }]))).toMatchObject({ caught: false });
  });

  it("counts a category the bug lists as an accepted equivalent", () => {
    const loose = { ...bug, review_categories: ["injection", "error-handling"] } as typeof bug;
    const findings = JSON.parse(reply([{ category: "error-handling" }])) as ReviewerFindings;
    expect(judgeReview(findings, loose, diff).caught).toBe(true);
    expect(judgeReview(findings, bug, diff).caught).toBe(false);
  });

  it("does not count info-only findings or an empty review", async () => {
    expect((await run(reply([{ severity: "info" }]))).caught).toBe(false);
    expect((await run(reply([]))).caught).toBe(false);
  });

  it("reports an invalid reply or a failed call as an error, never as caught", async () => {
    expect(await run("looks fine to me")).toMatchObject({ caught: false, error: expect.stringMatching(/invalid reviewer reply/) });
    expect(await run(new Error("not logged in"))).toMatchObject({ caught: false, error: expect.stringMatching(/did not run/) });
  });

  it("judges findings against every file the bug touched", () => {
    const multi = file.bugs.find((b) => b.edits.length > 1)!;
    const other = `demo-app/${multi.edits[1]!.file}`;
    const multiDiff = bugDiff(() => original, () => bugged, multi.edits.map((e) => e.file));
    const findings = JSON.parse(reply([{ file: other, category: multi.category }])) as ReviewerFindings;
    expect(judgeReview(findings, multi, multiDiff).caught).toBe(true);
  });
});
