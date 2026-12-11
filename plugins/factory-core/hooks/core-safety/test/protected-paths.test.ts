import { describe, expect, it } from "vitest";
import { matchesGlob } from "../src/glob.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_RISK_HIGH_PATHS,
  parseRiskHighPaths,
  parseTier,
  protectedPaths,
  type Tier,
} from "../src/protected-paths.js";
import type { HookInput } from "../src/types.js";

const CWD = "/repo";

function run(input: HookInput, opts: { tier?: Tier | "garbage"; config?: string } = {}) {
  const files: Record<string, string> = {};
  if (opts.tier) files[`${CWD}/.factory/state/work-item.json`] = opts.tier === "garbage" ? "{not json" : JSON.stringify({ tier: opts.tier });
  if (opts.config) files[`${CWD}/.factory/config.yml`] = opts.config;
  return protectedPaths({ cwd: CWD, ...input }, { readFile: (p) => files[p] });
}

const write = (path: string): HookInput => ({ tool_name: "Write", tool_input: { file_path: path, content: "x" } });

describe("glob", () => {
  it("matches ** and *", () => {
    expect(matchesGlob(".github/workflows/ci.yml", ".github/**")).toBe(true);
    expect(matchesGlob("CODEOWNERS", "**/CODEOWNERS")).toBe(true);
    expect(matchesGlob("docs/CODEOWNERS", "**/CODEOWNERS")).toBe(true);
    expect(matchesGlob("plugins/factory-core/hooks/src/a.ts", "plugins/*/hooks/**")).toBe(true);
    expect(matchesGlob("plugins/a/b/hooks/x", "plugins/*/hooks/**")).toBe(false);
    expect(matchesGlob(".github", ".github/**")).toBe(true);
    expect(matchesGlob(".githubx", ".github/**")).toBe(false);
  });
});

describe("tier and config parsing (ADR 0011)", () => {
  it("treats missing or invalid tiers as low", () => {
    expect(parseTier(undefined)).toBe("low");
    expect(parseTier("{bad")).toBe("low");
    expect(parseTier(JSON.stringify({ tier: "critical" }))).toBe("low");
    expect(parseTier(JSON.stringify({ tier: "high" }))).toBe("high");
  });

  it("reads risk.paths.high in block and inline styles", () => {
    const block = "edition: lite\nrisk:\n  paths:\n    low: [docs/**]\n    high:\n      - \"auth/**\"\n      - infra/** # comment\n  bump:\n    migration: true\n";
    expect(parseRiskHighPaths(block)).toEqual(["auth/**", "infra/**"]);
    expect(parseRiskHighPaths('risk:\n  paths:\n    high: ["payments/**", secrets/**]  # x\n')).toEqual(["payments/**", "secrets/**"]);
    expect(parseRiskHighPaths("risk:\n  paths:\n    high: []\n")).toEqual([]);
  });

  it("returns undefined when risk.paths.high is not set, so defaults apply", () => {
    expect(parseRiskHighPaths(undefined)).toBeUndefined();
    expect(parseRiskHighPaths("edition: lite\n")).toBeUndefined();
    expect(parseRiskHighPaths("risk:\n  bump:\n    high: [x]\n  paths:\n    low: [docs/**]\n")).toBeUndefined();
    expect(parseRiskHighPaths("other:\n  paths:\n    high: [x]\n")).toBeUndefined();
  });
});

// Drift guards against the real config loader from #2 (imported at test time only).
describe("agrees with orchestrator config (#2)", () => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const configModule = join(repo, "orchestrator/src/config.ts");

  it("defaults match DEFAULT_CONFIG.risk.paths.high", async () => {
    const { DEFAULT_CONFIG } = await import(configModule);
    expect(DEFAULT_RISK_HIGH_PATHS).toEqual(DEFAULT_CONFIG.risk.paths.high);
  });

  it("reads the template config the same way the loader does", async () => {
    const { parseConfig } = await import(configModule);
    const text = readFileSync(join(repo, "templates/.factory/config.yml"), "utf8");
    expect(parseRiskHighPaths(text)).toEqual(parseConfig(text).risk.paths.high);
  });
});

describe("protectedPaths hook", () => {
  it("allows ordinary paths at any tier", () => {
    expect(run(write("/repo/src/app.ts")).decision).toBe("allow");
    expect(run(write("docs/readme.md")).decision).toBe("allow");
  });

  it("blocks high-tier paths when the tier is missing, low or invalid", () => {
    expect(run(write("/repo/.github/workflows/ci.yml")).decision).toBe("block");
    expect(run(write("/repo/.github/workflows/ci.yml"), { tier: "medium" }).decision).toBe("block");
    expect(run(write("/repo/CODEOWNERS"), { tier: "garbage" }).decision).toBe("block");
  });

  it("allows high-tier paths on a high-tier work item", () => {
    expect(run(write("/repo/.github/workflows/ci.yml"), { tier: "high" }).decision).toBe("allow");
  });

  it("never allows data clearance or orchestrator state, even at high tier", () => {
    const r = run(write("/repo/.factory/data-clearance.yml"), { tier: "high" });
    expect(r.decision).toBe("block");
    if (r.decision === "block") expect(r.reason).toContain("never");
    expect(run(write("/repo/.factory/state/work-item.json"), { tier: "high" }).decision).toBe("block");
  });

  it("protects the repo's high-risk paths, defaulting to the schema defaults", () => {
    expect(run(write("/repo/auth/login.ts")).decision).toBe("block");
    expect(run(write("/repo/db/migrations/001.sql")).decision).toBe("block");
    expect(run(write("/repo/auth/login.ts"), { tier: "high" }).decision).toBe("allow");
    const config = "risk:\n  paths:\n    high: [payments/**]\n";
    expect(run(write("/repo/payments/charge.ts"), { config }).decision).toBe("block");
    expect(run(write("/repo/auth/login.ts"), { config }).decision).toBe("allow");
  });

  it("config cannot remove the built-in protected paths", () => {
    const config = "risk:\n  paths:\n    high: []\n";
    expect(run(write("/repo/.github/x.yml"), { config }).decision).toBe("block");
    expect(run(write("/repo/.factory/data-clearance.yml"), { config, tier: "high" }).decision).toBe("block");
  });

  it("ignores paths outside the project", () => {
    expect(run(write("/tmp/.github/x.yml")).decision).toBe("allow");
  });

  it("guards Edit, NotebookEdit and shell writes", () => {
    expect(run({ tool_name: "Edit", tool_input: { file_path: "/repo/.factory/config.yml" } }).decision).toBe("block");
    expect(run({ tool_name: "NotebookEdit", tool_input: { notebook_path: "/repo/.github/n.ipynb" } }).decision).toBe("block");
    expect(run({ tool_name: "Bash", tool_input: { command: "echo x > .factory/data-clearance.yml" } }).decision).toBe("block");
    expect(run({ tool_name: "Bash", tool_input: { command: "rm -rf .github" } }).decision).toBe("block");
    expect(run({ tool_name: "Bash", tool_input: { command: "sed -i s/a/b/ CODEOWNERS" } }).decision).toBe("block");
  });

  it("allows shell reads of protected paths", () => {
    expect(run({ tool_name: "Bash", tool_input: { command: "cat .factory/config.yml 2>/dev/null | grep x" } }).decision).toBe("allow");
    expect(run({ tool_name: "Bash", tool_input: { command: "echo hi > out.txt" } }).decision).toBe("allow");
  });
});
