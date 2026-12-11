# 0002. A deterministic orchestrator owns work-item state

Date: 2026-12-11 · Status: Accepted

## Context
Agents are non-deterministic and can misjudge their own work as complete.

## Decision
Only the orchestrator moves work items between states. Agents and checks return structured JSON; the orchestrator applies rules to decide transitions.

## Consequences
Auditable, testable, cheap gate. Agents cannot self-approve. Requires structured output contracts for every agent and check.
