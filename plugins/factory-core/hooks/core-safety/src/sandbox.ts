// The OS sandbox agents' Bash commands run in (#115, ADR 0014), and its preflight hook.
//
// The lexical hooks read command text, which an interpreter one-liner or a script on disk can
// always hide from. So the trust anchors the guard relies on are made read-only at OS level:
// Claude Code's sandbox (`sandbox` in .claude/settings.json) denies Bash and everything it starts
// writes to the paths below. File tools run outside the sandbox and stay with protected-paths.
import { lstatSync, readFileSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultProjectRoot } from "./protected-paths.js";
import { readIfExists } from "./read-file.js";
import { checkTool } from "./tools.js";
import { allow, block, type HookInput, type HookResult } from "./types.js";
import { FACTORY_HOME } from "./usage-log.js";

/**
 * Project-relative paths the sandbox must deny writes to. Settings spell each as `./<path>`
 * (a test keeps .claude/settings.json and templates/.claude/settings.json in step).
 */
export const SANDBOX_DENY_WRITE = [
  // Where the guard reads clearance and markers from (design §8 layer 2), and what could repoint it.
  ".git/refs/remotes",
  ".git/packed-refs",
  ".git/refs/replace",
  ".git/config",
  // Run later by git outside the sandbox (the orchestrator, a human).
  ".git/hooks",
  // Never-paths (ADR 0011).
  ".factory/data-clearance.yml",
  ".factory/data-guard.log",
  ".factory/state",
  // The sandbox's own settings.
  ".claude/settings.json",
  ".claude/settings.local.json",
];

/** Never-paths the sandbox can't deny, and what protects them instead. */
export const NOT_SANDBOX_DENIED: Record<string, string> = {
  ".git": "Agents must commit, so only the parts of .git/ that hold trust are denied (SANDBOX_DENY_WRITE).",
  "**/.synthetic":
    "The sandbox takes literal paths on Linux. A marker only counts once it is on origin's default branch, whose refs are denied.",
};

/** Denied outside the project too, in case a person lets the sandbox write to their home folder (#142). */
export const SANDBOX_DENY_WRITE_HOME = [FACTORY_HOME];

const isMissing = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

/** The nearest `.git` at or above `start`, or undefined. Throws if it can't tell. */
function nearestDotGit(start: string): { path: string; stat: Stats } | undefined {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    const path = join(dir, ".git");
    try {
      return { path, stat: lstatSync(path) };
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/** Why the sandbox settings can't protect this session's git folder, or undefined if they can. */
function layoutProblem(root: string, cwd: string): string | undefined {
  const own = nearestDotGit(root);
  if (own && !own.stat.isDirectory()) return `${own.path} is not a folder (a worktree, submodule or link)`;
  // The session can move: paths under a worktree are outside every deny and protected-path rule.
  // A submodule is fine to visit: nothing the guards trust is read from it.
  const here = nearestDotGit(cwd);
  if (here && !here.stat.isDirectory()) {
    const pointer = here.stat.isFile() ? readFileSync(here.path, "utf8") : "";
    if (!/^gitdir:.*\/modules\//m.test(pointer) || pointer.includes("/worktrees/")) return `${here.path} is not a folder (a worktree or link)`;
  }
  return undefined;
}

/**
 * SessionStart and PreToolUse: check the sandbox can protect this session, and make it workable.
 * SessionStart can only warn, so the check that counts is the one before each tool use (#145).
 * bubblewrap covers a missing denied path with a file git can't read, and git then refuses to run,
 * so `.git/packed-refs` must exist. Runs outside the sandbox, as every hook does.
 */
export function sandboxPreflight(input: HookInput, projectRoot: (cwd: string) => string | undefined = defaultProjectRoot): HookResult {
  const refuse = (why: string) => block("sandbox-preflight", why);
  if (input.hook_event_name !== "SessionStart") {
    const call = checkTool(input.tool_name, input.tool_input);
    if (!call.ok) return refuse(call.reason);
  }
  const cwd = input.cwd ?? process.cwd();
  const root = projectRoot(cwd) ?? cwd;
  const problem = layoutProblem(root, cwd);
  if (problem) {
    return refuse(`${problem}. The sandbox settings deny paths under .git/, so factory sessions must run in a normal clone (ADR 0014). Start a new session there.`);
  }
  const dotGit = join(root, ".git");
  if (nearestDotGit(root)?.path !== resolve(dotGit)) return allow; // no git folder of its own: no refs to protect
  // git follows this file to another folder for its refs and config, which the denies don't cover.
  if (readIfExists(join(dotGit, "commondir")) !== undefined) {
    return refuse(`${join(dotGit, "commondir")} sends git to another folder, which the sandbox settings don't protect (ADR 0014). A person needs to look at it.`);
  }
  const packedRefs = join(dotGit, "packed-refs");
  try {
    writeFileSync(packedRefs, "", { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      return refuse(`Could not create ${packedRefs}: ${(err as Error).message}. git won't run in the sandbox without it.`);
    }
    if (!lstatSync(packedRefs).isFile()) return refuse(`${packedRefs} is not an ordinary file, so the sandbox can't protect it.`);
  }
  return allow;
}
