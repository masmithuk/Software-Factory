// Label-triggered CI review (#20). All fixture data is synthetic. No live data.
// Replays the saved #9 Sonnet reply; tests never call a model.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  addedDependencies,
  agentInstructions,
  parseNumstat,
  prepareCiReview,
  replyText,
  summariseReview,
  workItemFromPr,
} from "../src/ci-review.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { buildReviewBrief, CHECKLISTS } from "../src/review.js";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const DIFF = readFileSync(here("./fixtures/review/demo-pr.diff"), "utf8");
const SAVED = readFileSync(here("./fixtures/review/demo-pr.findings.sonnet.json"), "utf8");
const CHECKLIST_DIR = here("../../plugins/factory-core/skills/review/checklists/");
const readChecklist = (f: string) => readFileSync(CHECKLIST_DIR + f, "utf8");
const NUMSTAT = "20\t0\tdemo-app/src/basket.ts\n15\t0\tdemo-app/test/basket.test.ts\n";
// The saved reply is for work item #9 at medium tier.
const brief9 = buildReviewBrief({ work_item: "#9", risk_tier: "medium", diff: DIFF });
const envelope = (result: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, result, ...extra });

describe("parseNumstat", () => {
  it("reads added+removed lines, binary files as 0, renames as the new path", () => {
    const files = parseNumstat("3\t1\tsrc/a.ts\n-\t-\tlogo.png\n2\t2\tsrc/{old => new}/b.ts\n1\t0\tx.md => y.md\n\n");
    expect(files).toEqual([
      { path: "src/a.ts", changed_lines: 4 },
      { path: "logo.png", changed_lines: 0 },
      { path: "src/new/b.ts", changed_lines: 4 },
      { path: "y.md", changed_lines: 1 },
    ]);
  });
});

describe("workItemFromPr", () => {
  it("uses the first closing keyword, else the PR number", () => {
    expect(workItemFromPr("Summary\n\nCloses #20 and refs #3", 61)).toBe("#20");
    expect(workItemFromPr("fixes #7", 61)).toBe("#7");
    expect(workItemFromPr("Related to #20", 61)).toBe("#61");
    expect(workItemFromPr(null, 61)).toBe("#61");
  });
});

describe("addedDependencies", () => {
  it("lists packages new in any dependency field; bad or missing JSON counts as empty", () => {
    const before = JSON.stringify({ dependencies: { a: "1" }, devDependencies: { b: "1" } });
    const after = JSON.stringify({ dependencies: { a: "2", c: "1" }, devDependencies: { b: "1", d: "1" } });
    expect(addedDependencies(before, after)).toEqual(["c", "d"]);
    expect(addedDependencies(undefined, JSON.stringify({ dependencies: { e: "1" } }))).toEqual(["e"]);
    expect(addedDependencies(before, "not json")).toEqual([]);
  });
});

describe("prepareCiReview", () => {
  it("computes the tier, then renders the author-blind prompt with that tier's checklist", () => {
    const p = prepareCiReview({ work_item: "#20", diff: DIFF, numstat: NUMSTAT, config: DEFAULT_CONFIG, readChecklist });
    expect(p.risk.tier).toBe("medium"); // no path rule matches demo-app/src → unknown-path default
    expect(p.brief.files).toEqual(["demo-app/src/basket.ts", "demo-app/test/basket.test.ts"]);
    expect(p.prompt).toMatch(/^work_item: #20\nrisk_tier: medium\n/);
    expect(p.prompt).toContain(readChecklist("medium.md").trim());
    expect(p.prompt).not.toContain(readChecklist("high.md").trim());
  });

  it("uses both checklists at high tier and bumps on a new dependency", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.risk.paths.high = ["demo-app/src/**"];
    const p = prepareCiReview({ work_item: "#20", diff: DIFF, numstat: NUMSTAT, config, readChecklist });
    expect(p.risk.tier).toBe("high");
    for (const f of CHECKLISTS.high) expect(p.prompt).toContain(readChecklist(f).trim());

    config.risk.paths.high = [];
    config.risk.paths.low = ["demo-app/**"];
    const bumped = prepareCiReview({
      work_item: "#20", diff: DIFF, numstat: NUMSTAT, config, readChecklist, added_dependencies: ["left-pad"],
    });
    expect(bumped.risk.base_tier).toBe("low");
    expect(bumped.risk.tier).toBe("medium");
  });

  it("drops commit-message preamble so author reasoning never reaches the reviewer", () => {
    const p = prepareCiReview({
      work_item: "#20", diff: `commit abc\nAuthor: Synthetic Tester\n\n    My plan was...\n\n${DIFF}`,
      numstat: NUMSTAT, config: DEFAULT_CONFIG, readChecklist,
    });
    expect(p.prompt).not.toContain("My plan was");
  });
});

describe("agentInstructions", () => {
  it("strips frontmatter from the reviewer agent file", () => {
    const md = readFileSync(here("../../plugins/factory-core/agents/reviewer.md"), "utf8");
    const text = agentInstructions(md);
    expect(text).not.toMatch(/^---/);
    expect(text).toContain("You are the factory's Lite reviewer.");
  });
});

describe("replyText", () => {
  it("unwraps Claude Code's json envelope, passes raw text through, rejects error runs", () => {
    expect(replyText(envelope("{}"))).toBe("{}");
    expect(replyText(SAVED)).toBe(SAVED);
    expect(() => replyText(envelope("", { is_error: true, subtype: "error_max_turns" }))).toThrow(/error_max_turns/);
  });
});

describe("summariseReview", () => {
  it("summarises the saved reply: blocking count, sorted table, exit-worthy result", () => {
    const out = summariseReview(envelope(SAVED), brief9, "medium");
    if (!out.ok) throw new Error(out.errors.join("; "));
    expect(out.blocking).toBeGreaterThan(0);
    expect(out.needsHuman).toBe(false);
    expect(out.markdown).toContain("risk tier **medium**");
    expect(out.markdown).toMatch(/\| blocking \| `demo-app\/src\/basket\.ts:14` \| null-handling \|/);
    const severities = [...out.markdown.matchAll(/^\| (blocking|major|minor|info) \|/gm)].map((m) => m[1]);
    const order = ["blocking", "major", "minor", "info"];
    expect(severities).toEqual([...severities].sort((a, b) => order.indexOf(a!) - order.indexOf(b!)));
  });

  it("never lowers the tier; high tier asks for the human owner", () => {
    const raised = JSON.parse(SAVED);
    raised.suggest_raise_tier = "high";
    const out = summariseReview(JSON.stringify(raised), brief9, "medium");
    if (!out.ok) throw new Error(out.errors.join("; "));
    expect(out.tier).toBe("high");
    expect(out.needsHuman).toBe(true);
    expect(out.markdown).toContain("human owner must review");

    const lower = summariseReview(SAVED, brief9, "high"); // reply says medium
    expect(lower.ok && lower.tier).toBe("high");
  });

  it("fails closed on a reply that breaks the contract or names files outside the diff", () => {
    const outside = JSON.parse(SAVED);
    outside.findings[0].file = "orchestrator/src/state.ts";
    const out = summariseReview(JSON.stringify(outside), brief9, "medium");
    expect(out.ok).toBe(false);
    expect(out.markdown).toContain("no agent review");
    expect(summariseReview("Looks good to me!", brief9, "medium").ok).toBe(false);
  });

  it("refuses to post a reply that contains a credential-like string", () => {
    const leaky = JSON.parse(SAVED);
    leaky.findings[0].message = "token sk-ant-oat01-SYNTHETICxxxxxxxxxxxx found";
    const out = summariseReview(JSON.stringify(leaky), brief9, "medium");
    expect(out.ok).toBe(false);
    expect(out.markdown).not.toContain("sk-ant-");
  });

  it("escapes pipes and newlines in table cells", () => {
    const r = JSON.parse(SAVED);
    r.findings = [{ ...r.findings[0], severity: "minor", message: "a | b\nc", suggestion: undefined }];
    const out = summariseReview(JSON.stringify(r), brief9, "medium");
    if (!out.ok) throw new Error(out.errors.join("; "));
    expect(out.markdown).toContain("a \\| b c");
    expect(out.blocking).toBe(0);
  });
});

// End to end through the built CLI, on a throwaway synthetic git repo.
describe("review CLI", () => {
  const bin = here("../dist/src/bin/review.js");
  let repo: string;
  const run = (args: string[]) => {
    try {
      return { code: 0, out: execFileSync("node", [bin, ...args], { cwd: repo, encoding: "utf8", stdio: "pipe" }) };
    } catch (e) {
      const err = e as { status: number; stdout: string; stderr: string };
      return { code: err.status, out: err.stdout + err.stderr };
    }
  };

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: here(".."), stdio: "ignore" });
    repo = mkdtempSync(join(tmpdir(), "ci-review-"));
    const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
    g("init", "-q", "-b", "main");
    g("config", "user.email", "tester@example.invalid");
    g("config", "user.name", "Synthetic Tester");
    writeFileSync(join(repo, "README.md"), "# synthetic\n");
    g("add", ".");
    g("commit", "-qm", "base");
    g("checkout", "-qb", "feat");
    execFileSync("git", ["apply"], { cwd: repo, input: DIFF });
    g("add", ".");
    g("commit", "-qm", "My plan: secret author reasoning");
  }, 120_000);

  it("prompt writes the brief from the PR body's work item, without commit messages", () => {
    const out = join(repo, ".review");
    const body = join(repo, "body.md");
    writeFileSync(body, "Closes #9\n");
    const r = run(["prompt", "--base", "main", "--pr-number", "61", "--pr-body-file", body, "--out", out]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).tier).toBe("medium");
    const prompt = readFileSync(join(out, "prompt.md"), "utf8");
    expect(prompt).toMatch(/^work_item: #9\n/);
    expect(prompt).not.toContain("secret author reasoning");
    expect(readFileSync(join(out, "system.md"), "utf8")).toContain("Lite reviewer");
  });

  it("parse exits 1 on blocking findings, 2 on an untrusted reply", () => {
    const out = join(repo, ".review");
    writeFileSync(join(out, "reply.json"), envelope(SAVED));
    const md = join(out, "summary.md");
    expect(run(["parse", "--brief", join(out, "brief.json"), "--reply", join(out, "reply.json"), "--markdown", md]).code).toBe(1);
    expect(readFileSync(md, "utf8")).toContain("Factory review (Lite)");
    writeFileSync(join(out, "reply.json"), envelope("not json"));
    expect(run(["parse", "--brief", join(out, "brief.json"), "--reply", join(out, "reply.json")]).code).toBe(2);
  });

  it("work-item prints the PR's work item", () => {
    const body = join(repo, "body.md");
    writeFileSync(body, "Fixes #12\n");
    expect(run(["work-item", "--pr-number", "61", "--pr-body-file", body]).out).toBe("#12\n");
    expect(run(["work-item", "--pr-number", "61"]).out).toBe("#61\n");
  });

  it("exits 2 on bad usage", () => {
    expect(run(["prompt", "--base", "main"]).code).toBe(2);
    expect(run(["nope"]).code).toBe(2);
  });
});

describe("factory workflow", () => {
  const template = readFileSync(here("../../templates/.github/workflows/factory.yml"), "utf8");
  const live = readFileSync(here("../../.github/workflows/factory.yml"), "utf8");
  const shared = (s: string) => s.split("\n").filter((l) => !/# per-repo\b/.test(l));

  it("this repo's copy matches the template apart from `# per-repo` lines", () => {
    expect(shared(live)).toEqual(shared(template));
    expect(live).toMatch(/^ {2}APP_DIR: demo-app\b/m);
  });

  it("gates the agent review on the label and never inlines the PR body into a script", () => {
    expect(template).toMatch(/github\.event\.label\.name == 'factory:review'/);
    expect(template).toContain("needs: [gate-inputs, checks]");
    for (const line of template.split("\n")) {
      if (line.includes("github.event.pull_request.body")) expect(line).toMatch(/^\s+PR_BODY: \$\{\{/);
    }
    expect(template).not.toMatch(/ANTHROPIC_API_KEY/);
  });
});
