// All fixture data is synthetic. No live data.
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { validate, type Fingerprint } from "../src/contracts.js";
import {
  applyKnowledgePlan,
  curate,
  entryPath,
  loadEntries,
  parseEntry,
  planKnowledgePr,
  readFingerprints,
  serialiseEntry,
  QUIET_DAYS,
  type KnowledgeEntry,
} from "../src/knowledge.js";

const FIXTURE = join(import.meta.dirname, "fixtures/synthetic/curator");
const TODAY = "2026-12-11";

function fp(overrides: Partial<Fingerprint> = {}): Fingerprint {
  return {
    category: "null-handling",
    detail: "unchecked optional property access",
    area: "demo-app",
    paths: ["demo-app/src/a.ts"],
    source: "review",
    date: "2026-12-01",
    ...overrides,
  };
}

function entry(overrides: Partial<KnowledgeEntry["meta"]> = {}, body = "# note\n"): KnowledgeEntry {
  const meta = {
    category: "null-handling" as const,
    area: "demo-app",
    applies_to: ["demo-app/src/a.ts"],
    sources: ["knowledge/fingerprints.jsonl"],
    last_confirmed: "2026-12-01",
    ...overrides,
  };
  return { path: entryPath(meta.category, meta.area), meta, body };
}

describe("knowledge entries", () => {
  it("round-trips markdown with frontmatter", () => {
    const e = entry({ applies_to: ["demo-app/src/b.ts", "demo-app/src/a.ts"] }, "# Title\n\nText.\n");
    const text = serialiseEntry(e);
    expect(text.startsWith("---\ncategory: null-handling\narea: demo-app\n")).toBe(true);
    const back = parseEntry(e.path, text);
    expect(back.meta.applies_to).toEqual(["demo-app/src/a.ts", "demo-app/src/b.ts"]);
    expect(back.body).toBe("# Title\n\nText.\n");
  });

  it("rejects an entry without frontmatter or with an unknown category", () => {
    expect(() => parseEntry("knowledge/x.md", "# no frontmatter\n")).toThrow(/frontmatter/);
    const bad = serialiseEntry(entry()).replace("null-handling", "made-up");
    expect(() => parseEntry("knowledge/x.md", bad)).toThrow(/category/);
  });

  it("names entries by category and area slug", () => {
    expect(entryPath("a11y-label", "Demo App/src")).toBe("knowledge/a11y-label--demo-app-src.md");
  });

  it("loads entries from a folder, ignoring other files", () => {
    const entries = loadEntries(join(FIXTURE, "knowledge"));
    expect(entries.map((e) => e.path)).toEqual([
      "knowledge/flaky-timing--demo-app.md",
      "knowledge/style-rule--orchestrator.md",
    ]);
  });

  it("returns no entries when the folder does not exist", () => {
    expect(loadEntries(join(tmpdir(), "no-such-knowledge-dir"))).toEqual([]);
  });

  it("reads fingerprints.jsonl and reports bad lines", () => {
    expect(readFingerprints(`${JSON.stringify(fp())}\n\n`)).toHaveLength(1);
    expect(() => readFingerprints(`${JSON.stringify(fp())}\nnot json\n`)).toThrow(/line 2/);
  });
});

describe("curate", () => {
  const base = { work_item: "#14" as const, today: TODAY };

  it("does nothing on a first occurrence", () => {
    const r = curate({ ...base, fingerprints: [fp()], entries: [] });
    expect(r.notes).toEqual([]);
    expect(r.prevention).toEqual([]);
  });

  it("proposes a note on the second occurrence", () => {
    const r = curate({ ...base, fingerprints: [fp(), fp({ date: "2026-12-05" })], entries: [] });
    expect(r.notes).toEqual([
      {
        action: "add",
        path: "knowledge/null-handling--demo-app.md",
        category: "null-handling",
        area: "demo-app",
        occurrences: 2,
        first_seen: "2026-12-01",
        last_seen: "2026-12-05",
      },
    ]);
    expect(r.prevention).toEqual([]);
  });

  it("ignores repeats that have already gone quiet", () => {
    const fps = [fp({ date: "2026-06-01" }), fp({ date: "2026-06-02" }), fp({ date: "2026-06-03" })];
    const r = curate({ ...base, fingerprints: fps, entries: [] });
    expect(r.notes).toEqual([]);
    expect(r.prevention).toEqual([]);
  });

  it("keeps different areas apart", () => {
    const r = curate({ ...base, fingerprints: [fp(), fp({ area: "orchestrator" })], entries: [] });
    expect(r.notes).toEqual([]);
  });

  it("flags a prevention candidate on the third occurrence", () => {
    const fps = [fp(), fp({ date: "2026-12-02" }), fp({ date: "2026-12-03" })];
    const r = curate({ ...base, fingerprints: fps, entries: [] });
    expect(r.prevention).toEqual([
      {
        category: "null-handling",
        area: "demo-app",
        occurrences: 3,
        weighted: 3,
        last_seen: "2026-12-03",
        note_path: "knowledge/null-handling--demo-app.md",
      },
    ]);
  });

  it("weights a repeated security issue so it reaches prevention sooner", () => {
    const fps = [fp({ category: "injection" }), fp({ category: "injection", date: "2026-12-04" })];
    const r = curate({ ...base, fingerprints: fps, entries: [] });
    expect(r.prevention).toEqual([expect.objectContaining({ category: "injection", occurrences: 2, weighted: 4 })]);
  });

  it("takes weights from config, so dep-risk can be weighted", () => {
    const fps = [fp({ category: "dep-risk" }), fp({ category: "dep-risk", date: "2026-12-04" })];
    expect(curate({ ...base, fingerprints: fps, entries: [] }).prevention).toEqual([]);
    const weights = { ...DEFAULT_CONFIG.knowledge.weights, categories: { "dep-risk": 2 } };
    const r = curate({ ...base, fingerprints: fps, entries: [], weights });
    expect(r.prevention).toEqual([expect.objectContaining({ category: "dep-risk", weighted: 4 })]);
  });

  it("weights production findings (v2 incidents and monitoring) by source", () => {
    const fps = [fp({ source: "production" }), fp({ date: "2026-12-04" })];
    const r = curate({ ...base, fingerprints: fps, entries: [] });
    expect(r.prevention).toEqual([expect.objectContaining({ occurrences: 2, weighted: 3 })]);
  });

  it("uses the larger weight when category and source both apply, not the product", () => {
    const fps = [fp({ category: "injection", source: "production" }), fp({ category: "injection", date: "2026-12-04" })];
    const r = curate({ ...base, fingerprints: fps, entries: [] });
    expect(r.prevention).toEqual([expect.objectContaining({ weighted: 4 })]);
  });

  it("flags a recurrence after a long quiet spell, so a failed prevention fix is noticed", () => {
    // Three hits led to a prevention change in March; the note was later retired.
    // One new hit in December must still surface the prevention candidate, with the
    // date the orchestrator compares against when the prevention change landed.
    const history = [fp({ date: "2026-03-01" }), fp({ date: "2026-03-02" }), fp({ date: "2026-03-03" })];
    const r = curate({ ...base, fingerprints: [...history, fp({ date: "2026-12-10" })], entries: [] });
    expect(r.prevention).toEqual([
      {
        category: "null-handling",
        area: "demo-app",
        occurrences: 4,
        weighted: 4,
        last_seen: "2026-12-10",
        note_path: "knowledge/null-handling--demo-app.md",
      },
    ]);
    expect(r.notes).toEqual([expect.objectContaining({ action: "add", last_seen: "2026-12-10" })]);
  });

  it("confirms an existing note instead of adding a duplicate", () => {
    const fps = [fp(), fp({ date: "2026-12-07" })];
    const r = curate({ ...base, fingerprints: fps, entries: [entry({ last_confirmed: "2026-11-01" })] });
    expect(r.notes).toEqual([expect.objectContaining({ action: "confirm", last_seen: "2026-12-07" })]);
  });

  it("skips an existing note that is already up to date", () => {
    const fps = [fp(), fp({ date: "2026-12-01" })];
    const r = curate({ ...base, fingerprints: fps, entries: [entry({ last_confirmed: "2026-12-01" })] });
    expect(r.notes).toEqual([]);
  });

  it(`retires a note quiet for more than ${QUIET_DAYS} days`, () => {
    const old = entry({ last_confirmed: "2026-09-01" });
    const r = curate({ ...base, fingerprints: [fp({ date: "2026-09-05" })], entries: [old] });
    expect(r.retire).toEqual([
      {
        path: old.path,
        category: "null-handling",
        area: "demo-app",
        last_seen: "2026-09-05",
        reason: `no matching fingerprint for more than ${QUIET_DAYS} days`,
      },
    ]);
  });

  it("keeps a note seen recently even if last_confirmed is old", () => {
    const old = entry({ last_confirmed: "2026-06-01" });
    const r = curate({ ...base, fingerprints: [fp({ date: "2026-12-01" })], entries: [old] });
    expect(r.retire).toEqual([]);
  });

  it("returns output matching the curator-result contract", () => {
    const fps = [fp(), fp({ date: "2026-12-02" }), fp({ date: "2026-12-03" })];
    const r = curate({ ...base, fingerprints: fps, entries: [entry({ category: "type-any", last_confirmed: "2026-01-01" })] });
    expect(validate("curator-result", r)).toEqual({ ok: true, value: r });
  });

  it("is deterministic whatever the input order", () => {
    const fps = [fp({ date: "2026-12-03" }), fp(), fp({ area: "x" }), fp({ area: "x", date: "2026-12-09" })];
    const a = curate({ ...base, fingerprints: fps, entries: [] });
    const b = curate({ ...base, fingerprints: [...fps].reverse(), entries: [] });
    expect(a).toEqual(b);
    expect(a.notes.map((n) => n.area)).toEqual(["demo-app", "x"]);
  });
});

describe("planKnowledgePr", () => {
  const meta = { owner: "Synthetic Owner", model: "sonnet", risk: { tier: "low" as const, reasons: ["docs-only change under knowledge/"] } };

  it("returns null when there is nothing to change", () => {
    const fingerprints = [fp()];
    const result = curate({ work_item: "#14", today: TODAY, fingerprints, entries: [] });
    expect(planKnowledgePr(result, { fingerprints, entries: [], ...meta })).toBeNull();
  });

  it("updates a confirmed entry's date, paths and sources but keeps its body", () => {
    const existing = entry({ last_confirmed: "2026-11-01" }, "# Kept by a human\n");
    const fingerprints = [fp(), fp({ date: "2026-12-07", paths: ["demo-app/src/z.ts"], fix_ref: "e5f6a7b" })];
    const result = curate({ work_item: "#14", today: TODAY, fingerprints, entries: [existing] });
    const plan = planKnowledgePr(result, { fingerprints, entries: [existing], ...meta })!;
    const file = plan.files[0]!;
    expect(file.action).toBe("update");
    const updated = parseEntry(file.path, file.content!);
    expect(updated.meta.last_confirmed).toBe("2026-12-07");
    expect(updated.meta.applies_to).toEqual(["demo-app/src/a.ts", "demo-app/src/z.ts"]);
    expect(updated.meta.sources).toEqual(["e5f6a7b", "knowledge/fingerprints.jsonl"]);
    expect(updated.body).toBe("# Kept by a human\n");
  });
});

// Done-when for #14 (dry run): run the curator against synthetic demo findings and
// check the knowledge PR it would open. No PR is opened and knowledge/ is not touched.
describe("dry run against synthetic demo findings", () => {
  const fingerprints = readFingerprints(readFileSync(join(FIXTURE, "fingerprints.jsonl"), "utf8"));
  const entries = loadEntries(join(FIXTURE, "knowledge"));
  const result = curate({ work_item: "#14", today: TODAY, fingerprints, entries });
  const plan = planKnowledgePr(result, {
    fingerprints,
    entries,
    owner: "Synthetic Owner",
    model: "sonnet",
    risk: { tier: "low", reasons: ["docs-only change under knowledge/"] },
  })!;

  it("opens a docs branch for today", () => {
    expect(plan.branch).toBe("docs/knowledge-2026-12-11");
    expect(plan.title).toBe("Knowledge: 2 added, 1 confirmed, 1 retired (2026-12-11)");
  });

  it("adds, updates and retires the expected files", () => {
    expect(plan.files.map((f) => [f.action, f.path])).toEqual([
      ["add", "knowledge/a11y-label--demo-app.md"],
      ["add", "knowledge/secret-like--demo-app.md"],
      ["update", "knowledge/flaky-timing--demo-app.md"],
      ["delete", "knowledge/style-rule--orchestrator.md"],
    ]);
    expect(plan.files.find((f) => f.action === "delete")!.content).toBeUndefined();
  });

  it("writes new entries with the design §9 frontmatter", () => {
    const added = plan.files.find((f) => f.path === "knowledge/a11y-label--demo-app.md")!;
    const e = parseEntry(added.path, added.content!);
    expect(e.meta).toEqual({
      category: "a11y-label",
      area: "demo-app",
      applies_to: ["demo-app/src/Header.tsx", "demo-app/src/SearchForm.tsx", "demo-app/src/Toolbar.tsx"],
      sources: ["a1b2c3d", "b2c3d4e", "knowledge/fingerprints.jsonl"],
      last_confirmed: "2026-12-08",
    });
    expect(e.body).toBe(
      [
        "# a11y-label in demo-app",
        "",
        "Seen 3 times between 2026-11-02 and 2026-12-08.",
        "",
        "## What went wrong",
        "- form input missing associated label",
        "- icon-only button has no accessible name",
        "",
        "## How it was fixed",
        "- a1b2c3d",
        "- b2c3d4e",
        "",
      ].join("\n"),
    );
  });

  it("confirms the existing flaky-timing entry", () => {
    const updated = plan.files.find((f) => f.action === "update")!;
    const e = parseEntry(updated.path, updated.content!);
    expect(e.meta.last_confirmed).toBe("2026-12-06");
    expect(e.body).toContain("Wait for the event instead.");
  });

  it("writes a PR body with the required sections", () => {
    expect(plan.body).toBe(
      [
        "Closes #14",
        "",
        "## Summary",
        "The knowledge curator found repeated failures and proposes changes to knowledge notes. A human must approve this PR; nothing here changes code.",
        "",
        "## What changed",
        "- Added `knowledge/a11y-label--demo-app.md` (3 occurrences, 2026-11-02 to 2026-12-08)",
        "- Added `knowledge/secret-like--demo-app.md` (2 occurrences, 2026-12-03 to 2026-12-09)",
        "- Confirmed `knowledge/flaky-timing--demo-app.md` (2 occurrences, last seen 2026-12-06)",
        "- Retired `knowledge/style-rule--orchestrator.md` (no matching fingerprint for more than 90 days; last seen 2026-07-15)",
        "",
        "## Prevention candidates",
        "Weighted count of 3 or more. The orchestrator raises prevention tickets; this PR does not.",
        "- a11y-label in demo-app: 3 occurrences (weighted 3)",
        "- secret-like in demo-app: 2 occurrences (weighted 4)",
        "",
        "## Evidence",
        "- 9 fingerprints read from `knowledge/fingerprints.jsonl`",
        "- Curator result validated against `curator-result.schema.json`",
        "",
        "## Provenance",
        "- Risk tier: low (docs-only change under knowledge/)",
        "- Model: sonnet",
        "- Owner: Synthetic Owner",
        "",
      ].join("\n"),
    );
  });

  it("does not touch the fixture's knowledge folder", () => {
    expect(loadEntries(join(FIXTURE, "knowledge")).map((e) => e.path)).toEqual(entries.map((e) => e.path));
  });
});

describe("applyKnowledgePlan", () => {
  it("writes, updates and deletes files under the given root", () => {
    const root = mkdtempSync(join(tmpdir(), "knowledge-"));
    mkdirSync(join(root, "knowledge"));
    writeFileSync(join(root, "knowledge/old.md"), "x");
    writeFileSync(join(root, "knowledge/keep.md"), "old");
    applyKnowledgePlan(root, {
      branch: "docs/knowledge-2026-12-11",
      title: "t",
      body: "b",
      files: [
        { action: "add", path: "knowledge/new.md", content: "new\n" },
        { action: "update", path: "knowledge/keep.md", content: "updated\n" },
        { action: "delete", path: "knowledge/old.md" },
      ],
    });
    expect(readFileSync(join(root, "knowledge/new.md"), "utf8")).toBe("new\n");
    expect(readFileSync(join(root, "knowledge/keep.md"), "utf8")).toBe("updated\n");
    expect(existsSync(join(root, "knowledge/old.md"))).toBe(false);
  });

  it("refuses paths outside knowledge/", () => {
    const root = mkdtempSync(join(tmpdir(), "knowledge-"));
    const plan = { branch: "b", title: "t", body: "b", files: [{ action: "add" as const, path: "src/x.ts", content: "x" }] };
    expect(() => applyKnowledgePlan(root, plan)).toThrow(/outside knowledge/);
    const sneaky = { ...plan, files: [{ action: "add" as const, path: "knowledge/../src/x.ts", content: "x" }] };
    expect(() => applyKnowledgePlan(root, sneaky)).toThrow(/outside knowledge/);
  });
});
