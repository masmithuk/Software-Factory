# Synthetic digest fixture (#17)

All data here is made up. It is one pretend demo week, 2026-W50 (Mon 7 – Sun 13 Dec 2026),
laid out the way `loadDigestSources` reads a repo: work-item state (`state/`), the usage log,
fingerprint and prevention stores and provenance records. Handles like `@demo-maintainer` are
pretend. No real people. `#24` and the 14 Dec usage line fall outside the week on purpose.

`expected/weekly-2026-50.md` is the digest for that week; `digest.test.ts` checks it is up to date.
