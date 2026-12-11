# 0006. Lite uses one reviewer; high risk escalates after first review

Date: 2026-12-11 · Status: Accepted

## Context
Lite runs on an individual subscription with limited usage. Anthropic's managed Code Review is not available on individual plans.

## Decision
Lite runs one reviewer subagent per change with a tier-appropriate checklist. High-risk changes are reviewed by it first, then escalated to the human owner. Enterprise uses a full reviewer fan-out.

## Consequences
Low cost; humans cover high-risk depth in Lite.
