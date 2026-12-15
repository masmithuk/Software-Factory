// Deterministic risk tiering (design §6, ADR 0005).
// Path rules set a base tier; any bump signals raise it by one tier (capped at high).
// An LLM may suggest raising the tier. It can never lower it.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FactoryConfig } from "./config.js";
import type { RiskReason, RiskResult, RiskTier, WorkItemId } from "./contracts.js";
import { matchesGlob } from "./glob.js";
import { CLEARANCE_GLOBS } from "./never-paths.js";
import { foldPath, matchesStrictRule } from "./rule-match.js";

export const TIERS = ["low", "medium", "high"] as const satisfies readonly RiskTier[];

/** Written only by the orchestrator; read by the protected-paths hook (ADR 0011). */
export const WORK_ITEM_FILE = ".factory/state/work-item.json";

export interface ChangedFile {
  /** Repository-relative POSIX path, no leading slash. */
  path: string;
  /** Lines added plus lines removed. */
  changed_lines?: number;
}

export interface SecuritySensitiveUse {
  path: string;
  /** What was used, e.g. `crypto.createCipheriv`. */
  api: string;
}

export interface ScanSuppression {
  path: string;
  marker: string;
}

/** A changed file whose new content the diff can't show (#153). */
export interface HiddenContent {
  path: string;
  why: "binary" | "submodule";
}

/**
 * Files that configure the gate itself rather than the app (#112, #114, ADR 0015): the factory config, data
 * clearance, the usage log (#132), the scanners' own config and ignore files, npm settings that `npm audit` reads,
 * git's per-tree settings that change what a diff shows (#153), and workflows.
 * A change to any of them is high, whatever `risk.paths` says, because the PR's own config can't be trusted
 * to tier the PR that changes it. Built in, not configurable.
 */
export const GATE_CONFIG_PATHS = [
  "**/.factory/config.yml",
  "**/.factory/data-clearance.yml",
  "**/.factory/usage.jsonl",
  "**/.gitleaks.toml",
  "**/.gitleaksignore",
  "**/.semgrepignore",
  "**/.npmrc",
  "**/.gitattributes",
  "**/.gitmodules",
  ".github/workflows/**",
] as const;

/** Comments that make SAST skip a line, in any letter case. Lines a change adds with one of these make it high. */
export const SCAN_SUPPRESSION = /\b(nosemgrep|nosem)\b/i;

export interface RiskInput {
  work_item: WorkItemId;
  files: ChangedFile[];
  /** Total changed lines; defaults to the sum of `files[].changed_lines`. */
  changed_lines?: number;
  /** Package names added to a manifest by this change. */
  added_dependencies?: string[];
  /** Migration files added by this change. Paths inside a `migrations/` folder are also detected. */
  migrations?: string[];
  /** Security-sensitive API uses found by a deterministic scan. */
  security_sensitive_apis?: SecuritySensitiveUse[];
  /** Scanner suppression comments (`nosemgrep`, `nosem`) on lines this change adds (ADR 0015). */
  scan_suppressions?: ScanSuppression[];
  /** Changed files whose content neither the reviewer nor these rules can see (#153). Makes the change high. */
  hidden_content?: HiddenContent[];
  /** An LLM's suggested tier. Applied only if higher than the computed tier. */
  llm_suggestion?: { tier: RiskTier; reason: string };
}

const rank = (t: RiskTier) => TIERS.indexOf(t);
const maxTier = (a: RiskTier, b: RiskTier): RiskTier => (rank(a) >= rank(b) ? a : b);
const bumpOnce = (t: RiskTier): RiskTier => TIERS[Math.min(rank(t) + 1, TIERS.length - 1)]!;
const MIGRATION_DIR = /(^|\/)migrations\//;

/** Tier for one path: any high rule wins, then any low rule, else medium. High rules match loosely, low ones exactly (#152). */
export function pathTier(
  path: string,
  rules: FactoryConfig["risk"]["paths"],
): { tier: RiskTier; glob?: string } {
  const high = rules.high.find((g) => matchesStrictRule(path, g));
  if (high) return { tier: "high", glob: high };
  const low = rules.low.find((g) => matchesGlob(path, g));
  if (low) return { tier: "low", glob: low };
  return { tier: "medium" };
}

export function computeRisk(input: RiskInput, config: FactoryConfig): RiskResult {
  const { paths, bump } = config.risk;
  const reasons: RiskReason[] = [];

  // 1. Base tier from path rules, grouped so each rule gives one reason.
  const byRule = new Map<string, { tier: RiskTier; paths: string[] }>();
  const unknown: string[] = [];
  const highPaths: string[] = [];
  // Data clearance always needs the owner (design §8, #115), whatever the repo's path rules say.
  const withClearance = { ...paths, high: [...CLEARANCE_GLOBS, ...paths.high] };
  for (const f of input.files) {
    const { tier, glob } = pathTier(f.path, withClearance);
    if (tier === "high") highPaths.push(f.path);
    if (glob === undefined) {
      unknown.push(f.path);
      continue;
    }
    const key = `${tier}\u0000${glob}`;
    const entry = byRule.get(key) ?? { tier, paths: [] };
    entry.paths.push(f.path);
    byRule.set(key, entry);
  }

  let base: RiskTier = "low";
  // 0. Built-in: changes to the gate's own inputs are high whatever the config says (ADR 0015).
  const gateConfig = input.files.map((f) => f.path).filter((p) => GATE_CONFIG_PATHS.some((g) => matchesStrictRule(p, g)));
  if (gateConfig.length > 0) {
    base = "high";
    reasons.push({ kind: "gate-config", detail: "high: changes the gate's own config (built-in rule)", paths: [...new Set(gateConfig)] });
  }
  for (const [key, { tier, paths: ps }] of byRule) {
    base = maxTier(base, tier);
    reasons.push({ kind: "path-rule", detail: `${tier}: matches ${key.split("\u0000")[1]}`, paths: ps });
  }
  // No files at all is unknown, so it gets medium too.
  if (unknown.length > 0 || input.files.length === 0) {
    base = maxTier(base, "medium");
    reasons.push({
      kind: "unknown-path-default",
      detail: "medium: no path rule matched",
      ...(unknown.length > 0 ? { paths: unknown } : {}),
    });
  }

  // 2. Bump signals. Any number of them raises the tier by one, capped at high.
  // Lines in `size_exclude` files (tests, fixtures) don't count towards the size bump.
  const changedLines =
    input.changed_lines ?? input.files.reduce((sum, f) => sum + (f.changed_lines ?? 0), 0);
  const excludedLines = input.files
    .filter((f) => bump.size_exclude.some((g) => matchesGlob(f.path, g)))
    .reduce((sum, f) => sum + (f.changed_lines ?? 0), 0);
  const countedLines = Math.max(0, changedLines - excludedLines);
  const signals: RiskReason[] = [];
  if (countedLines > bump.max_changed_lines) {
    signals.push({
      kind: "large-change",
      detail:
        excludedLines > 0
          ? `${countedLines} counted lines > ${bump.max_changed_lines} (${changedLines} changed, ${excludedLines} excluded by size_exclude)`
          : `${changedLines} changed lines > ${bump.max_changed_lines}`,
    });
  }
  if (highPaths.length >= bump.high_paths_threshold) {
    signals.push({
      kind: "multiple-high-risk-paths",
      detail: `${highPaths.length} high-risk paths >= ${bump.high_paths_threshold}`,
      paths: highPaths,
    });
  }
  const deps = input.added_dependencies ?? [];
  if (bump.new_dependency && deps.length > 0) {
    signals.push({ kind: "adds-dependency", detail: `adds ${deps.join(", ")}` });
  }
  const migrations = [
    ...new Set([...(input.migrations ?? []), ...input.files.map((f) => f.path).filter((p) => MIGRATION_DIR.test(foldPath(p)))]),
  ];
  if (bump.migration && migrations.length > 0) {
    signals.push({ kind: "contains-migration", detail: `${migrations.length} migration file(s)`, paths: migrations });
  }
  const sensitive = input.security_sensitive_apis ?? [];
  if (sensitive.length > 0) {
    signals.push({
      kind: "security-sensitive-api",
      detail: `uses ${[...new Set(sensitive.map((s) => s.api))].join(", ")}`,
      paths: [...new Set(sensitive.map((s) => s.path))],
    });
  }

  let tier = base;
  if (signals.length > 0) {
    const bumped = bumpOnce(base);
    for (const s of signals) {
      reasons.push({ ...s, detail: `${s.detail}; ${bumped === base ? "already high" : `bumps ${base} -> ${bumped}`}` });
    }
    tier = bumped;
  }

  // Scanner suppressions added by this change: the PR would be deciding what SAST sees (ADR 0015).
  const suppressions = input.scan_suppressions ?? [];
  if (suppressions.length > 0) {
    reasons.push({
      kind: "scan-suppression",
      detail: `high: adds ${[...new Set(suppressions.map((x) => x.marker))].join(", ")} (built-in rule)`,
      paths: [...new Set(suppressions.map((x) => x.path))],
    });
    tier = "high";
  }

  // Content nobody can read in the diff: it can't be called anything but high (#153, ADR 0015).
  const hidden = input.hidden_content ?? [];
  if (hidden.length > 0) {
    reasons.push({
      kind: "hidden-content",
      detail: `high: the diff can't show the new content of ${hidden.length} file(s) (${[...new Set(hidden.map((h) => h.why))].join(", ")}; built-in rule)`,
      paths: hidden.map((h) => h.path),
    });
    tier = "high";
  }

  // 3. LLM suggestion: may raise, never lower.
  const llm = input.llm_suggestion;
  if (llm) {
    const raised = rank(llm.tier) > rank(tier);
    reasons.push({
      kind: "llm-raise",
      detail: raised
        ? `raised ${tier} -> ${llm.tier}: ${llm.reason}`
        : `ignored suggestion of ${llm.tier} (not higher than ${tier}): ${llm.reason}`,
    });
    if (raised) tier = llm.tier;
  }

  return {
    work_item: input.work_item,
    tier,
    base_tier: base,
    reasons,
    changed_lines: changedLines,
    counted_lines: countedLines,
    files: [...new Set(input.files.map((f) => f.path))].sort(),
  };
}

/**
 * Records the active work item for hooks: its tier for protected paths (ADR 0011) and,
 * when given, its id so the usage recorder can attribute runs (#52). Orchestrator only.
 */
export async function writeWorkItemTier(repoRoot: string, tier: RiskTier, id?: WorkItemId): Promise<string> {
  if (!TIERS.includes(tier)) throw new Error(`invalid risk tier: ${String(tier)}`);
  if (id !== undefined && !/^#[0-9]+$/.test(id)) throw new Error(`invalid work item id: ${String(id)}`);
  const file = join(repoRoot, WORK_ITEM_FILE);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(id === undefined ? { tier } : { id, tier })}\n`, "utf8");
  return file;
}

async function readWorkItemFile(repoRoot: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(join(repoRoot, WORK_ITEM_FILE), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error(`${WORK_ITEM_FILE} can't be read; a person needs to look at it`);
  return data as Record<string, unknown>;
}

/** The ticket this clone's work counts towards, or undefined (#160, ADR 0018). */
export async function readActiveWorkItem(repoRoot: string): Promise<WorkItemId | undefined> {
  return (await readWorkItemFile(repoRoot)).id as WorkItemId | undefined;
}

/** Sets, or with undefined clears, the ticket this clone's work counts towards. Another ticket's tier is dropped. */
export async function setActiveWorkItem(repoRoot: string, id: WorkItemId | undefined): Promise<void> {
  if (id !== undefined && !/^#[1-9][0-9]*$/.test(id)) throw new Error(`invalid work item id: ${String(id)}`);
  const now = await readWorkItemFile(repoRoot);
  if (id !== undefined && now.id === id) return;
  const file = join(repoRoot, WORK_ITEM_FILE);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(id === undefined ? {} : { id })}\n`, "utf8");
}
