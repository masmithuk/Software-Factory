# 0007. Configurable, non-blocking escalation

Date: 2026-12-11 · Status: Accepted

## Context
Humans must be involved when needed without stalling the factory.

## Decision
Escalation triggers are configured per repo in `.factory/config.yml` (defaults: 3 fix rounds, repeat fingerprint in one PR, data guard, ambiguous result, cost cap, high risk in Lite). Escalations become `factory:blocked` GitHub issues with evidence and options; the agent moves on.

## Consequences
Factory keeps flowing; humans get structured, actionable items.
