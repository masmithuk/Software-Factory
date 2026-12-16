# Operations: costs, problems and releases

**On this page:** [Costs](#costs-and-caps) · [Out of tokens](#when-tokens-run-out) · [Token log](#reading-usagejsonl) · [Data guard](#when-the-live-data-guard-trips) · [Common errors](#common-errors-and-fixes) · [Updating](#update-the-factory-version-in-your-repo) · [Releasing](#release-a-new-factory-version)

Commands that use `$FACTORY` and `$APP` need those set as in [step 2 of setup](getting-started.md#2-pick-a-release-and-get-the-factory).

## Costs and caps

| What | Uses tokens? |
|---|---|
| Checks on every PR | No |
| The hooks, digest and `explain` command | No |
| Your Claude Code sessions | Yes |
| Each push to a high-tier PR | Yes: one review, once the checks are green |
| Each `factory:review` label | Yes: one review |
| A review whose reply is in the wrong format | Yes: one short extra call to correct it, if the cap allows |
| Releasing the factory | Yes: a full live eval |

On a Pro or Max plan this comes out of your plan's allowance, not a separate bill. CI reviews use the allowance of whoever made the token.

**The cap.** Each ticket may use 200,000 tokens by default (`caps.max_tokens_per_task`). Input, output and cache writes count. Cache reads don't. There are two separate counts:

| Where | What's counted | What happens at the cap |
|---|---|---|
| Your machine | Sessions, towards the ticket you chose with [`work-item set`](using-the-factory.md#2-build-it), from a log in your home folder. With no ticket, they share one total, shown as `#0` | Claude can't start or resume subagents, or run skills. **Your main session isn't stopped**, so keep an eye on it |
| CI | Reviews, from comments the factory leaves on the ticket the PR is [linked to](using-the-factory.md#3-open-a-pr), or on the PR if it isn't linked. Don't edit or delete them | The review doesn't run. The PR comment shows the tokens used and the cap |

**To spend less:** keep tickets small, use a fresh session for each one, get the checks green before asking for a review, and batch your fixes into one push before asking again. A PR whose review prompt is over 300,000 bytes isn't reviewed at all: split it.

**If you hit the cap,** the ticket is usually too big. Split it. Raising the cap is a config change, in a PR. On your machine it counts once it's merged and you've run `git fetch origin`: your working copy is ignored.

**If work with no ticket hits the cap,** set a ticket. To start that total again, take the `#0` lines out of the log yourself, in your own terminal:

```sh
log=$(ls ~/.software-factory/projects/"$(basename "$APP")"-*/usage.jsonl)   # must be one file
jq -c 'select(.work_item != "#0")' "$log" > "$log.new" && mv "$log.new" "$log"
```

## When tokens run out

Running out of tokens isn't a failure. The ticket is **paused**: it keeps everything it has done, waits, and carries on from the same step.

| What ran out | What the factory does | When it carries on |
|---|---|---|
| The API is busy (errors 429 and 529) | Tries three times, waiting longer each time. Then pauses | After about an hour |
| Your plan's usage limit | Pauses | When the limit resets. If Claude doesn't say when, after five hours |
| The factory's monthly budget (`budget.monthly_tokens`) | Pauses before starting anything | Next month, or within an hour of you raising it |
| API credit, or a spend limit | Pauses | When a person resumes it |
| One ticket's cap (`caps.max_tokens_per_task`) | **Blocks**, as before. This one isn't a pause | When a person decides. See [Costs and caps](#costs-and-caps) |

It never switches to another model to get round a limit.

**Where you'll see it:**

- **On the ticket:** the label `factory:paused` and one comment, kept up to date. It says which limit, when it resets, what else is waiting and roughly what finishing will cost.
- **On the PR:** a comment headed **Factory review: paused**. The `agent-review` check is still red, because the PR hasn't been reviewed. The error says "Paused, not failed".
- **The Factory status issue:** everything that's paused and why, and where the budget stands. The factory opens and pins it the first time there's something to say. It also warns there at 80% of the budget.
- **In Claude Code:** paused tickets are listed when you start a session.
- **In the weekly digest:** hours paused, by cause. It only sees pauses recorded on the machine you run it on, not the ones in CI.

**Your options:**

1. **Wait.** The `Factory resume` workflow checks every hour. When it's time, it runs the stopped review again.
2. **Raise the limit,** then add the label `factory:resume` to the **ticket** (not the PR) to carry on now. You need write access. Bots can't do it.

| Limit | How to raise it |
|---|---|
| Plan usage | Upgrade the plan or add extra usage, on the account that made the CI token |
| Credit or spend limit | Add credit or raise the limit, on that same account |
| Monthly budget | Change `budget.monthly_tokens` in a PR. Once merged, it carries on by itself. On your machine, run `git fetch origin` after the merge. `factory:resume` can't get round the budget |

**Good to know:**

- If you pushed to the PR while it was paused, the old review isn't run. Add `factory:review` again.
- A PR that isn't [linked to a ticket](using-the-factory.md#3-open-a-pr) has no ticket to pause, so it can't carry on by itself. Add `factory:review` again after the reset.
- The hourly check uses a few seconds of GitHub Actions time when nothing is paused. GitHub rounds each run up to a minute, which counts towards your allowance in a private repo. To check less often, change the `cron` line in `factory-resume.yml`.
- GitHub turns off scheduled workflows in a public repo after 60 days with no activity. If that happens, turn it back on in the **Actions** tab.

## Reading `usage.jsonl`

The log is on your machine only, one for each clone, at `~/.software-factory/projects/<folder>-<id>/usage.jsonl`. It's outside your repo so that agents can't change it. The plugin adds a line after each run:

```json
{"timestamp":"2026-12-14T09:00:00Z","work_item":"#42","stage":"build","task":"session","model":"sonnet","tokens":{"input":1000,"output":500,"cache_read":9000,"cache_write":200},"outcome":"ok"}
```

It holds ids and numbers, never what you or Claude wrote. An `outcome` of `usage_unknown` means a run happened but its tokens couldn't be read, so the real total is higher. `paused` means it [ran out of tokens](#when-tokens-run-out), and `pause_cause` says which limit.

CI's records, in comments on the ticket, look the same. There, a run that failed has a `reason`, and an `http_status` if the API gave one. `stopped` means a review was asked for but refused before it used any tokens. It adds nothing to the cap, and the digest doesn't count it as a run.

Where does one ticket stand against its cap?

```sh
cd "$FACTORY" && npm run -s usage -w orchestrator -- check --task '#42' "$APP"
```

Total for every ticket:

```sh
jq -s 'group_by(.work_item)[] | {work_item: .[0].work_item, runs: length, counted: (map(.tokens | .input + .output + (.cache_write // 0)) | add)}' ~/.software-factory/projects/"$(basename "$APP")"-*/usage.jsonl
```

## When the live-data guard trips

Claude says it was blocked by the **Live-data guard**, and what kind of data it thinks it saw. It never repeats the value.

1. **Stop.** Don't ask Claude to try another way, and don't paste the data into the chat.
2. **Look at the log** yourself, in your own terminal. It gives the file, line and type, never the value:
   ```sh
   tail -n 5 .factory/data-guard.log | jq .
   ```
3. **Decide:**

| It is | Do this |
|---|---|
| Real, or you're not sure | Treat it as a data incident. See [If real data gets in](safety.md#if-real-data-gets-in) |
| Made up, in a test | Change it to a value that can't be real, such as an `example.com` email. This is nearly always the right fix |
| Made up, and has to look real | Put it in a folder with a `.synthetic` marker. You add the marker, in its own PR |
| A false alarm in a file you can't change | [Clear it with a PR](safety.md#to-clear-data-that-only-looks-real) |

The type `unresolved-read-path` isn't about data. The guard couldn't tell which file a command would read, for example because of a `*` or a variable. Ask Claude to use the exact file name.

## Common errors and fixes

### In CI

| You see | Why | Fix |
|---|---|---|
| `FACTORY_REF … is not a factory release that passed the live eval` | That version was never released, or its release has no signed proof that the release workflow made it | Use one from `gh release list --repo masmithuk/software-factory --exclude-drafts --exclude-pre-releases`. If there are none, a maintainer needs to [release one](#release-a-new-factory-version) |
| `.claude/settings.json pins the factory plugin to …, but FACTORY_REF is …` | The two versions differ | Make them the same, in `factory-resolve.yml`, `factory-resume.yml` and `factory-link.yml` too |
| `.claude/settings.json names the factory repo in … a form that can not be pinned`, or `enables factory-core…` | The factory plugin comes from somewhere that can't be compared with the version | Use the template's `extraKnownMarketplaces` block: source `github`, with `repo` and `ref` |
| `This PR is not linked to a ticket` | Just a notice. The PR counts under its own number | [Link it](using-the-factory.md#3-open-a-pr) if it has a ticket |
| `No verified results from trusted-scans` | An earlier job failed, so there was nothing to trust | Open `gate-inputs` and `trusted-scans`, and fix the first red one |
| A check is `error` with `output is not JSON` | The tool isn't installed, or didn't print its report in the format expected | Fix the command or turn the check off: [Set the checks](getting-started.md#4-set-the-checks-for-your-app) |
| `Could not work out this PR's risk tier`, or `trusted-scans` fails at **Work out the risk tier** | The PR's changes couldn't be compared with the base branch | Open that step's log. Update the branch from `main` and push |
| You fixed the config in the PR and it's still red | CI reads the config from `main` | Merge the config change first, in its own PR |
| `runtime file, written by the hooks or the orchestrator; never commit it` | A local file was committed | `git rm --cached <file>`, and check [`.gitignore`](getting-started.md#3-copy-the-files-into-your-repo) |
| `data clearance must be changed in its own PR` | A `.synthetic` marker or the clearance file is mixed in with other changes | Move it to its own PR |
| `secret-scan` fails | Something looks like a password or token | If it's real, **revoke it first**, then remove it. It's still in git history |
| `secret-scan` fails because of `.gitleaksignore` | That file could hide secrets | Delete it |
| `npm ci` fails | No `package-lock.json`, or it's out of date | Run `npm install` and commit the lock file |

### Agent review

When a review fails or is stopped, the PR comment gives the reason, the tokens this run used, the ticket's total and its cap. It never quotes an error or the model's reply, because neither can be trusted in public.

| You see | Fix |
|---|---|
| `Add the CLAUDE_CODE_OAUTH_TOKEN repo secret` | Run `claude setup-token`, then `gh secret set CLAUDE_CODE_OAUTH_TOKEN` |
| `agent-review` is skipped on a high-tier PR, or after you added the label | The checks were red, or the PR is from a fork. Forks never get the secret, so a person must review those. Adding any other label also shows a skipped `agent-review`: look at the earlier run |
| **Factory review: not run**, too large | Split the PR |
| **Factory review: not run**, cost cap | See [Costs and caps](#costs-and-caps) |
| **Factory review: not run**, usage records could not be read | One of the factory's comments on the ticket was edited or damaged. The log names it. See `factory comment … was edited by …` below |
| **Factory review: failed**, token was rejected | Run `claude setup-token` again and replace the secret |
| **Factory review: failed**, took too long | Split the PR, or raise `REVIEW_TIMEOUT` in `factory.yml`. Keep it at least 10 minutes under the job's `timeout-minutes` |
| **Factory review: failed**, not one the factory recognises | Look at the log of **Run the reviewer**. The HTTP status, if there is one, is in the comment |
| **Factory review: paused** | See [When tokens run out](#when-tokens-run-out) |
| The comment on a paused ticket says the run could not be started again | Add `factory:review` to the PR |
| **Factory review: not run**, cannot tell which ticket | The description and the link disagree: correct one. To change the link, delete the factory's comment on the PR and [link it again](using-the-factory.md#3-open-a-pr) |
| `factory comment … was edited by …` | Someone changed one of the factory's records, so it isn't trusted. Look at the comment's edit history. If the change was harmless, delete the comment, knowing what it held is lost |
| **Factory review: could not be read** | The reply broke the contract, and one attempt to correct it didn't help or wasn't allowed. The comment lists what was wrong. The full reply is in the run's `rejected-reply` file, so you can still read its findings. Add the label again for a new review |
| `Review not recorded on the work item` or "no stored state" in the log | Expected for now. The review itself still counts |

### On your machine

| You see | Why | Fix |
|---|---|---|
| Claude can't run any commands, or won't start | The sandbox isn't available | Type `/sandbox`. Install what it lists ([step 1](getting-started.md#1-what-you-need)). On Windows, use WSL2 |
| `Blocked … on protected path` | Agents can't change that file | Make the edit yourself |
| `changing main directly is not allowed` | You're on `main` | `git switch -c feat/<n>-short-name` |
| `git fetch` or `git pull` fails for Claude | Agents can't move `origin`'s branches | Run it yourself, in another terminal |
| `update_ref failed` after a push | The sandbox stopped git noting the push locally | Nothing: the push worked. `git fetch` yourself to tidy up |
| `.git is not a folder (a worktree, submodule or link)`, on every tool | The sandbox can't protect a worktree | Start a new session in a normal clone |
| `it is not on the factory's list of checked tools` | Guards refuse any tool they can't check. That includes every MCP tool | Do that step yourself, or [ask for the tool to be added](../decisions/0016-guards-deny-by-default.md) |
| `origin's default branch is not in this clone` | The cap is read from the merged config | `git fetch origin` |
| `written in a way the hook can't read` | `max_tokens_per_task` must be on its own line under `caps:`, once | Fix it in a PR |
| `Files changed since the last passing test run` | Claude tried to finish without testing | Let it run the tests. It looks for commands such as `npm test` or `npm run check` |
| `Blocked Agent` (or `SendMessage`, `Skill`), with `cost-cap` | The ticket hit its cap, this month's budget is spent on this machine, or the log or config couldn't be read. The message says which | See [Costs and caps](#costs-and-caps) or [When tokens run out](#when-tokens-run-out) |
| The plugin isn't in `claude plugin list` | It's installed per clone | Repeat [step 8](getting-started.md#8-install-the-plugin) |
| A factory command shows nothing, or zero | You left out the path to your app | Add `"$APP"` at the end |

## Update the factory version in your repo

1. Read the release notes: `gh release view <version> --repo masmithuk/software-factory`.
2. On a branch, set the new version in `.claude/settings.json`, `factory.yml`, `factory-resolve.yml`, `factory-resume.yml` and `factory-link.yml`. [Step 3 of setup](getting-started.md#3-copy-the-files-into-your-repo) has the commands. Do it yourself: agents can't edit these.
3. Get the new templates: clone the new version as in [step 2](getting-started.md#2-pick-a-release-and-get-the-factory), into a new folder. Compare its `templates/` with your files, and bring over anything new. Keep your `# per-repo` lines.
4. Open a PR, get it green and merge it. It's high risk, so [sign it off](using-the-factory.md#what-the-risk-tier-means-for-you).
5. Everyone then repeats [step 8](getting-started.md#8-install-the-plugin) with the new version and starts a new session.

## Release a new factory version

This part is for maintainers of the **factory's own repo**, not your app.

A version can only be used once it has passed the **live eval**: a real reviewer is run against planted bugs, and must catch at least 80% of them, while the data guard must block every planted sample. The release workflow does that, then creates the tag and the GitHub release together. **Never create a `v*` tag by hand.** Nothing will accept it, and the number is used up.

**It spends tokens**: one review for each planted bug and each clean example.

1. **Check the secret.** `gh secret list --repo masmithuk/software-factory` should show `CLAUDE_CODE_OAUTH_TOKEN`. If not, add it as in [step 9 of setup](getting-started.md#9-set-up-github).
2. **Set the version.** In a PR, put the new number in:
   - `.claude-plugin/marketplace.json` (three places)
   - both `plugins/*/.claude-plugin/plugin.json` files
   - `FACTORY_VERSION` in `orchestrator/src/index.ts`
   - the pins in `templates/`: `.claude/settings.json`, `factory.yml`, `factory-resolve.yml`, `factory-resume.yml` and `factory-link.yml`

   Run `npm run check`, then merge. For the first release, v0.1.0, these are already set.
3. **Try the free eval first:** `npm ci && npm ci --prefix demo-app && npm run eval -w evals`. It replays recorded reviews, so it uses no tokens.
4. **Release** from `main`:
   ```sh
   gh workflow run release.yml --repo masmithuk/software-factory --ref main -f version=v0.1.0
   gh run watch --repo masmithuk/software-factory
   ```
5. **Check it:** `gh release view v0.1.0 --repo masmithuk/software-factory` should list `evals-latest.json`. Then check its signed proof:
   ```sh
   gh release download v0.1.0 --repo masmithuk/software-factory --pattern evals-latest.json
   gh attestation verify evals-latest.json --repo masmithuk/software-factory --signer-workflow masmithuk/software-factory/.github/workflows/release.yml --source-ref refs/heads/main
   ```

If the eval fails, no tag is made. Download the `release-eval` file from the run to see what was missed, fix that in a PR, and run it again with the same number. Don't lower the bar to get a release out.
