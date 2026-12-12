import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type FactoryConfig } from "../src/config.js";
import { validate, type RiskReasonKind, type RiskTier } from "../src/contracts.js";
import { computeRisk, pathTier, writeWorkItemTier, WORK_ITEM_FILE, type RiskInput } from "../src/risk.js";

const W = "#7" as const;
const input = (over: Partial<RiskInput> = {}): RiskInput => ({ work_item: W, files: [], ...over });
const files = (...paths: string[]) => paths.map((path) => ({ path, changed_lines: 10 }));
const kinds = (r: { reasons: { kind: RiskReasonKind }[] }) => r.reasons.map((x) => x.kind);
const withBump = (bump: Partial<FactoryConfig["risk"]["bump"]>): FactoryConfig => ({
  ...DEFAULT_CONFIG,
  risk: { ...DEFAULT_CONFIG.risk, bump: { ...DEFAULT_CONFIG.risk.bump, ...bump } },
});

describe("path rules (base tier)", () => {
  it.each<[string, RiskTier, string | undefined]>([
    ["docs/guide.txt", "low", "docs/**"],
    ["README.md", "low", "**/*.md"],
    ["src/deep/notes.md", "low", "**/*.md"],
    ["auth/login.ts", "high", "auth/**"],
    ["infra/main.tf", "high", "infra/**"],
    ["db/migrations/001.sql", "high", "**/migrations/**"],
    ["auth/README.md", "high", "auth/**"], // high beats low
    ["src/app.ts", "medium", undefined], // unknown → medium
    ["authentication/x.ts", "medium", undefined], // prefix is not a match
  ])("%s → %s", (path, tier, glob) => {
    expect(pathTier(path, DEFAULT_CONFIG.risk.paths)).toEqual(glob ? { tier, glob } : { tier });
  });

  it.each<[string[], RiskTier]>([
    [["docs/a.txt", "README.md"], "low"],
    [["docs/a.txt", "src/app.ts"], "medium"],
    [["docs/a.txt", "auth/x.ts"], "high"],
    [[], "medium"],
  ])("PR %j takes the highest file tier: %s", (paths, tier) => {
    const r = computeRisk(input({ files: files(...paths) }), DEFAULT_CONFIG);
    expect(r.base_tier).toBe(tier);
    expect(r.tier).toBe(tier);
  });

  it("gives one path-rule reason per matching rule, listing its paths", () => {
    const r = computeRisk(input({ files: files("docs/a.txt", "docs/b.txt", "src/x.ts") }), DEFAULT_CONFIG);
    expect(r.reasons).toEqual([
      { kind: "path-rule", detail: "low: matches docs/**", paths: ["docs/a.txt", "docs/b.txt"] },
      { kind: "unknown-path-default", detail: "medium: no path rule matched", paths: ["src/x.ts"] },
    ]);
  });

  it("uses the repo's configured globs", () => {
    const config: FactoryConfig = { ...DEFAULT_CONFIG, risk: { ...DEFAULT_CONFIG.risk, paths: { low: ["site/**"], high: ["payments/**"] } } };
    expect(computeRisk(input({ files: files("site/x.html") }), config).tier).toBe("low");
    expect(computeRisk(input({ files: files("payments/x.ts") }), config).tier).toBe("high");
    expect(computeRisk(input({ files: files("docs/x.txt") }), config).tier).toBe("medium");
  });
});

describe("bump signals", () => {
  // Each row: input extras on a single low-risk docs file, the signal expected, and the tier (low + 1).
  it.each<[string, Partial<RiskInput>, RiskReasonKind]>([
    ["over max_changed_lines", { changed_lines: 401 }, "large-change"],
    ["adds a dependency", { added_dependencies: ["left-pad"] }, "adds-dependency"],
    ["lists a migration", { migrations: ["db/seed.sql"] }, "contains-migration"],
    ["uses a security-sensitive API", { security_sensitive_apis: [{ path: "docs/x.md", api: "eval" }] }, "security-sensitive-api"],
  ])("%s bumps low → medium", (_, extra, kind) => {
    const r = computeRisk(input({ files: files("docs/x.md"), ...extra }), DEFAULT_CONFIG);
    expect(r.base_tier).toBe("low");
    expect(r.tier).toBe("medium");
    expect(kinds(r)).toContain(kind);
  });

  it("exactly max_changed_lines does not bump", () => {
    const r = computeRisk(input({ files: files("docs/x.md"), changed_lines: 400 }), DEFAULT_CONFIG);
    expect(r.tier).toBe("low");
  });

  it("sums per-file changed lines when no total is given", () => {
    const r = computeRisk(input({ files: [{ path: "src/a.ts", changed_lines: 250 }, { path: "src/b.ts", changed_lines: 151 }] }), DEFAULT_CONFIG);
    expect(r.changed_lines).toBe(401);
    expect(r.tier).toBe("high");
  });

  it("touching high_paths_threshold high-risk paths flags it (already high stays high)", () => {
    const r = computeRisk(input({ files: files("auth/a.ts", "infra/b.tf") }), DEFAULT_CONFIG);
    expect(r.tier).toBe("high");
    expect(r.reasons.find((x) => x.kind === "multiple-high-risk-paths")).toMatchObject({
      paths: ["auth/a.ts", "infra/b.tf"],
      detail: "2 high-risk paths >= 2; already high",
    });
  });

  it("one high-risk path is below the default threshold", () => {
    expect(kinds(computeRisk(input({ files: files("auth/a.ts") }), DEFAULT_CONFIG))).not.toContain("multiple-high-risk-paths");
  });

  it("a threshold of 1 flags a single high-risk path", () => {
    const r = computeRisk(input({ files: files("auth/a.ts") }), withBump({ high_paths_threshold: 1 }));
    expect(kinds(r)).toContain("multiple-high-risk-paths");
    expect(r.tier).toBe("high");
  });

  it("detects migrations from a migrations/ folder", () => {
    const r = computeRisk(input({ files: files("db/migrations/002.sql") }), DEFAULT_CONFIG);
    expect(r.reasons.find((x) => x.kind === "contains-migration")?.paths).toEqual(["db/migrations/002.sql"]);
  });

  it.each<[string, Partial<FactoryConfig["risk"]["bump"]>, Partial<RiskInput>]>([
    ["new_dependency: false", { new_dependency: false }, { added_dependencies: ["x"] }],
    ["migration: false", { migration: false }, { migrations: ["db/seed.sql"] }],
  ])("%s turns that signal off", (_, bump, extra) => {
    const r = computeRisk(input({ files: files("docs/x.md"), ...extra }), withBump(bump));
    expect(r.tier).toBe("low");
  });

  it("several signals together still bump only one tier", () => {
    const r = computeRisk(
      input({ files: files("docs/x.md"), changed_lines: 900, added_dependencies: ["a"], migrations: ["m.sql"] }),
      DEFAULT_CONFIG,
    );
    expect(r.tier).toBe("medium");
    expect(kinds(r)).toEqual(["path-rule", "large-change", "adds-dependency", "contains-migration"]);
  });

  it("medium bumps to high", () => {
    expect(computeRisk(input({ files: files("src/a.ts"), added_dependencies: ["a"] }), DEFAULT_CONFIG).tier).toBe("high");
  });
});

describe("size_exclude (tests and fixtures don't count towards size)", () => {
  type F = [path: string, lines: number];
  const sized = (...fs: F[]) => fs.map(([path, changed_lines]) => ({ path, changed_lines }));
  const SRC: F = ["src/a.ts", 100];

  // Each row: changed files, optional size_exclude override, optional total, then expected total, counted and tier.
  it.each<[string, F[], string[] | undefined, number | undefined, number, number, RiskTier]>([
    ["test/ folder excluded", [SRC, ["src/test/a.ts", 350]], undefined, undefined, 450, 100, "medium"],
    ["root test/ folder excluded", [SRC, ["test/a.ts", 350]], undefined, undefined, 450, 100, "medium"],
    ["*.test.* excluded", [SRC, ["src/a.test.ts", 350]], undefined, undefined, 450, 100, "medium"],
    ["fixtures/ excluded", [SRC, ["src/test-data/fixtures/x.json", 350]], undefined, undefined, 450, 100, "medium"],
    ["only tests and fixtures", [["src/test/a.ts", 300], ["fixtures/b.json", 300]], undefined, undefined, 600, 0, "medium"],
    ["counted lines alone over the limit", [["src/a.ts", 401], ["src/test/a.ts", 100]], undefined, undefined, 501, 401, "high"],
    ["exactly the limit once tests are excluded", [["src/a.ts", 400], ["src/test/a.ts", 100]], undefined, undefined, 500, 400, "medium"],
    ["test-like names outside the globs count", [SRC, ["src/testing/a.ts", 350]], undefined, undefined, 450, 450, "high"],
    ["empty list counts everything", [SRC, ["src/test/a.ts", 350]], [], undefined, 450, 450, "high"],
    ["custom globs replace the defaults", [SRC, ["src/test/a.ts", 350]], ["**/*.snap"], undefined, 450, 450, "high"],
    ["custom globs exclude their matches", [SRC, ["src/__snapshots__/a.snap", 350]], ["**/*.snap"], undefined, 450, 100, "medium"],
    ["given total minus excluded files", [SRC, ["src/test/a.ts", 350]], undefined, 500, 500, 150, "medium"],
    ["excluded lines never take counted below 0", [["src/test/a.ts", 350]], undefined, 100, 100, 0, "medium"],
    ["root lockfile excluded", [SRC, ["package-lock.json", 2000]], undefined, undefined, 2100, 100, "medium"],
    ["workspace lockfile excluded", [SRC, ["demo-app/package-lock.json", 2000]], undefined, undefined, 2100, 100, "medium"],
    ["lockfile-only change has no size bump", [["package-lock.json", 5000]], undefined, undefined, 5000, 0, "medium"],
    ["package.json itself still counts", [["package.json", 450]], undefined, undefined, 450, 450, "high"],
  ])("%s", (_, fs, size_exclude, changed_lines, total, counted, tier) => {
    const config = size_exclude ? withBump({ size_exclude }) : DEFAULT_CONFIG;
    const r = computeRisk(input({ files: sized(...fs), ...(changed_lines !== undefined ? { changed_lines } : {}) }), config);
    expect(r.changed_lines).toBe(total);
    expect(r.counted_lines).toBe(counted);
    expect(r.tier).toBe(tier);
    expect(kinds(r).includes("large-change")).toBe(counted > 400);
  });

  it("defaults to tests, fixtures and lockfiles", () => {
    expect(DEFAULT_CONFIG.risk.bump.size_exclude).toEqual(["**/test/**", "**/*.test.*", "**/fixtures/**", "**/package-lock.json"]);
  });

  it("a lockfile-heavy dependency change still bumps via new_dependency, not size", () => {
    const r = computeRisk(
      input({ files: sized(["package.json", 2], ["package-lock.json", 3000]), added_dependencies: ["left-pad"] }),
      DEFAULT_CONFIG,
    );
    expect(r.counted_lines).toBe(2);
    expect(kinds(r)).not.toContain("large-change");
    expect(r.tier).toBe("high");
  });

  it("large-change detail shows both counted and total lines", () => {
    const r = computeRisk(input({ files: sized(["src/a.ts", 450], ["src/test/a.ts", 200]) }), DEFAULT_CONFIG);
    expect(r.reasons.find((x) => x.kind === "large-change")?.detail).toBe(
      "450 counted lines > 400 (650 changed, 200 excluded by size_exclude); bumps medium -> high",
    );
  });

  it("large-change detail is unchanged when nothing is excluded", () => {
    const r = computeRisk(input({ files: sized(["src/a.ts", 450]) }), DEFAULT_CONFIG);
    expect(r.reasons.find((x) => x.kind === "large-change")?.detail).toBe("450 changed lines > 400; bumps medium -> high");
  });

  it("excluded paths still set the tier through path rules", () => {
    const config: FactoryConfig = {
      ...DEFAULT_CONFIG,
      risk: { ...DEFAULT_CONFIG.risk, paths: { ...DEFAULT_CONFIG.risk.paths, high: ["**/fixtures/**"] } },
    };
    const r = computeRisk(input({ files: sized(["docs/a.txt", 10], ["src/fixtures/x.json", 500]) }), config);
    expect(r.counted_lines).toBe(10);
    expect(r.base_tier).toBe("high");
    expect(kinds(r)).not.toContain("large-change");
  });

  it("excluded paths still count towards high_paths_threshold", () => {
    const r = computeRisk(input({ files: sized(["auth/test/a.ts", 5], ["infra/test/b.ts", 5]) }), DEFAULT_CONFIG);
    expect(kinds(r)).toContain("multiple-high-risk-paths");
  });

  it("the result with counted lines matches the risk-result contract", () => {
    const r = computeRisk(input({ files: sized(SRC, ["src/test/a.ts", 350]) }), DEFAULT_CONFIG);
    expect(validate("risk-result", r)).toMatchObject({ ok: true });
  });
});

describe("LLM suggestion", () => {
  it.each<[RiskTier, RiskTier, RiskTier]>([
    ["low", "medium", "medium"],
    ["low", "high", "high"],
    ["medium", "high", "high"],
    ["medium", "low", "medium"], // never lowers
    ["high", "low", "high"],
    ["high", "medium", "high"],
    ["medium", "medium", "medium"],
  ])("computed %s + suggestion %s → %s", (computed, suggested, expected) => {
    const path = { low: "docs/x.md", medium: "src/x.ts", high: "auth/x.ts" }[computed];
    const r = computeRisk(input({ files: files(path), llm_suggestion: { tier: suggested, reason: "test" } }), DEFAULT_CONFIG);
    expect(r.tier).toBe(expected);
    expect(r.base_tier).toBe(computed);
    expect(kinds(r)).toContain("llm-raise");
  });

  it("an LLM raise applies after signals", () => {
    const r = computeRisk(
      input({ files: files("docs/x.md"), added_dependencies: ["a"], llm_suggestion: { tier: "high", reason: "touches billing" } }),
      DEFAULT_CONFIG,
    );
    expect(r.tier).toBe("high");
    expect(r.reasons.at(-1)?.detail).toBe("raised medium -> high: touches billing");
  });
});

describe("output contract", () => {
  it.each<[string, RiskInput]>([
    ["empty", input()],
    ["mixed", input({ files: files("docs/a.md", "auth/b.ts", "infra/c.tf", "src/d.ts"), added_dependencies: ["x"], llm_suggestion: { tier: "low", reason: "r" } })],
    ["sensitive", input({ files: files("src/a.ts"), security_sensitive_apis: [{ path: "src/a.ts", api: "exec" }] })],
  ])("%s result validates as risk-result", (_, i) => {
    const r = validate("risk-result", computeRisk(i, DEFAULT_CONFIG));
    expect(r.ok ? [] : r.errors).toEqual([]);
  });
});

describe("work-item tier file (ADR 0011)", () => {
  it("writes { tier } where the protected-paths hook reads it", async () => {
    const root = await mkdtemp(join(tmpdir(), "risk-"));
    await writeWorkItemTier(root, "high");
    expect(JSON.parse(await readFile(join(root, WORK_ITEM_FILE), "utf8"))).toEqual({ tier: "high" });
  });

  it("writes the work item id too when given, for the usage recorder (#52)", async () => {
    const root = await mkdtemp(join(tmpdir(), "risk-"));
    await writeWorkItemTier(root, "low", "#52");
    expect(JSON.parse(await readFile(join(root, WORK_ITEM_FILE), "utf8"))).toEqual({ id: "#52", tier: "low" });
  });

  it("refuses an invalid work item id", async () => {
    await expect(writeWorkItemTier(tmpdir(), "low", "52" as `#${number}`)).rejects.toThrow(/invalid work item id/);
  });

  it("refuses an invalid tier", async () => {
    await expect(writeWorkItemTier(tmpdir(), "critical" as RiskTier)).rejects.toThrow(/invalid risk tier/);
  });

  it("uses the same file path as the hook", async () => {
    const hook = await readFile(fileURLToPath(new URL("../../plugins/factory-core/hooks/core-safety/src/protected-paths.ts", import.meta.url)), "utf8");
    expect(hook).toContain(`WORK_ITEM_FILE = "${WORK_ITEM_FILE}"`);
  });
});

describe("glob drift", () => {
  it("orchestrator glob.ts is identical to the core-safety hook's copy", async () => {
    const read = (p: string) => readFile(fileURLToPath(new URL(p, import.meta.url)), "utf8");
    expect(await read("../src/glob.ts")).toBe(await read("../../plugins/factory-core/hooks/core-safety/src/glob.ts"));
  });
});
