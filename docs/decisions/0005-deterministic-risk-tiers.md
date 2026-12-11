# 0005. Deterministic risk tiers; LLM may only raise

Date: 2026-12-11 · Status: Accepted

## Context
Human attention should go where risk is. Risk scoring must be explainable.

## Decision
Three tiers from per-repo path rules plus size/category signals. Unknown paths default to medium. An LLM may suggest raising a tier, never lowering it.

## Consequences
Free, auditable tiering. Path rules need maintaining per repo.
