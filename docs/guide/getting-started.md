# Getting started: set up the factory in your repo

This takes about an hour. At the end, every pull request (PR) in your repo is checked by the factory, Claude Code sessions run with the safety hooks on, and you can ask for an agent review with a label.

Do the steps in order, yourself, in a terminal. An agent can't do some of them: the factory stops agents changing these files.

**On this page:** [What you need](#1-what-you-need) · [Pick a release](#2-pick-a-release-and-get-the-factory) · [Copy the files](#3-copy-the-files-into-your-repo) · [Set the checks](#4-set-the-checks-for-your-app) · [Test data](#5-mark-your-test-data) · [Try it locally](#6-try-the-checks-locally) · [Push](#7-push-the-setup-to-main) · [Plugin](#8-install-the-plugin) · [GitHub settings](#9-set-up-github) · [Check it worked](#10-check-it-worked-a-dry-run-pr) · [Rulesets](#11-protect-main-and-your-tags)

## 1. What you need

| You need | Why | Check it |
|---|---|---|
| A Claude Pro or Max plan | Runs Claude Code and the CI reviewer. CI uses a subscription token; it doesn't read an API key | `claude --version`, then run `claude` and sign in |
| macOS, Linux or WSL2 | The factory runs agent commands in a sandbox, which native Windows doesn't have. On Windows, do everything inside WSL2 | |
| Node 22 and npm | Runs the factory and its CI | `node --version` |
| `git`, `gh` and `jq` | Used in the steps below | `gh auth status` |
| A GitHub repo you have admin access to, with an `origin` remote and a `main` branch | Settings, secrets and rulesets need admin | `gh repo view --json viewerPermission,defaultBranchRef` |
| A JavaScript or TypeScript app with a `package-lock.json` | CI runs `npm ci`. Other stacks, such as Unity, aren't supported yet ([planned](https://github.com/masmithuk/software-factory/issues/126)) | |

On Linux and WSL2 the sandbox needs two packages:

```sh
sudo apt-get install bubblewrap socat
```

Ubuntu 24.04 and later also need an AppArmor profile: see [Claude Code's sandbox troubleshooting](https://code.claude.com/docs/en/sandbox-troubleshooting).

**Private repo?** GitHub only enforces rulesets on private repos on a paid plan. On a free plan, use a public repo, or accept that step 11 won't be enforced.

## 2. Pick a release and get the factory

You always use a **released** version of the factory, never a branch. CI refuses anything else. List the releases:

```sh
gh release list --repo masmithuk/software-factory --exclude-drafts --exclude-pre-releases
```

**If the list is empty, stop here.** There is nothing you can pin yet, so CI would fail on every PR. A factory maintainer has to [make the first release](operations.md#release-a-new-factory-version).

Set these for the rest of the guide, in the same terminal. Use the newest release, and run the last line from the root of **your** repo:

```sh
export FACTORY_VERSION=v0.1.0
export FACTORY="$HOME/software-factory"
export APP="$(git rev-parse --show-toplevel)"
```

Then get that version of the factory. It holds the templates and the commands you run by hand:

```sh
git clone --branch "$FACTORY_VERSION" https://github.com/masmithuk/software-factory.git "$FACTORY"
(cd "$FACTORY" && npm ci && npm run build -w orchestrator)
```

Keep this copy outside your own repo. If `npm ci` mentions vulnerabilities, that's about the factory's own tools, not your app: leave them alone.

## 3. Copy the files into your repo

The `-n` means files you already have are **not** overwritten. On Linux, `cp` may warn that `-n` is "non-portable", which is harmless:

```sh
cd "$APP"
mkdir -p .claude .factory .github/workflows
cp -n "$FACTORY/templates/CLAUDE.md" CLAUDE.md
cp -n "$FACTORY/templates/.claude/settings.json" .claude/settings.json
cp -n "$FACTORY/templates/.factory/config.yml" .factory/config.yml
cp -n "$FACTORY/templates/.github/pull_request_template.md" .github/pull_request_template.md
cp -n "$FACTORY/templates/.github/workflows/factory.yml" .github/workflows/factory.yml
cp -n "$FACTORY/templates/.github/workflows/factory-resolve.yml" .github/workflows/factory-resolve.yml
cp -n "$FACTORY/templates/.github/workflows/factory-resume.yml" .github/workflows/factory-resume.yml
cp -n "$FACTORY/templates/.github/workflows/factory-link.yml" .github/workflows/factory-link.yml
```

If you already had a `CLAUDE.md` or `.claude/settings.json`, copy the template's contents into yours by hand. Keep the whole `sandbox` block.

**Set the version.** It must be the same in all five files, or CI fails. This sets it and prints the five lines:

```sh
sed -i.bak "s/\"ref\": \"v[0-9.]*\"/\"ref\": \"$FACTORY_VERSION\"/" .claude/settings.json
sed -i.bak "s/^  FACTORY_REF: v[0-9.]*/  FACTORY_REF: $FACTORY_VERSION/" .github/workflows/factory.yml .github/workflows/factory-resolve.yml .github/workflows/factory-resume.yml .github/workflows/factory-link.yml
rm -f .claude/settings.json.bak .github/workflows/*.bak
grep -n "\"ref\"\|^  FACTORY_REF" .claude/settings.json .github/workflows/factory*.yml
```

**Ignore the factory's local files.** There is no template for this. CI fails a PR that commits them:

```sh
cat >> .gitignore <<'EOF'

# Software Factory: local files, never committed
**/.factory/usage.jsonl
**/.factory/data-guard.log
**/.factory/state/
EOF
```

**Add a `CODEOWNERS` file** in the repo root, so every risky path has a named person. Use your GitHub username, and add a line for each path you put in `risk.paths.high` (step 4):

```
/.github/**    @your-username
/.factory/**   @your-username
/.claude/**    @your-username
/CLAUDE.md     @your-username
/CODEOWNERS    @your-username
```

**Finish `CLAUDE.md`.** Put your repo's name in the title, and fill in the last section ("This repo"): your stack, the test command, and folders agents must not touch. Keep the file under 50 lines.

**Is your app in a subfolder?** Set `APP_DIR` near the top of `factory.yml`, for example `APP_DIR: apps/web`. Then you need two config files: `apps/web/.factory/config.yml` decides the checks, and the one in the repo root decides risk tiers and the cost cap. Make the second one, and remember to commit it in step 7:

```sh
mkdir -p apps/web/.factory
cp .factory/config.yml apps/web/.factory/config.yml
```

**Other lines marked `# per-repo`** in the workflows can stay as they are. Leave `FACTORY_LOGINS` empty.

## 4. Set the checks for your app

Open `.factory/config.yml`. Look at `checks.run` and make each command work for your app. An enabled check whose tool is missing is an **error**, not a pass, so CI stays red until it's fixed or turned off.

**First, make your tools skip `.factory-tool/`.** In CI the factory is downloaded into a folder of that name in your repo root. If your app is in the root too, ESLint and Vitest would check the factory's code as well as yours, and can fail because of it. The lines below already skip it. If you use another tool, set it up to ignore that folder. (TypeScript skips it by itself, and an app in a subfolder isn't affected.)

```yaml
    lint:       { enabled: true, format: eslint, command: "npx --no-install eslint . --ignore-pattern '.factory-tool/**' --format json" }
    unit-tests: { enabled: true, format: vitest, command: "npx --no-install vitest run --exclude '.factory-tool/**' --reporter=json" }
```

Other usual changes:

| If your app… | Change |
|---|---|
| has no ESLint | Set `enabled: false` on `lint`. It then shows as `skipped` |
| uses Vitest 5 | Use this `unit-tests` line instead of the one above. Vitest 5 writes its report to a file instead of printing it, so the default command finds nothing to read |
| uses Jest or another test runner | Set `format: exit-code` and `command: "npm test"`, and make it ignore `.factory-tool/` |
| is a Next.js app | Use the `types` line below, so the route types exist first |

```yaml
    types:      { enabled: true, format: tsc, command: "npx --no-install next typegen && npx --no-install tsc --noEmit --pretty false" }
    unit-tests: { enabled: true, format: vitest, command: "rm -f .vitest/report.json; npx --no-install vitest run --exclude '.factory-tool/**' --reporter=json --outputFile=.vitest/report.json >/dev/null; s=$?; cat .vitest/report.json; exit $s" }
```

With that `unit-tests` line, also add `.vitest/` to `.gitignore`.

Then set `risk.paths.high` to the code that worries you most, such as `src/auth/**`. Your list replaces the default one (`auth/**`, `infra/**`, `**/migrations/**`), and patterns start at the repo root. **Agents can't edit anything listed there**, so keep it short. [Configuration](configuration.md) explains every setting.

## 5. Mark your test data

The factory never uses live data, and treats anything that looks real as real.

- Put made-up test data in its own folder, such as `fixtures/synthetic/`, generated with a fixed seed.
- Add a marker file to that folder, yourself: `touch fixtures/synthetic/.synthetic`. Only its name matters, so it can be empty. Agents can't create it, and it only counts once it's on `main`.
- Use values that can't belong to anyone: `example.com` emails, and Ofcom's drama phone numbers (07700 900000 to 900999).

**Only if a test needs an email address that looks real:** set `data_guard.synthetic_email_domain` to a subdomain **you own**, such as `fixtures.your-org.uk`. In that domain's DNS, add an MX record with priority `0` and value `.` (a "null MX"), so mail to it is always rejected. Check it with `dig +short MX fixtures.your-org.uk`, which should print `0 .`. Otherwise leave the setting as `null`.

This makes those addresses safe to use, because they can't reach anyone. It doesn't tell the guard to allow them: files that contain them still need to be in a `.synthetic` folder.

## 6. Try the checks locally

This runs the same checks CI will run on your app's own code. It costs nothing:

```sh
cd "$APP" && npm ci
cd "$FACTORY" && npm run -s checks -w orchestrator -- --work-item '#1' --part untrusted "$APP"
echo "exit code: $?"
```

Always give the full path to your app at the end. Without it, the command looks in the factory's own folder. For an app in a subfolder, use that folder: `"$APP/apps/web"`.

You want `exit code: 0`, and each check `pass` or `skipped`. If one says `fail` or `error`, its `summary` says why: go back to step 4. The other three checks (secret scan, SAST, dependency audit) run in CI, which installs the scanners for you.

## 7. Push the setup to `main`

CI reads its config from `main`, never from the PR, so the setup has to be on `main` first.

```sh
cd "$APP"
git switch main
git add CLAUDE.md CODEOWNERS .gitignore .claude/settings.json .factory/config.yml .github
git status --short          # app in a subfolder? also: git add apps/web/.factory/config.yml
git commit -m "Set up the Software Factory"
git push origin main
```

Check `git status` before you commit. If you made a `.synthetic` marker, add it too.

**If `main` is already protected,** use a PR. If it adds a `.synthetic` marker, put that in a separate PR with nothing else in it. The setup PR is judged with the default checks, because `main` has no config yet, so it can go red for a tool you turned off. Check why, then merge it as an admin.

## 8. Install the plugin

The plugin adds the safety hooks and the review, fix, explain and knowledge-curator skills. From your repo:

```sh
cd "$APP"
claude plugin marketplace add "masmithuk/software-factory#$FACTORY_VERSION" --scope project
claude plugin install factory-core@software-factory --scope project
claude plugin list
```

The list should show `factory-core@software-factory`, `Scope: project`, `Status: ✔ enabled` (the tick may look different). Everyone who clones the repo runs these commands once.

Run `git diff .claude/settings.json`. If the commands only moved things around, undo it with `git checkout .claude/settings.json`.

Now start `claude` in your repo, choose to trust the folder, and type `/sandbox`. It should show the sandbox is on. If it only shows a **Dependencies** tab, or `claude` won't start, something from step 1 is missing. Use a normal clone, not a git worktree.

## 9. Set up GitHub

**Labels:**

```sh
gh label create "factory:review" --description "Ask for one agent review (uses tokens)" --color 1d76db
gh label create "factory:blocked" --description "The factory stopped and needs a person" --color b60205
gh label create "factory:resume-building" --description "Resume a blocked item at build" --color 0e8a16
gh label create "factory:resume-fixing" --description "Resume a blocked item at fix" --color 0e8a16
gh label create "factory:resume-checks" --description "Resume a blocked item at checks" --color 0e8a16
gh label create "factory:reset-counters" --description "Add before a resume label to reset fix rounds" --color fbca04
gh label create "factory:paused" --description "Out of tokens for now; carries on by itself if it can" --color fbca04
gh label create "factory:resume" --description "Carry on a paused ticket now" --color 0e8a16
gh label create "factory:status" --description "The factory's status issue" --color c5def5
```

**The reviewer's token.** The first command signs you in and prints a token. The second asks you to paste it. Never put it in a file or a chat:

```sh
claude setup-token
gh secret set CLAUDE_CODE_OAUTH_TOKEN
```

**Actions permissions.** In your repo, go to **Settings → Actions → General**:
- Under **Actions permissions**, allow all actions, or at least those created by GitHub. The factory only uses GitHub's own.
- Under **Workflow permissions**, choose **Read repository contents and packages permissions**. The workflows ask for anything more they need.
- Leave **Allow GitHub Actions to create and approve pull requests** unticked.

## 10. Check it worked: a dry-run PR

Make a tiny change on a branch:

```sh
cd "$APP"
git switch -c docs/factory-dry-run
echo "" >> README.md
echo "This repo uses the Software Factory." >> README.md
git add README.md
git commit -m "Dry run of the factory"
git push -u origin docs/factory-dry-run
gh pr create --title "Dry run of the factory" --body "Checks the factory setup. No ticket."
gh pr checks --watch
```

If the last command says no checks are reported, wait a few seconds and run it again. You should see:

| Check | Expect |
|---|---|
| `gate-inputs`, `trusted-scans`, `app-checks` | pass |
| `deterministic-checks` | pass. This is the one that counts. Its summary page lists each check's result |
| `agent-review` | skipped, because you haven't asked for a review |

**If one is red,** look it up in [common errors](operations.md#common-errors-and-fixes).

Now ask for a review. This uses some of your Claude allowance:

```sh
gh pr edit --add-label "factory:review"
```

In a few minutes you should get a PR comment headed **Factory review (Lite)**, and the label disappears. Leave the PR open for the next step.

## 11. Protect `main` and your tags

Go to **Settings → Rules → Rulesets → New ruleset → New branch ruleset** and set:

| Setting | Value |
|---|---|
| Ruleset name | `protect-main` |
| Enforcement status | Active |
| Bypass list | Empty |
| Target branches | Include default branch |
| Restrict deletions | ✔ |
| Require linear history | ✔ |
| Require a pull request before merging | ✔ |
| → Required approvals | **0 while you work alone**: GitHub won't let you approve your own PR, so 1 would lock you out. Set it to 1 as soon as there are two of you |
| → Dismiss stale pull request approvals when new commits are pushed | ✔ |
| → Require conversation resolution before merging | ✔ |
| → Allowed merge methods | Squash only |
| Require status checks to pass | ✔ Add `deterministic-checks`, with **GitHub Actions** as its source |
| Block force pushes | ✔ |

Require only `deterministic-checks`. Don't require `agent-review`, which is skipped unless you ask for it.

Or create the same ruleset from the terminal:

```sh
cd "$APP"
gh api "repos/{owner}/{repo}/rulesets" --input - <<'EOF'
{
  "name": "protect-main",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "required_linear_history" },
    { "type": "pull_request", "parameters": {
      "required_approving_review_count": 0,
      "dismiss_stale_reviews_on_push": true,
      "require_code_owner_review": false,
      "require_last_push_approval": false,
      "required_review_thread_resolution": true,
      "allowed_merge_methods": ["squash"] } },
    { "type": "required_status_checks", "parameters": {
      "strict_required_status_checks_policy": false,
      "required_status_checks": [{ "context": "deterministic-checks", "integration_id": 15368 }] } }
  ]
}
EOF
```

(`15368` is GitHub Actions, so no other app can report that check.)

**If you tag releases `v1.2.3`,** stop anyone moving or deleting those tags:

```sh
gh api "repos/{owner}/{repo}/rulesets" --input "$FACTORY/.github/rulesets/release-tags.json"
```

Check both are active, then merge the dry-run PR:

```sh
gh api "repos/{owner}/{repo}/rulesets" --jq '.[] | "\(.name): \(.enforcement)"'
gh pr merge docs/factory-dry-run --squash
```

## Next

You're set up. Read [Using the factory](using-the-factory.md) for the everyday flow, and [Safety](safety.md) for the rules that never bend.
