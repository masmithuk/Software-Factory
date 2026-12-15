// Dogfood (#40): this repo's own .factory/config.yml must load with the #2 loader
// and give the expected tiers for real paths in this repo.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONFIG_PATH, DEFAULT_CONFIG, parseConfig, type FactoryConfig } from "../src/config.js";
import type { RiskTier } from "../src/contracts.js";
import { computeRisk, pathTier } from "../src/risk.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const read = (rel: string) => readFile(join(REPO, rel), "utf8");

// Reads the file directly, so a missing config fails here instead of falling back to the defaults.
const configText = await read(CONFIG_PATH);
const config: FactoryConfig = parseConfig(configText, CONFIG_PATH);

describe("this repo's .factory/config.yml", () => {
  it("is valid, lite, and keeps escalation, caps and bump at the design defaults", () => {
    expect(config.edition).toBe("lite");
    expect(config.escalation).toEqual(DEFAULT_CONFIG.escalation);
    expect(config.caps).toEqual(DEFAULT_CONFIG.caps);
    expect(config.risk.bump).toEqual(DEFAULT_CONFIG.risk.bump);
  });

  it.each<[string, RiskTier]>([
    // high: the factory's own safety surface
    ["plugins/factory-core/hooks/core-safety/src/protected-paths.ts", "high"],
    ["plugins/factory-core/hooks/data-guard/dist/index.js", "high"],
    ["plugins/factory-core/agents/reviewer.md", "high"],
    ["plugins/factory-core/skills/triage/SKILL.md", "high"],
    ["orchestrator/src/state.ts", "high"],
    ["orchestrator/src/contracts.ts", "high"],
    ["orchestrator/scanners/gitleaks.toml", "high"],
    [".github/workflows/ci.yml", "high"],
    [".factory/config.yml", "high"],
    [".factory/data-clearance.yml", "high"],
    [".claude/settings.json", "high"],
    ["CLAUDE.md", "high"],
    ["CODEOWNERS", "high"],
    // low: docs and Markdown
    ["docs/INDEX.md", "low"],
    ["docs/design.md", "low"],
    ["README.md", "low"],
    ["orchestrator/test/fixtures/recurrence-demo/README.md", "low"],
    ["templates/README.md", "low"],
    // medium: ADRs, and everything else by default
    ["docs/decisions/0005-deterministic-risk-tiers.md", "medium"],
    ["docs/decisions/0013-new-decision.md", "medium"],
    ["orchestrator/src/risk.ts", "medium"],
    ["orchestrator/src/config.ts", "medium"],
    ["scripts/check-claude-md.mjs", "medium"],
    ["package.json", "medium"],
  ])("%s -> %s", (path, tier) => {
    expect(pathTier(path, config.risk.paths).tier).toBe(tier);
  });

  it("a docs-only change is low; adding an ADR alongside makes it medium", () => {
    const docs = [{ path: "docs/design.md", changed_lines: 20 }];
    expect(computeRisk({ work_item: "#40", files: docs }, config).tier).toBe("low");
    const withAdr = [...docs, { path: "docs/decisions/0013-x.md", changed_lines: 30 }];
    expect(computeRisk({ work_item: "#40", files: withAdr }, config).tier).toBe("medium");
  });

  it("a lockfile-only change doesn't trigger the size bump (#48)", () => {
    const r = computeRisk({ work_item: "#48", files: [{ path: "package-lock.json", changed_lines: 5000 }] }, config);
    expect(r.counted_lines).toBe(0);
    expect(r.reasons.some((x) => x.kind === "large-change")).toBe(false);
    expect(r.tier).toBe("medium");
  });

  it("the protected-paths hook reads the same high paths as the loader", async () => {
    const hook = join(REPO, "plugins/factory-core/hooks/core-safety/src/protected-paths.ts");
    const { parseRiskHighPaths } = (await import(hook)) as { parseRiskHighPaths: (y: string) => string[] | undefined };
    expect(parseRiskHighPaths(configText)).toEqual(config.risk.paths.high);
  });

  it("CODEOWNERS names @masmithuk for every high path", async () => {
    const owned = new Map(
      (await read("CODEOWNERS"))
        .split("\n")
        .filter((l) => l.trim() && !l.trim().startsWith("#"))
        .map((l) => l.trim().split(/\s+/))
        .map(([pattern, ...owners]) => [pattern!.replace(/^\//, ""), owners] as const),
    );
    for (const glob of config.risk.paths.high) expect(owned.get(glob), glob).toEqual(["@masmithuk"]);
    expect([...owned.keys()].sort()).toEqual([...config.risk.paths.high].sort());
  });
});
