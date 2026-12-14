// Fixer with known-fix lookup (#11). All fixture data is synthetic. No live data.
// Tests never call a model: the end-to-end case uses a scripted stand-in for the
// fixer subagent that takes its change from the stored fix commit.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { changeRisk, requiredChecks } from "./gate-helpers.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { Finding, Fingerprint, FixerResult, PreventionRecord, ReviewerFindings } from "../src/contracts.js";
import {
  MAX_EXACT_FIXES,
  MAX_HINT_FIXES,
  buildFixBrief,
  findKnownFixes,
  gitChangedFiles,
  parseFixerOutput,
  renderFixPrompt,
  reopenedGroups,
  rereviewDiff,
  revertedRefs,
  type FixBrief,
  type FixStore,
} from "../src/fix.js";
import { readFingerprintStore, readPreventionStore } from "../src/recurrence.js";
import { buildReviewBrief } from "../src/review.js";
import { newWorkItem, transition, type WorkEvent, type WorkItem } from "../src/state.js";

const W = "#11" as const;
const NOW = new Date("2026-12-11T12:00:00Z");

const fp = (o: Partial<Fingerprint> = {}): Fingerprint => ({
  category: "null-handling",
  detail: "Optional value used before a presence check",
  area: "demo-app",
  paths: ["demo-app/src/a.ts"],
  fix_ref: "aaaaaaa",
  source: "review",
  date: "2026-11-01",
  ...o,
});

const finding = (o: Partial<Finding> = {}, cand: Partial<Fingerprint> = {}): Finding => ({
  id: "R1",
  severity: "blocking",
  file: "demo-app/src/new.ts",
  line: 3,
  category: "null-handling",
  message: "Optional value read without a check.",
  fingerprint_candidate: fp({ paths: ["demo-app/src/new.ts"], date: "2026-12-11", fix_ref: undefined, ...cand }),
  ...o,
});

function apply(item: WorkItem, event: WorkEvent): WorkItem {
  const r = transition(item, event, DEFAULT_CONFIG, NOW);
  if (!r.ok) throw new Error(r.error);
  return r.item;
}

describe("known-fix lookup", () => {
  it("offers same category and area as exact, most recent first", () => {
    const store: FixStore = {
      fingerprints: [
        fp({ fix_ref: "aaaaaaa", date: "2026-10-01" }),
        fp({ fix_ref: "bbbbbbb", date: "2026-11-01" }),
        fp({ fix_ref: "ccccccc", date: "2026-11-05", area: "admin-app" }),
        fp({ fix_ref: "ddddddd", date: "2026-11-09", category: "error-handling" }),
      ],
    };
    const fixes = findKnownFixes(finding(), store);
    expect(fixes.map((f) => [f.fix_ref, f.match])).toEqual([
      ["bbbbbbb", "exact"],
      ["aaaaaaa", "exact"],
    ]);
  });

  it("breaks date ties by same detail, then shared paths", () => {
    const store: FixStore = {
      fingerprints: [
        fp({ fix_ref: "aaaaaaa", detail: "Something else" }),
        fp({ fix_ref: "bbbbbbb" }),
        fp({ fix_ref: "ccccccc", paths: ["demo-app/src/new.ts"] }),
      ],
    };
    expect(findKnownFixes(finding(), store).map((f) => f.fix_ref)).toEqual(["ccccccc", "bbbbbbb", "aaaaaaa"]);
  });

  it("matches area case- and slash-insensitively, like the recurrence groups", () => {
    const store: FixStore = { fingerprints: [fp({ area: "Demo-App/" })] };
    expect(findKnownFixes(finding(), store)[0]?.match).toBe("exact");
  });

  it("falls back to other areas as hints only when there is no exact match", () => {
    const store: FixStore = { fingerprints: [fp({ area: "admin-app", fix_ref: "ccccccc" })] };
    expect(findKnownFixes(finding(), store)).toEqual([
      expect.objectContaining({ fix_ref: "ccccccc", match: "hint", area: "admin-app" }),
    ]);
  });

  it("ignores fingerprints with no fix and other categories", () => {
    const store: FixStore = { fingerprints: [fp({ fix_ref: undefined }), fp({ category: "type-any" })] };
    expect(findKnownFixes(finding(), store)).toEqual([]);
  });

  it("skips reverted fixes, matching short and full SHAs", () => {
    const full = "bbbbbbb1234567890abcdef1234567890abcdef0";
    const store: FixStore = {
      fingerprints: [fp({ fix_ref: "aaaaaaa", date: "2026-10-01" }), fp({ fix_ref: "bbbbbbb", date: "2026-11-01" })],
      reverted: [full],
    };
    expect(findKnownFixes(finding(), store).map((f) => f.fix_ref)).toEqual(["aaaaaaa"]);
  });

  it("skips a group whose prevention was reopened, then offers hints", () => {
    const prevention: PreventionRecord[] = [{ category: "null-handling", area: "demo-app", rung: 2, landed: "2026-10-15" }];
    const store: FixStore = {
      fingerprints: [
        fp({ fix_ref: "aaaaaaa", date: "2026-10-01" }),
        fp({ fix_ref: undefined, date: "2026-11-01" }),
        fp({ fix_ref: "ccccccc", area: "admin-app" }),
      ],
      prevention,
    };
    expect(reopenedGroups(store.fingerprints, prevention)).toEqual(new Set(["null-handling:demo-app"]));
    expect(findKnownFixes(finding(), store).map((f) => [f.fix_ref, f.match])).toEqual([["ccccccc", "hint"]]);
  });

  it("trusts a group whose prevention has not recurred", () => {
    const prevention: PreventionRecord[] = [{ category: "null-handling", area: "demo-app", rung: 2, landed: "2026-12-01" }];
    const store: FixStore = { fingerprints: [fp()], prevention };
    expect(findKnownFixes(finding(), store).map((f) => f.match)).toEqual(["exact"]);
  });

  it("offers each fix once and caps the list", () => {
    const many = Array.from({ length: 6 }, (_, i) => fp({ fix_ref: `${i}aaaaaa`, date: `2026-11-0${i + 1}` }));
    const store: FixStore = { fingerprints: [...many, fp({ fix_ref: "5aaaaaa", date: "2026-01-01" })] };
    const fixes = findKnownFixes(finding(), store);
    expect(fixes).toHaveLength(MAX_EXACT_FIXES);
    expect(new Set(fixes.map((f) => f.fix_ref)).size).toBe(MAX_EXACT_FIXES);
    const hints = findKnownFixes(finding(), { fingerprints: many.map((f) => ({ ...f, area: "admin-app" })) });
    expect(hints).toHaveLength(MAX_HINT_FIXES);
  });

  it("reads reverted commits from git log bodies", () => {
    const log = "Revert \"x\"\n\nThis reverts commit 0123abcd0123abcd0123abcd0123abcd0123abcd.\n\nfix: y\n";
    expect(revertedRefs(log)).toEqual(["0123abcd0123abcd0123abcd0123abcd0123abcd"]);
  });
});

describe("fixer brief and prompt", () => {
  const store: FixStore = {
    fingerprints: [fp({ fix_ref: "aaaaaaa" }), fp({ category: "a11y-label", area: "admin-app", fix_ref: "knowledge/a11y-label--admin-app.md" })],
  };
  const r2 = finding({ id: "R2", category: "a11y-label" }, { category: "a11y-label", detail: "Icon-only button has no accessible name" });
  const brief = buildFixBrief({ work_item: W, round: 1, findings: [finding(), r2, finding({ id: "R3", category: "type-any" }, { category: "type-any" })] }, store);
  const prompt = renderFixPrompt(brief);

  it("labels exact fixes, hints and no match differently", () => {
    expect(prompt).toContain("work_item: #11\nround: 1");
    expect(prompt).toMatch(/### R1[\s\S]*Known fixes \(same category and area[\s\S]*`git show aaaaaaa`/);
    expect(prompt).toMatch(/### R2[\s\S]*Hints \(a similar issue in another area[\s\S]*Read `knowledge\/a11y-label--admin-app.md`/);
    expect(prompt).toMatch(/### R3[\s\S]*Known fixes: none/);
  });

  it("rejects a bad round, no findings and duplicate ids", () => {
    expect(() => buildFixBrief({ work_item: W, round: 0, findings: [finding()] }, store)).toThrow(/round/);
    expect(() => buildFixBrief({ work_item: W, round: 1, findings: [] }, store)).toThrow(/no findings/);
    expect(() => buildFixBrief({ work_item: W, round: 1, findings: [finding(), finding()] }, store)).toThrow(/more than once/);
  });
});

describe("parseFixerOutput", () => {
  const store: FixStore = { fingerprints: [fp({ fix_ref: "aaaaaaa" }), fp({ category: "type-any", area: "admin-app", fix_ref: "bbbbbbb" })] };
  const brief: FixBrief = buildFixBrief(
    { work_item: W, round: 2, findings: [finding(), finding({ id: "R2", category: "type-any" }, { category: "type-any" })] },
    store,
  );
  const good: FixerResult = {
    work_item: W,
    model: "sonnet",
    round: 2,
    revision: "1234567",
    outcomes: [
      { finding_id: "R1", status: "fixed", known_fix_ref: "aaaaaaa", known_fix_match: "exact" },
      { finding_id: "R2", status: "fixed", known_fix_ref: "bbbbbbb", known_fix_match: "hint" },
    ],
    changed_files: ["demo-app/src/new.ts"],
  };
  const reply = (o: Partial<FixerResult>) => JSON.stringify({ ...good, ...o });
  const errorsFor = (text: string) => {
    const r = parseFixerOutput(text, brief);
    return r.ok ? [] : r.errors.join("\n");
  };

  it("accepts a valid reply, with or without a code fence", () => {
    expect(parseFixerOutput(JSON.stringify(good), brief).ok).toBe(true);
    expect(parseFixerOutput("```json\n" + JSON.stringify(good) + "\n```", brief).ok).toBe(true);
  });

  it("requires known_fix_ref and known_fix_match together (contract)", () => {
    expect(errorsFor(reply({ outcomes: [{ finding_id: "R1", status: "fixed", known_fix_ref: "aaaaaaa" }, good.outcomes[1]!] }))).toMatch(/known_fix_match/);
  });

  it.each([
    ["not JSON", "here you go", /not JSON/],
    ["wrong work item", reply({ work_item: "#12" }), /work_item #12/],
    ["wrong round", reply({ round: 1 }), /round 1 does not match 2/],
    ["missing outcome", reply({ outcomes: [good.outcomes[0]!] }), /R2 has no outcome/],
    ["unknown finding", reply({ outcomes: [...good.outcomes, { finding_id: "R9", status: "fixed" }] }), /unknown finding R9/],
    ["duplicate outcome", reply({ outcomes: [...good.outcomes, { finding_id: "R1", status: "skipped" }] }), /more than one/],
    ["fix not offered", reply({ outcomes: [{ ...good.outcomes[0]!, known_fix_ref: "fffffff" }, good.outcomes[1]!] }), /fffffff was not offered/],
    ["hint claimed as exact", reply({ outcomes: [good.outcomes[0]!, { ...good.outcomes[1]!, known_fix_match: "exact" }] }), /is hint, not exact/],
    ["known fix on a skip", reply({ outcomes: [{ ...good.outcomes[0]!, status: "skipped" }, good.outcomes[1]!] }), /status is skipped/],
    ["fixed but nothing changed", reply({ revision: undefined, changed_files: [] }), /changed_files is empty/],
    ["changes but no revision", reply({ revision: undefined }), /no revision/],
    ["path out of repo", reply({ changed_files: ["demo-app/../../etc/x"] }), /leaves the repo/],
  ])("rejects %s", (_name, text, pattern) => {
    expect(errorsFor(text)).toMatch(pattern);
  });

  it("accepts a round that changed nothing when nothing is marked fixed", () => {
    const none = reply({
      revision: undefined,
      changed_files: [],
      outcomes: [{ finding_id: "R1", status: "disputed", note: "n/a" }, { finding_id: "R2", status: "deferred" }],
    });
    expect(parseFixerOutput(none, brief).ok).toBe(true);
  });
});

describe("rereviewDiff", () => {
  const section = (f: string) => `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n-a\n+b\n`;
  const diff = section("x.ts") + section("y.ts") + section("z.ts");

  it("keeps only the changed files", () => {
    expect(rereviewDiff(diff, ["y.ts", "z.ts"])).toBe(section("y.ts") + section("z.ts"));
  });

  it("falls back to the full diff when nothing was recorded or nothing matches", () => {
    expect(rereviewDiff(diff, [])).toBe(diff);
    expect(rereviewDiff(diff, ["other.ts"])).toBe(diff);
  });
});

describe("gate after a fix round", () => {
  const findings: ReviewerFindings = {
    work_item: W,
    reviewer: "reviewer-lite",
    model: "sonnet",
    risk_tier: "medium",
    files_reviewed: ["demo-app/src/new.ts"],
    findings: [finding()],
  };
  const pass = requiredChecks(W, [], "1234567");
  const toFixing = () =>
    [
      { type: "intake_checked", has_acceptance_criteria: true },
      { type: "plan_ready" },
      { type: "build_done", revision: "1234567" },
      { type: "checks_done", results: pass },
      { type: "review_done", findings, risk: changeRisk(W, ["demo-app/src/new.ts"]) },
    ].reduce((item, e) => apply(item, e as WorkEvent), newWorkItem(W));
  // The brief offered fp() (fix_ref aaaaaaa) as an exact known fix for R1.
  const brief = buildFixBrief({ work_item: W, round: 1, findings: [finding()] }, { fingerprints: [fp()] });

  it("goes back through checks, records the re-review scope and the known fix", () => {
    const fixing = toFixing();
    expect(fixing.state).toBe("fixing");
    const result: FixerResult = {
      work_item: W,
      model: "sonnet",
      round: 1,
      revision: "89abcde",
      outcomes: [{ finding_id: "R1", status: "fixed", known_fix_ref: "aaaaaaa", known_fix_match: "exact" }],
      changed_files: ["demo-app/src/new.ts", "demo-app/test/new.test.ts", "demo-app/src/new.ts"],
    };
    const after = apply(fixing, { type: "fix_done", result, brief, changed_files: ["demo-app/src/new.ts", "demo-app/test/new.test.ts"] });
    expect(after.state).toBe("checks");
    expect(after.rereview_files).toEqual(["demo-app/src/new.ts", "demo-app/test/new.test.ts"]);
    expect(after.history.at(-1)?.note).toBe("known fix(es): R1=aaaaaaa (exact)");
  });

  it("clears the scope when the fixer result is unclear, so the next review is full", () => {
    const fixing = { ...toFixing(), rereview_files: ["stale.ts"] };
    const bad: WorkEvent = { type: "fix_done", result: { nonsense: true }, brief, changed_files: [] };
    // Default: an unclear result escalates to a human.
    expect(apply(fixing, bad).blocked?.reason).toBe("ambiguous-result");
    // Escalation off: treated as a failure and sent back through checks, with a full review next.
    const quiet = { ...DEFAULT_CONFIG, escalation: { ...DEFAULT_CONFIG.escalation, on_ambiguous_result: false } };
    const r = transition(fixing, bad, quiet, NOW);
    expect(r.ok && r.item.state).toBe("checks");
    expect(r.ok && r.item.rereview_files).toBeUndefined();
  });
});

// ---- done when: a seeded known issue is fixed using the stored fix ----

const FIXTURE = fileURLToPath(new URL("./fixtures/synthetic/fixer/", import.meta.url));
const fixture = (p: string) => readFileSync(join(FIXTURE, p), "utf8");

describe("seeded known issue is fixed using the stored fix", () => {
  let repo: string;
  let stored: string;
  let reverted: string;
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=factory-test", "-c", "user.email=factory-test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  const put = (path: string, text: string) => {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), text);
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "factory-fixer-"));
    git("init", "-q", "-b", "main");
    put("demo-app/src/basket.ts", fixture("repo/basket.before.ts.txt"));
    git("add", ".");
    git("commit", "-q", "-m", "basket total");
    put("demo-app/src/basket.ts", fixture("repo/basket.fixed.ts.txt"));
    git("commit", "-q", "-am", "fix: default a missing discount to zero");
    stored = git("rev-parse", "HEAD");
    put("demo-app/src/basket.ts", fixture("repo/basket.fixed.ts.txt").replace("?? 0", "|| 0"));
    git("commit", "-q", "-am", "fix: alternative guard");
    reverted = git("rev-parse", "HEAD");
    git("revert", "--no-edit", reverted);

    const store = fixture("knowledge/fingerprints.jsonl").replace("@stored-fix", stored).replace("@reverted-fix", reverted);
    put("knowledge/fingerprints.jsonl", store);
    put("knowledge/prevention.jsonl", fixture("knowledge/prevention.jsonl"));
    git("add", ".");
    git("commit", "-q", "-m", "knowledge store");

    git("checkout", "-q", "-b", "feat/42-checkout");
    put("demo-app/src/checkout.ts", fixture("repo/checkout.ts.txt"));
    put("demo-app/src/labels.ts", fixture("repo/labels.ts.txt"));
    put("demo-app/src/format.ts", fixture("repo/format.ts.txt"));
    git("add", ".");
    git("commit", "-q", "-m", "checkout total, close button, pence formatting");
  });

  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  /** Scripted stand-in for the fixer subagent: takes its change from the stored fix commit. */
  function stubFixer(brief: FixBrief): string {
    const [r1, r2] = brief.items;
    const exact = r1!.known_fixes[0]!;
    const patch = git("show", "--format=", exact.fix_ref);
    const removed = patch.split("\n").find((l) => l.startsWith("-") && !l.startsWith("---"))!.slice(1);
    const added = patch.split("\n").find((l) => l.startsWith("+") && !l.startsWith("+++"))!.slice(1);
    let pre = 0;
    while (removed[pre] === added[pre]) pre++;
    let suf = 0;
    while (suf < removed.length - pre && removed.at(-1 - suf) === added.at(-1 - suf)) suf++;
    const from = removed.slice(pre, removed.length - suf);
    const to = added.slice(pre, added.length - suf);
    const target = join(repo, r1!.finding.file);
    writeFileSync(target, readFileSync(target, "utf8").replace(from, to));

    // R2 has only a hint: used as a guide for its own fix, not copied.
    const labels = join(repo, r2!.finding.file);
    writeFileSync(labels, readFileSync(labels, "utf8").replace('class="icon-close">', 'class="icon-close" aria-label="Close">'));

    git("commit", "-q", "-am", "fix: review findings");
    return JSON.stringify({
      work_item: brief.work_item,
      model: "scripted-stub",
      round: brief.round,
      revision: git("rev-parse", "--short", "HEAD"),
      outcomes: [
        { finding_id: r1!.finding.id, status: "fixed", known_fix_ref: exact.fix_ref, known_fix_match: exact.match },
        { finding_id: r2!.finding.id, status: "fixed", known_fix_ref: r2!.known_fixes[0]!.fix_ref, known_fix_match: "hint" },
      ],
      changed_files: git("diff", "--name-only", "HEAD~1", "HEAD").split("\n"),
    });
  }

  it("offers the stored fix, skips the reverted one, applies it, and re-reviews only changed files", async () => {
    const review = JSON.parse(fixture("review-findings.json")) as ReviewerFindings;
    const store: FixStore = {
      fingerprints: await readFingerprintStore(join(repo, "knowledge/fingerprints.jsonl")),
      prevention: await readPreventionStore(join(repo, "knowledge/prevention.jsonl")),
      reverted: revertedRefs(git("log", "--format=%B", "main")),
    };
    expect(store.reverted).toEqual([reverted]);

    // Orchestrator: review found blocking issues, so round 1 starts.
    let item = [
      { type: "intake_checked", has_acceptance_criteria: true },
      { type: "plan_ready" },
      { type: "build_done", revision: git("rev-parse", "--short", "HEAD") },
      { type: "checks_done", results: requiredChecks(W, [], git("rev-parse", "--short", "HEAD")) },
      { type: "review_done", findings: review, risk: changeRisk(W, git("diff", "--name-only", "main...HEAD").split("\n"), "medium") },
    ].reduce((acc, e) => apply(acc, e as WorkEvent), newWorkItem(W));
    expect(item.state).toBe("fixing");

    const brief = buildFixBrief({ work_item: W, round: item.fix_rounds, findings: review.findings }, store);
    const [r1, r2] = brief.items;
    // R1: the stored fix, exact. The newer reverted fix and the admin-app fix are not offered.
    expect(r1!.known_fixes.map((k) => [k.fix_ref, k.match])).toEqual([[stored, "exact"]]);
    // R2: demo-app group was reopened after prevention #90, so only the admin-app hint.
    expect(r2!.known_fixes.map((k) => [k.fix_ref, k.match])).toEqual([["a1a2a3a", "hint"]]);
    expect(renderFixPrompt(brief)).toContain(`git show ${stored}`);

    const reply = stubFixer(brief);
    expect(readFileSync(join(repo, "demo-app/src/checkout.ts"), "utf8")).toContain(
      "return subtotal - (basket.discount?.amount ?? 0) + delivery;",
    );
    const parsed = parseFixerOutput(reply, brief);
    expect(parsed).toMatchObject({ ok: true });

    // Gate: back through checks (no skipping), scope recorded for re-review from git, not the reply (#79).
    const before = git("rev-parse", "HEAD~1");
    item = apply(item, {
      type: "fix_done",
      result: JSON.parse(reply),
      brief,
      changed_files: await gitChangedFiles(repo, before, git("rev-parse", "HEAD")),
    });
    expect(item.state).toBe("checks");
    expect(item.rereview_files).toEqual(["demo-app/src/checkout.ts", "demo-app/src/labels.ts"]);
    expect(item.history.at(-1)?.note).toBe(`known fix(es): R1=${stored} (exact), R2=a1a2a3a (hint)`);
    item = apply(item, {
      type: "checks_done",
      results: requiredChecks(W, [], git("rev-parse", "--short", "HEAD")),
    });
    expect(item.state).toBe("review");

    // Incremental re-review: format.ts is in the branch diff but was not touched by the fix.
    const full = git("diff", "--no-color", "main...HEAD");
    expect(full).toContain("demo-app/src/format.ts");
    const rebrief = buildReviewBrief({ work_item: W, risk_tier: "medium", diff: rereviewDiff(full, item.rereview_files ?? []) });
    expect(rebrief.files).toEqual(["demo-app/src/checkout.ts", "demo-app/src/labels.ts"]);
  });
});
