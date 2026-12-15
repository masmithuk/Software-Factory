// Per-repo factory config: `.factory/config.yml` (design §7).
// Every field is optional in the file; missing fields take the defaults below.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { CHECK_FORMATS, DEFAULT_CHECKS, type ChecksConfig } from "./checks.js";
import { CATEGORIES, type Category } from "./contracts.js";
import type { Edition } from "./index.js";

export const CONFIG_PATH = ".factory/config.yml";

export const EDITIONS = ["lite", "enterprise"] as const satisfies readonly Edition[];
export const MODEL_ALIASES = ["haiku", "sonnet", "opus"] as const;
/** A model alias, or a full model id such as `claude-sonnet-5-5`. */
export type ModelChoice = (typeof MODEL_ALIASES)[number] | `claude-${string}`;

export interface FactoryConfig {
  edition: Edition;
  risk: {
    paths: { low: string[]; high: string[] };
    bump: {
      max_changed_lines: number;
      /** Globs whose changed lines don't count towards `max_changed_lines`. Path rules still apply to them. */
      size_exclude: string[];
      high_paths_threshold: number;
      new_dependency: boolean;
      migration: boolean;
    };
  };
  escalation: {
    max_fix_rounds: number;
    on_repeat_fingerprint: boolean;
    on_data_guard: boolean;
    on_ambiguous_result: boolean;
    on_cost_cap: boolean;
    high_risk_to_human: boolean;
  };
  caps: { max_tokens_per_task: number };
  /** The whole factory's spend per calendar month, UTC (#138). Reaching it pauses work; the per-task cap blocks. */
  budget: {
    /** Tokens across every work item. null: no budget. */
    monthly_tokens: number | null;
    /** Warn the team once this share of the budget is spent. */
    warn_at_percent: number;
  };
  /** Time zone for times shown to people, e.g. `Europe/London`. */
  time_zone: string;
  recurrence: {
    /**
     * How much one occurrence counts towards the thresholds (normal = 1).
     * `security`: category is in `security_categories`.
     * `high_path`: one of its paths matches `risk.paths.high`.
     * If both apply, the larger weight is used.
     */
    weights: { security: number; high_path: number };
    /** Categories treated as security issues for weighting. */
    security_categories: Category[];
  };
  models: {
    classify: ModelChoice;
    build: ModelChoice;
    review: ModelChoice;
    plan: ModelChoice;
    high_risk_review: ModelChoice;
  };
  /** Deterministic checks run before any LLM (design §5 step 4, #8). */
  checks: ChecksConfig;
  data_guard: {
    /**
     * Domain for synthetic fixture emails that must look real (design §8, #105): a subdomain the
     * org owns, with a null MX record, so the address can never reach a stranger. The guard does
     * not exempt it. null means unset: fixture emails may then only use reserved domains.
     */
    synthetic_email_domain: string | null;
  };
}

export const DEFAULT_CONFIG: FactoryConfig = {
  edition: "lite",
  risk: {
    paths: {
      low: ["docs/**", "**/*.md"],
      high: ["auth/**", "infra/**", "**/migrations/**"],
    },
    bump: {
      max_changed_lines: 400,
      size_exclude: ["**/test/**", "**/*.test.*", "**/fixtures/**", "**/package-lock.json"],
      high_paths_threshold: 2,
      new_dependency: true,
      migration: true,
    },
  },
  escalation: {
    max_fix_rounds: 3,
    on_repeat_fingerprint: true,
    on_data_guard: true,
    on_ambiguous_result: true,
    on_cost_cap: true,
    high_risk_to_human: true,
  },
  caps: { max_tokens_per_task: 200_000 },
  budget: { monthly_tokens: null, warn_at_percent: 80 },
  time_zone: "UTC",
  recurrence: {
    weights: { security: 2, high_path: 2 },
    security_categories: ["secret-like", "live-data-like", "injection", "dep-risk"],
  },
  models: {
    classify: "haiku",
    build: "sonnet",
    review: "sonnet",
    plan: "opus",
    high_risk_review: "opus",
  },
  checks: DEFAULT_CHECKS,
  data_guard: { synthetic_email_domain: null },
};

export interface ConfigIssue {
  /** Dotted path to the offending field, e.g. `risk.bump.max_changed_lines`. */
  path: string;
  message: string;
}

export class ConfigError extends Error {
  constructor(
    readonly file: string,
    readonly issues: ConfigIssue[],
  ) {
    super(
      `Invalid ${file}:\n` + issues.map((i) => `  - ${i.path || "(root)"}: ${i.message}`).join("\n"),
    );
    this.name = "ConfigError";
  }
}

export type ConfigResult =
  | { ok: true; config: FactoryConfig }
  | { ok: false; issues: ConfigIssue[] };

// --- validation -------------------------------------------------------------

type Rule = (value: unknown, path: string, issues: ConfigIssue[]) => unknown;

const describeValue = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "a list" : typeof v === "string" ? `"${v}"` : `${typeof v} ${String(v)}`;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const bool: Rule = (v, path, issues) => {
  if (typeof v === "boolean") return v;
  issues.push({ path, message: `expected true or false, got ${describeValue(v)}` });
};

const positiveInt: Rule = (v, path, issues) => {
  if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
  issues.push({ path, message: `expected a whole number greater than 0, got ${describeValue(v)}` });
};

const percent: Rule = (v, path, issues) => {
  if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100) return v;
  issues.push({ path, message: `expected a whole number from 1 to 100, got ${describeValue(v)}` });
};

const timeZone: Rule = (v, path, issues) => {
  try {
    if (typeof v === "string") {
      new Intl.DateTimeFormat("en-GB", { timeZone: v });
      return v;
    }
  } catch {
    // Not a zone Node knows: reported below.
  }
  issues.push({ path, message: `expected a time zone such as "Europe/London", got ${describeValue(v)}` });
};

const oneOf =
  (allowed: readonly string[]): Rule =>
  (v, path, issues) => {
    if (typeof v === "string" && allowed.includes(v)) return v;
    issues.push({ path, message: `expected one of ${allowed.join(", ")}; got ${describeValue(v)}` });
  };

const model: Rule = (v, path, issues) => {
  if (typeof v === "string" && ((MODEL_ALIASES as readonly string[]).includes(v) || /^claude-[a-z0-9.-]+$/.test(v)))
    return v;
  issues.push({
    path,
    message: `expected ${MODEL_ALIASES.join(", ")} or a full model id like "claude-sonnet-5-5"; got ${describeValue(v)}`,
  });
};

const globList: Rule = (v, path, issues) => {
  if (!Array.isArray(v)) {
    issues.push({ path, message: `expected a list of glob patterns, got ${describeValue(v)}` });
    return;
  }
  v.forEach((g, i) => {
    if (typeof g !== "string" || g.trim() === "")
      issues.push({ path: `${path}[${i}]`, message: `expected a non-empty glob pattern, got ${describeValue(g)}` });
  });
  return v;
};

const categoryList: Rule = (v, path, issues) => {
  if (!Array.isArray(v)) {
    issues.push({ path, message: `expected a list of categories, got ${describeValue(v)}` });
    return;
  }
  let ok = true;
  v.forEach((c, i) => {
    if (typeof c !== "string" || !(CATEGORIES as readonly string[]).includes(c)) {
      ok = false;
      issues.push({ path: `${path}[${i}]`, message: `expected one of ${CATEGORIES.join(", ")}; got ${describeValue(c)}` });
    }
  });
  return ok ? v : undefined;
};

const command: Rule = (v, path, issues) => {
  if (typeof v === "string" && v.trim() !== "") return v;
  issues.push({ path, message: `expected a non-empty shell command, got ${describeValue(v)}` });
};

/** Domains the data guard already treats as guaranteed synthetic (mirrors its RESERVED_EMAIL_DOMAIN). */
export const RESERVED_EMAIL_DOMAIN = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;

const syntheticDomain: Rule = (v, path, issues) => {
  if (v === null) return v;
  if (typeof v === "string" && /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(v)) {
    if (!RESERVED_EMAIL_DOMAIN.test(v)) return v;
    issues.push({ path, message: `${describeValue(v)} is a reserved domain, which the guard already exempts; set a subdomain your org owns, or null` });
    return;
  }
  issues.push({ path, message: `expected a lower-case domain your org owns (e.g. "fixtures.your-org.uk") or null; got ${describeValue(v)}` });
};

type Shape = { [key: string]: Rule | Shape };

const CHECK_SHAPE: Shape = { enabled: bool, command, format: oneOf(CHECK_FORMATS) };

/** A setting that may be written out but never changed (design §5 step 4, #66). */
const pinned =
  (value: unknown, why: string): Rule =>
  (v, path, issues) => {
    if (v === value) return v;
    issues.push({ path, message: `must be ${describeValue(value)}; ${why}` });
  };

const SECRET_SCAN_FIXED = "the secret scan always runs and cannot be disabled or replaced";
const SECRET_SCAN_SHAPE: Shape = {
  enabled: pinned(true, SECRET_SCAN_FIXED),
  command: pinned(DEFAULT_CHECKS.run["secret-scan"].command, SECRET_SCAN_FIXED),
  format: pinned(DEFAULT_CHECKS.run["secret-scan"].format, SECRET_SCAN_FIXED),
};

const SHAPE: Shape = {
  edition: oneOf(EDITIONS),
  risk: {
    paths: { low: globList, high: globList },
    bump: {
      max_changed_lines: positiveInt,
      size_exclude: globList,
      high_paths_threshold: positiveInt,
      new_dependency: bool,
      migration: bool,
    },
  },
  escalation: {
    max_fix_rounds: positiveInt,
    on_repeat_fingerprint: bool,
    on_data_guard: bool,
    on_ambiguous_result: bool,
    on_cost_cap: bool,
    high_risk_to_human: bool,
  },
  caps: { max_tokens_per_task: positiveInt },
  budget: { monthly_tokens: (v, path, issues) => (v === null ? v : positiveInt(v, path, issues)), warn_at_percent: percent },
  time_zone: timeZone,
  recurrence: {
    weights: { security: positiveInt, high_path: positiveInt },
    security_categories: categoryList,
  },
  models: { classify: model, build: model, review: model, plan: model, high_risk_review: model },
  checks: {
    timeout_seconds: positiveInt,
    max_issues_per_check: positiveInt,
    run: {
      lint: CHECK_SHAPE,
      types: CHECK_SHAPE,
      "unit-tests": CHECK_SHAPE,
      build: CHECK_SHAPE,
      sast: CHECK_SHAPE,
      "secret-scan": SECRET_SCAN_SHAPE,
      "dependency-audit": CHECK_SHAPE,
      a11y: CHECK_SHAPE,
    },
  },
  data_guard: { synthetic_email_domain: syntheticDomain },
};

/** Walks `input` against `shape`, filling gaps from `defaults` and collecting every issue. */
function check(shape: Shape, input: unknown, defaults: Record<string, unknown>, path: string, issues: ConfigIssue[]) {
  const at = (key: string) => (path ? `${path}.${key}` : key);
  if (input === undefined || input === null) return structuredClone(defaults);
  if (!isPlainObject(input)) {
    issues.push({ path, message: `expected a section of key: value pairs, got ${describeValue(input)}` });
    return structuredClone(defaults);
  }
  for (const key of Object.keys(input)) {
    if (!(key in shape)) {
      const hint = closest(key, Object.keys(shape));
      issues.push({
        path: at(key),
        message: `unknown setting${hint ? ` (did you mean "${hint}"?)` : ""}; allowed: ${Object.keys(shape).join(", ")}`,
      });
    }
  }
  const out: Record<string, unknown> = {};
  for (const [key, rule] of Object.entries(shape)) {
    const value = input[key];
    const fallback = defaults[key];
    if (typeof rule === "function") {
      out[key] = value === undefined ? structuredClone(fallback) : (rule(value, at(key), issues) ?? fallback);
    } else {
      out[key] = check(rule, value, fallback as Record<string, unknown>, at(key), issues);
    }
  }
  return out;
}

/** Cheap typo hint: the allowed key within edit distance 2, if any. */
function closest(key: string, options: string[]): string | undefined {
  const dist = (a: string, b: string) => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0]!;
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = row[j]!;
        row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = tmp;
      }
    }
    return row[b.length]!;
  };
  let best: string | undefined;
  let bestD = 3;
  for (const o of options) {
    const d = dist(key, o);
    if (d < bestD) [best, bestD] = [o, d];
  }
  return best;
}

/** Validates an already-parsed config object and merges it over the defaults. */
export function validateConfig(input: unknown): ConfigResult {
  const issues: ConfigIssue[] = [];
  const config = check(SHAPE, input, DEFAULT_CONFIG as unknown as Record<string, unknown>, "", issues);
  return issues.length ? { ok: false, issues } : { ok: true, config: config as unknown as FactoryConfig };
}

/** Parses YAML text. Throws `ConfigError` on bad YAML or invalid settings. Empty text gives the defaults. */
export function parseConfig(text: string, file = CONFIG_PATH): FactoryConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    if (err instanceof YAMLParseError) {
      const line = err.linePos?.[0];
      const where = line ? `line ${line.line}, column ${line.col}` : "";
      throw new ConfigError(file, [{ path: where, message: `not valid YAML: ${err.message.split("\n")[0]}` }]);
    }
    throw err;
  }
  const result = validateConfig(raw);
  if (!result.ok) throw new ConfigError(file, result.issues);
  return result.config;
}

/** Loads `<repoRoot>/.factory/config.yml`. A missing file gives the defaults. */
export async function loadConfig(repoRoot: string): Promise<FactoryConfig> {
  return loadConfigFile(join(repoRoot, CONFIG_PATH), { missing: "defaults" });
}

/**
 * Loads a config file by path. CI passes the base branch's copy, so a PR can't loosen the checks
 * that judge it (#66, ADR 0015); the workflow writes an empty file when the base has none, which gives
 * the defaults. A file named explicitly that doesn't exist is an error (fails closed), unless
 * `missing: "defaults"` (a repo's own optional config).
 */
export async function loadConfigFile(file: string, opts: { missing?: "error" | "defaults" } = {}): Promise<FactoryConfig> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" && opts.missing === "defaults") return structuredClone(DEFAULT_CONFIG);
    throw err;
  }
  return parseConfig(text, file);
}
