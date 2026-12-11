import { describe, expect, it } from "vitest";
import { matchesGlob } from "../src/glob.js";
import { parseConfigProtectedPaths, parseTier, protectedPaths, type Tier } from "../src/protected-paths.js";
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

  it("reads a top-level protected_paths list only", () => {
    const yaml = "edition: lite\nprotected_paths:\n  - \"infra/**\"\n  - auth/** # comment\n\nother: 1\n";
    expect(parseConfigProtectedPaths(yaml).map((r) => r.glob)).toEqual(["infra/**", "auth/**"]);
    expect(parseConfigProtectedPaths("nothing: here")).toEqual([]);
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

  it("adds config paths but cannot remove defaults", () => {
    const config = "protected_paths:\n  - infra/**\n";
    expect(run(write("/repo/infra/main.tf"), { config }).decision).toBe("block");
    expect(run(write("/repo/.github/x.yml"), { config }).decision).toBe("block");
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
