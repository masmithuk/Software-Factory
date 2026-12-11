// Per-repo factory config: `.factory/config.yml` (design §7).
// Every field is optional in the file; missing fields take the defaults below.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { CATEGORIES, type Category, type Fingerprint } from "./contracts.js";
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
  knowledge: {
    /** Recurrence weights (design §9). A fingerprint counts as the larger of its category and source weight; default 1. */
    weights: {
      categories: Partial<Record<Category, number>>;
      sources: Partial<Record<Fingerprint["source"], number>>;
    };
  };
  models: {
    classify: ModelChoice;
    build: ModelChoice;
    review: ModelChoice;
    plan: ModelChoice;
    high_risk_review: ModelChoice;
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
  knowledge: {
    weights: {
      categories: { "secret-like": 2, "live-data-like": 2, injection: 2 },
      sources: { production: 2 },
    },
  },
  models: {
    classify: "haiku",
    build: "sonnet",
    review: "sonnet",
    plan: "opus",
    high_risk_review: "opus",
  },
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

export const FINGERPRINT_SOURCES = ["review", "check", "escalation", "waste", "production"] as const satisfies readonly Fingerprint["source"][];

/** A map of allowed keys to positive weights, merged over `defaults` (set a key to 1 to drop its extra weight). */
const weightMap =
  (allowed: readonly string[], kind: string, defaults: Record<string, number>): Rule =>
  (v, path, issues) => {
    if (!isPlainObject(v)) {
      issues.push({ path, message: `expected ${kind}: weight pairs, got ${describeValue(v)}` });
      return;
    }
    const out: Record<string, number> = { ...defaults };
    for (const [key, w] of Object.entries(v)) {
      if (!allowed.includes(key)) {
        issues.push({ path: `${path}.${key}`, message: `unknown ${kind}; allowed: ${allowed.join(", ")}` });
        continue;
      }
      const n = positiveInt(w, `${path}.${key}`, issues);
      if (typeof n === "number") out[key] = n;
    }
    return out;
  };

type Shape = { [key: string]: Rule | Shape };

const SHAPE: Shape = {
  edition: oneOf(EDITIONS),
  risk: {
    paths: { low: globList, high: globList },
    bump: { max_changed_lines: positiveInt, high_paths_threshold: positiveInt, new_dependency: bool, migration: bool },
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
  knowledge: {
    weights: {
      categories: weightMap(CATEGORIES, "category", DEFAULT_CONFIG.knowledge.weights.categories),
      sources: weightMap(FINGERPRINT_SOURCES, "source", DEFAULT_CONFIG.knowledge.weights.sources),
    },
  },
  models: { classify: model, build: model, review: model, plan: model, high_risk_review: model },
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
  const file = join(repoRoot, CONFIG_PATH);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(DEFAULT_CONFIG);
    throw err;
  }
  return parseConfig(text, file);
}
