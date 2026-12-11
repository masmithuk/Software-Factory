// All fixture data is synthetic. No live data.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, validateConfig } from "../src/config.js";
import { validatePreventionRecord, type Fingerprint, type PreventionRecord } from "../src/contracts.js";
import {
  analyseRecurrence,
  groupKey,
  occurrenceWeight,
  PREVENTION_PATH,
  readFingerprintStore,
  runRecurrenceJob,
  THRESHOLDS,
} from "../src/recurrence.js";

const DEMO_FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "recurrence-demo");

function fp(over: Partial<Fingerprint> = {}): Fingerprint {
  return {
    category: "null-handling",
    detail: "Optional value used before a presence check.",
    area: "demo-app",
    paths: ["demo-app/src/basket.ts"],
    source: "review",
    date: "2026-10-01",
    ...over,
  };
}

const only = (fps: Fingerprint[], prevention: PreventionRecord[] = []) => {
  const { groups } = analyseRecurrence(fps, prevention, DEFAULT_CONFIG);
  expect(groups).toHaveLength(1);
  return groups[0]!;
};

describe("thresholds (1 log, 2 note, 3+ prevention)", () => {
  it("first occurrence is logged only", () => {
    const g = only([fp()]);
    expect(g).toMatchObject({ action: "log", occurrences: 1, score: 1 });
    expect(g.suggested_rung).toBeUndefined();
  });

  it("second occurrence asks for a knowledge note", () => {
    const g = only([fp(), fp({ date: "2026-10-05" })]);
    expect(g).toMatchObject({ action: "note", score: 2, suggested_rung: 1, suggested_step: "Knowledge note" });
  });

  it("third occurrence suggests a prevention ticket on the next rung", () => {
    const g = only([fp(), fp({ date: "2026-10-05" }), fp({ date: "2026-10-09" })]);
    expect(g).toMatchObject({ action: "prevention", score: 3, suggested_rung: 2 });
    expect(g.suggested_step).toMatch(/skill or checklist/i);
  });

  it("thresholds match design §9", () => {
    expect(THRESHOLDS).toEqual({ note: 2, prevention: 3 });
  });
});

describe("grouping", () => {
  it("groups by category and area, ignoring detail wording and area case", () => {
    const g = only([fp(), fp({ detail: "Different words.", area: " Demo-App/ ", date: "2026-10-03" })]);
    expect(g.key).toBe("null-handling:demo-app");
    expect(g.occurrences).toBe(2);
  });

  it("keeps different categories and areas apart", () => {
    const { groups } = analyseRecurrence(
      [fp(), fp({ category: "type-any" }), fp({ area: "orchestrator" })],
      [],
      DEFAULT_CONFIG,
    );
    expect(groups.map((g) => g.key).sort()).toEqual([
      "null-handling:demo-app",
      "null-handling:orchestrator",
      "type-any:demo-app",
    ]);
  });

  it("collects paths, fix refs and the date range", () => {
    const g = only([
      fp({ date: "2026-10-09", paths: ["demo-app/src/b.ts"], fix_ref: "r2" }),
      fp({ date: "2026-10-01", paths: ["demo-app/src/a.ts", "demo-app/src/b.ts"], fix_ref: "r1" }),
    ]);
    expect(g).toMatchObject({
      first_seen: "2026-10-01",
      last_seen: "2026-10-09",
      paths: ["demo-app/src/a.ts", "demo-app/src/b.ts"],
      fix_refs: ["r1", "r2"],
    });
  });

  it("is deterministic regardless of input order", () => {
    const fps = [fp(), fp({ category: "type-any" }), fp({ date: "2026-10-04" }), fp({ category: "injection" })];
    const a = analyseRecurrence(fps, [], DEFAULT_CONFIG);
    const b = analyseRecurrence([...fps].reverse(), [], DEFAULT_CONFIG);
    expect(b).toEqual(a);
  });
});

describe("weighting", () => {
  it.each(["secret-like", "live-data-like", "injection", "dep-risk"] as const)(
    "a first %s occurrence counts as 2 and reaches the note threshold",
    (category) => {
      expect(only([fp({ category })])).toMatchObject({ action: "note", score: 2 });
    },
  );

  it("a second security occurrence triggers a prevention ticket", () => {
    const g = only([fp({ category: "injection" }), fp({ category: "injection", date: "2026-10-02" })]);
    expect(g).toMatchObject({ action: "prevention", score: 4 });
    expect(g.reason).toContain("weighted 4");
  });

  it("an occurrence on a risk.paths.high path gets the high_path weight", () => {
    expect(occurrenceWeight(fp({ paths: ["auth/session.ts"] }), DEFAULT_CONFIG)).toBe(2);
    expect(only([fp({ paths: ["infra/main.tf"] })])).toMatchObject({ action: "note", score: 2 });
  });

  it("uses the larger weight when both apply, not the sum", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.recurrence.weights = { security: 3, high_path: 2 };
    expect(occurrenceWeight(fp({ category: "secret-like", paths: ["auth/x.ts"] }), config)).toBe(3);
  });

  it("weights and security categories come from config", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.recurrence.weights.security = 1;
    config.recurrence.security_categories = ["type-any"];
    expect(occurrenceWeight(fp({ category: "injection" }), config)).toBe(1);
    expect(occurrenceWeight(fp({ category: "type-any" }), DEFAULT_CONFIG)).toBe(1);
  });

  it("config defaults to weight 2 and rejects bad values", () => {
    expect(DEFAULT_CONFIG.recurrence.weights).toEqual({ security: 2, high_path: 2 });
    const bad = validateConfig({ recurrence: { weights: { security: 0 }, security_categories: ["not-a-category"] } });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.issues.map((i) => i.path)).toEqual([
        "recurrence.weights.security",
        "recurrence.security_categories[0]",
      ]);
    }
  });
});

describe("prevention ladder and reopening", () => {
  const three = [fp({ date: "2026-10-01" }), fp({ date: "2026-10-05" }), fp({ date: "2026-10-09" })];
  const landed = (rung: PreventionRecord["rung"], date = "2026-10-10"): PreventionRecord => ({
    category: "null-handling",
    area: "demo-app",
    rung,
    landed: date,
    ticket: "#40",
  });

  it("watches a group whose prevention landed with no recurrence since", () => {
    const g = only(three, [landed(2)]);
    expect(g).toMatchObject({ action: "watching", ticket: "#40", since_prevention: 0 });
    expect(g.suggested_rung).toBeUndefined();
  });

  it("reopens the ticket one rung up when the issue recurs after prevention", () => {
    const g = only([...three, fp({ date: "2026-11-01" })], [landed(2)]);
    expect(g).toMatchObject({ action: "reopen", ticket: "#40", since_prevention: 1, suggested_rung: 3 });
    expect(g.suggested_step).toMatch(/automated check/i);
  });

  it("reopens however long the group was quiet after prevention landed (no time window)", () => {
    const g = only([...three, fp({ date: "2027-11-01" })], [landed(2, "2026-10-10")]);
    expect(g).toMatchObject({ action: "reopen", ticket: "#40", since_prevention: 1, suggested_rung: 3 });
  });

  it("an occurrence on the landing day does not count as recurrence", () => {
    expect(only([...three, fp({ date: "2026-10-10" })], [landed(2)]).action).toBe("watching");
  });

  it("uses the latest landed rung for the group", () => {
    const g = only([...three, fp({ date: "2026-12-01" })], [landed(2, "2026-10-10"), landed(3, "2026-11-01")]);
    expect(g).toMatchObject({ action: "reopen", suggested_rung: 4 });
  });

  it("stays at rung 5 and flags a human decision at the top of the ladder", () => {
    const g = only([...three, fp({ date: "2026-11-01" })], [landed(5)]);
    expect(g).toMatchObject({ action: "reopen", suggested_rung: 5 });
    expect(g.reason).toMatch(/human design decision/);
  });

  it("lists reopen and prevention groups first", () => {
    const { groups } = analyseRecurrence(
      [fp({ category: "type-any" }), ...three, fp({ category: "weak-test" }), fp({ category: "weak-test" })],
      [],
      DEFAULT_CONFIG,
    );
    expect(groups.map((g) => g.action)).toEqual(["prevention", "note", "log"]);
  });

  it("validates prevention records", () => {
    expect(validatePreventionRecord(landed(2)).ok).toBe(true);
    expect(validatePreventionRecord({ ...landed(2), rung: 6 }).ok).toBe(false);
    expect(validatePreventionRecord({ ...landed(2), ticket: "40" }).ok).toBe(false);
  });
});

describe("on-demand job", () => {
  it("seeded repeat issue in the demo-app fixture yields a prevention suggestion", async () => {
    const { groups } = await runRecurrenceJob(DEMO_FIXTURE);
    const top = groups[0]!;
    expect(top).toMatchObject({
      key: "null-handling:demo-app",
      action: "prevention",
      occurrences: 3,
      suggested_rung: 2,
      fix_refs: ["demo-fix-1", "demo-fix-2", "demo-fix-3"],
    });
    expect(groups.find((g) => g.category === "style-rule")?.action).toBe("log");
  });

  it("reopens in a repo where prevention landed before the latest repeat", async () => {
    const root = mkdtempSync(join(tmpdir(), "recurrence-"));
    mkdirSync(join(root, "knowledge"));
    writeFileSync(
      join(root, "knowledge", "fingerprints.jsonl"),
      [fp(), fp({ date: "2026-11-20" })].map((f) => JSON.stringify(f)).join("\n") + "\n",
    );
    writeFileSync(
      join(root, PREVENTION_PATH),
      JSON.stringify({ category: "null-handling", area: "demo-app", rung: 1, landed: "2026-10-15" }) + "\n",
    );
    const { groups } = await runRecurrenceJob(root);
    expect(groups[0]).toMatchObject({ action: "reopen", suggested_rung: 2, since_prevention: 1 });
  });

  it("an empty repo gives an empty report", async () => {
    expect(await runRecurrenceJob(mkdtempSync(join(tmpdir(), "recurrence-")))).toEqual({ groups: [] });
  });

  it("rejects an invalid store with line numbers", async () => {
    const root = mkdtempSync(join(tmpdir(), "recurrence-"));
    const file = join(root, "fingerprints.jsonl");
    writeFileSync(file, `${JSON.stringify(fp())}\nnot json\n${JSON.stringify({ ...fp(), category: "nope" })}\n`);
    await expect(readFingerprintStore(file)).rejects.toThrow(/line 2: not valid JSON[\s\S]*line 3/);
  });

  it("group keys are stable", () => {
    expect(groupKey("type-any", "Orchestrator/")).toBe("type-any:orchestrator");
  });
});
