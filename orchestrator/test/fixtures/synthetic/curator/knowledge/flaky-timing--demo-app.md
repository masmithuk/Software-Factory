---
category: flaky-timing
area: demo-app
applies_to:
  - demo-app/test/list.test.ts
sources:
  - knowledge/fingerprints.jsonl
last_confirmed: "2026-10-01"
---
# flaky-timing in demo-app

Tests wait on fixed timeouts. Wait for the event instead.
