// Protected paths: block edits to sensitive paths unless the work item's tier allows it.
// Interim tier/config sources are described in ADR 0011.
import { execFileSync } from "node:child_process";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { readIfExists } from "./read-file.js";
import { realPath } from "./real-path.js";
import { expandBraces, overlapsRule } from "./shell-glob.js";
import { checkTool, writePathField } from "./tools.js";
import { allow, block, str, type HookInput, type HookResult } from "./types.js";
import { FACTORY_HOME, factoryHome } from "./usage-log.js";

export type Tier = "low" | "medium" | "high";
export type MinTier = Tier | "never";

export interface ProtectedPath {
  glob: string;
  minTier: MinTier;
}

const RANK: Record<MinTier, number> = { low: 0, medium: 1, high: 2, never: 3 };

/** Every matching rule applies, so a path gets the strictest tier of any rule that covers it. */
export const DEFAULT_PROTECTED_PATHS: ProtectedPath[] = [
  { glob: ".factory/data-clearance.yml", minTier: "never" },
  { glob: ".factory/data-guard.log", minTier: "never" },
  { glob: ".factory/state/**", minTier: "never" },
  { glob: "**/.synthetic", minTier: "never" },
  { glob: ".git/**", minTier: "never" },
  // The sandbox's own settings: shell commands are denied them by the sandbox, file tools here (#142).
  { glob: ".claude/settings.json", minTier: "never" },
  { glob: ".claude/settings.local.json", minTier: "never" },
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
 * Supports block style, quoted keys and inline `[a, b]` lists. Returns undefined when the setting is
 * absent, so the caller uses the schema defaults (ADR 0011). Throws when the list can't be understood.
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
      if (ind === childIndent && new RegExp(`^\\s*(["']?)${key}\\1\\s*:(\\s|$)`).test(line)) {
        keyLine = i;
        break;
      }
    }
    if (keyLine < 0) return undefined;
    parentIndent = indentOf(lines[keyLine]!);
    from = keyLine + 1;
  }
  const inline = stripComment(lines[keyLine]!.replace(/^\s*["']?high["']?\s*:/, ""));
  if (inline.startsWith("[")) {
    if (!inline.endsWith("]")) throw new Error(`risk.paths.high in ${CONFIG_FILE} can't be read; write it as a block list`);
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

/**
 * The strictest rule covering a repo-relative path. The path may be a shell glob or a folder
 * (deleting or moving `.factory` touches the never-paths inside it), see shell-glob.ts (#94).
 */
export function ruleFor(relPath: string, rules: ProtectedPath[]): ProtectedPath | undefined {
  let best: ProtectedPath | undefined;
  for (const rule of rules) {
    if (overlapsRule(relPath, rule.glob) && (!best || RANK[rule.minTier] > RANK[best.minTier])) best = rule;
  }
  return best;
}

/**
 * Repo-relative POSIX path, or undefined if the path is outside the project.
 * Relative paths are resolved against the session's cwd, then made relative to the project root (#90).
 */
export function toRepoPath(path: string, cwd: string, root: string = cwd): string | undefined {
  const abs = isAbsolute(path) ? path : join(cwd, path);
  const rel = relative(resolve(root), abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

// Shell commands that write, move or delete files, including git commands that write the working tree.
const SHELL_WRITE =
  /(>>?|\btee\b|\brm\b|\bmv\b|\bcp\b|\bsed\s+-i|\btruncate\b|\bchmod\b|\bln\b|\btouch\b|\bdd\b|\binstall\b|\brsync\b|\bpatch\b|\bgit\b[^;&|]*\b(checkout|restore|mv|rm|apply|update-index|checkout-index|read-tree|stash)\b)/;

export interface ProtectedPathsDeps {
  readFile: (path: string) => string | undefined;
  /** The project root for a session cwd, or undefined if it can't be found (then the hook blocks). */
  projectRoot?: (cwd: string) => string | undefined;
}

/**
 * Claude Code's `cwd` follows `cd`, so it is not the repo root (#90).
 * Use CLAUDE_PROJECT_DIR (as the data guard does), else git's top level for the cwd.
 */
export function defaultProjectRoot(cwd: string): string | undefined {
  if (process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR;
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return top || undefined;
  } catch {
    return undefined;
  }
}

const fsDeps: ProtectedPathsDeps = {
  readFile: readIfExists,
  projectRoot: defaultProjectRoot,
};

export function protectedPaths(input: HookInput, deps: ProtectedPathsDeps = fsDeps): HookResult {
  const cwd = input.cwd ?? process.cwd();
  const call = checkTool(input.tool_name, input.tool_input);
  if (!call.ok) return block("protected-paths", call.reason);
  const { tool } = call;
  if (call.kind !== "write" && call.kind !== "shell") return allow;
  const root = (deps.projectRoot ?? defaultProjectRoot)(cwd);
  if (!root) {
    return block(
      "protected-paths",
      `Blocked ${tool}: could not find the project root (no CLAUDE_PROJECT_DIR and ${cwd} is not in a git repo), so protected paths can't be checked.`,
    );
  }
  const rules = loadRules(deps.readFile(join(root, CONFIG_FILE)));
  const tier = parseTier(deps.readFile(join(root, WORK_ITEM_FILE)));

  // A path counts where it is written and where its symlinks lead (#115): file tools run outside
  // the Bash sandbox, so a link made earlier could otherwise point them at a never-path.
  const realRoot = realPath(root);
  const factoryFiles = realPath(factoryHome());
  let reachesFactoryFiles = false;
  const targets: string[] = [];
  const addTarget = (p: string): void => {
    const rel = toRepoPath(p, cwd, root);
    if (rel) targets.push(rel);
    const leadsTo = realPath(isAbsolute(p) ? p : join(cwd, p));
    if (leadsTo === factoryFiles || leadsTo.startsWith(`${factoryFiles}${sep}`)) reachesFactoryFiles = true;
    const real = toRepoPath(leadsTo, realRoot, realRoot);
    if (real && real !== rel) targets.push(real);
  };
  if (call.kind === "write") {
    addTarget(str(call.input[writePathField(tool)])!); // checkTool has made sure it is there
  } else {
    // Harmless redirections (to /dev/null, fd duplication) are not writes.
    const cmd = (str(call.input.command) ?? "").replace(/\d*>>?&?\s*(\/dev\/null|&?\d)\b/g, " ");
    if (SHELL_WRITE.test(cmd)) {
      if (cmd.includes(FACTORY_HOME)) reachesFactoryFiles = true;
      for (const token of cmd.split(/[\s;&|<>()"'`]+/).flatMap(expandBraces)) {
        const rel = token ? toRepoPath(token, cwd, root) : undefined;
        if (rel && ruleFor(rel, rules)) targets.push(rel);
      }
    }
  }

  if (reachesFactoryFiles) {
    return block("protected-paths", `Blocked ${tool}: ~/${FACTORY_HOME} holds the usage log the cost cap counts, and agents may never change it. Do not work around this.`);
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
