// #115, ADR 0014: CI-side enforcement of the never-paths, from the PR's changed-file list.
// The local hooks and sandbox can be got round on a machine the factory doesn't control; what
// reaches the default branch is decided here, by the gate from the base branch (#72).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DEFAULT_CONFIG } from "../src/config.js";
import { checkNeverPaths, parsePullFiles } from "../src/never-paths.js";
import { computeRisk } from "../src/risk.js";

const f = (filename: string, status = "modified", previous_filename?: string) => ({
  filename,
  status,
  ...(previous_filename ? { previous_filename } : {}),
});

describe("checkNeverPaths", () => {
  it("passes an ordinary PR", () => {
    expect(checkNeverPaths([f("src/a.ts"), f("README.md")])).toMatchObject({ ok: true, clearance: [], violations: [] });
  });

  it("passes a clearance change that is the only thing in its PR, and reports it", () => {
    const r = checkNeverPaths([f(".factory/data-clearance.yml"), f("fixtures/synthetic/.synthetic", "added")]);
    expect(r.ok).toBe(true);
    expect(r.clearance).toEqual([".factory/data-clearance.yml", "fixtures/synthetic/.synthetic"]);
  });

  // The reviewer's scenario, landed: the forged clearance travels inside an ordinary agent PR.
  it("fails a clearance change mixed with other changes", () => {
    const r = checkNeverPaths([f("src/a.ts"), f(".factory/data-clearance.yml")]);
    expect(r.ok).toBe(false);
    expect(r.violations.join("\n")).toMatch(/own PR/);
  });

  it("fails a .synthetic marker added alongside code, at any depth and in an app subfolder", () => {
    for (const marker of ["data/.synthetic", "demo-app/seed/deep/.synthetic"]) {
      expect(checkNeverPaths([f("src/a.ts"), f(marker, "added")]).ok, marker).toBe(false);
    }
    expect(checkNeverPaths([f("demo-app/src/a.ts"), f("demo-app/.factory/data-clearance.yml")]).ok).toBe(false);
  });

  it("counts both sides of a rename, and deletions", () => {
    expect(checkNeverPaths([f("src/a.ts"), f("fixtures/x/keep", "renamed", "fixtures/x/.synthetic")]).ok).toBe(false);
    expect(checkNeverPaths([f("src/a.ts"), f("fixtures/x/.synthetic", "removed")]).ok).toBe(false);
  });

  it("always fails the guard log or work-item state being committed, even alone", () => {
    for (const path of [".factory/data-guard.log", ".factory/state/work-item.json", "demo-app/.factory/state/x.json"]) {
      const r = checkNeverPaths([f(path, "added")]);
      expect(r.ok, path).toBe(false);
      expect(r.violations.join("\n")).toContain(path);
    }
  });

  it("catches a never-path spelled with other letter case or an invisible character (#152)", () => {
    for (const path of [".Factory/State/x.json", ".factory\u200b/state/x.json", ".factory/state/line\nbreak.json"]) {
      expect(checkNeverPaths([f(path, "added")]).ok, JSON.stringify(path)).toBe(false);
    }
  });

  it("does not match look-alikes", () => {
    expect(checkNeverPaths([f("src/a.ts"), f("docs/data-clearance.yml.md"), f("x/.synthetic.bak"), f(".factory/stateful.yml")]).ok).toBe(true);
  });
});

describe("parsePullFiles", () => {
  it("reads the GitHub pulls/files JSON (one page or --paginate --slurp pages)", () => {
    expect(parsePullFiles(JSON.stringify([f("a")]))).toEqual([f("a")]);
    expect(parsePullFiles(JSON.stringify([[f("a")], [f("b", "renamed", "c")]]))).toEqual([f("a"), f("b", "renamed", "c")]);
  });

  // GitHub lists at most 3000 files per PR; a longer list could hide a never-path.
  it("fails closed on anything it can't trust", () => {
    expect(() => parsePullFiles("not json")).toThrow();
    expect(() => parsePullFiles(JSON.stringify({ message: "Not Found" }))).toThrow();
    expect(() => parsePullFiles(JSON.stringify([{ status: "added" }]))).toThrow();
    expect(() => parsePullFiles(JSON.stringify(Array.from({ length: 3000 }, (_, i) => f(`f${i}`))))).toThrow(/3000/);
  });
});

describe("risk tier for clearance changes", () => {
  // In an app repo the config's high paths needn't cover .factory, but clearance always needs the owner.
  it("is high whatever risk.paths says", () => {
    const config = { ...DEFAULT_CONFIG, risk: { ...DEFAULT_CONFIG.risk, paths: { high: [], low: ["**"] } } };
    for (const path of [".factory/data-clearance.yml", "seed/.synthetic", "demo-app/.factory/data-clearance.yml"]) {
      expect(computeRisk({ work_item: "#1", files: [{ path, changed_lines: 2 }] }, config).tier, path).toBe("high");
    }
  });
});

describe("factory workflow runs the never-paths check from the gate", () => {
  for (const rel of ["templates/.github/workflows/factory.yml", ".github/workflows/factory.yml"]) {
    it(rel, () => {
      const wf = parse(readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8")) as {
        jobs: { checks: { permissions?: Record<string, string>; steps: { name?: string; run?: string }[] } };
      };
      const step = wf.jobs.checks.steps.find((s) => s.name === "Never-paths");
      expect(step?.run).toContain('bin="$FACTORY_DIR/orchestrator/dist/src/bin/never-paths.js"');
      expect(step?.run).toContain('node "$bin" --files');
      expect(step?.run).toContain("pulls/$PR_NUMBER/files");
      expect(wf.jobs.checks.permissions?.["pull-requests"]).toBe("read");
    });
  }
});
