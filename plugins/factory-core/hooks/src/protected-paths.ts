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

/**
 * Reads only a top-level `protected_paths:` list of globs from config.yml.
 * Interim until #2 provides the shared config loader. Unparseable input yields [].
 */
export function parseConfigProtectedPaths(yaml: string | undefined): ProtectedPath[] {
  if (!yaml) return [];
  const out: ProtectedPath[] = [];
  let inList = false;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^protected_paths:\s*(#.*)?$/.test(line)) {
      inList = true;
      continue;
    }
    if (!inList) continue;
    if (/^\s*(#.*)?$/.test(line)) continue;
    const item = /^\s+-\s+["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(line);
    if (!item) break; // end of the list
    out.push({ glob: item[1]!, minTier: "high" });
  }
  return out;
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
  const rules = [...DEFAULT_PROTECTED_PATHS, ...parseConfigProtectedPaths(deps.readFile(join(cwd, CONFIG_FILE)))];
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
