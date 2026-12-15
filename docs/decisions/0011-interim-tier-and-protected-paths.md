# 0011. Where hooks get protected paths and the work-item tier

Date: 2026-12-11 · Status: Accepted (tier source updated by #7; root, matching and never-paths updated by #88, #89, #90, #94; symlinks and enforcement updated by #115, ADR 0014; settings files and unreadable config updated by #142, #143, ADR 0016; `id` by #160, ADR 0018)

## Context
The protected-paths hook (#6) must know which paths are protected and the current work item's risk tier. The config schema (#2) exists and rejects unknown keys. Risk tiering (#7) computes the tier (`orchestrator/src/risk.ts`).

## Decision
- **Protected paths** = built-in defaults (in `plugins/factory-core/hooks/core-safety/src/protected-paths.ts`), then the repo's **high-risk paths**, `risk.paths.high` in `.factory/config.yml`. No new config key.
- If `risk.paths.high` is not set, the #2 schema defaults apply (`auth/**`, `infra/**`, `**/migrations/**`). A test keeps the hook's copy in step with `DEFAULT_CONFIG` and with how the #2 loader reads the template. A config that is there but can't be read blocks the call (ADR 0016).
- Each path has a minimum tier; when several rules match, the strictest wins:
  - **never** (agents may not edit at any tier): `.factory/data-clearance.yml`, `.factory/data-guard.log`, `.factory/state/**`, `**/.synthetic`, `.git/**`, `.claude/settings.json`, `.claude/settings.local.json`, and the factory's folder in the user's home (ADR 0016)
  - **high**: `.factory/**`, `.github/**`, `**/CODEOWNERS`, `.claude-plugin/**`, `plugins/*/hooks/**`, and every `risk.paths.high` glob
- Config can only add protected paths. It cannot remove the built-in ones.
- **Enforcement (#115, ADR 0014):** this hook matches text, so it is a first line only. The never-paths are also write-denied to agent Bash by the OS sandbox, and checked in CI. A file-tool path counts where it is written and where its symlinks lead.
- **Shell targets:** a shell word counts if it could reach a protected path: a glob or brace list that could expand to one, or a folder that holds one (for rules anchored at the root; `**/` rules match by name only). Shell `*` and `?` don't match a leading dot, as in bash.
- **Project root:** `CLAUDE_PROJECT_DIR`, else the git top level of the hook's `cwd`; if neither is found the hook blocks. Claude Code's `cwd` follows `cd`, so it is never used as the root. Relative paths are resolved against `cwd`, then matched against the root. Config and tier are read from the root.
- **Current tier** is read from `.factory/state/work-item.json` (`{ "tier": "low" | "medium" | "high", "id"?: "#<n>" }`; `id` added in #52 for the usage recorder, and since ADR 0018 the only source of the ticket for the cost cap), written only by the orchestrator, or a person with `work-item set`, via `writeWorkItemTier()` in `orchestrator/src/risk.ts`, from `computeRisk()` (design §6).
- **Fail safe:** a missing or invalid tier counts as **low**. A tier file that can't be read blocks the call (ADR 0016).

## Consequences
- An agent on a low or medium work item cannot touch high-risk code. It must stop and escalate, or the orchestrator must re-tier the item to high (with owner sign-off, design §6).
- Until the orchestrator writes a tier for a work item, protected and high-risk paths are effectively read-only to agents. This is intended.
- The hook reads `risk.paths.high` with a small built-in parser (block or inline lists), because hooks have no runtime dependencies (ADR 0012). If #2's schema changes shape, update the parser and its drift tests.
- A test in `orchestrator/test/risk.test.ts` keeps the orchestrator's `WORK_ITEM_FILE` and `glob.ts` identical to the hook's copies.
