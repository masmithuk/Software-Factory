# 0002. Token cap per task

Date: 2026-11-05 · Status: Accepted

## Context
Runaway fix loops can spend a lot of tokens.

## Decision
Each work item has a token cap. Hitting it blocks the item and asks a human.

## Consequences
Large tasks must be split, or a human resumes them after trimming scope.
