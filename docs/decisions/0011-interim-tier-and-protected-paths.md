# 0011. Interim source for work-item tier and protected paths

Date: 2026-12-11 · Status: Accepted (interim, until #2 and #7 land)

## Context
The protected-paths hook (#6) must know which paths are protected and the current work item's risk tier. The config schema (#2) and risk tiering (#7) are not built yet.

## Decision
- **Protected paths** = built-in defaults in `plugins/factory-core/hooks/src/protected-paths.ts`, plus an optional top-level `protected_paths:` list of globs in `.factory/config.yml`. Config can only **add** paths, never remove defaults.
- Each protected path has a minimum tier. Defaults: `.factory/data-clearance.yml` and `.factory/state/**` are **never** editable by agents; `.factory/**`, `.github/**`, `CODEOWNERS`, `plugins/*/hooks/**` and `.claude-plugin/**` need **high**. Config additions need **high**.
- **Current tier** is read from `.factory/state/work-item.json` (`{ "tier": "low" | "medium" | "high" }`), written only by the orchestrator.
- **Fail safe:** a missing, unreadable or invalid tier is treated as **low**. An unparseable config falls back to the defaults.

## Consequences
- Hooks work today without #2 or #7. When #2 defines the schema, replace the minimal `protected_paths:` parser with the shared config loader. When #7 lands, the orchestrator writes the computed tier to the same file. Update this ADR (superseded) then.
- Without an orchestrator running, protected paths are effectively read-only to agents. This is intended.
