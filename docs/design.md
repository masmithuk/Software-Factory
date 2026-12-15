# Software Factory — Design (v1)

Status: Agreed (grilling session, 11 Dec 2026)
Owner: @masmithuk

## 1. Purpose

Set Claude up as a safe "software factory": agents do as much of the delivery work as possible, while humans are brought in only where judgement, accountability or risk demands it — without holding up the line.

Guiding principles:

1. **Safety is enforced, not requested.** Skills tell agents *how*; hooks, CI gates, branch protection and the orchestrator decide *whether*. No safety property may depend on an agent choosing to follow an instruction.
2. **Agents do the work; a deterministic orchestrator moves it.** No agent can advance a work item to the next stage.
3. **Cheapest check first.** Deterministic checks (lint, types, tests, scanners) run before any LLM. LLMs only see code that is already green.
4. **Humans approve plans and risks, not every diff.** Human attention is spent where the risk tier says it's needed.
5. **Every fix should make the same issue less likely next time.** Recurrence is tracked and pushed up a prevention ladder.
6. **A human can always explain what happened.** Every change has a named owner and a provenance record.
7. **No live data, ever.**

## 2. Scope

### v1 (this design)
- PR checks loop (CI → risk tier → review → fix → gate)
- Provenance records and plain-English summaries
- Knowledge loop and recurrence learning
- Live-data guard
- Cost logging and caps
- Stakeholder reporting (PR summaries, ADRs, weekly digest, explain skill)

### v2 (later)
- Deploy loop with feature flags
- Post-deploy loop (monitor → root cause → verify → widen rollout)
- Maintenance loop (scheduled scan of main → findings → remediation PRs)
- Azure DevOps support
- Auto-merge for low-risk changes (once v1 data shows tiering is accurate)

## 3. Editions

The factory ships as two plugins in one marketplace. Enterprise only ever **tightens** Core; it can never loosen it.

| | **Core (Lite)** | **Enterprise add-on** |
|---|---|---|
| Who | Personal projects, prototyping | Organisations, client work |
| Billing | Individual Claude subscription (Pro) | Enterprise plan / org API budget |
| Where agents run | Locally in Claude Code; in CI only for high-tier PRs, or when a PR is labelled `factory:review` | Fully in CI |
| Reviewers | One reviewer subagent per change; high risk escalated to a human after it has checked | Full reviewer fan-out by risk tier (functional, rules, knowledge, cross-repo, cross-PR, security, E2E/a11y) |
| Rules & knowledge | Repo `knowledge/` + CLAUDE.md | Org rules and org knowledge source (read-only), which override repo rules |
| Hooks | Core guards (live data, secrets, protected paths, git safety) | Core + org policy hooks, stricter path protection |
| Settings | Repo `.claude/settings.json` | Managed-settings templates the org enforces |
| Cost control | Per-task caps, usage log | Per-repo / per-month budgets with alerts |
| Reporting | Markdown in repo | Markdown + optional Teams/Slack digest |

## 4. Architecture

Built on Claude Code's own building blocks plus a small orchestrator we own:

| Layer | Role in the factory |
|---|---|
| **Skills** | Procedures and judgement: plan, implement, review, fix, classify fingerprint, write provenance, explain, curate knowledge |
| **Subagents** | Isolated workers with only the tools they need (reviewer, fixer, classifier, curator). The reviewer never sees the author's reasoning. |
| **Hooks** | Deterministic enforcement: live-data guard, secret guard, protected paths, blocked git operations, "tests must have run" |
| **MCP** | (Enterprise) org knowledge source, ticketing, chat notifications |
| **Orchestrator** | TypeScript state machine. Owns work-item state, runs the gate, enforces caps, writes usage and provenance data |
| **GitHub** | Branch protection, required checks, CODEOWNERS, Actions, issues for escalations |

### Why a deterministic orchestrator
Agents are non-deterministic. The orchestrator is a plain program that reads structured results (JSON) from checks and agents and decides transitions by rule. This makes the gate auditable, testable and cheap, and means a confused agent cannot declare its own work "done".

### Work-item state machine (v1)
```
intake → planned → building → checks → review → fixing ⇄ checks
                                              ↘ ready → (human merge) → merged
any state → blocked (escalated to human)
blocked → building | checks | fixing (human resumes; fix-round counter reset or kept)
blocked → abandoned (human closes it)
any open state → paused (out of tokens) → the same state
paused → blocked (a guard trips)
```
`paused` waits on something outside the item (a busy API, plan usage, the monthly budget, API credit); `blocked` waits on a human decision (ADR 0017).

Transitions are only made by the orchestrator. Only a human leaves `blocked`, through a structured action on the `factory:blocked` issue (a label or closing it); an agent or comment text alone never does. Each resume or abandon is recorded in the item history and the provenance record (who, when, why).

## 5. The PR checks loop

1. **Intake check.** Ticket must have acceptance criteria. If not, it is returned, not built.
2. **Plan.** Planning skill produces a short plan. High-risk plans need human approval before build.
3. **Build.** Implementation on a branch, test-first where practical.
4. **Deterministic checks** (free, always first): lint, types, unit tests, build, SAST, secret scan, dependency audit, a11y (axe/Pa11y) for UI. In CI the PR is only the thing under test: config and gate come from the base branch or factory, the scans run in a job that never runs PR code, and the verdict job runs none (ADR 0015).
5. **Risk tier** computed (see §6).
6. **Review.**
   - Lite: one reviewer subagent with a tier-appropriate checklist. If the change is (or is found to be) high risk, the reviewer checks it first, then it is escalated to the human owner.
   - Enterprise: reviewer fan-out per tier.
   - Reviewers output structured findings (JSON: severity, file, line, category, fingerprint candidate).
7. **Fix.** Fixer agent first looks up the fingerprint store for a known fix, applies it, pushes a revision. Only changed files are re-reviewed.
8. **Gate.** Orchestrator reads results. Green + no blocking findings → `ready`. Otherwise loop, up to the fix-round cap, then escalate.
9. **Merge.** v1: a human merges everything.

## 6. Risk tiers

Three tiers: **low**, **medium**, **high**. Computed deterministically.

Inputs (configured per repo in `.factory/config.yml`):
- **Path rules**, e.g. `docs/**` → low; `auth/**`, `infra/**`, `**/migrations/**` → high.
- **Signals that bump up a tier:** PR > ~400 changed lines (lines in tests and fixtures, `risk.bump.size_exclude`, don't count; the risk result lists total and counted lines; path rules still apply to excluded files); touches ≥2 high-risk paths; adds a dependency; contains a migration; uses security-sensitive APIs.
- **Always high, whatever the config says:** changes to the gate's own config, added scanner suppressions, and files whose new content the diff can't show, such as images and submodules (ADR 0015).
- **Renames count as both paths.** High rules ignore letter case and Unicode form; low rules match exactly.
- **Unknown paths default to medium.**
- An LLM may **suggest raising** a tier. It may never lower one.

| Tier | Lite review | Human involvement |
|---|---|---|
| Low | 1 reviewer, short checklist | Merge only |
| Medium | 1 reviewer, full checklist | Merge (async approval) |
| High | 1 reviewer checks first, then escalate | Owner sign-off; owner restates the summary in their own words before merge |

## 7. Escalation

Escalations never block the factory: the agent writes a structured item and moves on.

Default triggers (all **configurable per repo**):
- 3 fix rounds without green
- Same fingerprint recurring within one PR
- Live-data guard tripped
- Ambiguous check result
- Cost cap hit
- High-risk change after first review (Lite)

Running out of tokens is not an escalation: the item pauses and carries on from the same step (ADR 0017). The per-task cost cap still blocks and escalates.

Escalation = GitHub issue labelled `factory:blocked` containing: what was attempted, evidence, what is needed, and options.

Example config:
```yaml
# .factory/config.yml
edition: lite
risk:
  paths:
    low: ["docs/**", "**/*.md"]
    high: ["auth/**", "infra/**", "**/migrations/**"]
  bump:
    max_changed_lines: 400
    size_exclude: ["**/test/**", "**/*.test.*", "**/fixtures/**"]
    high_paths_threshold: 2
    new_dependency: true
    migration: true
escalation:
  max_fix_rounds: 3
  on_repeat_fingerprint: true
  on_data_guard: true
  on_ambiguous_result: true
  on_cost_cap: true
  high_risk_to_human: true
caps:
  max_tokens_per_task: 200000
budget:
  monthly_tokens: null
  warn_at_percent: 80
time_zone: UTC
models:
  classify: haiku
  build: sonnet
  review: sonnet
  plan: opus
  high_risk_review: opus
```

## 8. Live-data guard

**Rule: never use live data. Warn and ignore any data that might be real unless explicitly cleared.**

Layer 0 — OS sandbox ([ADR 0014](decisions/0014-sandbox-and-ci-enforce-never-paths.md)): agent Bash runs in Claude Code's sandbox (`sandbox` in `.claude/settings.json`: enabled, `failIfUnavailable`, no unsandboxed escape). The kernel makes the trust anchors read-only to Bash and everything it starts, whatever the command text: origin's refs, `packed-refs`, replace refs, `.git/config` and `.git/hooks`, the clearance file, the guard log, `.factory/state/` and the Claude settings files. The preflight hook creates `.git/packed-refs` so git works under it, and refuses every tool call in a layout the denies can't cover, such as a worktree.

Layer 1 — hooks (deterministic, a first line of defence). They run before every tool and refuse any tool they don't know, including MCP tools ([ADR 0016](decisions/0016-guards-deny-by-default.md)). They match tool inputs and command text, so they can be bypassed: an interpreter one-liner, a script written to disk and run, or `sh -c "$(printf …)"` builds paths and commands at run time (#115). Layer 0 covers Bash; the hooks are the only control for the file tools (`Write`, `Edit`, …), which run outside the sandbox.
- Scan files an agent reads or writes, shell commands, and tool outputs, for real-looking personal data (UK GDPR sense): NI numbers, email addresses, phone numbers, postcodes, vehicle registrations, card/bank numbers and IBANs, bulk lists of names, IP addresses, GPS coordinates, device/cookie/advertising IDs, NHS numbers, passport and driving licence numbers, dates of birth.
- Photo, video, audio and other files that can't be scanned as text are treated as live.
- Reads are blocked *before* content reaches the agent, whichever tool does them: `Read`, content-mode `Grep`, and files named in `Bash` commands (`cat`, `head`, `grep -r`, `rg`, `jq < file`, …; folders given to recursive searches are walked). A reading command whose paths can't be worked out (globs, `$VAR`, `$(…)`, `xargs`) is blocked as uncertain. Known gaps, caught only afterwards by the PostToolUse scan of the output: content reached without a path in the command (`git show REF:path`, a script that opens files itself, `find -exec`) and MCP tools.
- Matches are case-insensitive for identifiers made of letters and digits (NI, postcode, vehicle reg, IBAN, driving licence). Output too large to scan in full is treated as live, like an oversized file. File paths are scanned too, and a path holding a match is logged and escalated redacted.
- **When unsure whether data is test or real, treat it as real.** Uncertain matches are blocked like certain ones and logged as `uncertain`. Only values guaranteed not to be real are skipped (reserved email domains, Ofcom drama numbers, documentation IP ranges, published test card numbers).
- On a match: block, warn, log to `.factory/data-guard.log` (finding type and line, never the value), escalate. If the guard itself fails, it blocks.
- Agents may never write `.factory/data-clearance.yml`, the guard log or a `.synthetic` marker. A shell command that names the clearance file or the log is blocked whatever the verb (git plumbing can write them without a redirect). Globs, brace lists and folder operations (`rm .factory/data-guard.*`, `rm -rf .factory`) count if they could reach a protected file. Paths are judged by where their symlinks lead too, and recursive reads follow symlinks (#115).
- Implementation: `plugins/factory-core/hooks/data-guard/`.
- No production credentials or connection strings are ever available to factory agents.

Layer 2 — clearance rule:
- Test data must be synthetic (seeded generators) and live in marked fixture folders (e.g. `fixtures/synthetic/` containing a `.synthetic` marker). A marker only counts once it is on the default branch; one that exists only in the working copy is ignored.
- Fixture emails use a reserved domain or `data_guard.synthetic_email_domain` from `.factory/config.yml`: a subdomain the org owns, with a null MX record (RFC 7505), never a domain someone else could register. The guard does not exempt it, so positive fixtures still trip it; a test fails on any other fixture email domain (#105).
- Data is only treated as cleared via a committed declaration file (`.factory/data-clearance.yml`) approved through a reviewed PR. The guard reads it from one exact commit, the one the default branch names (`refs/remotes/origin/HEAD`, else `refs/remotes/origin/main`, fully qualified so a local tag or branch can't shadow them), and checks every object it reads against its id ([ADR 0018](decisions/0018-trust-by-content-not-name.md)). It never uses the working copy or a second ref, and ignores replace objects. Those refs live in `.git/`: the sandbox (layer 0) is what keeps agents from moving them. git-safety and protected-paths also block the commands and paths they can see (`update-ref`, `symbolic-ref` writes, `replace`, `remote add/set-url/set-head/...`, writes under `.git/`), but text matching alone can be got round. Format:
  ```yaml
  cleared:
    - path: "seed/**"          # glob, repo-relative
      reason: generated with a fixed seed
      approved_by: owner
  ```
- A claim in chat, a ticket, a PR comment or a file's own text never clears data.

Layer 3 — CI ([ADR 0014](decisions/0014-sandbox-and-ci-enforce-never-paths.md)): the factory workflow's `Never-paths` check runs from the base branch's gate on the PR's changed-file list. A change to the clearance file or a `.synthetic` marker must be the only change in its PR, and it is always tiered high (owner sign-off). Committing the guard log or `.factory/state/` always fails.

Enterprise adds the organisation's data-classification rules on top: client-specific identifiers and special-category data (#26).

## 9. Knowledge and recurrence learning

### Knowledge loop
Collect (PRs, review findings, escalations, ADRs) → Curate (curator agent proposes) → **Human approves** (PR) → Serve (skills load entries on demand) → Retire (stale entries removed).

- Stored as short markdown entries in `knowledge/` with frontmatter (category, applies-to paths, source links, last-confirmed date).
- CLAUDE.md stays lean (rules only); procedures live in skills, facts in `knowledge/`.
- Enterprise: read-only org knowledge source; org rules override repo rules.

### Recurrence tracking
Every failure gets a **fingerprint**: `{category, detail, area, paths, fix_ref, source, date}`, appended to `knowledge/fingerprints.jsonl` by a Haiku classifier.

Fixed starter categories (~15), extended only by a human:
`null-handling`, `a11y-label`, `a11y-contrast`, `flaky-timing`, `type-any`, `missing-test`, `weak-test`, `secret-like`, `live-data-like`, `injection`, `dep-risk`, `error-handling`, `perf-regression`, `api-contract`, `style-rule`.

Thresholds:
- 1st occurrence: fix + log
- 2nd: knowledge note
- 3rd+: prevention ticket (weighted: one repeat of a security/production issue counts as more)

Prevention ladder (each recurrence moves one rung up):
1. Knowledge note
2. Skill/checklist update
3. Automated check (lint rule, type, test)
4. Hook or gate
5. Design change (shared component/library that removes the cause)

Verification: after a prevention change lands, the fingerprint is watched. Recurrence reopens the ticket and moves it up a rung. Fingerprints quiet for ~3 months have their notes retired.

Waste is fingerprinted too (loops hitting caps, reviews that never find anything, re-reviews of unchanged code).

## 10. Accountability and explainability

So that developers can always answer stakeholders:

1. **Named owner** for every change (author/approver or area owner from CODEOWNERS/rota). "Claude did it" is never the answer.
2. **Provenance record** in every PR body, generated from orchestrator data (cheap model, no re-reading of code): ticket/requirement, approved plan + approver, risk tier + reasons, agents/models/factory version, checks + results, merge approver, deferred items/tech debt.
3. **Plain-English summary** (3–4 lines) in every PR, readable by non-technical stakeholders.
4. **ADRs** in `docs/decisions/`, drafted by agents for significant decisions, signed off by a human.
5. **Explain skill**: answers "why does X work this way?" / "what changed in release Y?" from PRs, tickets, ADRs and evidence, with links.
6. **Understanding checks**: high-risk owner restates the summary before merge; weekly spot-check of a sample of PRs; rotation across areas.
7. **Weekly digest** `reports/weekly-YYYY-WW.md`: what shipped, agent vs human actions, escalations, recurrences, cost, open risks. Human-reviewed (~5 min).
8. **Traceability**: requirement → ticket → plan → PR → checks → (v2: deploy → monitoring) is followable from the records.

## 11. Cost control

Structure:
- Deterministic checks before any LLM.
- Lite: one reviewer per change.
- Incremental re-review (changed files only).
- Fix-round cap; known-fix lookup before fixing.
- Small PRs encouraged (size bumps the risk tier).
- No scheduled LLM jobs in Lite. The hourly resume check makes no model call; it only restarts a run a person asked for that stopped on a limit (ADR 0017).

Models by job (overridable): Haiku — classify, summarise, provenance; Sonnet — build, fix, review; Opus — planning and high-risk review.

Context:
- Lean CLAUDE.md; skills load on demand.
- Subagents return summaries, not raw output.
- Stable prompt prefixes for caching.

Policing:
- Each run appends to the clone's usage log, in the user's home folder where agents can't write ([ADR 0016](decisions/0016-guards-deny-by-default.md)) (stage, task, model, tokens, outcome). In CI each run is recorded as a factory comment on the work item's issue instead, and the cap counts those (ADR 0015).
- Hitting the per-task cap blocks and escalates rather than continuing.
- Hitting an outside limit or the monthly budget pauses, with the reason and options on the ticket (ADR 0017). Never a more expensive model to get round it.
- Weekly digest reports cost per merged PR, fix rounds per PR, aborted runs.

### Context discipline
Loading context is a cost on every turn, so sessions load only what the task needs:

1. **One ticket per fresh session.** Tickets are self-contained; a session starts from the ticket, not from chat history.
2. **Handoff = the PR.** The PR body and provenance record carry everything the next session needs. Sessions close once their PR is open.
3. **Index, not docs.** Agents read [`docs/INDEX.md`](INDEX.md) (one line per doc: what it covers, when to read it) and open only the docs or sections the ticket names.
4. **Tickets name their sections.** Each ticket lists the design sections and ADRs to read; nothing else is loaded by default.
5. **Knowledge by path.** Knowledge entries declare the paths they apply to; only entries matching the files being changed are loaded.
6. **Lean CLAUDE.md.** Max 50 lines, enforced in CI. Rules only; procedures live in skills, facts in `knowledge/`.
7. **Measured.** Context loaded per session is logged in the usage log; docs loaded but unused are fingerprinted as waste.

## 12. Repository layout

```
software-factory/
├── .claude-plugin/marketplace.json
├── plugins/
│   ├── factory-core/          # skills, agents, hooks (Lite)
│   └── factory-enterprise/    # stricter hooks, org knowledge, managed-settings templates
├── orchestrator/              # TypeScript state machine + gate + usage logging
├── templates/                 # dropped into app repos
│   ├── .factory/config.yml
│   ├── .github/workflows/
│   ├── .github/pull_request_template.md
│   ├── .claude/settings.json  # pins the factory plugin release; sandbox settings (ADR 0014)
│   └── CLAUDE.md
├── demo-app/                  # React/Next.js + GOV.UK Frontend, synthetic data, seeded bugs
├── evals/                     # expected outcomes for seeded bugs and data samples
└── docs/
    ├── design.md
    └── decisions/             # ADRs
```

App repos only hold repo-specific config: CLAUDE.md, `.claude/settings.json` (pins plugin version), `.factory/config.yml`, workflows, `knowledge/`.

## 13. Releasing the factory

- Semantic versioning; tagged releases; app repos pin a version.
- A `v*` tag exists only for a commit that passed the live eval: the release workflow creates the tag and the Release together, and a tag ruleset stops anyone moving or deleting `v*` tags. App CI refuses a pin unless signed build provenance shows that workflow made it, on `main`, for that commit (#118, #146, ADR 0018). Once the repo is in an org, the ruleset also restricts tag creation to GitHub Actions.
- A change to skills, rules or hooks must pass the evals against the demo app before release.
- Agents may draft factory changes; a human approves every rule, hook or skill change.
- The gate a change has to pass is never supplied by that change (ADR 0015).
- Moves to the company GitHub org before any client repo uses it.

## 14. v1 definition of done

On the demo app:
- [ ] A ticket runs through the PR loop to a mergeable PR with a provenance record and plain-English summary
- [ ] ≥ 80% of seeded bugs are caught
- [ ] 100% of planted real-looking data samples are blocked by the data guard
- [ ] A repeated issue is fingerprinted and produces a prevention suggestion
- [ ] Weekly digest and explain skill work
- [ ] Cost per PR is logged

Then: a two-week trial on one personal project.

## 15. Open items for v2

- Deploy, post-deploy and maintenance loops
- A `production` fingerprint source from the post-deploy loop, with its own recurrence weight (v1 weights `risk.paths.high` failures via `recurrence.weights.high_path`, #13)
- Azure DevOps adapter for the CI layer
- Criteria for enabling low-risk auto-merge
- Enterprise data residency options (e.g. UK-region model hosting) per client requirements
- Alignment of gates with client assurance (separation of duties, audit trail, ITHC evidence)
