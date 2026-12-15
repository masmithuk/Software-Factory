# 0017. Out of tokens pauses the work item; it doesn't fail or block

Date: 2026-12-15 · Status: Proposed (which ticket pauses, and how records are trusted, updated by #157 and #163, ADR 0018)

## Context
Only the per-task cost cap was recognised. Plan usage, a busy API, API credit and an overall budget all
looked like a failed run (#138). None of them says anything about the work, and most clear by themselves.

## Decision
- **`paused` is its own state.** `blocked` needs a human decision; `paused` waits on something outside. A paused
  item goes back to exactly the state it left, with its counters, findings and revision unchanged. A guard that
  trips while paused still blocks.
- **Four causes:** `rate-limit`, `usage-limit`, `budget`, `credit`. The per-task cap is not one: it blocks, and is
  checked first.
- **Recognised by rule.** Text is only read from a run that itself reports an error, because a PR can make the model
  write "usage limit reached". Only a cause and a time come out of it, and a time over a month away is ignored.
- **Retries:** a busy API only, three attempts (never more than five) with backoff and jitter, and only if nothing
  was spent. A run that had spent tokens isn't repeated at once; it pauses.
- **Who resumes:** the hourly schedule once `resume_at` has passed (never for `credit`), or a person with write access
  adding `factory:resume` (the #58 rules). A budget pause also needs the budget to have room, whoever asks, so only a
  merged config change lifts it early.
- **Resuming restarts the stopped CI run** (`rerun-failed-jobs`), so finished jobs aren't repeated. Not if the PR's
  head has moved. State is saved before the restart, so a run is never started twice.
- **Trust (ADR 0013, 0015):** state and usage come only from the factory's own comments; config from the base branch;
  `factory-resume.yml` runs from the default branch and never on a PR. Labels only say where to look.
- **Which ticket:** the one the factory linked the PR to (ADR 0018). A PR with no link pauses nothing.
- **A ticket with no stored state** gets one when it first pauses, starting at the step that stopped.
- **The review check stays red while paused.** Green would say the PR had been reviewed.

## Consequences
`factory-resume.yml` needs `actions: write`, which no other factory workflow has, to restart a run. The hourly check
uses Actions minutes but no tokens. The monthly budget in CI reads every issue comment from the month, so a very busy
repo (over 10,000 comments) can't be read and calls are refused. Limit messages are Claude Code's own wording and may
change: one we don't recognise is a failed run, as before. CI pauses live on the issues, so a digest built from local
files doesn't include them.
