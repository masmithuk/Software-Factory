// The `paused` state (#138): waits on something outside, then carries on from the same step. Synthetic data only.
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { buildEscalationIssue } from "../src/escalation.js";
import { fromPublicState, issueCommentStateStore, publicStateErrors, toPublicState, type IssueComment } from "../src/issue-state.js";
import { isOpen, newWorkItem, transition, type WorkEvent, type WorkItem, type WorkState } from "../src/state.js";

const NOW = new Date("2026-12-15T09:30:00Z");
const RESET = "2026-12-15T15:00:00.000Z";
const LATER = new Date("2026-12-15T15:00:00Z");
const at = (state: WorkState): WorkItem => ({
  ...newWorkItem("#42"), state, fix_rounds: 2, seen_fingerprints: ["perf-regression|app|slow"], revision: "abcdef1", risk_tier: "medium",
});
const ok = (item: WorkItem, e: WorkEvent, now = NOW): WorkItem => {
  const r = transition(item, e, DEFAULT_CONFIG, now);
  if (!r.ok) throw new Error(r.error);
  return r.item;
};
const err = (item: WorkItem, e: WorkEvent, now = NOW) => {
  const r = transition(item, e, DEFAULT_CONFIG, now);
  return r.ok ? undefined : r.error;
};
const pause = (extra: object = {}): WorkEvent => ({ type: "pause", cause: "usage-limit", resume_at: RESET, ...extra }) as WorkEvent;
const schedule = (extra: object = {}): WorkEvent => ({ type: "unpause", via: "schedule", ...extra });
const label = (kind: "human" | "bot" | "agent" = "human", extra: object = {}): WorkEvent => ({
  type: "unpause", via: "label", resolution: { by: { kind, login: "synthetic-dev" }, via: "label", reason: "label factory:resume on issue #42" }, ...extra,
});

describe("pause", () => {
  it.each(["intake", "planned", "building", "checks", "review", "fixing", "ready"] as const)("stops %s and comes back to exactly where it was", (state) => {
    const before = at(state);
    const paused = ok(before, pause());
    expect(paused).toMatchObject({ state: "paused", paused: { cause: "usage-limit", from: state, at: NOW.toISOString(), resume_at: RESET } });
    const after = ok(paused, schedule(), LATER);
    expect({ ...after, history: [], pauses: undefined }).toEqual({ ...before, history: [] });
  });

  it.each(["blocked", "merged", "abandoned", "paused"] as const)("isn't possible from %s", (state) => {
    expect(err(at(state), pause())).toMatch(/not allowed in state/);
  });

  it("is not open work, and nothing else moves it on", () => {
    expect(isOpen("paused")).toBe(false);
    const paused = ok(at("building"), pause());
    expect(err(paused, { type: "build_done", revision: "abcdef1" })).toMatch(/not allowed in state paused/);
    expect(err(paused, { type: "resume", to: "building", fix_rounds: "keep", resolution: { by: { kind: "human", login: "x" }, via: "label", reason: "y" } })).toMatch(/not allowed/);
  });

  it("needs a known cause, and a time in the future for every cause but credit", () => {
    expect(err(at("review"), pause({ cause: "tired" }))).toMatch(/cause/);
    expect(err(at("review"), pause({ resume_at: undefined }))).toMatch(/resume_at/);
    expect(err(at("review"), pause({ resume_at: "2026-12-15T09:00:00Z" }))).toMatch(/resume_at/);
    expect(err(at("review"), pause({ resume_at: "2030-01-01T00:00:00Z" }))).toMatch(/resume_at/);
    expect(ok(at("review"), pause({ cause: "credit", resume_at: undefined })).paused).not.toHaveProperty("resume_at");
  });

  it("is recorded with its cause in the history", () => {
    expect(ok(at("review"), pause()).history.at(-1)).toMatchObject({ event: "pause", from: "review", to: "paused", note: `usage-limit: carries on after ${RESET}` });
  });
});

describe("unpause", () => {
  it("by the schedule: not before resume_at, and then yes", () => {
    const p = ok(at("review"), pause());
    expect(err(p, schedule(), new Date(LATER.getTime() - 1))).toMatch(/not before/);
    expect(ok(p, schedule(), LATER).state).toBe("review");
  });

  it("by the schedule: never for credit", () => {
    const p = ok(at("review"), pause({ cause: "credit", resume_at: undefined }));
    expect(err(p, schedule(), new Date("2027-12-15T00:00:00Z"))).toMatch(/person/);
    expect(ok(p, label()).state).toBe("review");
  });

  it("by a person, at any time", () => {
    const done = ok(ok(at("review"), pause()), label());
    expect(done.paused).toBeUndefined();
    expect(done.pauses).toEqual([{ cause: "usage-limit", from: "review", paused_at: NOW.toISOString(), ended_at: NOW.toISOString(), ended_by: "synthetic-dev", via: "label" }]);
    expect(done.history.at(-1)?.note).toBe("resumed by synthetic-dev after usage-limit");
  });

  it.each(["bot", "agent"] as const)("never by a %s", (kind) => {
    expect(err(ok(at("review"), pause()), label(kind))).toMatch(/only a human/);
  });

  it("a budget pause needs the budget to have room, whoever asks and whatever the time", () => {
    const p = ok(at("review"), pause({ cause: "budget" }));
    for (const e of [schedule(), label(), schedule({ within_budget: false }), label("human", { within_budget: false })]) {
      expect(err(p, e, LATER)).toMatch(/budget/);
    }
    expect(ok(p, label("human", { within_budget: true })).state).toBe("review");
    // The budget was raised before the month ended.
    expect(ok(p, schedule({ within_budget: true })).state).toBe("review");
  });
});

describe("safety stops still win", () => {
  it("the per-task cap still blocks and escalates", () => {
    const b = ok(at("review"), { type: "guard_tripped", guard: "cost-cap", detail: "#42 used 210000 tokens; cap is 200000" });
    expect(b).toMatchObject({ state: "blocked", blocked: { reason: "cost-cap", notify: true } });
    expect(err(b, schedule(), LATER)).toMatch(/not allowed in state blocked/);
  });

  it("a guard that trips while paused blocks the item, at the step it was paused in", () => {
    const b = ok(ok(at("review"), pause()), { type: "guard_tripped", guard: "data-guard", detail: "synthetic" });
    expect(b).toMatchObject({ state: "blocked", blocked: { reason: "data-guard", from: "review" } });
    expect(b.paused).toBeUndefined();
    expect(b.pauses?.[0]).toMatchObject({ via: "blocked", ended_by: "factory" });
    expect(buildEscalationIssue(b)?.body).toContain("Stopped in `review`");
  });
});

describe("public state", () => {
  const paused = ok(at("review"), pause({ run: 123456, pr: 200, estimated: true }));
  const resumed = ok(paused, schedule(), LATER);

  it("keeps pauses, and reads them back the same", () => {
    for (const item of [paused, resumed]) {
      const p = toPublicState(item);
      expect(publicStateErrors(p)).toEqual([]);
      const back = fromPublicState(p);
      expect(back.paused).toEqual(item.paused);
      expect(back.pauses).toEqual(item.pauses);
    }
  });

  it.each([
    ["an unknown cause", { cause: "because" }], ["free text", { note: "hello there" }], ["a run that isn't a number", { run: "1; rm" }],
  ])("refuses %s", (_, extra) => {
    const p = toPublicState(paused);
    expect(publicStateErrors({ ...p, paused: { ...p.paused, ...extra } })).not.toEqual([]);
  });

  it("never lets a save rewrite earlier pauses", async () => {
    const comments: IssueComment[] = [];
    const store = issueCommentStateStore({
      api: {
        list: () => Promise.resolve(comments),
        create: (_, body) => { const c = { id: 1, body, user: { login: "github-actions[bot]" }, editors: [] }; comments.push(c); return Promise.resolve(c); },
        update: (_, body) => { comments[0]!.body = body; return Promise.resolve(comments[0]!); },
      },
    });
    await store.save(resumed);
    await expect(store.save({ ...resumed, pauses: [] })).rejects.toThrow(/append-only/);
  });
});
