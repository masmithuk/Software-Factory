# 0003. Core plugin plus Enterprise add-on

Date: 2026-12-11 · Status: Accepted

## Context
Personal projects run on an individual subscription and need to be cheap. Organisational use needs stronger security and must follow org rules and knowledge.

## Decision
Ship `factory-core` (Lite) and `factory-enterprise` (add-on) from one marketplace. Enterprise may only tighten Core, never loosen it.

## Consequences
Personal use carries no enterprise overhead. Enterprise behaviour is a superset that is easy to reason about.
