// Resume work items from blocked (#32). All fixture data is synthetic. No live data.
import { describe, expect, it } from "vitest";
import { REV, changeRisk, fixDoneFor, requiredChecks } from "./gate-helpers.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { validate, type Provenance } from "../src/contracts.js";
import { buildEscalationIssue } from "../src/escalation.js";
import {
  RESUME_TARGETS,
  newWorkItem,
  transition,
  type Actor,
  type HumanResolution,
  type WorkEvent,
  type WorkItem,
} from "../src/state.js";

const NOW = new Date("2026-12-11T12:00:00Z");
const ID = "#32" as const;
const config = DEFAULT_CONFIG;

const human: Actor = { kind: "human", login: "test-owner" };
const byHuman = (extra: Partial<HumanResolution> = {}): HumanResolution => ({
  by: human,
  via: "label",
  reason: "root cause fixed by hand",
  ...extra,
});

/** An item blocked after hitting the fix-round cap, part-way through a re-review. */
function blocked(extra: Partial<WorkItem> = {}): WorkItem {
  let item: WorkItem = { ...newWorkItem(ID), state: "checks", fix_rounds: 3, rereview_files: ["src/a.ts"] };
  const r = transition(item, { type: "escalate", detail: "synthetic" }, config, NOW);
  if (!r.ok) throw new Error(r.error);
  item = { ...r.item, ...extra };
  return item;
}

function apply(item: WorkItem, event: WorkEvent): WorkItem {
  const r = transition(item, event, config, NOW);
  if (!r.ok) throw new Error(r.error);
  return r.item;
}

describe("resume to each allowed state", () => {
  it.each(RESUME_TARGETS)("resumes to %s and clears the block", (to) => {
    const item = apply(blocked(), { type: "resume", to, fix_rounds: "keep", resolution: byHuman() });
    expect(item.state).toBe(to);
    expect(item.blocked).toBeUndefined();
    expect(item.rereview_files).toBeUndefined();
  });

  it("keep: the fix-round counter carries on", () => {
    expect(apply(blocked(), { type: "resume", to: "checks", fix_rounds: "keep", resolution: byHuman() }).fix_rounds).toBe(3);
  });

  it("reset: the fix-round counter starts again", () => {
    expect(apply(blocked(), { type: "resume", to: "checks", fix_rounds: "reset", resolution: byHuman() }).fix_rounds).toBe(0);
  });

  it("resuming to fixing starts a fix round, so the fixer's round number lines up", () => {
    const kept = apply(blocked(), { type: "resume", to: "fixing", fix_rounds: "keep", resolution: byHuman() });
    expect(kept.fix_rounds).toBe(4);
    const reset = apply(blocked(), { type: "resume", to: "fixing", fix_rounds: "reset", resolution: byHuman() });
    expect(reset.fix_rounds).toBe(1);
  });

  it("a kept counter at the cap re-escalates on the next failure", () => {
    let item = apply(blocked(), { type: "resume", to: "checks", fix_rounds: "keep", resolution: byHuman() });
    item = apply(item, {
      type: "checks_done",
      results: requiredChecks(ID, [{ name: "unit", kind: "other", status: "fail" }]),
    });
    expect(item.state).toBe("blocked");
    expect(item.blocked?.reason).toBe("fix-round-cap");
  });

  it("the resumed item flows on normally", () => {
    const item = apply(blocked(), { type: "resume", to: "building", fix_rounds: "reset", resolution: byHuman() });
    expect(apply(item, { type: "build_done", revision: REV }).state).toBe("checks");
  });

  it("a closed issue can also resume (the resolution names the target)", () => {
    const item = apply(blocked(), { type: "resume", to: "checks", fix_rounds: "keep", resolution: byHuman({ via: "issue-close" }) });
    expect(item.state).toBe("checks");
  });

  it("does not mutate the input item", () => {
    const item = blocked();
    const copy = structuredClone(item);
    apply(item, { type: "resume", to: "checks", fix_rounds: "reset", resolution: byHuman() });
    expect(item).toEqual(copy);
  });
});

describe("repeat-fingerprint detection after resume (#59)", () => {
  const KEY = "null-handling|orchestrator|unchecked optional access";
  const reviewWith = (id: string): WorkEvent => ({
    type: "review_done",
    risk: changeRisk(ID, ["orchestrator/src/example.ts"]),
    findings: {
      work_item: ID,
      reviewer: "reviewer-lite",
      model: "sonnet",
      risk_tier: "medium",
      files_reviewed: ["orchestrator/src/example.ts"],
      findings: [
        {
          id,
          severity: "blocking",
          file: "orchestrator/src/example.ts",
          line: 1,
          category: "null-handling",
          message: "Value may be undefined.",
          fingerprint_candidate: {
            category: "null-handling",
            detail: "unchecked optional access",
            area: "orchestrator",
            paths: ["orchestrator/src/example.ts"],
            source: "review",
            date: "2026-12-11",
          },
        },
      ],
    },
  });
  const seen = (): WorkItem => blocked({ fix_rounds: 1, seen_fingerprints: [KEY] });
  const resumeTo = (item: WorkItem, fix_rounds: "reset" | "keep"): WorkItem =>
    apply(item, { type: "resume", to: "checks", fix_rounds, resolution: byHuman() });
  const passChecks = (item: WorkItem): WorkItem =>
    apply(item, { type: "checks_done", results: requiredChecks(ID) });
  /** Resume, then checks pass and the item reaches review. */
  const resumedToReview = (fix_rounds: "reset" | "keep"): WorkItem => passChecks(resumeTo(seen(), fix_rounds));
  /** A failed review sends the item to fixing; the fixer and checks bring it back to review. */
  const backToReview = (item: WorkItem): WorkItem =>
    passChecks(
      apply(
        item,
        fixDoneFor(item, {
          work_item: ID,
          model: "sonnet",
          round: item.fix_rounds,
          revision: REV,
          outcomes: (item.open_findings ?? []).map((f) => ({ finding_id: f.id, status: "fixed" as const })),
          changed_files: ["orchestrator/src/example.ts"],
        }),
      ),
    );

  it("reset: earlier fingerprints are cleared, so the first post-resume occurrence does not block", () => {
    const item = apply(resumedToReview("reset"), reviewWith("F1"));
    expect(item.state).toBe("fixing");
    expect(item.seen_fingerprints).toEqual([KEY]);
  });

  it("reset: a second post-resume occurrence blocks", () => {
    let item = apply(resumedToReview("reset"), reviewWith("F1"));
    item = apply(backToReview(item), reviewWith("F2"));
    expect(item.state).toBe("blocked");
    expect(item.blocked?.reason).toBe("repeat-fingerprint");
  });

  it("keep: earlier occurrences still count, so the first post-resume occurrence blocks", () => {
    const item = apply(resumedToReview("keep"), reviewWith("F1"));
    expect(item.state).toBe("blocked");
    expect(item.blocked?.reason).toBe("repeat-fingerprint");
  });

  it("reset: the cleared list is kept in history for the record", () => {
    const item = resumeTo(seen(), "reset");
    expect(item.seen_fingerprints).toEqual([]);
    expect(item.history.at(-1)?.note).toContain(`repeat fingerprints reset, cleared: ${KEY}`);
  });

  it("keep: the list is unchanged and history says it was kept", () => {
    const item = resumeTo(seen(), "keep");
    expect(item.seen_fingerprints).toEqual([KEY]);
    expect(item.history.at(-1)?.note).toContain("fix rounds keep; repeat fingerprints kept");
  });
});

describe("abandon", () => {
  it("closes the item as abandoned, a terminal state", () => {
    const item = apply(blocked(), { type: "abandon", resolution: byHuman({ reason: "no longer wanted", via: "issue-close" }) });
    expect(item.state).toBe("abandoned");
    for (const e of [
      { type: "resume", to: "checks", fix_rounds: "keep", resolution: byHuman() },
      { type: "escalate", detail: "x" },
      { type: "build_done" },
    ] as WorkEvent[]) {
      expect(transition(item, e, config, NOW).ok).toBe(false);
    }
  });

  it("keeps the block record, so it is clear why work stopped", () => {
    const item = apply(blocked(), { type: "abandon", resolution: byHuman() });
    expect(item.blocked?.reason).toBe("manual");
  });
});

describe("history and provenance record who, when, why", () => {
  it("resume", () => {
    const item = apply(blocked(), { type: "resume", to: "fixing", fix_rounds: "reset", resolution: byHuman() });
    expect(item.history.at(-1)).toEqual({
      at: NOW.toISOString(),
      event: "resume",
      from: "blocked",
      to: "fixing",
      note: "resumed by test-owner (fix rounds reset; repeat fingerprints reset): root cause fixed by hand",
    });
    expect(item.resolutions).toEqual([
      {
        action: "resume",
        at: NOW.toISOString(),
        by: "test-owner",
        via: "label",
        reason: "root cause fixed by hand",
        blocked_reason: "manual",
        to: "fixing",
        fix_rounds: "reset",
      },
    ]);
  });

  it("abandon", () => {
    const item = apply(blocked(), { type: "abandon", resolution: byHuman({ reason: "duplicate ticket" }) });
    expect(item.history.at(-1)).toMatchObject({ event: "abandon", from: "blocked", to: "abandoned", note: "abandoned by test-owner: duplicate ticket" });
    expect(item.resolutions).toEqual([
      { action: "abandon", at: NOW.toISOString(), by: "test-owner", via: "label", reason: "duplicate ticket", blocked_reason: "manual", to: "abandoned" },
    ]);
  });

  it("several resolutions accumulate in order", () => {
    let item = apply(blocked(), { type: "resume", to: "checks", fix_rounds: "keep", resolution: byHuman() });
    item = apply(item, { type: "escalate", detail: "again" });
    item = apply(item, { type: "abandon", resolution: byHuman({ reason: "giving up" }) });
    expect(item.resolutions?.map((r) => r.action)).toEqual(["resume", "abandon"]);
  });

  it("free text is flattened to one line and capped", () => {
    const item = apply(blocked(), { type: "abandon", resolution: byHuman({ reason: `line one\nline two ${"x".repeat(600)}` }) });
    const reason = item.resolutions?.[0]?.reason ?? "";
    expect(reason).not.toContain("\n");
    expect(reason.length).toBeLessThanOrEqual(500);
  });

  it("resolution records validate against the provenance contract", () => {
    let item = apply(blocked(), { type: "resume", to: "checks", fix_rounds: "keep", resolution: byHuman() });
    item = apply(item, { type: "escalate", detail: "again" });
    item = apply(item, { type: "abandon", resolution: byHuman({ via: "issue-close" }) });
    const prov: Provenance = {
      work_item: ID,
      owner: "test-owner",
      summary: "Synthetic summary.",
      risk: { tier: "low", reasons: ["docs only"] },
      agents: [{ role: "builder", model: "sonnet" }],
      factory_version: "0.1.0",
      checks: [],
      resolutions: item.resolutions,
    };
    expect(validate("provenance", prov)).toMatchObject({ ok: true });
    expect(validate("provenance", { ...prov, resolutions: [{ ...prov.resolutions?.[0], via: "comment" }] }).ok).toBe(false);
  });

  it("a resumed item is no longer escalated as blocked", () => {
    const item = apply(blocked(), { type: "resume", to: "checks", fix_rounds: "keep", resolution: byHuman() });
    expect(buildEscalationIssue(item)).toBeUndefined();
  });
});

describe("only a human action resumes an item", () => {
  const reject = (event: WorkEvent, item = blocked()) => {
    const r = transition(item, event, config, NOW);
    expect(r.ok).toBe(false);
    return r.ok ? "" : r.error;
  };

  it.each(["agent", "bot"] as const)("an %s cannot resume or abandon", (kind) => {
    const resolution = byHuman({ by: { kind, login: "factory-agent" } });
    expect(reject({ type: "resume", to: "checks", fix_rounds: "reset", resolution })).toContain("only a human");
    expect(reject({ type: "abandon", resolution })).toContain("only a human");
  });

  it("comment text alone never resumes, even from a human", () => {
    const err = reject({ type: "resume", to: "checks", fix_rounds: "reset", resolution: byHuman({ via: "comment" }) });
    expect(err).toContain("comment text alone");
    expect(reject({ type: "abandon", resolution: byHuman({ via: "comment" }) })).toContain("comment text alone");
  });

  it("a rejected attempt leaves the item blocked and unchanged", () => {
    const item = blocked();
    const copy = structuredClone(item);
    const r = transition(item, { type: "resume", to: "checks", fix_rounds: "reset", resolution: byHuman({ by: { kind: "agent", login: "x" } }) }, config, NOW);
    expect(r.ok).toBe(false);
    expect(item).toEqual(copy);
  });

  it.each([
    ["no resolution", undefined],
    ["no actor", { via: "label", reason: "r" }],
    ["blank login", { by: { kind: "human", login: "  " }, via: "label", reason: "r" }],
    ["unknown kind", { by: { kind: "admin", login: "x" }, via: "label", reason: "r" }],
    ["unknown source", { by: human, via: "chat", reason: "r" }],
    ["no reason", { by: human, via: "label", reason: " " }],
  ])("malformed resolution is rejected: %s", (_name, resolution) => {
    reject({ type: "resume", to: "checks", fix_rounds: "reset", resolution } as unknown as WorkEvent);
  });

  it.each(["review", "ready", "merged", "planned", "intake", "blocked"])("cannot resume to %s", (to) => {
    expect(reject({ type: "resume", to, fix_rounds: "keep", resolution: byHuman() } as unknown as WorkEvent)).toMatch(/cannot resume|not allowed/);
  });

  it("must say whether to reset or keep the counter", () => {
    expect(reject({ type: "resume", to: "checks", fix_rounds: "maybe", resolution: byHuman() } as unknown as WorkEvent)).toContain("reset or keep");
  });

  it("resume and abandon only apply to blocked items", () => {
    const open: WorkItem = { ...newWorkItem(ID), state: "checks" };
    expect(reject({ type: "resume", to: "building", fix_rounds: "reset", resolution: byHuman() }, open)).toContain("not allowed in state checks");
    expect(reject({ type: "abandon", resolution: byHuman() }, open)).toContain("not allowed in state checks");
  });

  it("an agent escalation or guard cannot re-trigger on an already blocked item", () => {
    expect(reject({ type: "escalate", detail: "x" })).toContain("not allowed in state blocked");
    expect(reject({ type: "guard_tripped", guard: "cost-cap", detail: "x" })).toContain("not allowed in state blocked");
  });
});
