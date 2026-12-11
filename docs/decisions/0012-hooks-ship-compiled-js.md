# 0012. Hooks ship as committed, compiled JavaScript

Date: 2026-12-11 · Status: Accepted

## Context
Claude Code plugins have no install-time build step. Hooks are written in strict TypeScript (CLAUDE.md) but must run as soon as the plugin is installed, on any Node 22 machine. Running `.ts` directly relies on Node's type stripping, which needs Node 22.18 or later and forbids some TypeScript syntax.

## Decision
- Each hook package lives at `plugins/<plugin>/hooks/<package>/`, with TypeScript source in `src/`.
- `npm run build` in the package (via `tsconfig.build.json`) compiles to `dist/`, which **is committed** (exempted in `.gitignore`).
- `hooks.json` points only at `dist/**/*.js`. Hooks have **no runtime dependencies** (Node built-ins only), so `dist/` runs without `npm install`.
- `npm run check` (and CI) runs `scripts/check-hooks-dist.mjs`, which rebuilds every package with a `tsconfig.build.json` into a temp folder. It fails if the committed `dist/` differs.

## Known exception
`hooks/data-guard` (#5) was merged before this decision and still runs `src/cli.ts` directly with type stripping. A follow-up ticket should add a `tsconfig.build.json` and a committed `dist/` to it, and point `hooks.json` at that. Until then the dist check skips it.

## Consequences
- Every change to hook source must include the rebuilt `dist/` in the same commit, or CI fails.
- Reviewers review `src/`. `dist/` is generated and should not be hand-edited.
