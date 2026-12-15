// Deterministic checks stage (#8). Design §5 step 4, §11.
// Runs lint, types, tests, build, SAST, secret scan, dependency audit and a11y
// before any LLM, and turns each tool's output into the check-results contract (#4).
// It only reports. The gate in state.ts decides what happens next (`checks_done`).
//
// Fails closed: a missing tool, a timeout, a crash or output we can't read is `error`,
// which the gate treats as an ambiguous result and escalates (design §7).
// Never copies secret values or source lines into results: only rule ids, paths, lines, messages.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { FactoryConfig } from "./config.js";
import {
  validate,
  type Category,
  type CheckIssue,
  type CheckKind,
  type CheckResult,
  type CheckResults,
  type CheckStatus,
  type WorkItemId,
} from "./contracts.js";

/** Output formats we can read. `exit-code` trusts the exit code only. */
export const CHECK_FORMATS = [
  "eslint", "tsc", "vitest", "npm-audit", "semgrep", "gitleaks", "pa11y", "axe", "exit-code",
] as const;
export type CheckFormat = (typeof CHECK_FORMATS)[number];

/** Check kinds the stage runs, in run order. `other` is contract-only. */
export const CHECK_KINDS = [
  "lint", "types", "unit-tests", "build", "sast", "secret-scan", "dependency-audit", "a11y",
] as const satisfies readonly CheckKind[];
export type StageCheckKind = (typeof CHECK_KINDS)[number];

/**
 * Checks that always run and can never be skipped, disabled or replaced (design §5 step 4).
 * The config loader refuses to change them; the runner and the gate enforce them too.
 */
export const ALWAYS_REQUIRED: readonly StageCheckKind[] = ["secret-scan"];

/**
 * Checks that only read the PR's files and never run its code (ADR 0015). CI runs them in a job that never
 * runs PR code, and the checks verdict takes these kinds only from that job. The rest run the PR's own code
 * (installs, tests, builds) in a separate job, whose results are trusted for nothing else.
 */
export const TRUSTED_CHECK_KINDS: readonly StageCheckKind[] = ["sast", "secret-scan", "dependency-audit"];
export type CheckPart = "trusted" | "untrusted";
export const partOf = (kind: StageCheckKind): CheckPart => (TRUSTED_CHECK_KINDS.includes(kind) ? "trusted" : "untrusted");

/** The factory's own gitleaks config (#112). Found next to the compiled or source module. */
export function factoryGitleaksConfig(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  return [join(here, "../scanners/gitleaks.toml"), join(here, "../../scanners/gitleaks.toml")].find((f) => existsSync(f));
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The secret scan reads only the factory's config (#112): `--config` beats a `.gitleaks.toml` in the scanned
 * folder and the GITLEAKS_CONFIG / GITLEAKS_CONFIG_TOML variables, and `--ignore-gitleaks-allow` drops inline
 * `gitleaks:allow` comments. gitleaks always honours `<scanned folder>/.gitleaksignore` (no flag turns that
 * off), so a scanned folder holding one fails the scan instead.
 */
function hardenSecretScan(command: string, cwd: string): { command: string } | { result: Omit<CheckResult, "name" | "kind"> } {
  if (existsSync(join(cwd, ".gitleaksignore"))) {
    return {
      result: {
        status: "fail",
        summary: "a .gitleaksignore in the scanned folder would let the change hide its own secret-scan findings",
        issues: [{
          file: ".gitleaksignore",
          rule: "gitleaks-ignore-file",
          message: "remove .gitleaksignore: the secret scan takes no suppressions from the tree it scans (ADR 0015)",
          category: "secret-like",
        }],
      },
    };
  }
  const config = factoryGitleaksConfig();
  if (!config) return { result: { status: "error", summary: "the factory's gitleaks config (orchestrator/scanners/gitleaks.toml) is missing" } };
  return { command: `${command} --config ${shellQuote(config)} --ignore-gitleaks-allow` };
}

/**
 * Check kinds that must report a real result (pass, fail or error) before review:
 * every kind the trusted config enables, plus the always-required ones. Only a kind
 * the config turned off is optional and may be `skipped` or missing (#69).
 */
export function requiredCheckKinds(config: Pick<FactoryConfig, "checks">): StageCheckKind[] {
  return CHECK_KINDS.filter((k) => ALWAYS_REQUIRED.includes(k) || config.checks.run[k].enabled);
}

/** Required kinds that are missing from `results` or reported as `skipped`. Empty means none. */
export function missingRequiredChecks(results: CheckResults, config: Pick<FactoryConfig, "checks">): StageCheckKind[] {
  return requiredCheckKinds(config).filter((k) => {
    const of = results.checks.filter((c) => c.kind === k);
    return of.length === 0 || of.some((c) => c.status === "skipped");
  });
}

export interface CheckCommand {
  /** false: not run, reported as `skipped` so the gap is visible. Ignored for `ALWAYS_REQUIRED` kinds. */
  enabled: boolean;
  /** Shell command, run from the repo root. */
  command: string;
  format: CheckFormat;
}

export interface ChecksConfig {
  timeout_seconds: number;
  /** Issues kept per check; the summary says how many were dropped (keeps LLM context small, §11). */
  max_issues_per_check: number;
  run: Record<StageCheckKind, CheckCommand>;
}

/**
 * Defaults. `npx --no-install` never downloads a tool mid-run: a missing tool is an `error`.
 * a11y is off by default because it needs a running UI; UI repos turn it on.
 */
export const DEFAULT_CHECKS: ChecksConfig = {
  timeout_seconds: 600,
  max_issues_per_check: 50,
  run: {
    lint: { enabled: true, command: "npx --no-install eslint . --format json", format: "eslint" },
    types: { enabled: true, command: "npx --no-install tsc --noEmit --pretty false", format: "tsc" },
    "unit-tests": { enabled: true, command: "npx --no-install vitest run --reporter=json", format: "vitest" },
    build: { enabled: true, command: "npm run build --if-present", format: "exit-code" },
    sast: { enabled: true, command: "semgrep scan --config p/default --json --metrics=off --quiet", format: "semgrep" },
    "secret-scan": {
      enabled: true,
      command: "gitleaks dir . --redact --no-banner --report-format json --report-path - --exit-code 1",
      format: "gitleaks",
    },
    "dependency-audit": { enabled: true, command: "npm audit --json --audit-level=high", format: "npm-audit" },
    a11y: { enabled: false, command: "npx --no-install pa11y-ci --json", format: "pa11y" },
  },
};

// ---- running commands ------------------------------------------------------

export interface ExecResult {
  /** Exit code; null if killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the process could not start or its output was too large. */
  failure?: string;
}

export type Exec = (command: string, opts: { cwd: string; timeoutMs: number }) => Promise<ExecResult>;

const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;

/** Runs a shell command with a timeout. Kills the whole process group on timeout. */
export const defaultExec: Exec = (command, { cwd, timeoutMs }) =>
  new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: process.platform !== "win32",
      env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    let failure: string | undefined;
    const kill = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        failure ??= `output larger than ${MAX_OUTPUT_BYTES} bytes`;
        kill();
        return;
      }
      into.push(chunk);
    };
    child.stdout.on("data", collect(out));
    child.stderr.on("data", collect(err));
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    child.on("error", (e) => {
      failure ??= e.message;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
        ...(failure ? { failure } : {}),
      });
    });
  });

// ---- parsing ---------------------------------------------------------------

/** What a parser found. `error` means the output could not be trusted. */
export interface Parsed {
  status: Exclude<CheckStatus, "skipped">;
  issues: CheckIssue[];
  summary: string;
}

export interface ParseContext {
  /** Repo root, used to make tool paths repo-relative. */
  cwd: string;
}

class Unreadable extends Error {}

function json(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {
    // Some tools print a line before their JSON. Take the outermost object or array.
    const start = t.search(/[[{]/);
    const end = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(t.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
    throw new Unreadable("output is not JSON");
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const int = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined;

/** First line only, whitespace collapsed, capped. Keeps stack traces and data dumps out. */
export function cleanMessage(text: string, max = 200): string {
  const line = text.split(/\r?\n/).find((l) => l.trim()) ?? "";
  const one = line.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one || "(no message)";
}

/** Repo-relative POSIX path, or undefined if outside the repo. */
export function repoPath(file: string | undefined, cwd: string): string | undefined {
  if (!file) return undefined;
  let p = file.replace(/^file:\/\//, "");
  if (isAbsolute(p)) {
    p = relative(cwd, p);
    if (!p || p.startsWith("..") || isAbsolute(p)) return undefined;
  }
  p = p.split(sep).join("/").replace(/^(\.\/)+/, "");
  return p && !p.startsWith("/") && !p.startsWith("../") ? p : undefined;
}

function issue(fields: { file?: string; line?: number; rule?: string; message: string; category?: Category }): CheckIssue {
  const out: CheckIssue = { message: cleanMessage(fields.message) };
  if (fields.file) out.file = fields.file;
  if (fields.line) out.line = fields.line;
  if (fields.rule) out.rule = fields.rule;
  if (fields.category) out.category = fields.category;
  return out;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function lintCategory(rule: string | undefined): Category | undefined {
  if (!rule) return undefined;
  if (/no-explicit-any|no-unsafe-/.test(rule)) return "type-any";
  if (/^jsx-a11y\//.test(rule)) return /contrast/.test(rule) ? "a11y-contrast" : "a11y-label";
  return "style-rule";
}

function sastCategory(rule: string | undefined): Category | undefined {
  if (!rule) return undefined;
  const r = rule.toLowerCase();
  if (/inject|sqli|xss|command|exec|eval|deserial|path-traversal|ssrf/.test(r)) return "injection";
  if (/secret|credential|password|token|api-key/.test(r)) return "secret-like";
  return undefined;
}

function a11yCategory(rule: string | undefined): Category | undefined {
  if (!rule) return undefined;
  const r = rule.toLowerCase();
  // axe "color-contrast"; pa11y codes for WCAG 1.4.3/1.4.6/1.4.11 (techniques G17, G18, G145).
  if (/contrast|1_4_3|1_4_6|1_4_11|\.g1[78]\.|\.g145\./.test(r)) return "a11y-contrast";
  if (/label|name|alt|title|h37|h44|h91|f68/.test(r)) return "a11y-label";
  return undefined;
}

type Parser = (r: ExecResult, ctx: ParseContext) => Parsed;

const eslint: Parser = (r, { cwd }) => {
  const data = json(r.stdout);
  if (!Array.isArray(data)) throw new Unreadable("expected an array of file results");
  let errors = 0;
  let warnings = 0;
  const issues: CheckIssue[] = [];
  for (const f of data) {
    if (!isObj(f)) continue;
    const file = repoPath(str(f.filePath), cwd);
    for (const m of arr(f.messages)) {
      if (!isObj(m)) continue;
      if (m.severity === 2) errors++;
      else warnings++;
      const rule = str(m.ruleId);
      issues.push(issue({ file, line: int(m.line), rule, message: str(m.message) ?? "lint problem", category: lintCategory(rule) }));
    }
  }
  if (r.code !== 0 && errors === 0) throw new Unreadable(`eslint exited ${r.code} without reporting an error`);
  return {
    status: errors ? "fail" : "pass",
    issues,
    summary: `${plural(errors, "error")}, ${plural(warnings, "warning")}`,
  };
};

const TSC_LINE = /^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/;
const TSC_GLOBAL = /^error (TS\d+): (.*)$/;

const tsc: Parser = (r, { cwd }) => {
  const issues: CheckIssue[] = [];
  for (const line of `${r.stdout}\n${r.stderr}`.split(/\r?\n/)) {
    const m = TSC_LINE.exec(line.trim());
    if (m) {
      issues.push(issue({ file: repoPath(m[1], cwd), line: Number(m[2]), rule: m[3], message: m[4]! }));
      continue;
    }
    const g = TSC_GLOBAL.exec(line.trim());
    if (g) issues.push(issue({ rule: g[1], message: g[2]! }));
  }
  if (r.code === 0) return { status: "pass", issues: [], summary: "no type errors" };
  if (!issues.length) throw new Unreadable(`tsc exited ${r.code} without reporting an error`);
  return { status: "fail", issues, summary: plural(issues.length, "type error") };
};

const vitest: Parser = (r, { cwd }) => {
  const data = json(r.stdout);
  if (!isObj(data) || typeof data.numTotalTests !== "number") throw new Unreadable("expected a vitest JSON report");
  const failedTests = typeof data.numFailedTests === "number" ? data.numFailedTests : 0;
  const failedSuites = typeof data.numFailedTestSuites === "number" ? data.numFailedTestSuites : 0;
  const issues: CheckIssue[] = [];
  for (const suite of arr(data.testResults)) {
    if (!isObj(suite)) continue;
    const file = repoPath(str(suite.name), cwd);
    let suiteFailures = 0;
    for (const t of arr(suite.assertionResults)) {
      if (!isObj(t) || t.status !== "failed") continue;
      suiteFailures++;
      const loc = isObj(t.location) ? int(t.location.line) : undefined;
      const why = str(arr(t.failureMessages)[0]);
      const name = str(t.fullName) ?? str(t.title) ?? "test";
      issues.push(issue({ file, line: loc, message: why ? `${name}: ${cleanMessage(why)}` : name }));
    }
    if (suite.status === "failed" && suiteFailures === 0) {
      issues.push(issue({ file, message: `suite failed: ${str(suite.message) ?? "no message"}` }));
    }
  }
  const failed = failedTests > 0 || failedSuites > 0 || data.success === false;
  if (failed && !issues.length) throw new Unreadable("vitest reported a failure without details");
  if (!failed && r.code !== 0) throw new Unreadable(`vitest exited ${r.code} but reported success`);
  if (data.numTotalTests === 0 && !failed) return { status: "pass", issues: [], summary: "no tests found" };
  return {
    status: failed ? "fail" : "pass",
    issues,
    summary: `${data.numTotalTests} tests, ${plural(failedTests, "failure")}`,
  };
};

const BLOCKING_AUDIT = new Set(["high", "critical"]);

const npmAudit: Parser = (r) => {
  const data = json(r.stdout);
  if (!isObj(data)) throw new Unreadable("expected an npm audit JSON object");
  if (isObj(data.error)) throw new Unreadable(`npm audit error: ${cleanMessage(str(data.error.summary) ?? "unknown")}`);
  if (!isObj(data.vulnerabilities)) throw new Unreadable("npm audit JSON has no vulnerabilities section");
  const issues: CheckIssue[] = [];
  let blocking = 0;
  for (const [pkg, v] of Object.entries(data.vulnerabilities)) {
    if (!isObj(v)) continue;
    const severity = str(v.severity) ?? "unknown";
    if (BLOCKING_AUDIT.has(severity)) blocking++;
    const advisory = arr(v.via).find(isObj);
    const title = advisory ? str(advisory.title) : undefined;
    const range = str(v.range);
    issues.push(
      issue({
        rule: `npm-audit:${severity}`,
        message: `${pkg}${range ? ` ${range}` : ""}: ${title ?? "vulnerable dependency"}`,
        category: "dep-risk",
      }),
    );
  }
  return {
    status: blocking ? "fail" : "pass",
    issues,
    summary: `${plural(issues.length, "vulnerable package")}, ${blocking} high or critical`,
  };
};

const semgrep: Parser = (r, { cwd }) => {
  const data = json(r.stdout);
  if (!isObj(data) || !Array.isArray(data.results)) throw new Unreadable("expected a semgrep JSON report");
  const issues: CheckIssue[] = [];
  let blocking = 0;
  for (const res of data.results) {
    if (!isObj(res)) continue;
    const extra = isObj(res.extra) ? res.extra : {};
    const severity = str(extra.severity) ?? "INFO";
    if (severity === "ERROR" || severity === "WARNING") blocking++;
    const rule = str(res.check_id);
    issues.push(
      issue({
        file: repoPath(str(res.path), cwd),
        line: isObj(res.start) ? int(res.start.line) : undefined,
        rule,
        // extra.lines (the matched source) is deliberately never copied.
        message: str(extra.message) ?? "SAST finding",
        category: sastCategory(rule),
      }),
    );
  }
  const errors = arr(data.errors).length;
  if (r.code !== 0 && !issues.length) throw new Unreadable(`semgrep exited ${r.code} with ${plural(errors, "error")}`);
  return {
    status: blocking ? "fail" : "pass",
    issues,
    summary: `${plural(issues.length, "finding")}, ${blocking} blocking${errors ? `, ${plural(errors, "scan error")}` : ""}`,
  };
};

const gitleaks: Parser = (r, { cwd }) => {
  const data = r.stdout.trim() === "" && r.code === 0 ? [] : json(r.stdout);
  if (!Array.isArray(data)) throw new Unreadable("expected a gitleaks JSON array");
  // Only rule, description, path and line are read. Secret/Match are never copied, even if unredacted.
  const issues = data.filter(isObj).map((l) =>
    issue({
      file: repoPath(str(l.File), cwd),
      line: int(l.StartLine),
      rule: str(l.RuleID),
      message: `possible secret: ${str(l.Description) ?? str(l.RuleID) ?? "unknown rule"}`,
      category: "secret-like",
    }),
  );
  if (r.code !== 0 && !issues.length) throw new Unreadable(`gitleaks exited ${r.code} without findings`);
  return { status: issues.length ? "fail" : "pass", issues, summary: plural(issues.length, "possible secret") };
};

const pa11y: Parser = (r) => {
  const data = json(r.stdout);
  if (!isObj(data) || !isObj(data.results)) throw new Unreadable("expected a pa11y-ci JSON report");
  const issues: CheckIssue[] = [];
  let errors = 0;
  for (const [url, list] of Object.entries(data.results)) {
    for (const p of arr(list)) {
      if (!isObj(p)) continue;
      if (!str(p.code) && str(p.message)) {
        // pa11y-ci reports a page that failed to load as a bare { message }.
        throw new Unreadable(`page failed to load: ${url}`);
      }
      if (p.type !== "error") continue;
      errors++;
      const rule = str(p.code);
      const where = str(p.selector);
      issues.push(issue({ rule, message: `${url}${where ? ` ${where}` : ""}: ${str(p.message) ?? "a11y error"}`, category: a11yCategory(rule) }));
    }
  }
  return { status: errors ? "fail" : "pass", issues, summary: `${plural(Object.keys(data.results).length, "page")}, ${plural(errors, "error")}` };
};

const axe: Parser = (r) => {
  const data = json(r.stdout);
  if (!Array.isArray(data)) throw new Unreadable("expected an axe JSON array");
  const issues: CheckIssue[] = [];
  for (const page of data) {
    if (!isObj(page) || !Array.isArray(page.violations)) throw new Unreadable("axe page result has no violations list");
    const url = str(page.url) ?? "page";
    for (const v of page.violations) {
      if (!isObj(v)) continue;
      const rule = str(v.id);
      const nodes = arr(v.nodes).length;
      issues.push(
        issue({
          rule,
          message: `${url}: ${str(v.help) ?? rule ?? "a11y violation"} (${plural(nodes, "element")}${str(v.impact) ? `, ${v.impact}` : ""})`,
          category: a11yCategory(rule),
        }),
      );
    }
  }
  return { status: issues.length ? "fail" : "pass", issues, summary: `${plural(data.length, "page")}, ${plural(issues.length, "violation")}` };
};

const exitCode: Parser = (r) =>
  r.code === 0
    ? { status: "pass", issues: [], summary: "exit code 0" }
    : { status: "fail", issues: [issue({ message: lastLine(r) ?? `exited ${r.code}` })], summary: `exit code ${r.code}` };

function lastLine(r: ExecResult): string | undefined {
  const lines = `${r.stdout}\n${r.stderr}`.split(/\r?\n/).filter((l) => l.trim());
  return lines.at(-1);
}

export const PARSERS: Readonly<Record<CheckFormat, Parser>> = {
  eslint, tsc, vitest, "npm-audit": npmAudit, semgrep, gitleaks, pa11y, axe, "exit-code": exitCode,
};

/**
 * Turns one command's result into a check status. Tool-level problems are `error`, never `pass`:
 * not found (exit 127), timeout, killed, crashed, or output the parser can't read.
 */
export function parseCheckOutput(format: CheckFormat, r: ExecResult, ctx: ParseContext): Parsed {
  if (r.timedOut) return { status: "error", issues: [], summary: "timed out" };
  if (r.failure) return { status: "error", issues: [], summary: `could not run: ${cleanMessage(r.failure)}` };
  if (r.code === null) return { status: "error", issues: [], summary: "killed before finishing" };
  if (r.code === 127 || /command not found|not recognized as an internal|npm ERR! could not determine executable/i.test(r.stderr)) {
    return { status: "error", issues: [], summary: "tool not installed" };
  }
  try {
    return PARSERS[format](r, ctx);
  } catch (e) {
    if (e instanceof Unreadable) return { status: "error", issues: [], summary: `unreadable ${format} output: ${e.message}` };
    throw e;
  }
}

// ---- the stage -------------------------------------------------------------

export interface RunChecksOptions {
  work_item: WorkItemId;
  revision: string;
  /** Repo root. */
  cwd: string;
  config: Pick<FactoryConfig, "checks">;
  /** Run only these kinds (plus `ALWAYS_REQUIRED`); the rest are reported as `skipped`. */
  only?: readonly StageCheckKind[];
  /**
   * Run one half of the checks (ADR 0015). Kinds of the other half are left out of the results
   * entirely; `mergeCheckResults` puts the halves back together. `ALWAYS_REQUIRED` is forced only
   * in the half it belongs to.
   */
  part?: CheckPart;
  exec?: Exec;
  /** For tests. */
  now?: () => number;
}

/**
 * Runs every configured check in order and returns results that match the
 * check-results contract. Every kind is always listed, so a disabled check shows as `skipped`.
 */
export async function runChecks(opts: RunChecksOptions): Promise<CheckResults> {
  const exec = opts.exec ?? defaultExec;
  const now = opts.now ?? Date.now;
  const { timeout_seconds, max_issues_per_check, run } = opts.config.checks;
  const checks: CheckResult[] = [];
  for (const kind of CHECK_KINDS) {
    if (opts.part && partOf(kind) !== opts.part) continue;
    // The secret scan always runs, whatever a config object or `only` says (#69).
    // Its command and format are pinned by the config loader (#66).
    const c = ALWAYS_REQUIRED.includes(kind) ? { ...run[kind], enabled: true } : run[kind];
    if (!c.enabled || (opts.only && !opts.only.includes(kind) && !ALWAYS_REQUIRED.includes(kind))) {
      checks.push({ name: kind, kind, status: "skipped", summary: c.enabled ? "not selected" : "disabled in config" });
      continue;
    }
    const start = now();
    let command = c.command;
    if (kind === "secret-scan") {
      const hardened = hardenSecretScan(command, opts.cwd);
      if ("result" in hardened) {
        checks.push({ name: kind, kind, ...hardened.result, duration_ms: 0 });
        continue;
      }
      command = hardened.command;
    }
    const r = await exec(command, { cwd: opts.cwd, timeoutMs: timeout_seconds * 1000 });
    const p = parseCheckOutput(c.format, r, { cwd: opts.cwd });
    const kept = p.issues.slice(0, max_issues_per_check);
    const dropped = p.issues.length - kept.length;
    checks.push({
      name: kind,
      kind,
      status: p.status,
      summary: dropped ? `${p.summary} (first ${kept.length} issues shown, ${dropped} more)` : p.summary,
      duration_ms: Math.max(0, Math.round(now() - start)),
      ...(kept.length ? { issues: kept } : {}),
    });
  }
  const results: CheckResults = { work_item: opts.work_item, revision: opts.revision, checks };
  const v = validate("check-results", results);
  if (!v.ok) throw new Error(`checks stage built invalid results: ${v.errors.join("; ")}`);
  return results;
}

/**
 * True when every check passed or was skipped, and no required check was skipped or
 * left out: the only case where LLM review may start. Mirrors the gate in state.ts.
 */
export function checksGreen(results: CheckResults, config: Pick<FactoryConfig, "checks">): boolean {
  return (
    results.checks.every((c) => c.status === "pass" || c.status === "skipped") &&
    missingRequiredChecks(results, config).length === 0
  );
}

/**
 * Puts the two halves of a CI checks run back together (ADR 0015). Each kind is taken only from the
 * half allowed to report it, so results from the job that ran the PR's code can never stand in for
 * the secret scan, SAST or audit. A half that is missing, isn't the contract, or is for another work
 * item or revision counts as no results: its kinds become `error`, never `pass`.
 */
export function mergeCheckResults(i: {
  trusted: unknown;
  untrusted: unknown;
  work_item: WorkItemId;
  revision: string;
}): CheckResults {
  const usable = (r: unknown): CheckResults | undefined => {
    if (!validate("check-results", r).ok) return undefined;
    const c = r as CheckResults;
    return c.work_item === i.work_item && c.revision === i.revision ? c : undefined;
  };
  const halves: Record<CheckPart, CheckResults | undefined> = { trusted: usable(i.trusted), untrusted: usable(i.untrusted) };
  const checks: CheckResult[] = [];
  for (const kind of CHECK_KINDS) {
    const part = partOf(kind);
    const of = halves[part]?.checks.filter((c) => c.kind === kind) ?? [];
    if (of.length) checks.push(...of);
    else checks.push({ name: kind, kind, status: "error", summary: `no usable result from the ${part} checks job` });
  }
  const merged: CheckResults = { work_item: i.work_item, revision: i.revision, checks };
  const v = validate("check-results", merged);
  if (!v.ok) throw new Error(`merged invalid results: ${v.errors.join("; ")}`);
  return merged;
}
