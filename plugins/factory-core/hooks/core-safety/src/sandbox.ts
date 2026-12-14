// The OS sandbox agents' Bash commands run in (#115, ADR 0014), and its preflight hook.
//
// The lexical hooks read command text, which an interpreter one-liner or a script on disk can
// always hide from. So the trust anchors the guard relies on are made read-only at OS level:
// Claude Code's sandbox (`sandbox` in .claude/settings.json) denies Bash and everything it starts
// writes to the paths below. File tools run outside the sandbox and stay with protected-paths.
import { execFileSync } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { defaultProjectRoot } from "./protected-paths.js";
import { allow, block, type HookInput, type HookResult } from "./types.js";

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

/**
 * SessionStart: make the sandbox workable before the first command. bubblewrap covers a missing
 * denied path with a file git can't read, and git then refuses to run, so `.git/packed-refs`
 * must exist. Runs outside the sandbox, as every hook does.
 */
export function sandboxPreflight(input: HookInput, projectRoot: (cwd: string) => string | undefined = defaultProjectRoot): HookResult {
  const root = projectRoot(input.cwd ?? process.cwd());
  if (!root) return allow;
  const dotGit = join(root, ".git");
  if (!existsSync(dotGit)) return allow; // not a git repo: no refs to protect
  if (!statSync(dotGit).isDirectory()) {
    return block(
      "sandbox-preflight",
      `${dotGit} is a file (a worktree or submodule). The sandbox settings deny paths under .git/, so factory sessions must run in a normal clone (ADR 0014).`,
    );
  }
  let gitDir = dotGit;
  try {
    const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (common) gitDir = isAbsolute(common) ? common : join(root, common);
  } catch {
    // .git exists but git can't read it; the next git command will say why.
  }
  try {
    writeFileSync(join(gitDir, "packed-refs"), "", { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      return block("sandbox-preflight", `Could not create ${join(gitDir, "packed-refs")}: ${(err as Error).message}. git won't run in the sandbox without it.`);
    }
  }
  return allow;
}
