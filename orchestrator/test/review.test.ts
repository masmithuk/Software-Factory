// Lite reviewer (#9). All fixture data is synthetic. No live data.
// The saved Sonnet output is replayed here; tests never call a model.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REV, changeRisk, requiredChecks } from "./gate-helpers.js";
import { DEFAULT_CONFIG, type FactoryConfig } from "../src/config.js";
import { computeRisk } from "../src/risk.js";
import {
  CHECKLISTS,
  REVIEWER_NAME,
  buildReviewBrief,
  parseReviewerOutput,
  renderReviewPrompt,
} from "../src/review.js";
import { newWorkItem, transition, type WorkEvent, type WorkItem } from "../src/state.js";

const W = "#9" as const;
const NOW = new Date("2026-12-11T12:00:00Z");
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const DIFF = readFileSync(here("./fixtures/review/demo-pr.diff"), "utf8");
const SAVED = readFileSync(here("./fixtures/review/demo-pr.findings.sonnet.json"), "utf8");
const CHECKLIST_DIR = here("../../plugins/factory-core/skills/review/checklists/");
const checklist = (tier: keyof typeof CHECKLISTS) =>
  CHECKLISTS[tier].map((f) => readFileSync(CHECKLIST_DIR + f, "utf8")).join("\n");
const brief = buildReviewBrief({ work_item: W, risk_tier: "medium", diff: DIFF });

function apply(item: WorkItem, event: WorkEvent, config: FactoryConfig = DEFAULT_CONFIG): WorkItem {
  const r = transition(item, event, config, NOW);
  if (!r.ok) throw new Error(r.error);
  return r.item;
}

describe("author-blind brief", () => {
  it("drops commit messages and author reasoning before the first file diff", () => {
    expect(DIFF).toContain("AUTHOR REASONING");
    expect(brief.diff).not.toContain("AUTHOR REASONING");
    expect(brief.diff).not.toContain("Subject:");
    expect(brief.diff.startsWith("diff --git ")).toBe(true);
  });

  it("carries only work item, tier, files and diff", () => {
    expect(Object.keys(brief).sort()).toEqual(["diff", "files", "risk_tier", "work_item"]);
    expect(brief.files).toEqual(["demo-app/src/basket.ts", "demo-app/test/basket.test.ts"]);
  });

  it("rejects a diff with no file changes", () => {
    expect(() => buildReviewBrief({ work_item: W, risk_tier: "low", diff: "Subject: notes only\n" })).toThrow(/no file changes/);
  });

  it("prompt holds checklist, files and diff, and nothing from the preamble", () => {
    const prompt = renderReviewPrompt(brief, checklist("medium"));
    expect(prompt).toContain("risk_tier: medium");
    expect(prompt).toContain("- demo-app/src/basket.ts");
    expect(prompt).toContain("`null-handling`");
    expect(prompt).not.toContain("AUTHOR REASONING");
  });
});

describe("tier checklists", () => {
  it("every checklist file exists", () => {
    for (const f of new Set(Object.values(CHECKLISTS).flat())) expect(existsSync(CHECKLIST_DIR + f), f).toBe(true);
  });

  it("low is short, medium is full, high adds to medium", () => {
    const items = (t: keyof typeof CHECKLISTS) => checklist(t).split("\n").filter((l) => l.startsWith("- [ ]")).length;
    expect(items("low")).toBeLessThan(items("medium"));
    expect(items("high")).toBeGreaterThan(items("medium"));
  });

  // #86: check high.md itself, not the medium+high join (which contains medium by construction).
  it("high.md adds its own access and change-safety items", () => {
    const own = readFileSync(CHECKLIST_DIR + "high.md", "utf8");
    const items = own.split("\n").filter((l) => l.startsWith("- [ ]"));
    expect(items.length).toBeGreaterThanOrEqual(6);
    expect(own).toMatch(/- \[ \] Authentication and authorisation checks .*fail closed/);
    expect(own).toMatch(/- \[ \] Migrations can be rolled back/);
    expect(own).toMatch(/- \[ \] Infrastructure or permission changes grant the least access/);
  });

  it("every category named in the checklists and the reviewer prompt is in the schema enum", () => {
    const schema = JSON.parse(readFileSync(here("../schemas/common.schema.json"), "utf8")) as {
      definitions: { category: { enum: string[] } };
    };
    const allowed = new Set(schema.definitions.category.enum);
    // "→ `cat` or `cat2` (use `blocking` if …)": the categories come before any parenthetical note.
    const named = (text: string) =>
      [...text.matchAll(/→ ([^\n(]*)/g)].flatMap((m) => [...m[1]!.matchAll(/`([^`]+)`/g)].map((c) => c[1]!));
    for (const f of new Set(Object.values(CHECKLISTS).flat())) {
      const cats = named(readFileSync(CHECKLIST_DIR + f, "utf8"));
      expect(cats.length, f).toBeGreaterThan(0);
      for (const c of cats) expect(allowed, `${f}: ${c}`).toContain(c);
    }
    const reviewer = readFileSync(here("../../plugins/factory-core/agents/reviewer.md"), "utf8");
    const line = reviewer.split("\n").find((l) => l.startsWith("`categories`:"));
    expect(line).toBeDefined();
    const listed = line!.replace(/^`categories`:\s*/, "").split(".")[0]!.split(",").map((s) => s.trim());
    expect([...listed].sort()).toEqual([...allowed].sort());
  });
});

describe("saved Sonnet run on the demo PR", () => {
  it("emits valid findings", () => {
    const r = parseReviewerOutput(SAVED, brief);
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.value).toMatchObject({ work_item: W, reviewer: REVIEWER_NAME, model: "sonnet", risk_tier: "medium" });
    expect(r.value.findings.length).toBeGreaterThan(0);
    expect(r.value.findings.find((f) => f.category === "null-handling")?.severity).toBe("blocking");
  });

  it("replays through the gate: a blocking finding starts a fix round", () => {
    const item = apply({ ...newWorkItem(W), state: "review", risk_tier: "medium" }, { type: "review_done", findings: JSON.parse(SAVED), risk: changeRisk(W, [...brief.files], "medium") });
    expect(item.state).toBe("fixing");
    expect(item.fix_rounds).toBe(1);
  });
});

describe("reviewer output is checked", () => {
  const saved = JSON.parse(SAVED) as Record<string, unknown> & { findings: Record<string, unknown>[] };
  const bad = (over: object) => parseReviewerOutput(JSON.stringify({ ...saved, ...over }), brief);

  it("accepts a fenced reply", () => {
    expect(parseReviewerOutput("```json\n" + SAVED.trim() + "\n```", brief).ok).toBe(true);
  });

  it.each<[string, () => ReturnType<typeof parseReviewerOutput>, RegExp]>([
    ["prose", () => parseReviewerOutput("Looks good to me!", brief), /not JSON/],
    ["contract error", () => bad({ findings: [{ id: "R1" }] }), /.+/],
    ["wrong work item", () => bad({ work_item: "#10" }), /does not match #9/],
    ["file outside the diff", () => bad({ findings: [{ ...saved.findings[0], file: "auth/login.ts" }] }), /not in the diff/],
    ["reviewed file outside the diff", () => bad({ files_reviewed: ["infra/main.tf"] }), /not in the diff/],
    [
      "fingerprint category mismatch",
      () => bad({ findings: [{ ...saved.findings[0], category: "type-any" }] }),
      /fingerprint category/,
    ],
  ])("rejects %s", (_name, run, msg) => {
    const r = run();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join("; ")).toMatch(msg);
  });
});

describe("reviewer tier is a raise-only suggestion (ADR 0005)", () => {
  it("a reviewer 'low' cannot downgrade a computed 'high'; Lite escalates via high_risk_to_human", () => {
    const risk = computeRisk({ work_item: W, files: [{ path: "auth/login.ts", changed_lines: 10 }] }, DEFAULT_CONFIG);
    expect(risk.tier).toBe("high");

    let item = apply({ ...newWorkItem(W), state: "planned" }, { type: "plan_ready", risk, human_approved: true });
    item = apply(item, { type: "build_done", revision: REV });
    item = apply(item, { type: "checks_done", results: requiredChecks(W) });
    expect(item).toMatchObject({ state: "review", risk_tier: "high" });

    const lowReview = { ...JSON.parse(SAVED), risk_tier: "low", files_reviewed: ["auth/login.ts"], findings: [] };
    item = apply(item, { type: "review_done", findings: lowReview, risk });
    expect(item.risk_tier).toBe("high");
    expect(item.state).toBe("blocked");
    expect(item.blocked).toMatchObject({ reason: "high-risk", notify: DEFAULT_CONFIG.escalation.high_risk_to_human });
  });
});
