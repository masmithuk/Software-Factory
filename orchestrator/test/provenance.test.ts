// All fixture data is synthetic. No live data.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Provenance } from "../src/contracts.js";
import {
  buildPrBody,
  ownersFor,
  parseCodeowners,
  renderPrBody,
  resolveOwner,
  summaryPrompt,
  type ProvenanceInput,
} from "../src/provenance.js";

const FIX = join(import.meta.dirname, "fixtures/synthetic/provenance");
const CODEOWNERS = readFileSync(join(FIX, "CODEOWNERS.txt"), "utf8");
const demo = (): ProvenanceInput => JSON.parse(readFileSync(join(FIX, "demo-pr.input.json"), "utf8"));

const minimal: Provenance = {
  work_item: "#15",
  owner: "@demo-owner",
  summary: "A short summary.",
  risk: { tier: "low", reasons: ["docs only"] },
  agents: [{ role: "implementer", model: "sonnet" }],
  factory_version: "0.1.0",
  checks: [],
};

describe("CODEOWNERS", () => {
  const rules = parseCodeowners(CODEOWNERS);

  it("skips comments and keeps rule order", () => {
    expect(rules.map((r) => r.pattern)).toEqual(["*", "/demo-app/src/**", "/demo-app/test/"]);
  });

  it("last matching rule wins", () => {
    expect(ownersFor("demo-app/src/basket.ts", rules)).toEqual(["@demo-frontend-owner"]);
    expect(ownersFor("demo-app/test/a/b.test.ts", rules)).toEqual(["@demo-frontend-owner", "@demo-test-owner"]);
    expect(ownersFor("README.md", rules)).toEqual(["@demo-rota-lead"]);
  });

  it("unanchored names match at any depth; anchored ones only at the root", () => {
    const r = parseCodeowners("docs/ @a\n/src/x.ts @b\nnotes @c");
    expect(ownersFor("docs/x.md", r)).toEqual(["@a"]);
    expect(ownersFor("lib/src/x.ts", r)).toEqual([]);
    expect(ownersFor("src/x.ts", r)).toEqual(["@b"]);
    expect(ownersFor("deep/notes/a.md", r)).toEqual(["@c"]);
  });

  it("matches this repo's own CODEOWNERS", () => {
    const own = parseCodeowners(readFileSync(join(import.meta.dirname, "../../CODEOWNERS"), "utf8"));
    expect(ownersFor("orchestrator/src/state.ts", own)).toEqual(["@masmithuk"]);
    expect(ownersFor("orchestrator/src/provenance.ts", own)).toEqual([]);
  });
});

describe("resolveOwner", () => {
  const rules = parseCodeowners("/src/** @demo-a\n/lib/** @demo-b");

  it("names every CODEOWNERS owner of the changed paths", () => {
    expect(resolveOwner(["src/a.ts", "lib/b.ts"], rules)).toEqual({ owner: "@demo-a, @demo-b", source: "codeowners" });
  });

  it("falls back to the rota for unowned paths", () => {
    expect(resolveOwner(["docs/x.md"], rules, ["@demo-rota"])).toEqual({ owner: "@demo-rota", source: "rota" });
    expect(resolveOwner(["src/a.ts", "docs/x.md"], rules, ["@demo-rota"]).source).toBe("codeowners+rota");
  });

  it("never returns an empty owner", () => {
    expect(() => resolveOwner(["docs/x.md"], rules)).toThrow(/no named owner/);
    expect(() => resolveOwner([], [], [" "])).toThrow(/no named owner/);
  });
});

describe("renderPrBody", () => {
  it("rejects provenance that breaks the contract", () => {
    expect(() => renderPrBody({ provenance: { ...minimal, owner: "" }, whatChanged: ["x"] })).toThrow(/invalid provenance/);
    expect(() => renderPrBody({ provenance: minimal, whatChanged: [] })).toThrow(/whatChanged/);
  });

  it("shows missing optional fields as gaps, not silence", () => {
    const body = renderPrBody({ provenance: minimal, whatChanged: ["x"] });
    expect(body).toContain("| Plan | _none recorded_ |");
    expect(body).toContain("Merge approver | _pending");
    expect(body).toContain("- _no checks ran_");
  });

  it("shows time spent paused on a limit, only when there was any (#138)", () => {
    const pauses = [{ cause: "usage-limit" as const, from: "review", paused_at: "2026-12-15T09:30:00Z", ended_at: "2026-12-15T15:17:00Z", ended_by: "factory", via: "schedule" as const }];
    const body = renderPrBody({ provenance: { ...minimal, pauses }, whatChanged: ["x"] });
    expect(body).toContain("| Pauses | usage-limit, 2026-12-15T09:30:00Z to 2026-12-15T15:17:00Z, resumed by factory |");
    expect(renderPrBody({ provenance: minimal, whatChanged: ["x"] })).not.toContain("| Pauses |");
  });

  it("keeps table cells on one row", () => {
    const body = renderPrBody({ provenance: { ...minimal, requirement: "a | b\nc" }, whatChanged: ["x"] });
    expect(body).toContain("| Requirement | a \\| b c |");
  });
});

describe("demo PR (Done when: demo PR body contains complete provenance)", () => {
  const body = buildPrBody({ ...demo(), provenance: { ...demo().provenance } }, CODEOWNERS);

  it("resolves the named owner from CODEOWNERS", () => {
    expect(body).toContain("| Named owner | @demo-frontend-owner, @demo-test-owner |");
  });

  it("has every section CLAUDE.md asks for, in order", () => {
    const at = ["Closes #18", "## Summary", "## What changed", "## Evidence", "## Provenance"].map((h) => body.indexOf(h));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("has every design §10 provenance field filled in", () => {
    for (const row of ["Ticket", "Requirement", "Named owner", "Plan", "Risk tier", "Risk reasons",
      "Agents / models", "Factory version", "Merge approver", "ADRs"]) {
      const line = body.split("\n").find((l) => l.startsWith(`| ${row} |`));
      expect(line, row).toBeDefined();
      expect(line, row).not.toMatch(/_none recorded_|_pending/);
    }
    expect(body).toContain("- vitest: **pass**");
    expect(body).toContain("- Basket rounding rules not yet covered by tests");
    expect(body).toMatchSnapshot();
  });
});

describe("summaryPrompt", () => {
  it("carries orchestrator data only, never code or people", () => {
    const rest: Partial<Provenance> = { ...demo().provenance };
    delete rest.summary;
    const prompt = summaryPrompt(rest as Omit<Provenance, "summary">, demo().whatChanged);
    expect(prompt).toContain('"ticket": "#18"');
    expect(prompt).not.toContain("@demo-");
    expect(prompt).not.toMatch(/^[-+]{3} /m); // no diff
  });
});
