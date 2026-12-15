# 0014. The OS sandbox and CI enforce the never-paths; hooks are a first line only

Date: 2026-12-14 · Status: Accepted (#115; amends ADR 0004 and ADR 0011; preflight and the cost cap's inputs updated by #142, #145, ADR 0016; clearance reads by #140, ADR 0018)

## Context
The data guard trusts origin's remote-tracking refs (`refs/remotes/origin/HEAD`, else `.../main`) for the clearance file and `.synthetic` markers (design §8, layer 2). Those refs live in `.git/`. #88, #89 and #94 were fixed by matching command text: git-safety blocks the git verbs that move refs, and protected-paths and the data guard block shell words that name or glob a protected file.

#115 showed that this can't be made complete. An interpreter one-liner (`node -e`, `python -c`, `perl`), a script written to disk and then run, or `sh -c "$(printf …)"` builds the paths and the git calls at run time. All four PreToolUse hooks allowed a one-liner that committed a "clear everything" clearance and wrote its SHA over `refs/remotes/origin/HEAD`. The same approach emptied the guard log, raised the tier file and could write any never-path. Design §8 said layer 1 "cannot be bypassed by agents"; that was wrong.

The trust anchors have to be something an agent's process can't write.

Denying the refs is not enough by itself (#140). Agents commit, so they can write git's object store, and a ref only names a commit. The guard therefore checks everything it reads against the ids, down from that commit (ADR 0016, 0018).

## Decision
Three layers, each covering what the one before can't:

1. **OS sandbox for Bash (the main control).** Agent sessions run with Claude Code's sandbox on (bubblewrap on Linux and WSL2, Seatbelt on macOS). It confines Bash and everything Bash starts, at kernel level, whatever the command text. `templates/.claude/settings.json` (app repos) and this repo's `.claude/settings.json` set:
   - `sandbox.enabled: true`, `failIfUnavailable: true` (no sandbox means no Bash, not unsandboxed Bash) and `allowUnsandboxedCommands: false` (the `dangerouslyDisableSandbox` escape hatch is ignored);
   - `filesystem.denyWrite` for every trust anchor: `.git/refs/remotes`, `.git/packed-refs`, `.git/refs/replace`, `.git/config`, `.git/hooks`, `.factory/data-clearance.yml`, `.factory/data-guard.log`, `.factory/state`, `.claude/settings.json` and `.claude/settings.local.json`.
   The list lives in `SANDBOX_DENY_WRITE` (`hooks/core-safety/src/sandbox.ts`). A test keeps both settings files in step with it, and checks that every never-path from ADR 0011 is either in it or has a written reason it can't be (`NOT_SANDBOX_DENIED`). The two exceptions are `.git/**`, because agents must commit, so only the parts that hold trust are denied, and `**/.synthetic`, because the sandbox takes literal paths on Linux. A marker only counts once it is on origin's default branch, whose refs are denied.
   - A `SessionStart` hook (`sandbox-preflight`) creates an empty `.git/packed-refs` if there is none. bubblewrap covers a missing denied path with a file git can't read, and git then refuses to run. It also runs before each tool use, where it can block (ADR 0016).
2. **Hooks (first line, kept).** The lexical checks stay. They explain blocks early and cover the file tools (`Write`, `Edit`, …), which run outside the sandbox. protected-paths and the data guard now judge a path by where its symlinks lead as well as where it is written: a link made in the sandbox could otherwise point a Write at a never-path, or put live data inside a cleared folder. Recursive reads follow symlinks. The guard reads clearance with `--no-replace-objects` and without `GIT_*` redirections, so `git replace` can't show it a forged file.
3. **CI (what reaches the default branch).** The factory workflow's deterministic checks run a `Never-paths` step. It uses the gate checked out from the base branch (#72) and reads the PR's file list from the GitHub API. Nothing an agent runs can reach either.
   - A change to `.factory/data-clearance.yml` or a `.synthetic` marker (both sides of a rename, and deletions) must be the only thing in its PR, so a forged clearance can't ride along in an agent's change.
   - `computeRisk()` tiers any clearance change **high** whatever `risk.paths` says, so the owner signs it off (design §6).
   - Committing `.factory/data-guard.log` or anything under `.factory/state/` always fails.
   - Paths match at any depth (an app in `APP_DIR` is covered). A list of 3000 or more files, where GitHub may cut it short, fails closed.

Not chosen: re-reading the clearance from the remote on every hook call (a hook-private fetch, or the GitHub API). It needs network access and credentials inside every hook, and a cache. It also fails closed whenever the network does. With the refs out of reach it adds little, so it stays an option for Enterprise.

## Consequences
- **Tests.** `hooks/core-safety/test/sandbox-replay.test.ts` replays #115's exact steps through the compiled hooks inside `@anthropic-ai/sandbox-runtime` (the package Claude Code's sandbox is built on), configured from `.claude/settings.json`. It also replays six variants: `python -c`, a rewritten `packed-refs`, `sh -c "$(printf …)"`, `git replace`, repointing origin, and a script on disk that empties the log, raises the tier and writes the clearance file. Each variant is also run without the sandbox, to prove it really changes a trust anchor. CI installs bubblewrap, socat and ripgrep, and allows unprivileged user namespaces. Locally the test is skipped with a warning when the sandbox isn't available.
- **Agents can't `git fetch`, `git pull`, or move or delete remote-tracking refs** inside the sandbox. Refreshing origin is the orchestrator's or a human's job, outside the agent. `git push` still sends the branch and exits 0, but git can't record the push in `refs/remotes/`, so it prints an `update_ref failed` error for that ref (checked with sandbox-runtime 0.0.83). Commits, branches, checkouts and status work (a test checks).
- **A checkout or merge that changes the clearance file fails in the sandbox.** This is intended: such changes arrive through a reviewed PR and are synced outside the agent.
- **Factory sessions must run in a normal clone, not a git worktree.** In a worktree `.git` is a file, so the `.git/...` denies can't apply. The preflight hook refuses every tool call there (ADR 0016); its `SessionStart` run only warns.
- **The sandbox narrows the hole; it is not the last word.** Claude Code's own docs say Bash sandboxing isn't a security boundary, mainly because Claude can be allowed to rerun a command outside it. `allowUnsandboxedCommands: false` takes that route away, but nothing in a repo can stop a person disabling the sandbox locally. That is why layer 3 judges clearance in CI, where no local setting counts.
- **Ubuntu 24.04 and later** restrict user namespaces with AppArmor. Hosts need the bubblewrap AppArmor profile from Claude Code's sandbox troubleshooting docs, or the sandbox can't start (with `failIfUnavailable`, Bash then refuses to run). `ci.yml` installs that profile.
- **The sandbox needs Linux, WSL2 or macOS.** Native Windows has none, so with `failIfUnavailable` Bash can't run there. Network rules are unchanged: Claude Code asks before a sandboxed command reaches a new host.
- **Settings precedence.** A person can still turn the sandbox off in their own user or local settings. Agents can't, because the project and local settings files are write-denied. Enterprise should set the same block in managed settings (#26), which nothing in a repo can override.
- Lexical-only fixes to this class are not enough. A new trust anchor must be added to `SANDBOX_DENY_WRITE` (and the settings files), or protected in CI.
