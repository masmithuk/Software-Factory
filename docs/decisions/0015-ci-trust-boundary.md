# 0015. CI trust boundary: the PR under test is data, never part of the gate

Date: 2026-12-14 · Status: Accepted (work item and records updated by #157, #163, ADR 0018; separate folders, caches, labels and automatic review added by #151, #155, #156, #148; how the diff is read added by #152, #153, #154)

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
- **Separate folders** (#151): every job checks the PR out into `pr/` and the factory into `.factory-tool/`, side
  by side. Neither is ever inside the other, and nothing of the PR's sits in a folder above the factory. Build
  tools look in the folders above them for the project they belong to, so a factory inside the PR checkout could be
  built as part of the PR. In trusted jobs a package tool only ever starts outside `pr/`. `factory-resolve`,
  `-resume` and `-link` never check a PR out: they hold only the default branch and the factory.
- **No caches in trusted jobs** (#156): a job that holds a secret or produces trusted results restores no
  dependency cache, because jobs that run PR code can save to the caches of the same PR. Only `app-checks` uses one.
- **Config**: one `gate-inputs` job reads `.factory/config.yml` (the app's and the repo root's) from the
  base branch and passes it on as **job outputs**. Only that job can set them. A base config the
  checkout failed to produce fails the job; no base config gives the defaults. `review.js prompt` and
  `record`, and `usage.js check`, take it with `--config`. A `--config` file that doesn't exist is an error.
- **Records** (#132, #133): the review job takes usage history and work-item state only from comments the
  factory's own accounts wrote on the work item's issue (ADR 0013's trust rule), never from files in the PR.
  - *Usage*: each CI agent run adds one `<!-- factory-usage v1 -->` comment holding one usage entry (ids and
    numbers only), however the run ended; a run that can't be recorded fails the job. `usage.js check
    --store issue` sums them. One comment per run, never edited, so parallel runs can't lose each other's
    spend. A factory record that doesn't validate refuses the call. The base branch's copy of
    `.factory/usage.jsonl` isn't read: the log is never committed, so there is none.
  - *State*: `review.js record` always uses `--store issue`; the workflow's `STATE_STORE` setting is gone.
  - Both commands refuse the file store when `GITHUB_ACTIONS` is set, including by default or omission.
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
  unverified results are `error`, never `pass`. It always runs, because a skipped required check passes:
  its condition is `always()`, and no job that feeds it looks at the event or its label (#155). So any label added
  to a PR runs the checks again, in a concurrency group of its own that can't cancel the main run or a review.
  It also runs the `Never-paths` check (ADR 0014), which reads the PR's file list from the API.
- **Automatic review** (#148): `trusted-scans` also works out the risk tier, with the base branch's rules, and
  passes it on as a job output. Once the checks are green, `agent-review` runs on every push to a `high` PR, with no
  label. `factory:review` still asks for one review at any tier. A tier that can't be worked out fails the job, and
  so the verdict. Forks get no secrets, so a high PR from a fork gets a warning that a person must review it.
- **What changed** (#152, #153, #154): `orchestrator/src/pr-diff.ts` is the only code that asks git what a PR changes.
  The tier, the dependency check, the suppression check and the reviewer's prompt all use its answer.
  - *Compared commits*: HEAD and its merge base with the base branch, by commit id. A branch wins over a tag of the same name.
  - *Paths* come from git's NUL-separated output, never shortened or quoted. A rename counts as its old path and its new
    one. A path that isn't valid UTF-8 fails the job.
  - *Content*: attributes are read from an empty tree (git 2.41 or later), and submodule and `diff.*` settings are
    overridden, so nothing in the PR decides what the diff shows. A changed file whose new content still can't be shown
    (binary, or a submodule) is `high` (reason `hidden-content`) and named in the reviewer's prompt.
  - *Parsing*: `diff-parse.ts` uses each hunk's line counts, so text in a file is never taken for a diff header. A diff
    that doesn't add up, or doesn't cover the same files as git's list, fails the job.
  - *Matching*: rules that make a change stricter (`risk.paths.high`, the built-in list, never-paths) ignore letter case,
    Unicode form and invisible characters. Rules that make it laxer (`low`, `size_exclude`) match exactly.
- **Built-in high risk**: a change to `**/.factory/config.yml`, `**/.factory/data-clearance.yml`,
  `**/.factory/usage.jsonl`, `**/.gitleaks.toml`, `**/.gitleaksignore`, `**/.semgrepignore`, `**/.npmrc`,
  `**/.gitattributes`, `**/.gitmodules` or `.github/workflows/**`,
  or an added `nosemgrep` / `nosem` comment (any letter case), is `high` whatever `risk.paths` says (reasons
  `gate-config`, `scan-suppression`). The PR's own config can't be trusted to tier the PR that changes it.

## Consequences
A PR's lifecycle scripts and tests can still fake their own lint, type, test and build results; those
checks have always been the PR's code judging itself. They can't reach the secret scan, SAST, audit,
config or verdict. CI takes four jobs instead of one: a few minutes more runner time, no model calls.
`demo-app/.gitleaks.toml` is gone; local runs that build first may flag `.next/` (delete it first).
SAST suppressions in the tree (`.semgrepignore`, `nosemgrep`) still work, as the pinned semgrep can't
ignore them; they make a PR high risk instead.
Committing a usage log now fails `Never-paths`, like work-item state. In CI the cap counts CI runs only:
runs on a developer's machine stay in that machine's log, which CI has never been able to see. A run whose
reply is lost (killed, timed out) is recorded as `usage_unknown` with 0 tokens, so the total is a lower bound.
The work item used to come from `Closes #n` in the PR body, so whoever could edit the body could choose it. It now
comes from the link the factory recorded on the PR (#163, ADR 0018). `factory-resolve.yml` keeps `STATE_STORE: file`; it runs on issue events
from the default branch, never on a PR head.
A PR that adds or changes an image or other binary file is now high, so it costs a review and needs the owner. A moved file
counts its lines twice, as removed and added, and the reviewer sees it in full.
Trusted jobs install without a cache, and every label costs one more run of the checks: runner minutes, no model calls.
Each push to a high PR now costs one review, within the same per-ticket cap and monthly budget. `agent-review` is
still not a required check, so a person must look at its result: GitHub won't stop a merge when it is red or missing.
Tests: `orchestrator/test/pr-diff-trust.test.ts` runs the compiled `review.js prompt` on real git repos;
`orchestrator/test/ci-isolation.test.ts` builds a factory with the real npm next to hostile PR roots and
evaluates every job's condition for every event; `orchestrator/test/ci-trusted-records.test.ts` runs the real review job against a fake comment API;
`orchestrator/test/ci-trust-boundary.test.ts` runs the workflow's real step scripts in a small
Actions emulator (`actions-emulator.ts`) with each attack as a `postinstall`, and the real gitleaks
where installed.
