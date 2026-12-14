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

  it("size_exclude can be replaced or emptied", () => {
    expect(parseConfig("risk:\n  bump:\n    size_exclude: []\n").risk.bump.size_exclude).toEqual([]);
    expect(parseConfig('risk:\n  bump:\n    size_exclude: ["**/*.snap"]\n').risk.bump.size_exclude).toEqual(["**/*.snap"]);
  });

  it("accepts full model ids", () => {
    expect(parseConfig("models:\n  build: claude-sonnet-5-5\n").models.build).toBe("claude-sonnet-5-5");
  });
});

describe("template", () => {
  it("templates/.factory/config.yml is valid and equals the defaults", async () => {
    expect(parseConfig(await readFile(TEMPLATE, "utf8"))).toEqual(DEFAULT_CONFIG);
  });
});

// #81: the template is what app teams read, so its comments must say what the settings do.
// Behaviour itself is tested in state.test.ts (guards always block; on_data_guard: false ignored)
// and in the core-safety hook (risk.paths.high are protected paths, ADR 0011).
describe("template comments (#81)", () => {
  /** The comment that explains `key`: comment lines directly above it plus its inline comment. */
  async function commentFor(key: string): Promise<string> {
    const lines = (await readFile(TEMPLATE, "utf8")).split("\n");
    const at = lines.findIndex((l) => new RegExp(`^\\s*${key}:`).test(l));
    if (at < 0) throw new Error(`${key} not in template`);
    const above: string[] = [];
    for (let i = at - 1; i >= 0 && /^\s*#/.test(lines[i]!); i--) above.unshift(lines[i]!);
    const inline = /#(.*)$/.exec(lines[at]!)?.[1] ?? "";
    return [...above, inline].join(" ").toLowerCase();
  }

  it("escalation is described as notification only, not as what stops the factory", async () => {
    const c = await commentFor("escalation");
    expect(c).toMatch(/notif/);
    expect(c).not.toMatch(/when the factory stops/);
    expect(c).toMatch(/always (block|stop)/);
  });

  it("on_data_guard says it is always on and false is ignored", async () => {
    const c = await commentFor("on_data_guard");
    expect(c).toMatch(/always on/);
    expect(c).toMatch(/false is ignored/);
  });

  it("on_cost_cap says false only skips the notification", async () => {
    expect(await commentFor("on_cost_cap")).toMatch(/still blocks/);
  });

  it("risk.paths.high says its globs are protected paths that need a high-tier work item", async () => {
    const c = await commentFor("high");
    expect(c).toMatch(/protected/);
    expect(c).toMatch(/high-tier work item/);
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

  it("checks risk.bump.size_exclude is a list of globs", () => {
    expect(issuesOf({ risk: { bump: { size_exclude: "**/test/**" } } })).toEqual([
      { path: "risk.bump.size_exclude", message: 'expected a list of glob patterns, got "**/test/**"' },
    ]);
    expect(issuesOf({ risk: { bump: { size_exclude: ["ok/**", ""] } } })[0]?.path).toBe("risk.bump.size_exclude[1]");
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

describe("data_guard.synthetic_email_domain (#105)", () => {
  it("is unset (null) by default, so a new org never inherits another org's domain", () => {
    expect(DEFAULT_CONFIG.data_guard.synthetic_email_domain).toBeNull();
  });

  it("accepts a lower-case domain or null", () => {
    expect(parseConfig("data_guard:\n  synthetic_email_domain: fixtures.your-org.uk").data_guard.synthetic_email_domain).toBe(
      "fixtures.your-org.uk",
    );
    expect(parseConfig("data_guard:\n  synthetic_email_domain: null").data_guard.synthetic_email_domain).toBeNull();
  });

  it.each(["example.com", "fixtures.test", "mail.invalid"])("rejects reserved domain %s (already exempt)", (d) => {
    const r = validateConfig({ data_guard: { synthetic_email_domain: d } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues[0]?.message).toMatch(/reserved domain/);
  });

  it.each([["Fixtures.Org.uk"], ["@fixtures.org.uk"], ["localhost"], [""], [42]])("rejects %j", (d) => {
    const r = validateConfig({ data_guard: { synthetic_email_domain: d } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues[0]?.path).toBe("data_guard.synthetic_email_domain");
  });
});
