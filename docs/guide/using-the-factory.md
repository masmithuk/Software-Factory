# Using the factory: the everyday flow

You've finished [Getting started](getting-started.md). This page takes one ticket from idea to merge.

## What runs today

The factory is at v1. The [design](../design.md) describes a fully automatic loop, and not all of it is joined up yet:

| Step | Today |
|---|---|
| Safety hooks in your Claude Code sessions | Automatic |
| Checks on every PR | Automatic |
| Agent review | Automatic for high-tier PRs. For any other PR, when you add the `factory:review` label |
| Waiting when tokens run out, then carrying on with the review | Automatic. See [When tokens run out](operations.md#when-tokens-run-out) |
| Planning and building | You ask Claude, in a normal session |
| Fixing what the review finds | You ask Claude, or do it yourself |
| PR description and provenance | You or Claude fill in the template |
| Opening `factory:blocked` issues and tracking each ticket's state | The code exists, but nothing starts it yet. See [blocked issues](#a-factoryblocked-issue) |

## The flow

```mermaid
flowchart LR
    T([1. Ticket]) --> B[2. Build<br/>one session, one branch]
    B --> PR[3. Open a PR]
    PR --> C[4. Checks<br/>automatic, free]
    C -- red --> F[Fix and push]
    F --> C
    C -- green --> R[5. Agent review<br/>automatic if high tier,<br/>else factory:review label]
    R -- blocking findings --> F
    R -- clean --> M([6. You read it<br/>and merge])
```

The full picture, including the parts still to come, is in the [README](../../README.md#how-it-works).

## 1. Write a good ticket

Claude starts from the ticket, not from your memory, so put everything it needs in there. One ticket is one small PR: aim for under 400 changed lines.

```markdown
Show an error when the application date is in the future.

**Where:** `src/app/apply/date/`
**Read:** the GOV.UK date input guidance, `src/lib/validation.ts`

**Done when:**
- a future date shows "Application date must be today or in the past"
- the error summary links to the field
- there is a test for today, yesterday and tomorrow
- no other page changes

**Not included:** changing the date format.
```

The **Done when** list matters most. Each line should be something you could check with a yes or no. Never put real people's data in a ticket, even to show a bug.

## 2. Build it

Update your copy first. Agents can't do this part:

```sh
git switch main
git pull
git switch -c feat/42-future-date-error
node "$FACTORY/orchestrator/dist/src/bin/work-item.js" set '#42' "$APP"
claude
```

**Set the ticket with `work-item set`** before you start Claude. That's how the factory knows which ticket to count token use against. Claude can't do it for you. (`$FACTORY` and `$APP` are set as in [step 2 of setup](getting-started.md#2-pick-a-release-and-get-the-factory).) The number in the branch name is only for people: agents can change branches, so it isn't used.

**No ticket?** Run the same command with `clear` in place of `set '#42'`. Work with no ticket shares one total, under the same cap.

**Use a fresh session for every ticket.** An old conversation costs tokens on every turn and confuses the work. Close the session once the PR is open.

Prompts that work well:

| Instead of | Say |
|---|---|
| "Do ticket 42" | "Read issue #42 with `gh issue view 42`. Give me a short plan and wait for my OK before changing anything." |
| "Fix the tests" | "`date.test.ts` fails on tomorrow's date. Find out why before changing the test." |
| "Make it better" | "Only change files in `src/app/apply/date/`. If you need to touch anything else, stop and ask." |

Sometimes a hook will block Claude and say why. That's normal. Don't help it find a way round: see [common errors](operations.md#common-errors-and-fixes).

Claude can't finish while files have changed since the last passing test run. After three reminders it's let through with a warning. If you see that warning, treat the work as not done.

**If the change needs a protected file** (`.github/`, `.factory/`, or anything in `risk.paths.high`), make that edit yourself.

## 3. Open a PR

Ask Claude to push the branch and open the PR using the template, or do it yourself. The description must contain `Closes #42`, so GitHub closes the ticket when you merge.

**Then link the PR to the ticket.** The factory doesn't take the description's word for it. You need write access:

```sh
gh workflow run factory-link.yml -f pr=57 -f work_item=42
```

This leaves one comment on the PR. Don't edit it. Without a link the PR is still checked and reviewed, but under its own number, and nothing is recorded on the ticket.

When Claude pushes, git may print `update_ref failed`. The push still worked: the sandbox only stops git noting it locally.

Check the **Provenance** table before you move on. The **named owner** is a person, never "Claude".

## 4. Wait for the checks

`deterministic-checks` runs on every push and costs no tokens. If it's red, open its summary page, which has one row per check:

| Status | Meaning |
|---|---|
| `pass` | Fine |
| `fail` | The check ran and found a problem. Fix it |
| `error` | The check couldn't run or its output made no sense. This counts as red too |
| `skipped` | Turned off in your config. Allowed, but it means nobody checked |

## 5. Get an agent review

**High-tier PRs** are reviewed by themselves, after every push, once the checks are green. You don't need a label.

**For any other PR,** wait for green, then:

```sh
gh pr edit 57 --add-label "factory:review"
```

One label is one review. Every review uses tokens, automatic or not. The reviewer posts a comment with the risk tier and a table of findings. Fix anything **blocking**, and push. If the PR isn't high tier, add the label again. The reviewer only reads code; it never changes yours.

`agent-review` goes red if there are blocking findings, or if the review didn't finish. The PR comment says why. Treat an unfinished review as no review.

### What the risk tier means for you

The tier comes from fixed rules about which files changed, how many lines, and things like new dependencies. The reviewer can raise it but never lower it.

| Tier | Typical change | What you do |
|---|---|---|
| **Low** | Docs | Skim it, then merge |
| **Medium** | Most code. Any file with no rule of its own | Read the whole change, then merge |
| **High** | Login, database migrations, the factory's own config | Sign it off, as below, then merge |

**High-risk sign-off.** The named owner reads the whole change, then writes a PR comment saying **in their own words** what it does, what could go wrong, and how to undo it. Don't paste the summary back. If you can't write it, you're not ready to merge.

Nothing on GitHub forces this comment. It's on you.

## 6. Before you merge

A person merges every PR. Check:

- [ ] `deterministic-checks` is green on the **latest** commit, and it really ran: not "skipped"
- [ ] Any `skipped` check in its summary is one you expected
- [ ] The agent review is for this version of the code, with nothing blocking
- [ ] You've read the change, and it does what the ticket's **Done when** says
- [ ] The provenance table is filled in, and the owner is a real person
- [ ] **Deferred items** are tickets, or say "none"
- [ ] For high risk: the sign-off comment is there
- [ ] No data that looks real, anywhere

### Reading the provenance record

It answers "who decided this, and how do we know it works?" months later.

| Row | What to look for |
|---|---|
| Ticket, Requirement | Why the change exists |
| Named owner | Who answers for it |
| Plan | Who agreed the approach |
| Risk tier, Risk reasons | Do they match the review comment? |
| Agents / models | What was written or reviewed by AI |
| Merge approver | The person who merged |

**Evidence** lists each check and its result. "Tests pass" isn't evidence: a result, a number or a link is.

## A `factory:blocked` issue

This is how the factory asks for a person: it says what was tried, the evidence, what it needs and your options. **Nothing opens these automatically yet**, so you won't see one in everyday use. `factory-resolve.yml` is ready for when it does.

To act on one, you need write access to the repo. Read the issue, fix the cause, then:

| You want to | Do this |
|---|---|
| Carry on from building | Add `factory:resume-building` |
| Carry on from fixing | Add `factory:resume-fixing` |
| Run the checks again | Add `factory:resume-checks` |
| Give up on it | Close the issue as **not planned**. Closing as completed does nothing |

Add only one resume label.

**Reset or keep?** The factory counts how many times it has tried to fix an item. By default that count is **kept**. To start again from zero, add `factory:reset-counters` **before** the resume label. Reset it when you changed something real, such as the ticket or the code. Keep it if you're only retrying, or it can go round in circles and spend more.

The factory replies on the issue to say what it did, or why it refused.

## A `factory:paused` ticket

The factory ran out of tokens part way. Nothing has failed, and it usually carries on by itself. The comment on the ticket says why, when, and how to carry on sooner. See [When tokens run out](operations.md#when-tokens-run-out).

## Weekly digest

A one-page summary of the week, with no tokens used. With `FACTORY` and `APP` set as in [step 2 of setup](getting-started.md#2-pick-a-release-and-get-the-factory):

```sh
cd "$FACTORY" && npm run -s digest -w orchestrator -- "$APP"
```

It writes `reports/weekly-YYYY-WW.md` in your repo for last week. Add `--week 2026-W51` before `"$APP"` to choose a week, or `--stdout` to print it instead.

It only reads files **on your machine**. For now that means token use from your own sessions: it doesn't include CI reviews or teammates' work, and "Nothing merged this week" doesn't mean nothing was. Check it and sign it at the bottom before you share it.

## Answering stakeholders' questions

For "why does it work this way?", start from the records and not from memory. This finds the most relevant decisions, tickets and PRs, with links:

```sh
cd "$APP"
REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
gh api "repos/$REPO/issues?state=all&per_page=100" --paginate --slurp > /tmp/explain-issues.json
cd "$FACTORY" && npm run -s explain -w orchestrator -- "why do we reject future dates?" \
  --repo "$REPO" --github /tmp/explain-issues.json "$APP"
```

Besides tickets and PRs, it reads decision records in your repo named like `docs/decisions/0001-short-title.md`. No decision records means thinner answers, so write one when you make a choice someone will ask about.

Then give Claude the links and ask: "Answer this for a non-technical reader in three sentences, using only these sources, with a link for each claim. If they don't say, say 'not recorded'."

The plugin also has an `explain` skill that does both steps, but for now it only works inside the factory's own repo.
