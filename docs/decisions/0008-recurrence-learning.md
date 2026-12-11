# 0008. Fingerprint recurring issues and climb a prevention ladder

Date: 2026-12-11 · Status: Accepted

## Context
Repeated issues waste time and tokens.

## Decision
Every failure gets a fingerprint from a fixed, human-curated category list (~15). Thresholds: 1st log, 2nd knowledge note, 3rd+ prevention ticket. Prevention climbs: note → skill → automated check → hook/gate → design change. Prevention is verified and reopened on recurrence. Waste is fingerprinted too.

## Consequences
The factory gets cheaper and better over time; needs a small amount of human curation.
