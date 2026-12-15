# Configuration: every setting in `.factory/config.yml`

Every setting is optional. Leave one out and you get the default shown here. A setting the factory doesn't recognise is an error, not ignored, so typos show up.

**To change one,** edit the file yourself in a PR: agents can't. A change to this file is always high risk. CI reads the file from `main`, so a change only takes effect **after** it's merged.

**"Used by"** tells you what a setting changes today:
- **CI**: the checks and the label-triggered review.
- **Hooks**: Claude Code sessions on your machine.
- **Loop**: the automatic build, review and fix loop, which [isn't joined up yet](using-the-factory.md#what-runs-today). Changing these has no everyday effect for now.

## Settings you can't loosen

| Setting | What happens if you try |
|---|---|
| `checks.run.secret-scan` (all of it) | Error. The secret scan always runs, with the factory's own rules. A `.gitleaks.toml` in your repo is ignored, and a `.gitleaksignore` fails the scan |
| `escalation.on_data_guard: false` | Ignored, with a warning. The live-data guard always stops the work |
| `escalation.on_cost_cap: false` | The work still stops. You just aren't told |
| `caps.max_tokens_per_task: 0` | Error. It has to be a whole number above 0, so there's no "unlimited" |
| `risk.paths.low` covering the factory's own files | No effect. Changes to `.factory/config.yml`, `.factory/data-clearance.yml`, `.github/workflows/`, `.npmrc`, `.gitattributes`, `.gitmodules` and scanner ignore files are always high risk. So is adding a `nosemgrep` comment, or a file the diff can't show, such as an image |
| `risk.paths.high: []` | Agents still can't edit `.factory/`, `.github/` or `CODEOWNERS` |

## General

| Setting | Default | What it does | Used by |
|---|---|---|---|
| `time_zone` | `UTC` | Time zone for times shown to people, such as when a paused ticket carries on. For example `Europe/London` | CI |
| `edition` | `lite` | `lite` or `enterprise`. In Lite, a high-risk change goes to a person after one review. The Enterprise add-on has no extra rules yet | Loop |

## `risk`: how changes are tiered

| Setting | Default | What it does | Used by |
|---|---|---|---|
| `risk.paths.low` | `["docs/**", "**/*.md"]` | Files that start at low risk. A file that matches nothing is medium. Upper and lower case must match exactly | CI |
| `risk.paths.high` | `["auth/**", "infra/**", "**/migrations/**"]` | Files that start at high risk. CI ignores letter case here, and moving a file out counts too. **Agents can't edit these.** Patterns start at the repo root, so use `src/auth/**` if that's where yours is | CI, hooks |
| `risk.bump.max_changed_lines` | `400` | More changed lines than this raises the tier by one | CI |
| `risk.bump.size_exclude` | `["**/test/**", "**/*.test.*", "**/fixtures/**", "**/package-lock.json"]` | Files whose lines don't count towards that limit | CI |
| `risk.bump.high_paths_threshold` | `2` | Touching this many high-risk files counts as a reason to raise the tier | CI |
| `risk.bump.new_dependency` | `true` | Adding a package raises the tier | CI |
| `risk.bump.migration` | `true` | Adding or changing a file in a `migrations/` folder raises the tier | CI |

If several reasons apply, the tier still only goes up by one. A list you set replaces the default list; it doesn't add to it.

## `escalation`: when to ask a person

| Setting | Default | What it does | Used by |
|---|---|---|---|
| `escalation.max_fix_rounds` | `3` | Failed fix attempts before it stops | Loop |
| `escalation.on_repeat_fingerprint` | `true` | Tell you when the same problem comes back in one PR | Loop |
| `escalation.on_data_guard` | `true` | Tell you when the live-data guard trips. Can't be turned off | Loop |
| `escalation.on_ambiguous_result` | `true` | Stop and ask when a result isn't clear. `false` treats it as a failure | Loop |
| `escalation.on_cost_cap` | `true` | Tell you when the cost cap is hit | Loop |
| `escalation.high_risk_to_human` | `true` | Tell you when a high-risk change has been reviewed | Loop |

## `caps`: spending limit

| Setting | Default | What it does | Used by |
|---|---|---|---|
| `caps.max_tokens_per_task` | `200000` | Tokens one ticket may use before the factory refuses to start more agents. CI and your machine count separately. See [Costs and caps](operations.md#costs-and-caps) | CI, hooks |

## `budget`: monthly limit

| Setting | Default | What it does | Used by |
|---|---|---|---|
| `budget.monthly_tokens` | `null` | Tokens all tickets together may use in a calendar month (UTC). At the limit, work **pauses** until next month or until you raise this. `null` means no budget. CI and your machine count separately. See [When tokens run out](operations.md#when-tokens-run-out) | CI, hooks |
| `budget.warn_at_percent` | `80` | Warn on the **Factory status** issue once this much of the budget is used | CI |

Only a merged change to this file raises the budget. A label or a comment can't.

## `recurrence`: learning from repeats

How much one problem counts towards "this keeps happening". Used by the `recurrence` report, which reads `knowledge/fingerprints.jsonl`.

| Setting | Default | What it does | Used by |
|---|---|---|---|
| `recurrence.weights.security` | `2` | A security problem counts as this many | Loop |
| `recurrence.weights.high_path` | `2` | A problem in a high-risk file counts as this many | Loop |
| `recurrence.security_categories` | `["secret-like", "live-data-like", "injection", "dep-risk"]` | Which problems count as security | Loop |

## `models`: which model does what

`haiku`, `sonnet`, `opus`, or a full model id such as `claude-sonnet-5-5`.

**Nothing in your repo reads these yet.** The CI reviewer uses `REVIEW_MODEL` in `.github/workflows/factory.yml` (default `sonnet`), whatever the risk tier. In your own sessions, pick the model with `/model`.

| Setting | Default | Meant for | Used by |
|---|---|---|---|
| `models.classify` | `haiku` | Sorting and summarising | Loop |
| `models.build` | `sonnet` | Writing code | Loop |
| `models.review` | `sonnet` | Reviewing | Loop |
| `models.plan` | `opus` | Planning | Loop |
| `models.high_risk_review` | `opus` | Reviewing high-risk changes | Loop |

## `checks`: what CI runs

| Setting | Default | What it does | Used by |
|---|---|---|---|
| `checks.timeout_seconds` | `600` | How long each check may take. Running out of time is an `error` | CI |
| `checks.max_issues_per_check` | `50` | How many problems to list per check | CI |

Each check in `checks.run` has three parts:

- `enabled`: `false` shows it as `skipped`, so the gap stays visible.
- `command`: what to run, from your app's folder.
- `format`: how to read the output. One of `eslint`, `tsc`, `vitest`, `npm-audit`, `semgrep`, `gitleaks`, `pa11y`, `axe`, or `exit-code` (0 is a pass, anything else a fail; works with any tool).

| Setting | On by default | Format | Default command |
|---|---|---|---|
| `checks.run.lint` | `true` | `eslint` | `npx --no-install eslint . --format json` |
| `checks.run.types` | `true` | `tsc` | `npx --no-install tsc --noEmit --pretty false` |
| `checks.run.unit-tests` | `true` | `vitest` | `npx --no-install vitest run --reporter=json` |
| `checks.run.build` | `true` | `exit-code` | `npm run build --if-present` |
| `checks.run.sast` | `true` | `semgrep` | `semgrep scan --config p/default --json --metrics=off --quiet` |
| `checks.run.secret-scan` | `true` (fixed) | `gitleaks` (fixed) | `gitleaks dir . --redact --no-banner --report-format json --report-path - --exit-code 1` (fixed) |
| `checks.run.dependency-audit` | `true` | `npm-audit` | `npm audit --json --audit-level=high` |
| `checks.run.a11y` | `false` | `pa11y` | `npx --no-install pa11y-ci --json` |

`a11y` needs your app running and a `.pa11yci` file, so it's off until you set that up. Commands for Next.js and Vitest 5 are in [Getting started](getting-started.md#4-set-the-checks-for-your-app).

## `data_guard`

| Setting | Default | What it does | Used by |
|---|---|---|---|
| `data_guard.synthetic_email_domain` | `null` | Records the one domain **you own** that realistic-looking test emails may use. It must be a real lower-case domain, not a reserved one such as `example.com`. It does **not** make the guard allow those addresses, and nothing checks your fixtures against it yet | Record only |

Setting up the domain is covered in [Getting started](getting-started.md#5-mark-your-test-data).

## Settings that live in the workflow

These are at the top of `.github/workflows/factory.yml`, on lines marked `# per-repo`:

| Setting | What it does |
|---|---|
| `APP_DIR` | Your app's folder. `"."` is the repo root. If it's a subfolder, the `checks` settings come from that folder's `.factory/config.yml`, and `risk` and `caps` from the one in the repo root |
| `FACTORY_REF` | The factory release to use. Must match `ref` in `.claude/settings.json` |
| `FACTORY_LOGINS` | Extra accounts the factory posts as, separated by commas. Leave it empty unless you run it under its own account |
