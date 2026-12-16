# Docs index

Read this, then open only what your ticket names.

| Doc | Covers | Read when |
|---|---|---|
| [guide/getting-started.md](guide/getting-started.md) | Setting the factory up in a repo, step by step | Installing it, or changing the templates, workflows or plugin install |
| [guide/using-the-factory.md](guide/using-the-factory.md) | Everyday flow: ticket, build, PR, review, merge, blocked issues, digest | Changing what a user does or sees |
| [guide/configuration.md](guide/configuration.md) | Every `.factory/config.yml` setting, its default and what reads it | Adding or changing a setting (a test checks this page) |
| [guide/operations.md](guide/operations.md) | Costs and caps, pausing when tokens run out, usage log, guard trips, common errors, releasing | Changing caps, error messages or the release workflow |
| [guide/safety.md](guide/safety.md) | The non-negotiable rules on one page, and why | Changing a guard or a safety rule |
| [design.md §1–2](design.md#1-purpose) | Principles, v1/v2 scope | Unsure whether something is in scope |
| [design.md §3](design.md#3-editions) | Lite vs Enterprise | Work differs by edition |
| [design.md §4](design.md#4-architecture) | Layers, orchestrator, state machine | Orchestrator or agent wiring |
| [design.md §5](design.md#5-the-pr-checks-loop) | PR checks loop steps | Checks, review, fix, gate |
| [design.md §6](design.md#6-risk-tiers) | Risk tiers | Tiering or review depth |
| [design.md §7](design.md#7-escalation) | Escalation triggers, config example | Escalation or config |
| [design.md §8](design.md#8-live-data-guard) | Live-data guard | Hooks, fixtures, test data |
| [design.md §9](design.md#9-knowledge-and-recurrence-learning) | Knowledge loop, fingerprints, prevention ladder | Knowledge or recurrence |
| [design.md §10](design.md#10-accountability-and-explainability) | Provenance, digest, explain | PR bodies, reports |
| [design.md §11](design.md#11-cost-control) | Cost and context discipline | Anything that spends tokens |
| [design.md §12–13](design.md#12-repository-layout) | Repo layout, releasing | Adding folders, versioning |
| [design.md §14](design.md#14-v1-definition-of-done) | v1 done criteria | Evals, acceptance |
| [decisions/](decisions/) | ADRs 0001–0018, one decision each | Ticket names a specific ADR |
| [ADR 0011](decisions/0011-interim-tier-and-protected-paths.md) | Protected paths (incl. `risk.paths.high`) and where hooks read the work-item tier | Hooks, tiering (#7), config (#2) |
| [ADR 0012](decisions/0012-hooks-ship-compiled-js.md) | Hooks ship as committed compiled JS; safety hooks fail closed (exit 2), recording hooks such as usage fail open (exit 0) | Adding or changing any hook code |
| [ADR 0013](decisions/0013-work-item-state-on-the-ticket.md) | Work-item state as one factory-owned comment on the item's issue; `StateStore` (file / issue-comment), trusted authors, public-state allow-list | Loading or saving work-item state, CI resume (#58), review recording (#20) |
| [ADR 0014](decisions/0014-sandbox-and-ci-enforce-never-paths.md) | OS sandbox (`.claude/settings.json`) and the CI `Never-paths` check protect the clearance, the guard log, the tier and origin's refs; hooks are a first line only | Hooks, sandbox settings, data clearance, anything that adds a trust anchor |
| [ADR 0015](decisions/0015-ci-trust-boundary.md) | CI trust boundary: gate inputs only from the base branch or factory; PR code runs in its own job; PR and factory in separate folders, no caches in trusted jobs; checks run on every event; high-tier PRs reviewed without a label; verdict merges trusted scans (hash-checked) and untrusted checks; built-in high risk for gate config; CI usage and state only from factory comments on the issue | Factory workflow, checks stage, scanner config, risk (#112–#117), CI cost cap and state (#132, #133), when the agent review runs (#148), why a review failed and rejected replies (#164) |
| [ADR 0016](decisions/0016-guards-deny-by-default.md) | Guards are deny-by-default: hooks match every tool, unlisted tools (incl. MCP) are refused, unreadable inputs block, the usage log and the cap live outside the sandbox's reach | Hooks, `hooks.json`, allowing a tool, the usage log, the cost cap |
| [ADR 0017](decisions/0017-pause-on-limits.md) | `paused` state: out of tokens waits and resumes, it doesn't fail or block; who and what may resume; how limits are recognised | Anything that calls a model, budgets, `factory-resume.yml` (#138) |
| [ADR 0018](decisions/0018-trust-by-content-not-name.md) | Trust is checked by content, never by name: clearance from one verified commit, signed release provenance, marketplace sources, edited factory comments, the cost cap's ticket, the PR-to-ticket link | Anything that decides whether to trust a ref, release, comment, branch or PR (#140, #146, #147, #157, #160, #163) |
