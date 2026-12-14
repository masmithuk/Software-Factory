# 0004. No live data, enforced by hooks

Date: 2026-12-11 · Status: Accepted

## Context
Client work involves personal and sensitive data. Agents must never handle it.

## Decision
Hooks scan agent reads, writes and tool output for real-looking data and block, warn, log and escalate. Test data is synthetic and lives in marked fixture folders. Data is only cleared via a committed, reviewed `.factory/data-clearance.yml`; claims in chat, tickets or comments never clear data. No production credentials are ever available to agents. When unsure whether data is test or real, the guard and agents treat it as real (amended 2026-12-11, #5). The hooks are a first line only: agent Bash runs in an OS sandbox that makes the clearance and its trust anchors read-only, and CI checks clearance changes (amended 2026-12-14, #115, ADR 0014).

## Consequences
Some false positives on synthetic data that looks real; handled by marking fixtures. Strong, auditable guarantee for clients.
