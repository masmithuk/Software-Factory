# Synthetic checks fixture (#8)

All data here is made up. Each file is recorded-style output from one tool, for a pretend
`demo-app` with a seeded bug in `src/basket.ts`. `@ROOT@` is replaced with the test's repo root.
`checks.test.ts` replays these through the checks stage, so no tool needs to be installed.

The gitleaks file uses `REDACTED` for `Secret` and `Match`; the test proves those fields are never copied.
The real demo app (#18) replaces this fixture in the v1 acceptance run (#21).
