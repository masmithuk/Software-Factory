# 0001. Humans merge every pull request

Date: 2026-11-01 · Status: Accepted

## Context
Agents can open pull requests, but someone must be accountable for what reaches main.

## Decision
Only a named human may merge. Agents never merge, even when every check passes.

## Consequences
Merge waits for a human approver; the provenance record names them.
