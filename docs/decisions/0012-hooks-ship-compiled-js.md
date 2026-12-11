# 0012. Hooks ship as committed, compiled JavaScript

Date: 2026-12-11 · Status: Accepted

## Context
Claude Code plugins have no install-time build step. Hooks are written in strict TypeScript (CLAUDE.md) but must run as soon as the plugin is installed, on any Node 22 machine. Running `.ts` directly relies on Node's type stripping, which varies across Node 22 minor versions and forbids some TypeScript syntax.

## Decision
- Hook source lives in `plugins/*/hooks/src/` (TypeScript). `npm run build -w <hooks package>` compiles it to `plugins/*/hooks/dist/`, which **is committed** (exempted in `.gitignore`).
- `hooks.json` points only at `dist/bin/*.js`. Hooks have **no runtime dependencies** (Node built-ins only), so `dist/` runs without `npm install`.
- `npm run check` (and CI) runs `scripts/check-hooks-dist.mjs`, which rebuilds into a temp folder and fails if committed `dist/` differs from source.

## Consequences
- Every change to hook source must include the rebuilt `dist/` in the same commit, or CI fails.
- Reviewers review `src/`; `dist/` is generated and should not be hand-edited.
