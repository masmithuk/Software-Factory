# 0012. Hooks ship as committed, compiled JavaScript

Date: 2026-12-11 · Status: Accepted

## Context
Claude Code plugins have no install-time build step. Hooks are written in strict TypeScript (CLAUDE.md) but must run as soon as the plugin is installed, on any Node 22 machine. Running `.ts` directly relies on Node's type stripping, which needs Node 22.18 or later and forbids some TypeScript syntax.

## Decision
- Each hook package lives at `plugins/<plugin>/hooks/<package>/`, with TypeScript source in `src/`.
- `npm run build` in the package (via `tsconfig.build.json`) compiles to `dist/`, which **is committed** (exempted in `.gitignore`).
- `hooks.json` points only at `dist/**/*.js`. Hooks have **no runtime dependencies** (Node built-ins only), so `dist/` runs without `npm install`.
- `npm run check` (and CI) runs `scripts/check-hooks-dist.mjs`, which rebuilds every package with a `tsconfig.build.json` into a temp folder. It fails if the committed `dist/` differs.

## Safety hooks fail closed (amended 2026-12-11, #29; extended to unknown tools and unreadable inputs by ADR 0016)
Claude Code blocks a tool call only on exit code 2. Any other exit, a crash before our code runs, or a hook timeout lets the action through. So every safety hook must fail closed:
- Each `src/bin/*.ts` entry imports only `fail-closed.ts` (Node built-ins only) and loads the real hook with a dynamic `import()`. A module that won't load, or syntax an old Node can't parse, then still blocks.
- The launcher blocks with exit 2 and a `[factory:<hook>] … Blocking to be safe` message on: load failure, thrown or async errors, unhandled rejections, any exit code other than 0 or 2, ending without a decision, and running past a 25s watchdog (under the 30s `hooks.json` timeout). The environment may shorten the watchdog (tests do), never lengthen it.
- `hooks.json` runs every hook as `node "…" || exit 2`, so a missing or broken `node` also blocks. This needs a POSIX shell (Git Bash on Windows, which Claude Code uses there).
- Every hook package keeps an identical copy of `fail-closed.ts` (a test checks this), and has tests that break its compiled `dist/` in each of these ways and assert exit 2.

## Non-safety hooks fail open (amended 2026-12-12, #52)
Some hooks only record or report, such as the usage recorder (`hooks/usage-recorder/`, Stop and SubagentStop). Blocking work because bookkeeping failed would cost more than a missing row, so these fail **open**:
- They ship compiled `dist/` with no runtime dependencies, like every other hook package.
- Their `src/bin/*.ts` entry imports only `fail-open.ts` (Node built-ins only) and loads the real hook with a dynamic `import()`. On load failure, errors, any non-zero exit, or the 25s watchdog, the launcher logs to stderr, flags a `[factory:<hook>] … Not blocking` `systemMessage`, and exits 0.
- `hooks.json` runs them as `node "…" || exit 0`, so a missing `node` doesn't block either.
- They don't carry `fail-closed.ts`; the identical-copy rule above applies to safety hook packages only. Their tests break the compiled `dist/` in the same ways and assert exit 0.

`hooks/data-guard` was the one package running `.ts` directly (needs Node 22.18+); it now ships `dist/` like the others (#29).

## Consequences
- Every change to hook source must include the rebuilt `dist/` in the same commit, or CI fails.
- Reviewers review `src/`. `dist/` is generated and should not be hand-edited.
- A broken hook blocks all matching tool calls until fixed. That is deliberate: a blocked agent is recoverable, leaked live data is not.
