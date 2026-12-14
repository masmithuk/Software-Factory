// All fixture data is synthetic. No live data.
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CATEGORIES } from "../src/contracts.js";
import {
  appendFingerprints,
  buildClassifierPrompt,
  classifyFailures,
  serialiseFingerprint,
  FINGERPRINTS_PATH,
  type ClassifyRequest,
  type ClassifierRunner,
} from "../src/fingerprints.js";
import type { CapGuard } from "../src/usage.js";

const request: ClassifyRequest = {
  work_item: "#10",
  date: "2026-12-11",
  failures: [
    {
      id: "F1",
      source: "review",
      text: "Value may be undefined before use in getTotal().",
      paths: ["orchestrator/src/example.ts"],
      fix_ref: "abc1234",
    },
    {
      id: "C1",
      source: "check",
      text: "Button has no accessible name.",
      paths: ["demo-app/src/b.tsx", "demo-app/src/a.tsx", "demo-app/src/a.tsx"],
    },
  ],
};

const goodOutput = {
  work_item: "#10",
  model: "haiku",
  classifications: [
    { failure_id: "F1", category: "null-handling", detail: "optional value used unchecked", area: "orchestrator" },
    { failure_id: "C1", category: "a11y-label", detail: "button missing accessible name", area: "demo-app" },
  ],
  unclassified: [],
};

const runnerReturning = (out: unknown): ClassifierRunner => async () => out;
/** These tests are about classification, not the cap (#116 has its own tests). */
const underCap: CapGuard = async () => ({ ok: true, total: 0, cap: 200_000 });

describe("buildClassifierPrompt", () => {
  it("lists every fixed category and every failure id", () => {
    const prompt = buildClassifierPrompt(request);
    for (const c of CATEGORIES) expect(prompt).toContain(c);
    expect(prompt).toContain("F1");
    expect(prompt).toContain("C1");
  });

  it("is deterministic for the same request", () => {
    expect(buildClassifierPrompt(request)).toBe(buildClassifierPrompt(structuredClone(request)));
  });

  it("truncates very long failure text", () => {
    const long = { ...request, failures: [{ ...request.failures[0]!, text: "x".repeat(5000) }] };
    expect(buildClassifierPrompt(long).length).toBeLessThan(4000);
  });
});

describe("classifyFailures", () => {
  it("passes the configured model to the runner", async () => {
    let seen = "";
    await classifyFailures(request, async ({ model }) => {
      seen = model;
      return goodOutput;
    }, underCap);
    expect(seen).toBe("haiku");
  });

  it("builds fingerprints from valid output, taking paths/source/date from the request", async () => {
    const r = await classifyFailures(request, runnerReturning(goodOutput), underCap);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.fingerprints).toEqual([
      {
        category: "null-handling",
        detail: "optional value used unchecked",
        area: "orchestrator",
        paths: ["orchestrator/src/example.ts"],
        fix_ref: "abc1234",
        source: "review",
        date: "2026-12-11",
      },
      {
        category: "a11y-label",
        detail: "button missing accessible name",
        area: "demo-app",
        paths: ["demo-app/src/a.tsx", "demo-app/src/b.tsx"],
        source: "check",
        date: "2026-12-11",
      },
    ]);
    expect(r.proposals).toEqual([]);
  });

  it("accepts JSON text output, including a fenced block", async () => {
    const text = "```json\n" + JSON.stringify(goodOutput) + "\n```";
    const r = await classifyFailures(request, runnerReturning(text), underCap);
    expect(r.ok).toBe(true);
  });

  it("rejects non-JSON output", async () => {
    const r = await classifyFailures(request, runnerReturning("I think it is null-handling"), underCap);
    expect(r.ok).toBe(false);
  });

  it("rejects a category outside the fixed list (never added automatically)", async () => {
    const bad = structuredClone(goodOutput);
    bad.classifications[0]!.category = "made-up";
    const r = await classifyFailures(request, runnerReturning(bad), underCap);
    expect(r.ok).toBe(false);
    expect(CATEGORIES as readonly string[]).not.toContain("made-up");
  });

  it("returns proposals for unclassified failures without fingerprinting them", async () => {
    const out = {
      ...goodOutput,
      classifications: [goodOutput.classifications[0]],
      unclassified: [{ failure_id: "C1", proposed_category: "i18n-string", rationale: "Hard-coded text." }],
    };
    const r = await classifyFailures(request, runnerReturning(out), underCap);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.fingerprints).toHaveLength(1);
    expect(r.proposals).toEqual([
      { failure_id: "C1", proposed_category: "i18n-string", rationale: "Hard-coded text." },
    ]);
    expect(CATEGORIES as readonly string[]).not.toContain("i18n-string");
  });

  it("rejects a proposal that names an existing category", async () => {
    const out = {
      ...goodOutput,
      classifications: [goodOutput.classifications[0]],
      unclassified: [{ failure_id: "C1", proposed_category: "a11y-label", rationale: "x" }],
    };
    const r = await classifyFailures(request, runnerReturning(out), underCap);
    expect(r.ok).toBe(false);
  });

  it("rejects output that misses, duplicates or invents failure ids", async () => {
    const missing = { ...goodOutput, classifications: [goodOutput.classifications[0]] };
    const dup = { ...goodOutput, classifications: [...goodOutput.classifications, goodOutput.classifications[0]] };
    const invented = {
      ...goodOutput,
      classifications: [...goodOutput.classifications, { ...goodOutput.classifications[0]!, failure_id: "Z9" }],
    };
    for (const out of [missing, dup, invented]) {
      expect((await classifyFailures(request, runnerReturning(out), underCap)).ok).toBe(false);
    }
  });

  it("rejects output for a different work item", async () => {
    const r = await classifyFailures(request, runnerReturning({ ...goodOutput, work_item: "#11" }), underCap);
    expect(r.ok).toBe(false);
  });

  it("reports a runner failure instead of throwing", async () => {
    const r = await classifyFailures(request, async () => {
      throw new Error("timeout");
    }, underCap);
    expect(r).toEqual({ ok: false, errors: ["classifier run failed: timeout"] });
  });

  it("skips the model when there is nothing to classify", async () => {
    let called = false;
    const r = await classifyFailures({ ...request, failures: [] }, async () => {
      called = true;
      return goodOutput;
    }, underCap);
    expect(called).toBe(false);
    expect(r).toEqual({ ok: true, fingerprints: [], proposals: [] });
  });
});

describe("fingerprint store", () => {
  const fp = {
    category: "null-handling" as const,
    detail: "optional value used unchecked",
    area: "orchestrator",
    paths: ["orchestrator/src/b.ts", "orchestrator/src/a.ts"],
    source: "review" as const,
    date: "2026-12-11",
  };
  const fp2 = { ...fp, category: "a11y-label" as const, detail: "missing label", area: "demo-app", paths: ["demo-app/x.tsx"] };
  const tmp = () => join(mkdtempSync(join(tmpdir(), "fp-")), "knowledge", "fingerprints.jsonl");

  it("defaults to knowledge/fingerprints.jsonl", () => {
    expect(FINGERPRINTS_PATH).toBe("knowledge/fingerprints.jsonl");
  });

  it("serialises with fixed key order and sorted paths regardless of input order", () => {
    const shuffled = { date: fp.date, source: fp.source, paths: [...fp.paths], area: fp.area, detail: fp.detail, category: fp.category };
    expect(serialiseFingerprint(shuffled)).toBe(serialiseFingerprint(fp));
    expect(serialiseFingerprint(fp)).toBe(
      '{"category":"null-handling","detail":"optional value used unchecked","area":"orchestrator","paths":["orchestrator/src/a.ts","orchestrator/src/b.ts"],"source":"review","date":"2026-12-11"}',
    );
  });

  it("creates the file and produces identical bytes for the same batch in any order", () => {
    const a = tmp();
    const b = tmp();
    appendFingerprints(a, [fp, fp2]);
    appendFingerprints(b, [fp2, fp]);
    expect(readFileSync(a, "utf8")).toBe(readFileSync(b, "utf8"));
    expect(readFileSync(a, "utf8").endsWith("\n")).toBe(true);
    expect(readFileSync(a, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("only appends, keeping repeats so recurrence can be counted", () => {
    const f = tmp();
    appendFingerprints(f, [fp]);
    const first = readFileSync(f, "utf8");
    appendFingerprints(f, [fp]);
    const after = readFileSync(f, "utf8");
    expect(after.startsWith(first)).toBe(true);
    expect(after.trim().split("\n")).toHaveLength(2);
  });

  it("adds a missing trailing newline before appending", () => {
    const f = tmp();
    appendFingerprints(f, [fp]);
    writeFileSync(f, readFileSync(f, "utf8").trimEnd());
    appendFingerprints(f, [fp2]);
    expect(readFileSync(f, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("writes nothing if any fingerprint in the batch is invalid", () => {
    const f = tmp();
    expect(() => appendFingerprints(f, [fp, { ...fp, category: "made-up" } as never])).toThrow(/invalid fingerprint/);
    expect(existsSync(f)).toBe(false);
  });

  it("does nothing for an empty batch", () => {
    const f = tmp();
    expect(appendFingerprints(f, [])).toEqual({ appended: 0 });
    expect(existsSync(f)).toBe(false);
  });
});
