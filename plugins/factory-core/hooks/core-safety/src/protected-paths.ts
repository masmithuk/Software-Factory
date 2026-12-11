// Protected paths: block edits to sensitive paths unless the work item's tier allows it.
// Interim tier/config sources are described in ADR 0011.
import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { matchesGlob } from "./glob.js";
import { allow, block, FILE_TOOLS, str, type HookInput, type HookResult } from "./types.js";

export type Tier = "low" | "medium" | "high";
export type MinTier = Tier | "never";

export interface ProtectedPath {
  glob: string;
  minTier: MinTier;
}

const RANK: Record<MinTier, number> = { low: 0, medium: 1, high: 2, never: 3 };

/** Order matters: the first matching rule wins, so the strictest rules come first. */
export const DEFAULT_PROTECTED_PATHS: ProtectedPath[] = [
  { glob: ".factory/data-clearance.yml", minTier: "never" },
  { glob: ".factory/state/**", minTier: "never" },
  { glob: ".factory/**", minTier: "high" },
  { glob: ".github/**", minTier: "high" },
  { glob: "**/CODEOWNERS", minTier: "high" },
  { glob: ".claude-plugin/**", minTier: "high" },
  { glob: "plugins/*/hooks/**", minTier: "high" },
];

export const WORK_ITEM_FILE = ".factory/state/work-item.json";
export const CONFIG_FILE = ".factory/config.yml";

/** Fail safe: anything other than a valid tier is treated as low (ADR 0011). */
export function parseTier(raw: string | undefined): Tier {
  if (raw === undefined) return "low";
  try {
    const tier = (JSON.parse(raw) as { tier?: unknown }).tier;
    return tier === "medium" || tier === "high" ? tier : "low";
  } catch {
    return "low";
  }
}

/** Mirrors `DEFAULT_CONFIG.risk.paths.high` in orchestrator/src/config.ts (a test guards against drift). */
export const DEFAULT_RISK_HIGH_PATHS = ["auth/**", "infra/**", "**/migrations/**"];

const indentOf = (line: string) => line.length - line.trimStart().length;
const stripComment = (s: string) => s.replace(/\s+#.*$/, "").trim();
const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, "");
const isBlank = (line: string) => /^\s*(#.*)?$/.test(line);

/**
 * Reads `risk.paths.high` from .factory/config.yml (schema from #2) without a YAML dependency (ADR 0012).
 * Supports block style and inline `[a, b]` lists. Returns undefined when the setting is absent or the
 * file can't be understood, so the caller falls back to the schema defaults (ADR 0011).
 */
export function parseRiskHighPaths(yaml: string | undefined): string[] | undefined {
  if (!yaml) return undefined;
  const lines = yaml.split(/\r?\n/);
  // Walk down risk -> paths -> high, each a mapping key nested under the previous one.
  let from = 0;
  let parentIndent = -1;
  let keyLine = -1;
  for (const key of ["risk", "paths", "high"]) {
    keyLine = -1;
    let childIndent = -1; // only direct children of the parent count, not deeper keys with the same name
    for (let i = from; i < lines.length; i++) {
      const line = lines[i]!;
      if (isBlank(line)) continue;
      const ind = indentOf(line);
      if (ind <= parentIndent) break; // left the parent section
      if (childIndent < 0) childIndent = ind;
      if (ind === childIndent && new RegExp(`^\\s*${key}:(\\s|$)`).test(line)) {
        keyLine = i;
        break;
      }
    }
    if (keyLine < 0) return undefined;
    parentIndent = indentOf(lines[keyLine]!);
    from = keyLine + 1;
  }
  const inline = stripComment(lines[keyLine]!.replace(/^\s*high:/, ""));
  if (inline.startsWith("[")) {
    if (!inline.endsWith("]")) return undefined;
    return inline.slice(1, -1).split(",").map(unquote).filter(Boolean);
  }
  if (inline) return [unquote(inline)];
  const items: string[] = [];
  for (let i = from; i < lines.length; i++) {
    const line = lines[i]!;
    if (isBlank(line)) continue;
    if (indentOf(line) < parentIndent) break;
    const item = /^\s*-\s+(.+)$/.exec(line);
    if (!item) break;
    items.push(unquote(stripComment(item[1]!)));
  }
  return items;
}

/** Protected paths = built-in defaults, then the repo's high-risk paths (which need a high-tier work item). */
export function loadRules(configYaml: string | undefined): ProtectedPath[] {
  const high = parseRiskHighPaths(configYaml) ?? DEFAULT_RISK_HIGH_PATHS;
  return [...DEFAULT_PROTECTED_PATHS, ...high.map((glob): ProtectedPath => ({ glob, minTier: "high" }))];
}

export function ruleFor(relPath: string, rules: ProtectedPath[]): ProtectedPath | undefined {
  return rules.find((r) => matchesGlob(relPath, r.glob));
}

/** Repo-relative POSIX path, or undefined if the path is outside the project. */
export function toRepoPath(path: string, cwd: string): string | undefined {
  const abs = isAbsolute(path) ? path : join(cwd, path);
  const rel = relative(cwd, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

// Shell commands that write, move or delete files.
const SHELL_WRITE = /(>>?|\btee\b|\brm\b|\bmv\b|\bcp\b|\bsed\s+-i|\btruncate\b|\bchmod\b|\bln\b|\btouch\b|\bdd\b)/;

export interface ProtectedPathsDeps {
  readFile: (path: string) => string | undefined;
}

const fsDeps: ProtectedPathsDeps = {
  readFile: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
};

export function protectedPaths(input: HookInput, deps: ProtectedPathsDeps = fsDeps): HookResult {
  const cwd = input.cwd ?? process.cwd();
  const rules = loadRules(deps.readFile(join(cwd, CONFIG_FILE)));
  const tier = parseTier(deps.readFile(join(cwd, WORK_ITEM_FILE)));

  const targets: string[] = [];
  const tool = input.tool_name ?? "";
  const field = FILE_TOOLS[tool];
  if (field) {
    const p = str(input.tool_input?.[field]);
    const rel = p ? toRepoPath(p, cwd) : undefined;
    if (rel) targets.push(rel);
  } else if (tool === "Bash") {
    // Harmless redirections (to /dev/null, fd duplication) are not writes.
    const cmd = (str(input.tool_input?.command) ?? "").replace(/\d*>>?&?\s*(\/dev\/null|&?\d)\b/g, " ");
    if (SHELL_WRITE.test(cmd)) {
      for (const token of cmd.split(/[\s;&|<>()"'`]+/)) {
        const rel = token ? toRepoPath(token, cwd) : undefined;
        if (rel && ruleFor(rel, rules)) targets.push(rel);
      }
    }
  }

  for (const path of targets) {
    const rule = ruleFor(path, rules);
    if (!rule || RANK[tier] >= RANK[rule.minTier]) continue;
    const why =
      rule.minTier === "never"
        ? "agents may never change it (only the orchestrator or a human via reviewed PR)"
        : `it needs a ${rule.minTier}-tier work item and the current tier is ${tier}`;
    return block(
      "protected-paths",
      `Blocked ${tool} on protected path ${path} (rule ${rule.glob}): ${why}. ` +
        "Do not work around this; escalate to a human if the change is needed.",
    );
  }
  return allow;
}
