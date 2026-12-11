# 0009. Every change has a named human owner and provenance

Date: 2026-12-11 · Status: Accepted

## Context
Developers must be able to explain any change to stakeholders; UK government guidance expects developers to understand AI-assisted code.

## Decision
Every change has a named owner. PRs carry a generated provenance record and plain-English summary. ADRs, a weekly digest and an explain skill support questions. High-risk owners restate the summary before merge; weekly spot checks sample other PRs.

## Consequences
Small, mostly templated overhead; strong audit trail and stakeholder confidence.
