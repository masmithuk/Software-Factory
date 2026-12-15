# 0015. CI trust boundary: the PR under test is data, never part of the gate

Date: 2026-12-14 · Status: Accepted

## Context
The re-review of #99–#104 for #57 found four ways a PR could still shape the gate that judges it:
its own `.gitleaks.toml` / `.gitleaksignore` switched the secret scan off (#112); its `postinstall`
ran in the same job as the gate and could rewrite it through `$GITHUB_ENV`, `$GITHUB_PATH`, `sudo` or
plain file writes (#113); the review job tiered it, and capped its cost, with its own
`.factory/config.yml` (#114); and the template's sparse pattern for the base config matched nothing,
so the trusted config was silently never read (#117). Each earlier fix (#66, #69, #72, #104) closed
one input. These are the same mistake in other inputs.

## Decision
Every input to the gate comes from the base branch or a pinned factory release, never from the PR
head. The PR head is only ever the thing under test.

- **Gate code**: the separate factory checkout (#72), unchanged. `gate-inputs` runs the release-pin check
  (#118) on the app's `.claude/settings.json`, read as data, and every job that runs factory code needs it.
- **Config**: one `gate-inputs` job reads `.factory/config.yml` (the app's and the repo root's) from the
  base branch and passes it on as **job outputs**. Only that job can set them. A base config the
  checkout failed to produce fails the job; no base config gives the defaults. `review.js prompt` and
  `record`, and `usage.js check`, take it with `--config`. A `--config` file that doesn't exist is an error.
- **Work-item state**: the review job always records with `--store issue` (ADR 0013), and `review.js record`
  refuses the file store in GitHub Actions, whatever `--state-dir` says: it would be read from the PR head (#133).
- **Scanner config**: the secret scan always runs with the factory's `orchestrator/scanners/gitleaks.toml`
  (`--config`, which beats a `.gitleaks.toml` in the tree and the `GITLEAKS_CONFIG*` variables) and
  `--ignore-gitleaks-allow`. gitleaks always reads `<scanned folder>/.gitleaksignore` and no flag turns
  that off, so a scanned folder holding one fails the scan.
- **PR code runs in its own job.** Checks split into two halves (`--part`):
  - **trusted** (secret scan, SAST, dependency audit) only read the PR's files. They run in
    `trusted-scans`, which never installs, tests or builds the PR.
  - **untrusted** (lint, types, tests, build, a11y) run the PR's code in `app-checks`, which holds no
    secrets and has no job outputs.
- **Verdict**: `deterministic-checks` (the required check) runs no PR code. It merges the halves,
  taking each kind only from the job allowed to report it, and trusts the scan results only if
  `trusted-scans` succeeded and the downloaded file matches the SHA-256 that job set as an output
  (any job in the run can upload an artifact; none can set another job's outputs). Missing or
  unverified results are `error`, never `pass`. It always runs, because a skipped required check passes.
  It also runs the `Never-paths` check (ADR 0014), which reads the PR's file list from the API.
- **Built-in high risk**: a change to `**/.factory/config.yml`, `**/.factory/data-clearance.yml`,
  `**/.gitleaks.toml`, `**/.gitleaksignore`, `**/.semgrepignore`, `**/.npmrc` or `.github/workflows/**`,
  or an added `nosemgrep` / `nosem` comment, is `high` whatever `risk.paths` says (reasons
  `gate-config`, `scan-suppression`). The PR's own config can't be trusted to tier the PR that changes it.

## Consequences
A PR's lifecycle scripts and tests can still fake their own lint, type, test and build results; those
checks have always been the PR's code judging itself. They can't reach the secret scan, SAST, audit,
config or verdict. CI takes four jobs instead of one: a few minutes more runner time, no model calls.
`demo-app/.gitleaks.toml` is gone; local runs that build first may flag `.next/` (delete it first).
SAST suppressions in the tree (`.semgrepignore`, `nosemgrep`) still work, as the pinned semgrep can't
ignore them; they make a PR high risk instead. Not covered here, and tracked separately: the cost cap
counts `.factory/usage.jsonl` from the PR head (#132).
Tests: `orchestrator/test/ci-trust-boundary.test.ts` runs the workflow's real step scripts in a small
Actions emulator (`actions-emulator.ts`) with each attack as a `postinstall`, and the real gitleaks
where installed.
