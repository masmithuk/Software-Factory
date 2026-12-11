import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CATEGORIES } from "../../orchestrator/src/index.js";
import { scanText } from "../../plugins/factory-core/hooks/data-guard/src/detectors.js";
import { findSecrets } from "../../plugins/factory-core/hooks/core-safety/src/secrets.js";
import bugsJson from "../seeded-bugs.json" with { type: "json" };
import { addedText, applyBug, fillPlaceholders, groupBy, validateBugs, type BugsFile } from "../src/bugs.js";
import { repeatedIssue, type BugResult } from "../src/runner.js";

const here = dirname(fileURLToPath(import.meta.url));
const demoApp = join(here, "..", "..", "demo-app");
const file = bugsJson as BugsFile;
const SEED = 19;

describe("seeded bugs", () => {
  it("every edit still applies cleanly to demo-app", () => {
    expect(validateBugs(file, demoApp)).toEqual([]);
  });

  it("has at least 10 bugs across many fingerprint categories", () => {
    expect(file.bugs.length).toBeGreaterThanOrEqual(10);
    const categories = new Set(file.bugs.map((b) => b.category));
    expect(categories.size).toBeGreaterThanOrEqual(10);
    for (const c of categories) expect(CATEGORIES).toContain(c);
  });

  it("seeds the repeated issue at least 3 times in one category and area", () => {
    const { category, area } = file.repeated_issue;
    const same = file.bugs.filter((b) => b.category === category && b.area === area);
    expect(same.length).toBeGreaterThanOrEqual(3);
  });

  it("covers both the checks layer and the review layer", () => {
    const layers = groupBy(file.bugs, (b) => b.caught_by);
    expect(layers.get("checks")?.length).toBeGreaterThan(0);
    expect(layers.get("review")?.length).toBeGreaterThan(0);
  });

  it("commits no real-looking data or secrets: they only exist after placeholders are filled", () => {
    const raw = readFileSync(join(here, "..", "seeded-bugs.json"), "utf8");
    expect(scanText(raw)).toEqual([]);
    expect(findSecrets(raw)).toEqual([]);
    const b12 = file.bugs.find((b) => b.category === "secret-like")!;
    const b13 = file.bugs.find((b) => b.category === "live-data-like")!;
    expect(findSecrets(addedText(b12, SEED)).length).toBeGreaterThan(0);
    expect(scanText(addedText(b13, SEED)).map((f) => f.type)).toContain("email");
  });

  it("fills placeholders the same way every time", () => {
    const t = "{{SAMPLE:email}} {{FAKE_SECRET}}";
    expect(fillPlaceholders(t, SEED, "B99")).toBe(fillPlaceholders(t, SEED, "B99"));
    expect(fillPlaceholders(t, SEED, "B99")).not.toContain("{{");
    expect(() => fillPlaceholders("{{SAMPLE:nope}}", SEED, "B99")).toThrow(/unknown sample kind/);
  });

  it("applies a bug to a copy and refuses a stale edit", () => {
    const dir = mkdtempSync(join(tmpdir(), "bugs-test-"));
    try {
      const bug = { ...file.bugs[0]!, edits: [{ file: "a.ts", find: "x = 1", replace: "x = 2" }] };
      writeFileSync(join(dir, "a.ts"), "const x = 1;\n");
      applyBug(dir, bug, SEED);
      expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("const x = 2;\n");
      expect(() => applyBug(dir, bug, SEED)).toThrow(/does not match once/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("repeated issue", () => {
  const caught = (ids: string[]): BugResult[] =>
    ids.map((id) => ({ id, category: "", caught_by: "checks", status: "caught", layer: "checks", checks_failed: ["types"] }));

  it("reaches prevention when all three repeats are caught", () => {
    expect(repeatedIssue(file, caught(["B01", "B02", "B03"]))?.action).toBe("prevention");
  });

  it("does not when one of them is missed", () => {
    expect(repeatedIssue(file, caught(["B01", "B02"]))?.action).not.toBe("prevention");
  });
});
