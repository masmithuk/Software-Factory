# 0011. Where hooks get protected paths and the work-item tier

Date: 2026-12-11 · Status: Accepted (tier source updated by #7)

## Context
The protected-paths hook (#6) must know which paths are protected and the current work item's risk tier. The config schema (#2) exists and rejects unknown keys. Risk tiering (#7) computes the tier (`orchestrator/src/risk.ts`).

## Decision
- **Protected paths** = built-in defaults (in `plugins/factory-core/hooks/core-safety/src/protected-paths.ts`), then the repo's **high-risk paths**, `risk.paths.high` in `.factory/config.yml`. No new config key.
- If `risk.paths.high` is not set or can't be read, the #2 schema defaults apply (`auth/**`, `infra/**`, `**/migrations/**`). A test keeps the hook's copy in step with `DEFAULT_CONFIG` and with how the #2 loader reads the template.
- Each path has a minimum tier; the first matching rule wins:
  - **never** (agents may not edit at any tier): `.factory/data-clearance.yml`, `.factory/state/**`
  - **high**: `.factory/**`, `.github/**`, `**/CODEOWNERS`, `.claude-plugin/**`, `plugins/*/hooks/**`, and every `risk.paths.high` glob
- Config can only add protected paths. It cannot remove the built-in ones.
- **Current tier** is read from `.factory/state/work-item.json` (`{ "tier": "low" | "medium" | "high", "id"?: "#<n>" }`; `id` added in #52 for the usage recorder), written only by the orchestrator via `writeWorkItemTier()` in `orchestrator/src/risk.ts`, from `computeRisk()` (design §6).
- **Fail safe:** a missing, unreadable or invalid tier counts as **low**.

## Consequences
- An agent on a low or medium work item cannot touch high-risk code. It must stop and escalate, or the orchestrator must re-tier the item to high (with owner sign-off, design §6).
- Until the orchestrator writes a tier for a work item, protected and high-risk paths are effectively read-only to agents. This is intended.
- The hook reads `risk.paths.high` with a small built-in parser (block or inline lists), because hooks have no runtime dependencies (ADR 0012). If #2's schema changes shape, update the parser and its drift tests.
- A test in `orchestrator/test/risk.test.ts` keeps the orchestrator's `WORK_ITEM_FILE` and `glob.ts` identical to the hook's copies.
