// Reasons for a failed or stopped review, and the rules a repaired reply must keep (#164). No live data.
import { describe, expect, it } from "vitest";
import { FAILURE_REASONS, validate, type ReviewerFindings, type UsageEntry } from "../src/contracts.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { buildDigest, isoWeekOf } from "../src/digest.js";
import { classifyFailure, type AgentRun } from "../src/limits.js";
import { readFailure, renderFailure } from "../src/review-failure.js";
import { checkRepair, countFindings } from "../src/review-repair.js";

const run = (result: string, extra: object = {}, code = 1): AgentRun => ({ code, stderr: "", stdout: JSON.stringify({ type: "result", is_error: true, result, ...extra }) });

describe("classifyFailure", () => {
  it.each<[string, AgentRun, object | undefined]>([
    ["a run that worked", run("{}", { is_error: false }, 0), undefined],
    ["a reply talking about a 401 isn't an error", run("API Error: 401", { is_error: false }, 0), undefined],
    ["prose and exit 0 (the parser's business)", { code: 0, stdout: "hello", stderr: "" }, undefined],
    ["401 by status", run("x", { api_error_status: 401 }), { reason: "token-rejected", http_status: 401 }],
    ["401 in the text", run("API Error: 401 nope"), { reason: "token-rejected", http_status: 401 }],
    ["403", run("API Error: 403 nope"), { reason: "token-rejected", http_status: 403 }],
    ["an expired token, no status", run("OAuth token has expired"), { reason: "token-rejected" }],
    ["not logged in, on stderr", { code: 1, stdout: "", stderr: "Invalid API key · Please run /login" }, { reason: "token-rejected" }],
    ["busy", run("API Error: 529 Overloaded"), { reason: "api-busy", http_status: 529 }],
    ["plan limit", run("You've hit your weekly limit"), { reason: "usage-limit" }],
    ["credit", run("Credit balance is too low"), { reason: "credit" }],
    ["request timeout", run("API Error: 504 gateway"), { reason: "timed-out", http_status: 504 }],
    ["a server error", run("API Error: 500 oops"), { reason: "unknown", http_status: 500 }],
    ["anything else", run("surprise"), { reason: "unknown" }],
    ["a nonsense status is dropped", run("surprise", { api_error_status: 123456 }), { reason: "unknown" }],
    ["exit 1 with a reply that claims to be fine", run("{}", { is_error: false }, 1), { reason: "unknown" }],
  ])("%s", (_, r, expected) => {
    expect(classifyFailure(r)).toEqual(expected);
  });
});

describe("the usage-entry contract", () => {
  const entry = { timestamp: "2026-12-16T09:00:00Z", work_item: "#113", stage: "review", task: "review", model: "none", tokens: { input: 0, output: 0 }, outcome: "stopped" };
  it("takes every reason on the list, and no free text", () => {
    for (const reason of FAILURE_REASONS) expect(validate("usage-entry", { ...entry, reason }).ok, reason).toBe(true);
    expect(validate("usage-entry", { ...entry, reason: "API Error: something" }).ok).toBe(false);
    expect(validate("usage-entry", { ...entry, reason: "unknown", http_status: 500 }).ok).toBe(true);
    for (const http_status of ["500", 99, 600]) expect(validate("usage-entry", { ...entry, http_status }).ok).toBe(false);
  });
  it("a stopped review can't claim tokens", () => {
    expect(validate("usage-entry", { ...entry, reason: "cap-hit", tokens: { input: 1, output: 0 } }).ok).toBe(false);
  });
});

it("the weekly digest doesn't count a stopped review as an agent run", () => {
  const at = { timestamp: "2026-12-16T09:00:00Z", work_item: "#113", stage: "review", task: "review" } as const;
  const usage: UsageEntry[] = [
    { ...at, model: "none", tokens: { input: 0, output: 0 }, outcome: "stopped", reason: "cap-hit" },
    { ...at, model: "sonnet", tokens: { input: 10, output: 0 }, outcome: "failed", reason: "unknown" },
  ];
  const d = buildDigest({ workItems: [], usage, fingerprints: [], prevention: [], provenance: [] }, isoWeekOf(new Date(at.timestamp)), DEFAULT_CONFIG);
  expect(d.agentRuns.total).toBe(1);
});

describe("readFailure and renderFailure", () => {
  it("anything that isn't on the list is unknown, and its text is dropped", () => {
    expect(readFailure('{"reason":"cap-hit"}')).toEqual({ reason: "cap-hit" });
    expect(readFailure('{"reason":"unknown","http_status":500,"text":"PLANTED"}')).toEqual({ reason: "unknown", http_status: 500 });
    for (const bad of [undefined, "", "nope", "null", '{"reason":"PLANTED"}', '{"reason":"constructor"}']) expect(readFailure(bad)).toEqual({ reason: "unknown" });
  });
  it("says so when the tokens or the total are not known", () => {
    const text = renderFailure({ failure: { reason: "timed-out" }, work_item: "#113", called: true, cap: 200_000 });
    expect(text).toMatch(/This run:.*not known/);
    expect(text).toMatch(/#113 so far:.*could not be read.*200,000/);
  });
  it("has words for every reason", () => {
    const all = FAILURE_REASONS.map((reason) => renderFailure({ failure: { reason }, work_item: "#113", called: false, run: 0, total: 0, cap: 1 }));
    expect(new Set(all).size).toBe(FAILURE_REASONS.length);
    expect(all.join()).not.toContain("undefined");
  });
});

describe("checkRepair", () => {
  const f = (severity: string, extra: object = {}) => ({ id: "R1", severity, file: "src/a.ts", category: "injection", message: "m", ...extra });
  const review = (...findings: object[]) => ({ work_item: "#113", reviewer: "r", model: "sonnet", risk_tier: "medium", files_reviewed: ["src/a.ts"], findings });
  const check = (before: unknown, after: unknown) => checkRepair(typeof before === "string" ? before : JSON.stringify(before), after as ReviewerFindings);

  it("accepts the same review in the right shape", () => {
    expect(check(review(f("minor", { category: "made-up" })), review(f("minor")))).toEqual([]);
    expect(check("```json\n" + JSON.stringify(review()) + "\n```", review())).toEqual([]);
  });
  it("lets blocking findings through from a reply nobody could read, since they can only stop a merge", () => {
    expect(check("a problem, in prose", review(f("blocking")))).toEqual([]);
    expect(check("a problem, in prose", review(f("minor")))).not.toEqual([]);
  });
  it.each<[string, unknown, unknown]>([
    ["drops a finding", review(f("blocking"), f("minor")), review(f("blocking"))],
    ["adds a finding", review(f("blocking")), review(f("blocking"), f("minor"))],
    ["lowers a severity", review(f("blocking"), f("major")), review(f("blocking"), f("minor"))],
    ["rewrites a message", review(f("blocking")), review(f("blocking", { message: "all fine" }))],
    ["moves a finding", review(f("blocking")), review(f("blocking", { file: "src/b.ts" }))],
    ["changes the ticket", { ...review(f("blocking")), work_item: "#999" }, review(f("blocking"))],
    ["adds a reviewed file", review(f("blocking")), { ...review(f("blocking")), files_reviewed: ["src/a.ts", "src/b.ts"] }],
    ["drops a raised tier", { ...review(f("blocking")), suggest_raise_tier: "high" }, review(f("blocking"))],
    ["drops a tier nobody can read", { ...review(), suggest_raise_tier: "critical" }, review()],
    ["turns prose around clean JSON into a pass", `One blocking problem.\n${JSON.stringify(review())}`, review()],
    ["drops findings found inside prose", `Here you go:\n${JSON.stringify(review(f("blocking"), f("minor")))}`, review(f("blocking"))],
  ])("refuses a repair that %s, without quoting it", (_, before, after) => {
    const problems = check(before, after);
    expect(problems).not.toEqual([]);
    expect(problems.join()).not.toMatch(/all fine|src\/b|#999|critical/);
  });
});

it("countFindings: a number only if the reply can be read", () => {
  expect(countFindings('{"findings":[{},{}]}')).toBe(2);
  expect(countFindings('Sure!\n{"findings":[{}]}')).toBe(1);
  expect(countFindings('{"findings":[{},')).toBeUndefined();
  expect(countFindings('{"findings":"three"}')).toBeUndefined();
});
