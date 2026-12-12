// All fixture data is synthetic. No live data.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  adrSource,
  anchor,
  designSources,
  exactRefs,
  explainContext,
  githubSources,
  loadRepoSources,
  rankSources,
  terms,
} from "../src/explain.js";

const FIX = join(import.meta.dirname, "fixtures/synthetic/explain");
const REPO = "demo-org/demo-factory";
const sources = async () => [
  ...(await loadRepoSources(join(FIX, "repo"), REPO)),
  ...githubSources(JSON.parse(readFileSync(join(FIX, "github-issues.json"), "utf8"))),
];

describe("sources", () => {
  it("reads ADRs with ref, title, date, status and link", () => {
    const s = adrSource("0011-thing.md", "# 0011. A thing\n\nDate: 2026-12-11 · Status: Accepted\n", REPO);
    expect(s).toMatchObject({
      kind: "adr",
      ref: "ADR 0011",
      title: "A thing",
      date: "2026-12-11",
      state: "Accepted",
      url: "https://github.com/demo-org/demo-factory/blob/main/docs/decisions/0011-thing.md",
    });
  });

  it("splits design.md into numbered sections with GitHub anchors", () => {
    const d = designSources("# T\n## 10. Accountability and explainability\nx\n## 11. Cost control\ny\n", REPO);
    expect(d.map((s) => s.ref)).toEqual(["design §10", "design §11"]);
    expect(d[0]?.url).toBe("https://github.com/demo-org/demo-factory/blob/main/docs/design.md#10-accountability-and-explainability");
    expect(anchor("12. Repository layout")).toBe("12-repository-layout");
  });

  it("maps GitHub REST pages to issues and PRs, keeping merge state", async () => {
    const gh = (await sources()).filter((s) => s.kind === "pr" || s.kind === "issue");
    expect(gh.map((s) => `${s.ref}:${s.kind}:${s.state}`)).toEqual([
      "#41:issue:closed", "#42:pr:merged", "#43:issue:closed", "#44:pr:merged", "#45:pr:closed",
    ]);
    expect(githubSources({ not: "an array" })).toEqual([]);
  });
});

describe("ranking", () => {
  it("normalises terms and finds exact references", () => {
    expect(terms("Why do humans merge the PRs?")).toEqual(["human", "merg", "pr"]);
    expect(terms("merged merges capped")).toEqual(["merg", "merg", "cap"]);
    expect(exactRefs("What did #42 and ADR 2 change in §3?")).toEqual(["#42", "ADR 0002", "design §3"]);
  });

  // The three sample questions from the ticket's done-when.
  it("Q1: why can't agents merge? → ADR 0001 first, with the rejected auto-merge PR", async () => {
    const r = rankSources("Why can't agents merge pull requests?", await sources());
    expect(r[0]?.ref).toBe("ADR 0001");
    expect(r.map((s) => s.ref)).toContain("#45");
    expect(r[0]?.url).toMatch(/^https:\/\/github\.com\/demo-org\/demo-factory\/blob\/main\/docs\/decisions\/0001-/);
  });

  it("Q2: why was my task blocked for cost? → ADR 0002, the ticket and the PR that did it", async () => {
    const r = rankSources("Why was my task blocked by the token cap?", await sources());
    expect(r.slice(0, 3).map((s) => s.ref).sort()).toEqual(["#41", "#42", "ADR 0002"]);
  });

  it("Q3: what changed in release v0.2.0? → the release ticket and the release process", async () => {
    const r = rankSources("What changed in release v0.2.0?", await sources());
    expect(r[0]?.ref).toBe("#43");
    expect(r.map((s) => s.ref)).toContain("design §3");
  });

  it("puts exact references first and leaves out text from the result", async () => {
    const ctx = explainContext("What did #44 do?", await sources(), 3);
    expect(ctx.sources[0]?.ref).toBe("#44");
    expect(ctx.sources.length).toBeLessThanOrEqual(3);
    expect(ctx.sources[0]).not.toHaveProperty("text");
    expect(ctx.sources[0]?.snippet).toBeTruthy();
  });

  it("returns nothing when nothing matches", async () => {
    expect(rankSources("zebra quokka", await sources())).toEqual([]);
  });
});
