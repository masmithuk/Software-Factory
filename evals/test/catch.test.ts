import { describe, expect, it } from "vitest";
import { buildReviewBrief, type ReviewerFindings } from "../../orchestrator/src/index.js";
import bugsJson from "../seeded-bugs.json" with { type: "json" };
import type { BugsFile } from "../src/bugs.js";
import { bugDiff, judgeReview, runReview, type ModelRunner } from "../src/catch.js";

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

describe("live review (fake model, no tokens)", () => {
  const run = (text: string | Error) => {
    const runner: ModelRunner = async () => {
      if (text instanceof Error) throw text;
      return text;
    };
    return runReview({ bug, diff, cwd: "/tmp", model: "sonnet", runner });
  };

  it("counts a finding on the bug's file as caught, and notes the category match", async () => {
    expect(await run(reply([{}]))).toEqual({ caught: true, category_match: true, categories: ["injection"] });
  });

  it("counts a finding with another category as caught, without a category match", async () => {
    expect(await run(reply([{ category: "style-rule" }]))).toMatchObject({ caught: true, category_match: false });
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
    const findings = JSON.parse(reply([{ file: other, category: multi.category }])) as ReviewerFindings;
    expect(judgeReview(findings, multi).caught).toBe(true);
  });
});
