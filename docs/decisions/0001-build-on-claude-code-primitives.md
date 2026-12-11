# 0001. Build on Claude Code primitives plus a small orchestrator

Date: 2026-12-11 · Status: Accepted

## Context
Frameworks such as SWE-AF and Warp's factory exist. Adopting one adds a dependency we don't control; building everything from scratch wastes effort.

## Decision
Use Claude Code skills, subagents, hooks, MCP and GitHub Actions, plus a small TypeScript orchestrator we own. Borrow control patterns (nested retry loops, deterministic state owner) from existing factories rather than depending on them.

## Consequences
Low lock-in, small surface to maintain. We must write the orchestrator and gate ourselves.
