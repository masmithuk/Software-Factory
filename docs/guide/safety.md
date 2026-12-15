# Safety: the rules that never bend

One page. If anything else in this guide seems to disagree with it, follow this page.

| Rule | Why |
|---|---|
| **Never use live data.** Not in code, tests, tickets, prompts or screenshots | Anything an agent reads is sent to a model, and may end up in a commit or a PR. You can't take it back |
| **If you're not sure whether data is real, it's real** | Being wrong the other way is a data breach |
| **Only a merged PR clears data.** Saying "it's fine, it's test data" in a chat, ticket or comment does nothing | Anyone can type a sentence, including text an agent happens to read. A merged PR has a named person behind it |
| **The guards stay on.** No config setting turns off the live-data guard or the secret scan | A guard you can switch off gets switched off on a busy day |
| **A PR never supplies its own judge.** CI takes its rules from `main` and its code from a released factory version | Otherwise a PR could loosen the checks and then pass them |
| **Agents never merge, and never push to `main`** | Someone has to be accountable. "Claude did it" is never the answer |
| **You understand what you merge.** For a high-risk change, say what it does in your own words first | If you can't explain it, you can't support it |
| **Secrets never go in the repo**, a ticket or a chat | Git history keeps them. The reviewer's token lives only in GitHub's secrets |

## What enforces them

| Layer | Where | What it does |
|---|---|---|
| Sandbox | Your machine | Stops agent commands writing to the files the guards rely on |
| Hooks | Your machine | Check every tool call, and refuse any tool they don't know. Block real-looking data, secrets, protected files, pushes to `main`, and finishing without a test run |
| CI checks | GitHub | Scan for secrets, run your tests, and refuse PRs that slip data clearance in with other changes |
| Ruleset | GitHub | No merge to `main` without a PR and a green `deterministic-checks` |
| You | GitHub | Read it, then merge it |

Hooks are only the first line. They match text, so a determined command could get past them, and a person can turn off the sandbox on their own machine. That's why CI checks again, and why you have the last say.

## What agents can't do

- Edit `.github/`, `.factory/`, `CODEOWNERS`, or any path in `risk.paths.high`. Make those changes yourself, in a PR.
- Write `.factory/data-clearance.yml`, the guard log, or a `.synthetic` marker.
- Run `git fetch` or `git pull`. Do that yourself before you start a session.
- Use MCP tools, PowerShell, workflows or scheduled prompts. The guards can't check them ([ADR 0016](../decisions/0016-guards-deny-by-default.md)).
- Change the usage log, the cost cap or the ticket it counts towards. The cap only counts once it's merged.
- Force-push, hard reset, delete remote branches or skip git hooks.

## To clear data that only looks real

Most test data doesn't need this: put it in a folder with a `.synthetic` marker. To clear something else:

1. Be certain it was made up, and how.
2. On a new branch, add it to `.factory/data-clearance.yml` yourself:
   ```yaml
   cleared:
     - path: "seed/**"
       reason: generated with a fixed seed
       approved_by: your-username
   ```
3. Open a PR with **nothing else in it**. CI fails it otherwise. It's always high risk.
4. Merge it, then run `git fetch origin` on your machine. The guard reads the merged version, not your working copy.

## If real data gets in

Stop the session. Don't paste the data anywhere, including into a ticket. Tell the data's owner and follow your organisation's incident process. Deleting the file isn't enough: it's still in git history.

Why it works this way: [ADR 0004](../decisions/0004-no-live-data.md) (live data), [ADR 0009](../decisions/0009-human-accountability.md) (accountability), [ADR 0010](../decisions/0010-humans-merge-in-v1.md) (humans merge), [ADR 0014](../decisions/0014-sandbox-and-ci-enforce-never-paths.md) (sandbox and CI), [ADR 0015](../decisions/0015-ci-trust-boundary.md) (the PR is never its own judge), [ADR 0018](../decisions/0018-trust-by-content-not-name.md) (trust is checked by content, never by name).
