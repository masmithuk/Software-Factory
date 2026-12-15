# 0016. Guards are deny-by-default

Date: 2026-12-15 · Status: Accepted (#141–#145; amends ADR 0011, 0012 and 0014; the cap's work item added by #160, ADR 0018)

## Context
The re-review for #57 found five ways a guard could be skipped rather than beaten. They share one cause: each guard listed what to check, and anything not on the list went through.

- The hook matchers and code named `Bash`, so the same command in another shell tool met no guard (#141).
- The cost cap named `Task` and `Agent`, so other tools that start model work weren't counted (#144).
- The cost cap treated "can't read it" as "nothing there" (#143), and trusted two files that agent commands can write (#142).
- The worktree check ran at `SessionStart`, which can show a message but can't stop anything (#145).

Claude Code adds and renames tools often. A list of tools to check is out of date the day it changes.

## Decision
**What a guard doesn't know, or can't read, it refuses.**

1. **Hooks match every tool.** Each safety guard has one `PreToolUse` entry with matcher `*`. The decision is made in code, where it is tested, not in the matcher.
2. **Tools are allowed by name.** `tools.ts` lists each known tool with a kind (`shell`, `write`, `read`, `dispatch`, `network`, `session`), and the kind decides which checks apply. Every guard refuses a tool that isn't listed, and a listed one whose input it can't check. This includes all MCP tools: their servers run outside the sandbox. Adding a tool is a reviewed change to that file, with a test. There is no config setting for it.
3. **Every guard fails closed.** Only "no such file" counts as missing. Any other read error, a corrupt work item, or a setting written in a form the hook can't parse blocks the call.
4. **Checks run where they can block.** The sandbox preflight runs before each tool use. `SessionStart` keeps it as an early warning only. It judges the project and the folder the session has moved to.
5. **What the cap trusts is out of the sandbox's reach.**
   - The **usage log** is at `~/.software-factory/projects/<folder>-<hash>/usage.jsonl`, one per clone. The sandbox can't write outside the project; the settings also deny that folder by name, and protected-paths refuses file tools there. If the folder would be inside the project, the cap refuses.
   - The **cap** is the one merged on origin's default branch, as CI uses the base branch's (ADR 0015). The working copy is never read for it. A default branch with no config gives the default cap. No default branch in the clone is an error, so the call is refused.
   - The **ticket** the cap counts is the one in `.factory/state/work-item.json`, never the branch's number (#160, ADR 0018).
   - Agents commit, so git's object store can't be read-only to them. `trusted-file.ts` therefore checks each object against its id, starting from the write-protected ref. The data guard reads clearance and markers the same way.
   - `.claude/settings.json` and `.claude/settings.local.json` are now never-paths for file tools too, as they already were for shell commands.

Tools left out on purpose: `PowerShell` and `REPL` (the guards can't read their code), `Workflow` (one call starts many model runs, and Claude Code's docs don't say hooks run for each), `CronCreate`, `ScheduleWakeup` and `RemoteTrigger` (model work later or elsewhere), `EnterWorktree` (ADR 0014), and agents started with `isolation`. `SendMessage` and `Skill` are allowed and count as dispatches.

Not chosen:
- **Adding the missing names to the matchers.** It fixes today's list and fails the same way on the next new tool.
- **Denying writes to the log where it was.** It works, but then depends on one line in every app's settings file. Outside the project it is safe by default.
- **An allow-list in `.factory/config.yml`.** It would make the guards' reach a per-repo setting. It can be added later, read from the default branch, if people need it.

## Consequences
- **MCP tools, and any tool Claude Code adds, are blocked until someone adds them.** This is the cost of the decision. The message says which tool and why.
- Every tool call starts six short Node processes, in parallel. Before, a `Read` started one.
- A new clone needs origin's default branch before agents can be dispatched on a ticket. A merged change to the cap applies after a person runs `git fetch origin`.
- Old `.factory/usage.jsonl` files are no longer read, so counts start again at zero. CI still refuses a PR that commits one.
- An agent can't run `usage record` in the sandbox. The recorder hook and the orchestrator run outside it.
- `tools.ts`, `usage-log.ts` and `trusted-file.ts` are copied between packages, because hooks have no runtime dependencies (ADR 0012). A test keeps the copies identical.
- The recorder still fails open (ADR 0012), so the count is a lower bound.
- **Tests.** `deny-by-default.test.ts` sends each tool call through every compiled hook that `hooks.json` would run for it. `trusted-cap.test.ts` and `sandbox-replay.test.ts` cover the cap's inputs, the latter inside the real OS sandbox. Not tested: a live Claude Code session.
