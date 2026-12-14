// All fixture data is synthetic. No live data.
// Planted "live-looking" values are read from the data-guard hook's synthetic
// fixture, not copied here.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { buildFixBrief } from "../src/fix.js";
import { REV, changeRisk, requiredChecks } from "./gate-helpers.js";
import { DEFAULT_CONFIG, type FactoryConfig } from "../src/config.js";
import type { CheckResults, Finding, ReviewerFindings } from "../src/contracts.js";
import {
  BLOCKED_LABEL,
  DATA_GUARD_LOG,
  MAX_HISTORY_ROWS,
  buildEscalationIssue,
  escalate,
  githubIssueTracker,
  type DataGuardEvidence,
  type IssueTracker,
} from "../src/escalation.js";
import { newWorkItem, transition, type BlockReason, type WorkEvent, type WorkItem, type WorkState } from "../src/state.js";

const NOW = new Date("2026-12-11T12:00:00Z");
const ID = "#12" as const;

function cfg(esc: Partial<FactoryConfig["escalation"]> = {}): FactoryConfig {
  return { ...DEFAULT_CONFIG, edition: "lite", escalation: { ...DEFAULT_CONFIG.escalation, ...esc } };
}

function apply(item: WorkItem, event: WorkEvent, config = cfg()): WorkItem {
  const r = transition(item, event, config, NOW);
  if (!r.ok) throw new Error(r.error);
  return r.item;
}

function run(events: WorkEvent[], config = cfg(), start: WorkState = "checks", extra: Partial<WorkItem> = {}): WorkItem {
  return events.reduce((item, e) => apply(item, e, config), { ...newWorkItem(ID), state: start, ...extra } as WorkItem);
}

const checks = (...statuses: ("pass" | "fail" | "error")[]): CheckResults =>
  requiredChecks(ID, statuses.map((status, i) => ({ name: `check-${i}`, kind: "other", status })));

const blocking: Finding = {
  id: "F1",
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
};

const review = (findings: Finding[], extra: Partial<ReviewerFindings> = {}): ReviewerFindings => ({
  work_item: ID,
  reviewer: "reviewer-lite",
  model: "sonnet",
  risk_tier: "medium",
  files_reviewed: ["orchestrator/src/example.ts"],
  findings,
  ...extra,
});

const fixDone = (round: number): WorkEvent => ({
  type: "fix_done",
  result: { work_item: ID, model: "sonnet", round, revision: REV, outcomes: [{ finding_id: "F1", status: "fixed" }], changed_files: ["orchestrator/src/example.ts"] },
  brief: buildFixBrief({ work_item: ID, round, findings: [blocking] }, { fingerprints: [] }),
  changed_files: ["orchestrator/src/example.ts"],
});
const RISK = changeRisk(ID, ["orchestrator/src/example.ts"]);

/** Drive the real state machine to each default trigger (design §7). */
interface Trigger { reason: BlockReason; make: (config?: FactoryConfig) => WorkItem }
const TRIGGERS = {
  "3 fix rounds without green": {
    reason: "fix-round-cap",
    make: (c?: FactoryConfig) =>
      run(
        [
          { type: "checks_done", results: checks("fail") }, fixDone(1),
          { type: "checks_done", results: checks("fail") }, fixDone(2),
          { type: "checks_done", results: checks("fail") }, fixDone(3),
          { type: "checks_done", results: checks("fail") },
        ],
        c,
      ),
  },
  "same fingerprint recurring in one PR": {
    reason: "repeat-fingerprint",
    make: (c?: FactoryConfig) =>
      run(
        [
          { type: "review_done", risk: RISK, findings: review([blocking]) }, fixDone(1),
          { type: "checks_done", results: checks("pass") },
          { type: "review_done", risk: RISK, findings: review([blocking]) },
        ],
        c,
        "review",
      ),
  },
  "live-data guard tripped": {
    reason: "data-guard",
    make: (c?: FactoryConfig) => run([{ type: "guard_tripped", guard: "data-guard", detail: "synthetic" }], c, "building"),
  },
  "ambiguous check result": {
    reason: "ambiguous-result",
    make: (c?: FactoryConfig) => run([{ type: "checks_done", results: checks("error") }], c),
  },
  "cost cap hit": {
    reason: "cost-cap",
    make: (c?: FactoryConfig) => run([{ type: "guard_tripped", guard: "cost-cap", detail: "200000 tokens used" }], c, "building"),
  },
  "high-risk change after first review (Lite)": {
    reason: "high-risk",
    make: (c?: FactoryConfig) => run([{ type: "review_done", risk: RISK, findings: review([], { risk_tier: "high" }) }], c, "review"),
  },
} satisfies Record<string, Trigger>;

const HEADINGS = ["## What was attempted", "## Evidence", "## What is needed", "## Options"];

describe("escalation issues for each default trigger", () => {
  it.each(Object.entries(TRIGGERS))("%s → well-formed factory:blocked issue", (_name, t) => {
    const item = t.make();
    expect(item.state).toBe("blocked");
    expect(item.blocked?.reason).toBe(t.reason);

    const issue = buildEscalationIssue(item);
    expect(issue).toBeDefined();
    if (!issue) return;
    expect(issue.labels).toEqual([BLOCKED_LABEL]);
    expect(issue.title).toMatch(/^#12 blocked: \S/);
    expect(issue.body.startsWith(issue.marker)).toBe(true);
    expect(issue.marker).toBe(`<!-- factory:escalation work-item=#12 reason=${t.reason} -->`);

    // The four sections, in order, each with content.
    const at = HEADINGS.map((h) => issue.body.indexOf(`\n${h}\n`));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const sections = issue.body.split(/\n## [^\n]+\n/).slice(1);
    expect(sections).toHaveLength(4);
    for (const s of sections) expect(s.trim().length).toBeGreaterThan(0);

    expect(issue.body).toContain(`- Reason: \`${t.reason}\``);
    expect(issue.body).toMatch(/\n1\. \S[^\n]*\n2\. \S/);
    expect(issue.body).toContain(`| ${NOW.toISOString()} |`);
  });

  it("trigger-specific evidence", () => {
    expect(buildEscalationIssue(TRIGGERS["3 fix rounds without green"].make())?.title).toBe(
      "#12 blocked: 3 fix rounds without green",
    );
    expect(buildEscalationIssue(TRIGGERS["same fingerprint recurring in one PR"].make())?.body).toMatch(
      /Fingerprints seen in this PR: `[^`]+`/,
    );
    expect(buildEscalationIssue(TRIGGERS["cost cap hit"].make())?.body).toContain("- Detail: 200000 tokens used");
    expect(buildEscalationIssue(TRIGGERS["high-risk change after first review (Lite)"].make())?.body).toContain(
      "- Risk tier: high",
    );
  });

  it.each([
    ["same fingerprint recurring in one PR", { on_repeat_fingerprint: false }],
    ["cost cap hit", { on_cost_cap: false }],
    ["high-risk change after first review (Lite)", { high_risk_to_human: false }],
  ] as const)("%s with escalation off → no issue", async (name, esc) => {
    const item = TRIGGERS[name].make(cfg(esc));
    expect(item.state).toBe("blocked");
    expect(buildEscalationIssue(item)).toBeUndefined();
    const tracker = { createIssue: vi.fn() };
    expect(await escalate(item, tracker)).toEqual({ status: "skipped", reason: "escalation off for this trigger" });
    expect(tracker.createIssue).not.toHaveBeenCalled();
  });

  it("data guard still raises an issue when on_data_guard is false (Core safety rule)", () => {
    const item = TRIGGERS["live-data guard tripped"].make(cfg({ on_data_guard: false }));
    expect(buildEscalationIssue(item)?.labels).toEqual([BLOCKED_LABEL]);
  });

  it("no issue for an item that is not blocked", () => {
    expect(buildEscalationIssue({ ...newWorkItem(ID), state: "review" })).toBeUndefined();
  });

  it("long histories show only the latest steps", () => {
    const base = TRIGGERS["ambiguous check result"].make();
    const first = base.history[0];
    if (!first) throw new Error("expected history");
    const history = Array.from({ length: 25 }, (_, i) => ({ ...first, at: `2026-12-11T10:${String(i).padStart(2, "0")}:00.000Z` }));
    const body = buildEscalationIssue({ ...base, history })?.body ?? "";
    expect(body).toContain(`_Last ${MAX_HISTORY_ROWS} of 25 steps._`);
    expect(body).not.toContain("2026-12-11T10:14:00.000Z");
    expect(body).toContain("2026-12-11T10:24:00.000Z");
  });
});

describe("data-guard issues never include matched values", () => {
  const samples = JSON.parse(
    readFileSync(
      new URL("../../plugins/factory-core/hooks/data-guard/test/fixtures/synthetic/samples.json", import.meta.url),
      "utf8",
    ),
  ) as { positive: Record<string, string> };
  const planted = Object.values(samples.positive);

  /** The sensitive parts of each sample: tokens with a digit or '@', plus the name-list names. */
  const secrets = [
    ...new Set(
      planted.flatMap((s) =>
        s.split(/[\s,:"]+/).filter((t) => t.length >= 4 && (/[0-9@]/.test(t) || /^[A-Z][a-z]+$/.test(t))),
      ),
    ),
  ].filter((t) => !["Employee", "Address", "Test", "Street", "Leeds", "Card", "Sort", "IBAN", "Car"].includes(t));

  // Plant every sample into everything free-text: the guard detail, an earlier
  // history note, and a finding type (in case a caller passes a value there).
  const tripped = (() => {
    const earlier = run([{ type: "checks_done", results: checks("fail") }]);
    const noted = { ...earlier, history: earlier.history.map((h) => ({ ...h, note: planted.join(" | ") })) };
    return apply(noted, { type: "guard_tripped", guard: "data-guard", detail: planted.join("\n") }, cfg());
  })();

  const evidence: DataGuardEvidence = {
    ts: "2026-12-11T11:59:00.000Z",
    path: "demo-app/src/customers.ts",
    findings: [
      { type: "email", line: 4 },
      { type: "ni-number", line: 9 },
      { type: planted[1] ?? "", line: 12 },
      { type: "unscannable-file", line: 0 },
    ],
  };
  const body = buildEscalationIssue(tripped, { dataGuard: evidence })?.body ?? "";

  it("planted samples are really present in the item", () => {
    expect(secrets.length).toBeGreaterThan(15);
    expect(JSON.stringify(tripped)).toContain(planted[0]);
  });

  it("body contains no planted value, in full, in part, or as its last four characters", () => {
    expect(body.length).toBeGreaterThan(0);
    for (const s of planted) expect(body).not.toContain(s);
    const compact = body.replace(/[^A-Za-z0-9@]/g, "");
    for (const t of secrets) {
      const alnum = t.replace(/[^A-Za-z0-9@]/g, "");
      expect(body, t).not.toContain(t);
      expect(compact, t).not.toContain(alnum);
      if (/[0-9]/.test(alnum)) expect(body, `last four of ${t}`).not.toContain(alnum.slice(-4));
    }
  });

  it("says what kind, where, how many and when, and points to the local log", () => {
    expect(body).toContain("- Where: `demo-app/src/customers.ts`");
    expect(body).toContain("- When: 2026-12-11T11:59:00.000Z");
    expect(body).toContain("- Matches: 4");
    expect(body).toContain("  - email (line 4)");
    expect(body).toContain("  - ni-number (line 9)");
    expect(body).toContain("  - unrecognised-type (line 12)");
    expect(body).toContain("  - unscannable-file (whole file)");
    expect(body).toContain(`\`${DATA_GUARD_LOG}\``);
    expect(body).toContain("_History notes withheld for data-guard escalations._");
  });

  it("without structured evidence it still withholds everything and points to the log", () => {
    const bare = buildEscalationIssue(tripped)?.body ?? "";
    for (const s of planted) expect(bare).not.toContain(s);
    expect(bare).toContain("- Structured evidence not supplied.");
    expect(bare).toContain(`\`${DATA_GUARD_LOG}\``);
  });
});

describe("escalate and the GitHub tracker", () => {
  const blocked = () => TRIGGERS["ambiguous check result"].make();

  it("creates the issue through the tracker", async () => {
    const tracker: IssueTracker = { createIssue: vi.fn(async () => ({ number: 99, url: "https://github.test/i/99" })) };
    expect(await escalate(blocked(), tracker)).toEqual({ status: "created", number: 99, url: "https://github.test/i/99" });
    expect(tracker.createIssue).toHaveBeenCalledWith(expect.objectContaining({ labels: [BLOCKED_LABEL] }));
  });

  it("never throws when the tracker fails; the factory moves on", async () => {
    const tracker: IssueTracker = { createIssue: () => Promise.reject(new Error("boom")) };
    expect(await escalate(blocked(), tracker)).toEqual({ status: "failed", error: "boom" });
  });

  it("posts to the REST issues endpoint with the label", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ number: 7, html_url: "https://github.test/i/7" }), { status: 201 }));
    const tracker = githubIssueTracker({ owner: "acme", repo: "demo", token: "test-token-not-real", apiUrl: "https://api.github.test/", fetch });
    expect(await escalate(blocked(), tracker)).toEqual({ status: "created", number: 7, url: "https://github.test/i/7" });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.github.test/repos/acme/demo/issues");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-token-not-real");
    expect(JSON.parse(init.body as string)).toMatchObject({ labels: [BLOCKED_LABEL], title: expect.stringMatching(/^#12 blocked/) });
  });

  it("HTTP errors are reported without the token", async () => {
    const fetch = vi.fn(async () => new Response("nope", { status: 403 }));
    const tracker = githubIssueTracker({ owner: "acme", repo: "demo", token: "test-token-not-real", fetch });
    const r = await escalate(blocked(), tracker);
    expect(r).toEqual({ status: "failed", error: "GitHub issue create failed: HTTP 403" });
    expect(JSON.stringify(r)).not.toContain("test-token-not-real");
  });
});

// #73: the data guard's detail used to be copied into the history note, so a
// later escalation (after a human resumed the item) printed it in the issue.
describe("data-guard detail never reaches a later escalation via history (#73)", () => {
  // Synthetic sentinel standing in for a matched value. Not real data.
  const SENTINEL = "SYNTHETIC-SENTINEL-73-ZZQX";
  const human = { by: { kind: "human" as const, login: "synthetic-maintainer" }, via: "label" as const, reason: "cleared" };

  it("plan_ready → data-guard trip → resume → escalate: the issue body has no guard detail", () => {
    const item = run(
      [
        { type: "plan_ready" },
        { type: "guard_tripped", guard: "data-guard", detail: SENTINEL },
        { type: "resume", to: "building", fix_rounds: "keep", resolution: human },
        { type: "escalate", detail: "help" },
      ],
      cfg(),
      "planned",
    );
    expect(item.blocked?.reason).toBe("manual");
    const body = buildEscalationIssue(item)?.body ?? "";
    expect(body.length).toBeGreaterThan(0);
    expect(body).not.toContain(SENTINEL);
  });

  it("the work item's history never stores the guard detail", () => {
    const item = run([{ type: "guard_tripped", guard: "data-guard", detail: SENTINEL }], cfg(), "building");
    expect(JSON.stringify(item.history)).not.toContain(SENTINEL);
    expect(item.history.at(-1)?.note).toMatch(/^data-guard: /);
  });

  it("withholds old-format data-guard notes already saved in history", () => {
    const base = run([{ type: "escalate", detail: "help" }], cfg(), "building");
    const legacy = {
      ...base,
      history: [{ at: NOW.toISOString(), event: "guard_tripped", from: "building", to: "blocked", note: `data-guard: ${SENTINEL}` } as const, ...base.history],
    };
    const body = buildEscalationIssue(legacy)?.body ?? "";
    expect(body).toContain("help");
    expect(body).not.toContain(SENTINEL);
  });
});
