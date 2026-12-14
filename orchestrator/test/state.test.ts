// All fixture data is synthetic. No live data.
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type FactoryConfig } from "../src/config.js";
import { CHECK_KINDS } from "../src/checks.js";
import type { CheckResults, Finding, FixerResult, ReviewerFindings, RiskResult } from "../src/contracts.js";
import { buildFixBrief } from "../src/fix.js";
import {
  DATA_GUARD_WARNING,
  STATES,
  TRANSITIONS,
  canTransition,
  newWorkItem,
  transition,
  type WorkEvent,
  type WorkItem,
  type WorkState,
} from "../src/state.js";

const NOW = new Date("2026-12-11T12:00:00Z");
const ID = "#3" as const;

function cfg(esc: Partial<FactoryConfig["escalation"]> = {}, edition: FactoryConfig["edition"] = "lite"): FactoryConfig {
  return { ...DEFAULT_CONFIG, edition, escalation: { ...DEFAULT_CONFIG.escalation, ...esc } };
}

function apply(item: WorkItem, event: WorkEvent, config = cfg()): WorkItem {
  const r = transition(item, event, config, NOW);
  if (!r.ok) throw new Error(r.error);
  return r.item;
}

function at(state: WorkState, extra: Partial<WorkItem> = {}): WorkItem {
  return { ...newWorkItem(ID), state, ...extra };
}

const REV = "abc1234";

/** The required stage checks, all passing, then one `other` check per status given. */
const checks = (...statuses: ("pass" | "fail" | "error" | "skipped")[]): CheckResults => ({
  work_item: ID,
  revision: REV,
  checks: [
    ...CHECK_KINDS.filter((k) => k !== "a11y").map((kind) => ({ name: kind, kind, status: "pass" as const })),
    ...statuses.map((status, i) => ({ name: `check-${i}`, kind: "other" as const, status })),
  ],
});

const finding = (id: string, severity: Finding["severity"], detail = "unchecked optional access"): Finding => ({
  id,
  severity,
  file: "orchestrator/src/example.ts",
  line: 1,
  category: "null-handling",
  message: "Value may be undefined.",
  fingerprint_candidate: {
    category: "null-handling",
    detail,
    area: "orchestrator",
    paths: ["orchestrator/src/example.ts"],
    source: "review",
    date: "2026-12-11",
  },
});

const review = (findings: Finding[], extra: Partial<ReviewerFindings> = {}): ReviewerFindings => ({
  work_item: ID,
  reviewer: "reviewer-lite",
  model: "sonnet",
  risk_tier: "medium",
  files_reviewed: ["orchestrator/src/example.ts"],
  findings,
  ...extra,
});

// Same revision as the build, to keep the helpers short; revision binding is tested in gate-findings.test.ts.
const fix = (round: number): FixerResult => ({
  work_item: ID,
  model: "sonnet",
  round,
  revision: REV,
  outcomes: [{ finding_id: "F1", status: "fixed" }],
  changed_files: ["orchestrator/src/example.ts"],
});

/** fix_done with the brief for round `briefRound` and git agreeing with the fixer. */
const fixDone = (result: unknown, briefRound = (result as FixerResult).round ?? 1): WorkEvent => ({
  type: "fix_done",
  result,
  brief: buildFixBrief({ work_item: ID, round: briefRound, findings: [finding("F1", "blocking")] }, { fingerprints: [] }),
  changed_files: ["orchestrator/src/example.ts"],
});

const risk = (tier: RiskResult["tier"]): RiskResult => ({
  work_item: ID,
  tier,
  base_tier: tier,
  reasons: [{ kind: "path-rule", detail: "synthetic path rule" }],
  files: ["orchestrator/src/example.ts"],
});
/** Computed risk for the change under review (#70): low, so reviews decide the tier in these tests. */
const CHANGE_RISK = risk("low");

describe("transition table", () => {
  it("covers every state", () => {
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...STATES].sort());
  });

  it("every open state can reach blocked; merged and abandoned are terminal; blocked only resumes or abandons", () => {
    for (const s of STATES) {
      if (s === "merged" || s === "abandoned") expect(TRANSITIONS[s]).toEqual([]);
      else if (s === "blocked") expect([...TRANSITIONS[s]].sort()).toEqual(["abandoned", "building", "checks", "fixing"]);
      else expect(canTransition(s, "blocked")).toBe(true);
    }
  });

  it("matches design §4", () => {
    expect(canTransition("checks", "review")).toBe(true);
    expect(canTransition("fixing", "checks")).toBe(true);
    expect(canTransition("review", "ready")).toBe(true);
    expect(canTransition("ready", "merged")).toBe(true);
    expect(canTransition("intake", "building")).toBe(false);
    expect(canTransition("building", "ready")).toBe(false);
    expect(canTransition("checks", "ready")).toBe(false);
  });
});

describe("happy path", () => {
  it("intake → planned → building → checks → review → ready → merged, with history", () => {
    let item = newWorkItem(ID);
    item = apply(item, { type: "intake_checked", has_acceptance_criteria: true });
    item = apply(item, { type: "plan_ready", risk: risk("low") });
    item = apply(item, { type: "build_done", revision: REV });
    item = apply(item, { type: "checks_done", results: checks("pass", "skipped") });
    item = apply(item, { type: "review_done", risk: CHANGE_RISK, findings: review([finding("F1", "minor"), finding("F2", "major")]) });
    expect(item.state).toBe("ready");
    item = apply(item, { type: "merged" });
    expect(item.state).toBe("merged");
    expect(item.history.map((h) => h.to)).toEqual(["planned", "building", "checks", "review", "ready", "merged"]);
    expect(item.history[0]).toMatchObject({ at: NOW.toISOString(), event: "intake_checked", from: "intake" });
    expect(item.fix_rounds).toBe(0);
  });

  it("does not mutate the input item", () => {
    const item = newWorkItem(ID);
    const copy = structuredClone(item);
    apply(item, { type: "intake_checked", has_acceptance_criteria: true });
    expect(item).toEqual(copy);
  });
});

describe("rejected events", () => {
  it("an event out of order is rejected and changes nothing", () => {
    const r = transition(newWorkItem(ID), { type: "build_done", revision: REV }, cfg(), NOW);
    expect(r).toEqual({ ok: false, error: "event build_done not allowed in state intake" });
  });

  it("an agent cannot mark its own work merged from review", () => {
    expect(transition(at("review"), { type: "merged" }, cfg(), NOW).ok).toBe(false);
  });

  it("terminal and blocked states accept no escalation", () => {
    for (const s of ["merged", "abandoned", "blocked"] as const) {
      expect(transition(at(s), { type: "escalate", detail: "x" }, cfg(), NOW).ok).toBe(false);
    }
  });

  it("a high-risk plan needs human approval before build", () => {
    const r = transition(at("planned"), { type: "plan_ready", risk: risk("high") }, cfg(), NOW);
    expect(r).toEqual({ ok: false, error: "high-risk plan needs human approval before build" });
    const ok = apply(at("planned"), { type: "plan_ready", risk: risk("high"), human_approved: true });
    expect(ok).toMatchObject({ state: "building", risk_tier: "high" });
  });
});

describe("gate: checks", () => {
  it("a failing check starts a fix round", () => {
    const item = apply(at("checks"), { type: "checks_done", results: checks("pass", "fail") });
    expect(item).toMatchObject({ state: "fixing", fix_rounds: 1 });
    expect(item.history.at(-1)?.note).toBe("check(s) failed: check-1");
  });

  it("fixing returns to checks, then to review once green", () => {
    let item = at("fixing", { fix_rounds: 1 });
    item = apply(item, fixDone(fix(1)));
    expect(item.state).toBe("checks");
    item = apply(item, { type: "checks_done", results: checks("pass") });
    expect(item.state).toBe("review");
  });
});

describe("gate: review", () => {
  it("blocking findings start a fix round and are remembered", () => {
    const item = apply(at("review"), { type: "review_done", risk: CHANGE_RISK, findings: review([finding("F1", "blocking")]) });
    expect(item).toMatchObject({ state: "fixing", fix_rounds: 1 });
    expect(item.seen_fingerprints).toEqual(["null-handling|orchestrator|unchecked optional access"]);
  });

  it("major/minor/info findings alone do not block (§5.8: no blocking findings → ready)", () => {
    const item = apply(at("review"), {
      type: "review_done", risk: CHANGE_RISK,
      findings: review([finding("F1", "major"), finding("F2", "minor"), finding("F3", "info")]),
    });
    expect(item.state).toBe("ready");
  });
});

describe("fix-round cap", () => {
  it("escalates on the failure after max_fix_rounds rounds (default 3)", () => {
    let item = at("checks");
    for (let round = 1; round <= 3; round++) {
      item = apply(item, { type: "checks_done", results: checks("fail") });
      expect(item).toMatchObject({ state: "fixing", fix_rounds: round });
      item = apply(item, fixDone(fix(round)));
    }
    item = apply(item, { type: "checks_done", results: checks("fail") });
    expect(item.state).toBe("blocked");
    expect(item.blocked).toMatchObject({ reason: "fix-round-cap", from: "checks" });
    expect(item.fix_rounds).toBe(3);
  });

  it("respects a configured cap, and counts review-driven rounds too", () => {
    const config = cfg({ max_fix_rounds: 1, on_repeat_fingerprint: false });
    let item = apply(at("review"), { type: "review_done", risk: CHANGE_RISK, findings: review([finding("F1", "blocking")]) }, config);
    expect(item.fix_rounds).toBe(1);
    item = apply(item, fixDone(fix(1)), config);
    item = apply(item, { type: "checks_done", results: checks("pass") }, config);
    item = apply(item, { type: "review_done", risk: CHANGE_RISK, findings: review([finding("F2", "blocking", "other")]) }, config);
    expect(item.blocked?.reason).toBe("fix-round-cap");
  });

  it("a green run after fixes still reaches ready", () => {
    let item = at("checks", { fix_rounds: 3 });
    item = apply(item, { type: "checks_done", results: checks("pass") });
    item = apply(item, { type: "review_done", risk: CHANGE_RISK, findings: review([]) });
    expect(item.state).toBe("ready");
  });
});

describe("blocked: escalation triggers (§7)", () => {
  it("no acceptance criteria → returned at intake", () => {
    const item = apply(newWorkItem(ID), { type: "intake_checked", has_acceptance_criteria: false });
    expect(item.blocked).toMatchObject({ reason: "no-acceptance-criteria", from: "intake" });
  });

  it("same fingerprint recurring within one PR", () => {
    const seen = ["null-handling|orchestrator|unchecked optional access"];
    const item = apply(at("review", { fix_rounds: 1, seen_fingerprints: seen }), {
      type: "review_done", risk: CHANGE_RISK,
      findings: review([finding("F9", "blocking")]),
    });
    expect(item.blocked?.reason).toBe("repeat-fingerprint");
  });

  it("repeat fingerprint still blocks when its trigger is off, without an issue", () => {
    const seen = ["null-handling|orchestrator|unchecked optional access"];
    const item = apply(
      at("review", { fix_rounds: 1, seen_fingerprints: seen }),
      { type: "review_done", risk: CHANGE_RISK, findings: review([finding("F9", "blocking")]) },
      cfg({ on_repeat_fingerprint: false }),
    );
    expect(item.blocked).toMatchObject({ reason: "repeat-fingerprint", notify: false });
    expect(item.history.at(-1)?.note).toContain("no issue raised");
  });

  it.each(["data-guard", "cost-cap"] as const)("%s tripped in any open state", (guard) => {
    for (const s of STATES.filter((x) => x !== "merged" && x !== "blocked" && x !== "abandoned")) {
      const item = apply(at(s), { type: "guard_tripped", guard, detail: "synthetic" });
      expect(item.blocked).toEqual({ reason: guard, detail: "synthetic", from: s, notify: true });
    }
  });

  it("cost cap with escalation off still blocks (no more spend), but raises no issue", () => {
    const item = apply(
      at("building"),
      { type: "guard_tripped", guard: "cost-cap", detail: "synthetic" },
      cfg({ on_cost_cap: false }),
    );
    expect(item.blocked).toEqual({ reason: "cost-cap", detail: "synthetic", from: "building", notify: false });
    expect(item.history.at(-1)?.note).toBe("cost-cap: synthetic; no issue raised (escalation off)");
  });

  it("on_data_guard: false is ignored with a warning: always blocks and notifies", () => {
    const item = apply(
      at("building"),
      { type: "guard_tripped", guard: "data-guard", detail: "synthetic" },
      cfg({ on_data_guard: false }),
    );
    expect(item.blocked).toMatchObject({ reason: "data-guard", notify: true });
    expect(item.history.at(-1)?.note).toContain(`warning: ${DATA_GUARD_WARNING}`);
  });

  it("a check that errors is ambiguous", () => {
    const item = apply(at("checks"), { type: "checks_done", results: checks("pass", "error") });
    expect(item.blocked?.reason).toBe("ambiguous-result");
  });

  it("output that breaks the contract is ambiguous", () => {
    const item = apply(at("review"), { type: "review_done", risk: CHANGE_RISK, findings: { findings: "looks fine to me" } });
    expect(item.blocked?.reason).toBe("ambiguous-result");
  });

  describe("output for a different work item", () => {
    const wrong = "#99";
    const cases: [WorkItem, WorkEvent][] = [
      [at("planned"), { type: "plan_ready", risk: { ...risk("low"), work_item: wrong }, human_approved: true }],
      [at("checks"), { type: "checks_done", results: { ...checks("pass"), work_item: wrong } }],
      [at("review"), { type: "review_done", risk: CHANGE_RISK, findings: { ...review([]), work_item: wrong } }],
      [at("fixing", { fix_rounds: 1 }), fixDone({ ...fix(1), work_item: wrong })],
    ];
    it.each(cases)("is a security event, never ambiguous, whatever the config (%#)", (item, event) => {
      for (const on_ambiguous_result of [true, false]) {
        const next = apply(item, event, cfg({ on_ambiguous_result }));
        expect(next.state).toBe("blocked");
        expect(next.blocked).toMatchObject({ reason: "wrong-work-item", notify: true, security: true });
        expect(next.blocked?.detail).toContain("is for #99");
      }
    });
  });

  it("a fixer reporting the wrong round is ambiguous", () => {
    const item = apply(at("fixing", { fix_rounds: 1 }), fixDone(fix(2), 1));
    expect(item.blocked?.reason).toBe("ambiguous-result");
  });

  it("with on_ambiguous_result off, ambiguity counts as a failure", () => {
    const config = cfg({ on_ambiguous_result: false });
    const item = apply(at("checks"), { type: "checks_done", results: checks("error") }, config);
    expect(item).toMatchObject({ state: "fixing", fix_rounds: 1 });
    const bad = transition(at("planned"), { type: "plan_ready", risk: { tier: "nope" } }, config, NOW);
    expect(bad.ok).toBe(false);
  });

  it("malformed output never counts as a pass", () => {
    const config = cfg({ on_ambiguous_result: false });
    expect(apply(at("checks"), { type: "checks_done", results: { checks: "green" } }, config).state).toBe("fixing");
    expect(apply(at("review"), { type: "review_done", risk: CHANGE_RISK, findings: { findings: [] } }, config).state).toBe("fixing");
    // A malformed fix report sends the item back through checks; it is not trusted.
    expect(apply(at("fixing", { fix_rounds: 1 }), fixDone("done", 1), config).state).toBe("checks");
  });

  it("Lite: high-risk change goes to the human after its first review", () => {
    const item = apply(at("review"), { type: "review_done", risk: CHANGE_RISK, findings: review([], { suggest_raise_tier: "high" }) });
    expect(item).toMatchObject({ state: "blocked", risk_tier: "high" });
    expect(item.blocked?.reason).toBe("high-risk");
  });

  it("high-risk handoff is Lite-only; high_risk_to_human only controls the issue", () => {
    const high = review([], { risk_tier: "high" });
    expect(apply(at("review"), { type: "review_done", risk: CHANGE_RISK, findings: high }, cfg({}, "enterprise")).state).toBe("ready");
    const quiet = apply(at("review"), { type: "review_done", risk: CHANGE_RISK, findings: high }, cfg({ high_risk_to_human: false }));
    expect(quiet.blocked).toMatchObject({ reason: "high-risk", notify: false });
  });

  it("tier never drops: a low-tier review keeps an earlier high tier", () => {
    const item = apply(at("review", { risk_tier: "high" }), {
      type: "review_done", risk: CHANGE_RISK,
      findings: review([], { risk_tier: "low" }),
    }, cfg({ high_risk_to_human: false }));
    expect(item.risk_tier).toBe("high");
  });

  it("manual escalation from any open state", () => {
    const item = apply(at("ready"), { type: "escalate", detail: "owner asked" });
    expect(item.blocked).toEqual({ reason: "manual", detail: "owner asked", from: "ready", notify: true });
  });
});
