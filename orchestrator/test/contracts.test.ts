// All fixture data is synthetic. No live data.
import { describe, expect, it } from "vitest";
import common from "../schemas/common.schema.json" with { type: "json" };
import {
  CATEGORIES,
  CONTRACT_NAMES,
  validate,
  validateJsonl,
  type CheckResults,
  type ClassifierResult,
  type CuratorResult,
  type ContractName,
  type ContractTypes,
  type FixerResult,
  type Provenance,
  type ReviewerFindings,
  type RiskResult,
  type UsageEntry,
} from "../src/contracts.js";

const findings: ReviewerFindings = {
  work_item: "#4",
  reviewer: "reviewer-lite",
  model: "sonnet",
  risk_tier: "medium",
  files_reviewed: ["orchestrator/src/example.ts"],
  findings: [
    {
      id: "F1",
      severity: "major",
      file: "orchestrator/src/example.ts",
      line: 12,
      category: "null-handling",
      message: "Value may be undefined before use.",
      fingerprint_candidate: {
        category: "null-handling",
        detail: "unchecked optional property access",
        area: "orchestrator",
        paths: ["orchestrator/src/example.ts"],
        source: "review",
        date: "2026-12-11",
      },
    },
  ],
};

const fixer: FixerResult = {
  work_item: "#4",
  model: "sonnet",
  round: 1,
  revision: "9cc3d22",
  outcomes: [{ finding_id: "F1", status: "fixed", known_fix_ref: "knowledge/null-guard.md", known_fix_match: "exact" }],
  changed_files: ["orchestrator/src/example.ts"],
};

const checks: CheckResults = {
  work_item: "#4",
  revision: "9cc3d22",
  checks: [
    { name: "eslint", kind: "lint", status: "pass", duration_ms: 1200 },
    {
      name: "vitest",
      kind: "unit-tests",
      status: "fail",
      issues: [{ file: "orchestrator/test/example.test.ts", line: 3, message: "expected 1 to be 2" }],
    },
  ],
};

const risk: RiskResult = {
  work_item: "#4",
  tier: "high",
  base_tier: "medium",
  reasons: [
    { kind: "unknown-path-default", detail: "no path rule matched", paths: ["orchestrator/src/example.ts"] },
    { kind: "adds-dependency", detail: "adds ajv" },
  ],
  changed_lines: 120,
};

const prov: Provenance = {
  work_item: "#4",
  owner: "example-owner",
  summary: "Adds the data formats agents and checks must use when reporting results.",
  plan: { ref: "#4 (comment)", approver: "example-owner" },
  risk: { tier: "medium", reasons: ["unknown path default"] },
  agents: [{ role: "builder", model: "opus" }],
  factory_version: "0.1.0",
  checks: [{ name: "npm run check", status: "pass" }],
  deferred: [],
};

const usage: UsageEntry = {
  timestamp: "2026-12-11T11:30:00Z",
  work_item: "#4",
  stage: "build",
  task: "write-contracts",
  model: "opus",
  tokens: { input: 1000, output: 200, cache_read: 500 },
  context_loaded: ["docs/INDEX.md", "docs/design.md#5"],
  outcome: "ok",
};

const classified: ClassifierResult = {
  work_item: "#4",
  model: "haiku",
  classifications: [
    { failure_id: "F1", category: "null-handling", detail: "unchecked optional access", area: "orchestrator" },
  ],
  unclassified: [
    { failure_id: "F2", proposed_category: "i18n-string", rationale: "Hard-coded user-facing text." },
  ],
};

const curated: CuratorResult = {
  work_item: "#14",
  date: "2026-12-11",
  notes: [
    {
      action: "add",
      path: "knowledge/null-handling--orchestrator.md",
      category: "null-handling",
      area: "orchestrator",
      occurrences: 2,
      first_seen: "2026-12-01",
      last_seen: "2026-12-05",
    },
  ],
  retire: [
    {
      path: "knowledge/style-rule--orchestrator.md",
      category: "style-rule",
      area: "orchestrator",
      last_seen: "2026-07-15",
      reason: "no matching fingerprint for more than 90 days",
    },
  ],
  prevention: [
    { category: "null-handling", area: "orchestrator", occurrences: 3, weighted: 3, note_path: "knowledge/null-handling--orchestrator.md" },
  ],
};

const valid: { [N in ContractName]: ContractTypes[N] } = {
  "reviewer-findings": findings,
  "fixer-result": fixer,
  "check-results": checks,
  "risk-result": risk,
  provenance: prov,
  "usage-entry": usage,
  "classifier-result": classified,
  "curator-result": curated,
};

describe("contracts", () => {
  it.each(CONTRACT_NAMES)("%s accepts a valid example", (name) => {
    const r = validate(name, valid[name]);
    expect(r.ok ? [] : r.errors).toEqual([]);
  });

  it.each(CONTRACT_NAMES)("%s rejects unknown properties", (name) => {
    expect(validate(name, { ...valid[name], extra: true }).ok).toBe(false);
  });

  it.each(CONTRACT_NAMES)("%s rejects a malformed work item id", (name) => {
    expect(validate(name, { ...valid[name], work_item: "4" }).ok).toBe(false);
  });

  it("TS category list matches the schema", () => {
    expect([...CATEGORIES]).toEqual(common.definitions.category.enum);
  });

  it("finding rejects a category outside the fixed list", () => {
    const bad = structuredClone(findings) as unknown as { findings: { category: string }[] };
    bad.findings[0]!.category = "made-up";
    const r = validate("reviewer-findings", bad);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join()).toContain("/findings/0/category");
  });

  it("finding requires a fingerprint candidate", () => {
    const bad = structuredClone(findings) as unknown as { findings: Record<string, unknown>[] };
    delete bad.findings[0]!.fingerprint_candidate;
    expect(validate("reviewer-findings", bad).ok).toBe(false);
  });

  it("finding rejects absolute paths and line 0", () => {
    const bad = structuredClone(findings);
    bad.findings[0]!.file = "/etc/passwd";
    bad.findings[0]!.line = 0;
    const r = validate("reviewer-findings", bad);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toHaveLength(2);
  });

  it("reviewer cannot suggest lowering the tier", () => {
    expect(validate("reviewer-findings", { ...findings, suggest_raise_tier: "low" }).ok).toBe(false);
  });

  it("fingerprint date must be a date", () => {
    const bad = structuredClone(findings);
    bad.findings[0]!.fingerprint_candidate.date = "yesterday";
    expect(validate("reviewer-findings", bad).ok).toBe(false);
  });

  it("fixer rejects an unknown outcome status and bad SHA", () => {
    expect(validate("fixer-result", { ...fixer, revision: "not-a-sha" }).ok).toBe(false);
    expect(
      validate("fixer-result", { ...fixer, outcomes: [{ finding_id: "F1", status: "maybe" }] }).ok,
    ).toBe(false);
  });

  it("check results need at least one check", () => {
    expect(validate("check-results", { ...checks, checks: [] }).ok).toBe(false);
  });

  it("risk result rejects an unknown tier and needs a reason", () => {
    expect(validate("risk-result", { ...risk, tier: "critical" }).ok).toBe(false);
    expect(validate("risk-result", { ...risk, reasons: [] }).ok).toBe(false);
  });

  it("provenance requires a named owner and summary", () => {
    expect(validate("provenance", { ...prov, owner: "" }).ok).toBe(false);
    const noSummary: Partial<Provenance> = { ...prov };
    delete noSummary.summary;
    expect(validate("provenance", noSummary).ok).toBe(false);
  });

  it("curator result only touches knowledge/ markdown files", () => {
    const bad = structuredClone(curated) as unknown as { notes: { path: string }[] };
    bad.notes[0]!.path = "src/app.ts";
    expect(validate("curator-result", bad).ok).toBe(false);
  });

  it("usage rejects negative tokens and bad timestamps", () => {
    expect(validate("usage-entry", { ...usage, tokens: { input: -1, output: 0 } }).ok).toBe(false);
    expect(validate("usage-entry", { ...usage, timestamp: "11/12/2026" }).ok).toBe(false);
  });

  it("usage accepts usage_unknown, the outcome for runs whose tokens could not be read (#52)", () => {
    expect(validate("usage-entry", { ...usage, outcome: "usage_unknown", tokens: { input: 0, output: 0 } }).ok).toBe(true);
  });

  it("validates usage.jsonl line by line", () => {
    const good = `${JSON.stringify(usage)}\n${JSON.stringify({ ...usage, outcome: "cap-hit" })}\n`;
    const g = validateJsonl("usage-entry", good);
    expect(g.ok && g.value).toHaveLength(2);

    const bad = `${JSON.stringify(usage)}\n{oops\n${JSON.stringify({ ...usage, model: "" })}`;
    const b = validateJsonl("usage-entry", bad);
    expect(b.ok).toBe(false);
    if (!b.ok) {
      expect(b.errors[0]).toMatch(/^line 2: not valid JSON/);
      expect(b.errors[1]).toMatch(/^line 3: \/model/);
    }
  });
});

// #75: usage entries hold numbers and ids only. Free text in `task`, `model` or
// `context_loaded` must not validate. The pasted text below is synthetic.
describe("usage-entry holds numbers and ids only (#75)", () => {
  const PASTED = "Synthetic Person, 1 Example Road, called about order 12345 and said the delivery was late";

  it("rejects free text in task (what `usage record --name` fills)", () => {
    expect(validate("usage-entry", { ...usage, task: PASTED }).ok).toBe(false);
    expect(validate("usage-entry", { ...usage, task: "x".repeat(65) }).ok).toBe(false);
  });

  it("rejects free text in model", () => {
    expect(validate("usage-entry", { ...usage, model: PASTED }).ok).toBe(false);
    expect(validate("usage-entry", { ...usage, model: "gpt anything" }).ok).toBe(false);
  });

  it("rejects free text in context_loaded", () => {
    expect(validate("usage-entry", { ...usage, context_loaded: [PASTED] }).ok).toBe(false);
    expect(validate("usage-entry", { ...usage, context_loaded: ["/etc/passwd"] }).ok).toBe(false);
  });

  it("still accepts the ids the factory writes", () => {
    for (const task of ["session", "reviewer", "subagent", "build", "write-contracts", "fix_round.2"]) {
      expect(validate("usage-entry", { ...usage, task }).ok, task).toBe(true);
    }
    for (const model of ["haiku", "sonnet", "opus", "claude-sonnet-5-5", "claude-opus-4-5-20251101", "unknown", "none"]) {
      expect(validate("usage-entry", { ...usage, model }).ok, model).toBe(true);
    }
    expect(validate("usage-entry", { ...usage, context_loaded: ["docs/INDEX.md", "docs/design.md#11", "docs/design.md#11-cost-control"] }).ok).toBe(true);
  });
});
