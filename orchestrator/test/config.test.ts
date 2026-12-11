import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG, loadConfig, parseConfig, validateConfig } from "../src/config.js";

const TEMPLATE = fileURLToPath(new URL("../../templates/.factory/config.yml", import.meta.url));

function issuesOf(input: unknown) {
  const r = validateConfig(input);
  if (r.ok) throw new Error("expected validation to fail");
  return r.issues;
}

describe("config defaults", () => {
  it("empty or missing input gives the defaults", () => {
    expect(parseConfig("")).toEqual(DEFAULT_CONFIG);
    expect(validateConfig(undefined)).toEqual({ ok: true, config: DEFAULT_CONFIG });
    expect(validateConfig({})).toEqual({ ok: true, config: DEFAULT_CONFIG });
  });

  it("partial config is merged over the defaults", () => {
    const c = parseConfig("edition: enterprise\nescalation:\n  max_fix_rounds: 5\n");
    expect(c.edition).toBe("enterprise");
    expect(c.escalation.max_fix_rounds).toBe(5);
    expect(c.escalation.on_data_guard).toBe(true);
    expect(c.models).toEqual(DEFAULT_CONFIG.models);
  });

  it("a list replaces the default list rather than appending", () => {
    const c = parseConfig('risk:\n  paths:\n    high: ["payments/**"]\n');
    expect(c.risk.paths.high).toEqual(["payments/**"]);
    expect(c.risk.paths.low).toEqual(DEFAULT_CONFIG.risk.paths.low);
  });

  it("does not let callers mutate the shared defaults", () => {
    const c = parseConfig("");
    c.risk.paths.low.push("x/**");
    expect(DEFAULT_CONFIG.risk.paths.low).not.toContain("x/**");
  });

  it("accepts full model ids", () => {
    expect(parseConfig("models:\n  build: claude-sonnet-5-5\n").models.build).toBe("claude-sonnet-5-5");
  });
});

describe("knowledge weights", () => {
  it("defaults count security categories and production findings double", () => {
    expect(DEFAULT_CONFIG.knowledge.weights).toEqual({
      categories: { "secret-like": 2, "live-data-like": 2, injection: 2 },
      sources: { production: 2 },
    });
  });

  it("merges a weight map over the defaults, so dep-risk can be added", () => {
    const c = parseConfig("knowledge:\n  weights:\n    categories:\n      dep-risk: 2\n      injection: 1\n");
    expect(c.knowledge.weights.categories).toEqual({ "secret-like": 2, "live-data-like": 2, injection: 1, "dep-risk": 2 });
    expect(c.knowledge.weights.sources).toEqual({ production: 2 });
  });

  it("rejects unknown categories or sources and non-positive weights", () => {
    expect(issuesOf({ knowledge: { weights: { categories: { "made-up": 2 }, sources: { production: 0 } } } })).toEqual([
      { path: "knowledge.weights.categories.made-up", message: expect.stringContaining("unknown category") },
      { path: "knowledge.weights.sources.production", message: "expected a whole number greater than 0, got number 0" },
    ]);
  });
});

describe("template", () => {
  it("templates/.factory/config.yml is valid and equals the defaults", async () => {
    expect(parseConfig(await readFile(TEMPLATE, "utf8"))).toEqual(DEFAULT_CONFIG);
  });
});

describe("validation errors", () => {
  it("names the field, what was expected and what was found", () => {
    expect(issuesOf({ edition: "pro" })).toEqual([
      { path: "edition", message: 'expected one of lite, enterprise; got "pro"' },
    ]);
    expect(issuesOf({ risk: { bump: { max_changed_lines: -1 } } })).toEqual([
      { path: "risk.bump.max_changed_lines", message: "expected a whole number greater than 0, got number -1" },
    ]);
    expect(issuesOf({ escalation: { on_cost_cap: "yes" } })[0]?.message).toBe('expected true or false, got "yes"');
  });

  it("rejects unknown keys and suggests typo fixes", () => {
    const [issue] = issuesOf({ escalaton: {} });
    expect(issue?.path).toBe("escalaton");
    expect(issue?.message).toContain('did you mean "escalation"?');
  });

  it("checks each glob in a list", () => {
    expect(issuesOf({ risk: { paths: { low: ["docs/**", ""] } } })).toEqual([
      { path: "risk.paths.low[1]", message: 'expected a non-empty glob pattern, got ""' },
    ]);
    expect(issuesOf({ risk: { paths: { high: "auth/**" } } })[0]?.path).toBe("risk.paths.high");
  });

  it("rejects unknown models and non-section values", () => {
    expect(issuesOf({ models: { plan: "gpt-4" } })[0]?.path).toBe("models.plan");
    expect(issuesOf({ caps: 5 })[0]).toMatchObject({ path: "caps" });
    expect(issuesOf(["a"])[0]).toMatchObject({ path: "" });
  });

  it("reports every problem at once", () => {
    expect(issuesOf({ edition: 1, caps: { max_tokens_per_task: 0 }, models: { build: "x" } })).toHaveLength(3);
  });

  it("parseConfig throws a ConfigError listing every issue", () => {
    const err = (() => {
      try {
        parseConfig("edition: pro\ncaps:\n  max_tokens_per_task: 1.5\n", "my.yml");
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).issues).toHaveLength(2);
    expect((err as Error).message).toContain("Invalid my.yml");
    expect((err as Error).message).toContain("caps.max_tokens_per_task");
  });

  it("reports YAML syntax errors with a line number", () => {
    expect(() => parseConfig("edition: lite\nrisk: [unclosed\n")).toThrow(/line \d+, column \d+: not valid YAML/);
  });
});

describe("loadConfig", () => {
  it("returns defaults when the repo has no config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-config-"));
    expect(await loadConfig(dir)).toEqual(DEFAULT_CONFIG);
  });

  it("reads .factory/config.yml from the repo root", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-config-"));
    await mkdir(join(dir, ".factory"));
    await writeFile(join(dir, ".factory/config.yml"), "edition: enterprise\n");
    expect((await loadConfig(dir)).edition).toBe("enterprise");
  });

  it("includes the file path in errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-config-"));
    await mkdir(join(dir, ".factory"));
    await writeFile(join(dir, ".factory/config.yml"), "edition: pro\n");
    await expect(loadConfig(dir)).rejects.toThrow(join(dir, ".factory/config.yml"));
  });
});
