// All fixture data is synthetic. No live data.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CHECK_KINDS,
  DEFAULT_CHECKS,
  checksGreen,
  defaultExec,
  parseCheckOutput,
  repoPath,
  runChecks,
  type CheckFormat,
  type ChecksConfig,
  type Exec,
  type ExecResult,
  type StageCheckKind,
} from "../src/checks.js";
import { DEFAULT_CONFIG, validateConfig } from "../src/config.js";
import { validate, type CheckResults } from "../src/contracts.js";
import { newWorkItem, transition, type WorkItem } from "../src/state.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/synthetic/checks/", import.meta.url));
const ROOT = "/work/demo-app";
const ID = "#8" as const;
const REV = "abc1234";

async function fixture(name: string, root = ROOT): Promise<string> {
  return (await readFile(join(FIXTURES, name), "utf8")).replaceAll("@ROOT@", root);
}

const ran = (stdout: string, code = 0, extra: Partial<ExecResult> = {}): ExecResult => ({
  code, stdout, stderr: "", timedOut: false, ...extra,
});

const parse = (format: CheckFormat, r: ExecResult) => parseCheckOutput(format, r, { cwd: ROOT });

/** Config with every kind enabled, each command a label the fake exec looks up. */
function fakeConfig(overrides: Partial<ChecksConfig> = {}): { checks: ChecksConfig } {
  const run = structuredClone(DEFAULT_CHECKS.run);
  for (const k of CHECK_KINDS) run[k] = { ...run[k], enabled: true, command: k };
  return { checks: { ...DEFAULT_CHECKS, run, ...overrides } };
}

function fakeExec(outputs: Partial<Record<StageCheckKind, ExecResult>>): Exec {
  return async (command) => outputs[command as StageCheckKind] ?? ran("", 0);
}

async function allGreen(): Promise<Record<StageCheckKind, ExecResult>> {
  return {
    lint: ran(await fixture("eslint.pass.json")),
    types: ran(""),
    "unit-tests": ran(await fixture("vitest.pass.json")),
    build: ran("built"),
    sast: ran('{"results":[],"errors":[]}'),
    "secret-scan": ran("[]"),
    "dependency-audit": ran(await fixture("npm-audit.pass.json")),
    a11y: ran('{"total":1,"passes":1,"errors":0,"results":{"http://localhost:3000/":[]}}'),
  };
}

describe("parsers", () => {
  it("eslint: errors fail, warnings alone pass; paths made repo-relative; categories mapped", async () => {
    const p = parse("eslint", ran(await fixture("eslint.fail.json"), 1));
    expect(p.status).toBe("fail");
    expect(p.summary).toBe("1 error, 1 warning");
    expect(p.issues[0]).toEqual({
      file: "src/basket.ts", line: 4, rule: "@typescript-eslint/no-explicit-any",
      message: "Unexpected any. Specify a different type.", category: "type-any",
    });
    expect(p.issues[1]!.category).toBe("style-rule");
    expect(parse("eslint", ran(await fixture("eslint.pass.json"))).status).toBe("pass");
  });

  it("tsc: reads file(line,col) diagnostics", async () => {
    const p = parse("tsc", ran(await fixture("tsc.fail.txt"), 2));
    expect(p.status).toBe("fail");
    expect(p.issues.map((i) => [i.file, i.line, i.rule])).toEqual([
      ["src/basket.ts", 12, "TS2532"],
      ["src/checkout.ts", 3, "TS2305"],
    ]);
    expect(parse("tsc", ran("", 0)).status).toBe("pass");
  });

  it("vitest: failed tests become issues with first line of the failure only", async () => {
    const p = parse("vitest", ran(await fixture("vitest.fail.json"), 1));
    expect(p.status).toBe("fail");
    expect(p.issues).toEqual([
      { file: "test/basket.test.ts", line: 7, message: "basket total adds item prices: AssertionError: expected 3 to be 5" },
    ]);
    expect(parse("vitest", ran(await fixture("vitest.pass.json"))).status).toBe("pass");
  });

  it("npm audit: high/critical fail; lower severities are listed but pass", async () => {
    const p = parse("npm-audit", ran(await fixture("npm-audit.fail.json"), 1));
    expect(p.status).toBe("fail");
    expect(p.issues).toHaveLength(2);
    expect(p.issues.every((i) => i.category === "dep-risk")).toBe(true);
    const lowOnly = JSON.stringify({ vulnerabilities: { x: { severity: "low", via: [] } } });
    expect(parse("npm-audit", ran(lowOnly)).status).toBe("pass");
    expect(parse("npm-audit", ran('{"error":{"summary":"network unreachable"}}', 1)).status).toBe("error");
  });

  it("semgrep: ERROR findings fail and map to injection; matched source is never copied", async () => {
    const p = parse("semgrep", ran(await fixture("semgrep.fail.json")));
    expect(p.status).toBe("fail");
    expect(p.issues[0]).toMatchObject({ file: "src/api/orders.ts", line: 21, category: "injection" });
    expect(JSON.stringify(p)).not.toContain("SELECT");
  });

  it("gitleaks: findings fail as secret-like; Secret and Match are never copied", async () => {
    const p = parse("gitleaks", ran(await fixture("gitleaks.fail.json"), 1));
    expect(p.status).toBe("fail");
    expect(p.issues[0]).toMatchObject({ file: "src/config.ts", line: 2, rule: "generic-api-key", category: "secret-like" });
    expect(JSON.stringify(p)).not.toContain("REDACTED");
    expect(JSON.stringify(p)).not.toContain("apiKey");
    expect(parse("gitleaks", ran("", 0)).status).toBe("pass");
  });

  it("pa11y: errors fail, notices ignored; contrast and name rules categorised", async () => {
    const p = parse("pa11y", ran(await fixture("pa11y.fail.json"), 2));
    expect(p.status).toBe("fail");
    expect(p.issues.map((i) => i.category)).toEqual(["a11y-contrast", "a11y-label"]);
    const broken = JSON.stringify({ results: { "http://localhost:3000/": [{ message: "page timed out" }] } });
    expect(parse("pa11y", ran(broken, 2)).status).toBe("error");
  });

  it("axe: violations fail", async () => {
    const p = parse("axe", ran(await fixture("axe.fail.json")));
    expect(p.status).toBe("fail");
    expect(p.issues[0]).toMatchObject({ rule: "button-name", category: "a11y-label" });
    expect(p.issues[0]!.message).toContain("2 elements, critical");
  });

  it("exit-code: 0 passes, anything else fails with the last output line", () => {
    expect(parse("exit-code", ran("ok")).status).toBe("pass");
    const p = parse("exit-code", { code: 1, stdout: "step 1\n", stderr: "Build failed: missing module\n", timedOut: false });
    expect(p).toMatchObject({ status: "fail", issues: [{ message: "Build failed: missing module" }] });
  });
});

describe("fails closed", () => {
  const cases: [string, CheckFormat, ExecResult][] = [
    ["tool not installed (exit 127)", "eslint", ran("", 127)],
    ["tool not installed (npx --no-install)", "tsc", ran("", 1, { stderr: "npm ERR! could not determine executable to run" })],
    ["timed out", "vitest", ran("", null as unknown as number, { timedOut: true })],
    ["killed", "exit-code", ran("", null as unknown as number)],
    ["could not start", "semgrep", ran("", null as unknown as number, { failure: "spawn EACCES" })],
    ["output is not JSON", "eslint", ran("Oops! Something went wrong", 2)],
    ["eslint exit 2 with no errors (config problem)", "eslint", ran("[]", 2)],
    ["tsc non-zero with nothing parsed", "tsc", ran("tsc crashed", 1)],
    ["vitest says fail but gives no detail", "vitest", ran('{"numTotalTests":0,"numFailedTestSuites":1,"success":false}', 1)],
    ["vitest exit 1 but reports success", "vitest", ran(JSON.stringify({ numTotalTests: 1, numFailedTests: 0, success: true }), 1)],
    ["gitleaks non-zero with no findings", "gitleaks", ran("[]", 2)],
    ["semgrep non-zero with only scan errors", "semgrep", ran('{"results":[],"errors":[{"message":"x"}]}', 2)],
  ];
  it.each(cases)("%s → error, never pass", (_name, format, r) => {
    expect(parse(format, r).status).toBe("error");
  });
});

describe("repoPath", () => {
  it("keeps repo-relative POSIX paths and drops anything outside the repo", () => {
    expect(repoPath(`${ROOT}/src/a.ts`, ROOT)).toBe("src/a.ts");
    expect(repoPath("./src/a.ts", ROOT)).toBe("src/a.ts");
    expect(repoPath("/etc/passwd", ROOT)).toBeUndefined();
    expect(repoPath("../other/a.ts", ROOT)).toBeUndefined();
    expect(repoPath(undefined, ROOT)).toBeUndefined();
  });
});

describe("runChecks", () => {
  it("lists every kind in order and matches the check-results contract", async () => {
    const r = await runChecks({ work_item: ID, revision: REV, cwd: ROOT, config: fakeConfig(), exec: fakeExec(await allGreen()) });
    expect(r.checks.map((c) => c.kind)).toEqual([...CHECK_KINDS]);
    expect(validate("check-results", r).ok).toBe(true);
    expect(checksGreen(r, fakeConfig())).toBe(true);
  });

  it("reports disabled and unselected checks as skipped without running them (the secret scan always runs)", async () => {
    const cfg = fakeConfig();
    cfg.checks.run.sast.enabled = false;
    const calls: string[] = [];
    const exec: Exec = async (c) => (calls.push(c), ran("", 0));
    const r = await runChecks({ work_item: ID, revision: REV, cwd: ROOT, config: cfg, exec, only: ["types", "sast"] });
    // The secret scan also gets the factory's own gitleaks config (#112).
    expect(calls.map((c) => c.split(" ")[0])).toEqual(["types", "secret-scan"]);
    expect(r.checks.find((c) => c.kind === "sast")).toMatchObject({ status: "skipped", summary: "disabled in config" });
    expect(r.checks.find((c) => c.kind === "lint")).toMatchObject({ status: "skipped", summary: "not selected" });
  });

  it("caps issues per check and says how many were dropped", async () => {
    const lines = Array.from({ length: 7 }, (_, i) => `src/a.ts(${i + 1},1): error TS2322: bad ${i}`).join("\n");
    const r = await runChecks({
      work_item: ID, revision: REV, cwd: ROOT,
      config: fakeConfig({ max_issues_per_check: 3 }),
      exec: fakeExec({ types: ran(lines, 2) }),
    });
    const types = r.checks.find((c) => c.kind === "types")!;
    expect(types.issues).toHaveLength(3);
    expect(types.summary).toBe("7 type errors (first 3 issues shown, 4 more)");
  });

  it("uses the default config section when none is set", () => {
    expect(DEFAULT_CONFIG.checks).toEqual(DEFAULT_CHECKS);
    expect(DEFAULT_CHECKS.run.a11y.enabled).toBe(false);
    for (const k of CHECK_KINDS) if (k !== "a11y") expect(DEFAULT_CHECKS.run[k].enabled).toBe(true);
  });
});

describe("gate: LLM stages are skipped when checks fail", () => {
  const NOW = new Date("2026-12-11T12:00:00Z");
  const atChecks = (): WorkItem => ({ ...newWorkItem(ID), state: "checks" });
  const next = (results: CheckResults) => {
    const t = transition(atChecks(), { type: "checks_done", results }, DEFAULT_CONFIG, NOW);
    if (!t.ok) throw new Error(t.error);
    return t.item;
  };

  it("green checks go to review", async () => {
    const r = await runChecks({ work_item: ID, revision: REV, cwd: ROOT, config: fakeConfig(), exec: fakeExec(await allGreen()) });
    expect(next(r).state).toBe("review");
  });

  it("a failing check goes to fixing, not review", async () => {
    const outputs = await allGreen();
    outputs.lint = ran(await fixture("eslint.fail.json"), 1);
    const r = await runChecks({ work_item: ID, revision: REV, cwd: ROOT, config: fakeConfig(), exec: fakeExec(outputs) });
    const item = next(r);
    expect(item.state).toBe("fixing");
    expect(item.history.at(-1)!.note).toBe("check(s) failed: lint");
  });

  it("a check that errors (e.g. tool missing) blocks and escalates", async () => {
    const outputs = await allGreen();
    outputs.sast = ran("", 127);
    const r = await runChecks({ work_item: ID, revision: REV, cwd: ROOT, config: fakeConfig(), exec: fakeExec(outputs) });
    const item = next(r);
    expect(item.state).toBe("blocked");
    expect(item.blocked).toMatchObject({ reason: "ambiguous-result", notify: true });
  });
});

describe("config", () => {
  it("accepts a partial checks section and rejects bad values", () => {
    const ok = validateConfig({ checks: { timeout_seconds: 60, run: { a11y: { enabled: true, format: "axe" } } } });
    expect(ok.ok && ok.config.checks.run.a11y).toEqual({ ...DEFAULT_CHECKS.run.a11y, enabled: true, format: "axe" });
    expect(ok.ok && ok.config.checks.run.lint).toEqual(DEFAULT_CHECKS.run.lint);
    const bad = validateConfig({ checks: { run: { lint: { format: "jshint", command: "" } } } });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.issues.map((i) => i.path)).toEqual(["checks.run.lint.command", "checks.run.lint.format"]);
  });
});

// End to end: real shell commands replaying the synthetic demo-app's tool output.
describe("synthetic project, real commands", () => {
  let root: string;
  const replay = (file: string, code: number) =>
    `node -e "process.stdout.write(require('fs').readFileSync('${file}','utf8'));process.exit(${code})"`;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "sf-checks-"));
    for (const f of ["eslint.fail.json", "tsc.fail.txt", "vitest.pass.json", "gitleaks.fail.json"]) {
      await writeFile(join(root, f), await fixture(f, root));
    }
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("produces structured results from real processes, with exit codes, timeouts and missing tools", async () => {
    const run = structuredClone(DEFAULT_CHECKS.run);
    run.lint.command = replay("eslint.fail.json", 1);
    run.types.command = replay("tsc.fail.txt", 2);
    run["unit-tests"].command = replay("vitest.pass.json", 0);
    run.build.command = "node -e \"process.exit(0)\"";
    run.sast.command = "definitely-not-a-real-tool-8 --json";
    // `--`: the runner appends gitleaks flags (#112), which node must pass through, not read.
    run["secret-scan"].command = `${replay("gitleaks.fail.json", 1)} --`;
    run["dependency-audit"].command = "node -e \"setTimeout(() => {}, 60000)\"";
    const r = await runChecks({
      work_item: ID, revision: REV, cwd: root,
      config: { checks: { ...DEFAULT_CHECKS, timeout_seconds: 1, run } },
      exec: defaultExec,
    });
    expect(validate("check-results", r).ok).toBe(true);
    expect(Object.fromEntries(r.checks.map((c) => [c.kind, c.status]))).toEqual({
      lint: "fail", types: "fail", "unit-tests": "pass", build: "pass",
      sast: "error", "secret-scan": "fail", "dependency-audit": "error", a11y: "skipped",
    });
    expect(r.checks.find((c) => c.kind === "sast")!.summary).toBe("tool not installed");
    expect(r.checks.find((c) => c.kind === "dependency-audit")!.summary).toBe("timed out");
    expect(r.checks.find((c) => c.kind === "lint")!.issues![0]!.file).toBe("src/basket.ts");
  }, 20_000);
});
