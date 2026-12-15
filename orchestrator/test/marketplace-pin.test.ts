// The factory plugin in an app's settings must be the pinned release, however its marketplace is written (#147, ADR 0018).
// All data is synthetic.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { marketplacePinProblems, parseStrictJson, type FactoryPin } from "../src/marketplace-pin.js";
import { buildFactory, cleanup } from "./actions-emulator.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const FACTORY = "masmithuk/software-factory";
const SHA = "a".repeat(40);
const PIN: FactoryPin = { repo: FACTORY, ref: "v0.2.0", sha: SHA };
const github = (over: object = {}) => ({ source: "github", repo: FACTORY, ref: "v0.2.0", ...over });
const git = (url: unknown, over: object = {}) => ({ source: "git", url, ref: "v0.2.0", ...over });
const settings = (source: unknown, plugins: unknown = { "factory-core@software-factory": true }) => ({
  extraKnownMarketplaces: { "software-factory": { source } }, enabledPlugins: plugins,
});
const problems = (s: unknown, pin = PIN) => marketplacePinProblems(s, pin);

describe("each supported way to give the marketplace", () => {
  const FORMS: [string, (over?: object) => object][] = [
    ["GitHub owner/repo", (o) => github(o)],
    ["GitHub owner/repo in another case", (o) => github({ repo: "MasmithUK/Software-Factory", ...o })],
    ["https URL", (o) => git(`https://github.com/${FACTORY}`, o)],
    ["https URL ending in .git", (o) => git(`https://github.com/${FACTORY}.git`, o)],
    ["https URL ending in a slash", (o) => git(`https://github.com/${FACTORY}/`, o)],
    ["https URL in another case", (o) => git("https://GitHub.com/MasmithUK/Software-Factory.git", o)],
    ["ssh URL", (o) => git(`ssh://git@github.com/${FACTORY}.git`, o)],
    ["git@ address", (o) => git(`git@github.com:${FACTORY}.git`, o)],
  ];

  describe.each(FORMS)("%s", (_, source) => {
    it("pinned correctly: accepted, by tag or by commit", () => {
      expect(problems(settings(source()))).toEqual([]);
      expect(problems(settings(source({ sha: SHA })))).toEqual([]);
      expect(problems(settings(source({ ref: SHA })), { ...PIN, ref: SHA })).toEqual([]);
    });

    it.each([["another release", "v0.1.0"], ["a branch", "main"], ["nothing", undefined], ["null", null], ["an empty ref", ""], ["a padded ref", " v0.2.0"], ["a list", ["v0.2.0"]]])(
      "pinned to %s: refused", (_, ref) => {
        expect(problems(settings(source({ ref }))).join()).toMatch(/pins the factory plugin to .* but FACTORY_REF is v0\.2\.0/);
      });

    it("with the right ref but another commit: refused", () => {
      for (const sha of ["b".repeat(40), "", null]) expect(problems(settings(source({ sha }))).join(), String(sha)).toMatch(/not release v0\.2\.0/);
    });
  });
});

describe("the marketplace a plugin gives by name", () => {
  const two = (plugins: object, other: object = { source: "github", repo: "example-org/other-plugins", ref: "main" }) => ({
    extraKnownMarketplaces: { factory: { source: github() }, other: { source: other } }, enabledPlugins: plugins,
  });

  it("is accepted when that name is the pinned factory", () => {
    expect(problems(two({ "factory-core@factory": true, "factory-enterprise@factory": true, "notes@other": true }))).toEqual([]);
  });

  it.each([
    ["another repo", "factory-core@other"],
    ["a name that isn't listed", "factory-core@missing"],
    ["a name in another case", "factory-core@Factory"],
    ["no name", "factory-core"],
    ["two names", "factory-core@factory@other"],
    ["a built-in property's name", "factory-core@constructor"],
    ["another repo, with the plugin in another case", "Factory-Core@other"],
  ])("is refused when it is %s", (_, key) => {
    expect(problems(two({ [key]: true })).join()).toMatch(/enables .* is not the factory repo at the pinned release/);
  });

  it("is refused when that name is the factory, pinned wrongly", () => {
    const r = problems(settings(github({ ref: "v0.1.0" })));
    expect(r).toHaveLength(2);
    expect(r[1]).toMatch(/enables factory-core@software-factory/);
  });

  it("doesn't matter for a plugin that is off; a second, wrongly pinned factory marketplace still does", () => {
    expect(problems(two({ "factory-core@other": false }))).toEqual([]);
    expect(problems(two({ "factory-core@factory": true }, git(`https://github.com/${FACTORY}`, { ref: "main" })))).toHaveLength(1);
  });
});

describe("what can't be read, or could mean two things, is refused", () => {
  it.each<[string, unknown]>([
    ["no source", undefined], ["null", null], ["text", "github"], ["a list", [github()]], ["an empty object", {}],
    ["an unknown kind", { source: "svn", url: "https://example.test/x" }],
    ["a kind that isn't text", { source: 1 }],
    ["github with no repo", { source: "github", ref: "v0.2.0" }],
    ["github with a repo that isn't text", github({ repo: [FACTORY] })],
    ["github with a URL as its repo", github({ repo: `https://github.com/${FACTORY}` })],
    ["github with a repo ending in .git", github({ repo: `${FACTORY}.git` })],
    ["github with a padded repo", github({ repo: ` ${FACTORY}` })],
    ["git with no URL", { source: "git", ref: "v0.2.0" }],
    ["git with a URL that isn't text", git(null)],
    ["git with an empty URL", git("")],
  ])("source: %s", (_, source) => {
    expect(problems(settings(source, {}))).toHaveLength(1);
  });

  it.each([
    ["escapes", "https://github.com/masmithuk/software%2Dfactory"],
    ["dot segments", "https://github.com/example-org/../masmithuk/software-factory"],
    ["a doubled slash", "https://github.com//masmithuk/software-factory"],
    ["a backslash", "https://github.com\\masmithuk\\software-factory"],
    ["a space", "https://github.com/masmithuk/software-factory "],
    ["a line break", "https://github.com/masmithuk/software-factory\n"],
    ["letters that only look alike", "https://github.com/m\u0430smithuk/software-factory"],
    [".git twice", "https://github.com/masmithuk/software-factory.git.git"],
    ["no encryption", "http://github.com/masmithuk/software-factory"],
    ["a port", "https://github.com:443/masmithuk/software-factory"],
    ["a user", "https://someone@github.com/masmithuk/software-factory"],
    ["a query", "https://github.com/masmithuk/software-factory?x=1"],
    ["a fragment", "https://github.com/masmithuk/software-factory#main"],
    ["a longer path", "https://github.com/masmithuk/software-factory/tree/main"],
    ["another host", "https://git.example.test/masmithuk/software-factory.git"],
    ["a host with a final dot", "https://github.com./masmithuk/software-factory"],
    ["no scheme", "github.com/masmithuk/software-factory"],
  ])("a Git URL with %s, even with no plugin enabled", (_, url) => {
    expect(problems(settings(git(url), {}))).toHaveLength(1);
  });

  it("the factory named in a kind that has no ref", () => {
    for (const s of [
      { source: "url", url: `https://raw.githubusercontent.com/${FACTORY}/v0.2.0/.claude-plugin/marketplace.json` },
      { source: "directory", path: `../${FACTORY}` },
      { source: "settings", name: "x", plugins: [{ name: "factory-core", source: github() }] },
    ]) expect(problems(settings(s, {})), JSON.stringify(s)).toHaveLength(1);
  });

  it.each<[string, unknown]>([
    ["null", null], ["a list", []], ["text", "x"], ["a number", 1],
    ["marketplaces as a list", { extraKnownMarketplaces: [] }], ["marketplaces as null", { extraKnownMarketplaces: null }],
    ["plugins as a list", { enabledPlugins: ["factory-core@x"] }], ["plugins as null", { enabledPlugins: null }],
  ])("settings: %s", (_, s) => expect(problems(s)).toHaveLength(1));

  it("a pin that isn't one is an error, not a pass", () => {
    for (const bad of [{ repo: "" }, { repo: "software-factory" }, { ref: "" }, { ref: "main" }, { ref: "v0.2.0\n" }, { sha: "" }, { sha: "abc" }]) {
      expect(() => problems({}, { ...PIN, ...bad }), JSON.stringify(bad)).toThrow();
    }
  });

  it("JSON that gives a key twice, at any depth and however it is spelt", () => {
    for (const bad of ['{"a":1,"a":2}', '{"x":[{"a":{"ref":1,"\\u0072ef":2}}]}', "{bad", "", "\ufeff{}", "{} {}", '{"a":1,}']) {
      expect(() => parseStrictJson(bad), bad).toThrow();
    }
    const fine = '{"a":{"k":"a"},"b":{"k":"{\\"a\\":1}"},"c":["a","a",{"k":1},{"k":2}],"d":"a:b"}';
    expect(parseStrictJson(fine)).toEqual(JSON.parse(fine));
  });
});

it("other marketplaces, and settings with none, are left alone", () => {
  expect(problems({})).toEqual([]);
  for (const s of [
    { source: "github", repo: "example-org/other-plugins" },
    { source: "git", url: "https://git.example.test:8443/tools/plugins.git", ref: "main" },
    { source: "git", url: "https://github.com/masmithuk/software-factory-tools.git" },
    { source: "url", url: "https://example.test/marketplace.json" },
    { source: "npm", package: "@example-org/plugins" },
    { source: "directory", path: "./plugins" },
  ]) expect(problems(settings(s, { "notes@software-factory": true })), JSON.stringify(s)).toEqual([]);
});

describe("the command the workflows call", () => {
  let factory: string;
  beforeAll(() => { factory = buildFactory(REPO); }, 120_000);
  afterAll(() => cleanup(factory));
  const app = () => mkdtempSync(join(tmpdir(), "marketplace-pin-"));
  const write = (root: string, text: string) => {
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".claude/settings.json"), text);
  };
  const run = (root: string, args = ["--repo", FACTORY, "--ref", "v0.2.0", "--sha", SHA, root]) => {
    const r = spawnSync("node", [join(factory, "orchestrator/dist/src/bin/marketplace-pin.js"), ...args], { encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  it("exits 0 for the right pin or no settings, and 1 with the reason for a wrong one", () => {
    const root = app();
    expect(run(root).code).toBe(0);
    write(root, JSON.stringify(settings(github())));
    expect(run(root)).toMatchObject({ code: 0, err: "" });
    write(root, JSON.stringify(settings(github({ ref: "main" }))));
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^::error::\.claude\/settings\.json pins the factory plugin to main/);
  });

  it("refuses a file that isn't clear JSON, isn't a file, or is reached through a link", () => {
    for (const text of ["{bad", "", `{"enabledPlugins":{},"enabledPlugins":{}}`]) {
      const root = app();
      write(root, text);
      expect(run(root).code, text).toBe(1);
    }
    const folder = app();
    mkdirSync(join(folder, ".claude/settings.json"), { recursive: true });
    expect(run(folder).code).toBe(1);
    const real = app();
    write(real, JSON.stringify(settings(github())));
    const linkedFile = app();
    mkdirSync(join(linkedFile, ".claude"));
    symlinkSync(join(real, ".claude/settings.json"), join(linkedFile, ".claude/settings.json"));
    const linkedFolder = app();
    symlinkSync(join(real, ".claude"), join(linkedFolder, ".claude"));
    const dangling = app();
    symlinkSync("gone", join(dangling, ".claude"));
    for (const root of [linkedFile, linkedFolder, dangling]) expect(run(root).code).toBe(1);
  });

  it("text from the settings can't start a workflow command of its own", () => {
    const root = app();
    write(root, JSON.stringify({ extraKnownMarketplaces: { "x\n::notice::y\r::z": { source: 1 } } }));
    const lines = run(root).out.split(/[\r\n]+/).filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^::error::/);
  });

  it("exits 2 on bad usage, so a workflow step fails", () => {
    const root = app();
    for (const args of [[], [root], ["--repo", FACTORY, "--ref", "v0.2.0", "--sha", "", root], ["--nope", root]]) expect(run(root, args).code, args.join(" ")).toBe(2);
  });
});

describe("every job that checks the pin checks the marketplaces too", () => {
  const PIN_STEP = "Check the factory pin is a release";
  const MARKET_STEP = "Check the plugin marketplaces";
  interface Step { name?: string; uses?: string; with?: Record<string, string>; if?: string; run?: string; env?: Record<string, string>; "continue-on-error"?: boolean }
  const files = [".github/workflows", "templates/.github/workflows"].flatMap((d) => readdirSync(join(REPO, d)).map((f) => `${d}/${f}`));
  const jobs = files.flatMap((f) =>
    Object.entries((parseYaml(readFileSync(join(REPO, f), "utf8")) as { jobs: Record<string, { steps: Step[] }> }).jobs)
      .filter(([, j]) => j.steps.some((s) => s.name === PIN_STEP))
      .map(([name, j]) => [`${f} ${name}`, j.steps] as const));

  it("finds them all", () => expect(jobs).toHaveLength(10));

  it.each(jobs)("%s: straight after building the verified factory, with the commit that was verified", (_, steps) => {
    const at = steps.findIndex((s) => s.name === MARKET_STEP);
    expect(at).toBeGreaterThan(steps.findIndex((s) => s.name === PIN_STEP));
    expect(steps[at - 1]!.name).toBe("Build the orchestrator");
    expect(steps[at]!.if).toMatch(/^(env\.IDLE != '1' && )?env\.FACTORY_REPO != github\.repository$/);
    expect(steps[at]!["continue-on-error"]).toBeUndefined();
    expect(steps[at]!.env).toEqual({ FACTORY_DIR: "${{ github.workspace }}/.factory-tool", FACTORY_SHA: "${{ steps.pin.outputs.factory-sha }}" });
    // The same script everywhere, pointed at the folder this job put the app's settings in. A wrong folder would
    // pass: an app with no settings file has no plugin to check.
    const app = (of: readonly Step[]) => {
      const path = of.find((s) => s.uses?.startsWith("actions/checkout@"))!.with?.path;
      return `"$GITHUB_WORKSPACE${path ? `/${path}` : ""}"`;
    };
    const first = jobs[0]![1];
    const folderless = (of: readonly Step[], run: string) => {
      expect(run.trimEnd().endsWith(` ${app(of)}`), run).toBe(true);
      return run.trimEnd().slice(0, -app(of).length);
    };
    expect(folderless(steps, steps[at]!.run!)).toBe(folderless(first, first.find((s) => s.name === MARKET_STEP)!.run!));
  });

  it("no workflow compares marketplaces in the shell", () => {
    for (const f of files) expect(readFileSync(join(REPO, f), "utf8"), f).not.toMatch(/extraKnownMarketplaces|enabledPlugins/);
  });
});
