# 0013. Work-item state lives on the work item's own issue

Date: 2026-12-14 · Status: Accepted (trust rule tightened by #157, ADR 0018)

## Context
The orchestrator owns work-item state (ADR 0002), but in CI each run starts clean: nothing stored the
state, so a valid resume of a blocked item was (safely) rejected with "no stored state" (#58, #98).
Options were committing state files (needs `contents: write` and state commits on branches), workflow
artifacts (expire), or an external store (extra infrastructure).

## Decision
State lives **on the work item's own GitHub issue**, as one factory-owned comment holding the state
JSON between `<!-- factory-state v1 -->` and `<!-- /factory-state -->`.

- The orchestrator loads and saves through one `StateStore` interface. Two stores ship: **file**
  (`.factory/state/<n>.json`, gitignored, for local Lite runs) and **issue-comment** (for CI).
  Enterprise can add an external store behind the same interface.
- **Trust:** only a state comment written by the factory's own identity is read: `github-actions[bot]`
  (the workflow token) plus the accounts in `FACTORY_LOGINS`. Look-alike comments by anyone else are
  ignored. A factory comment that anyone else has ever edited is an error, not a missing one (ADR 0018). Two factory state comments, or one that doesn't validate, is an error: the resume is
  rejected with an explanatory comment and nothing changes.
- **Save** updates that one comment in place. History and resolutions are append-only: a save that
  would rewrite or drop earlier entries is refused.
- **Public state only.** Repos may be public, so the comment keeps ids, states, counters, fingerprint
  keys, repo file paths of the change, commit SHAs, timestamps, logins and orchestrator-written
  reasons. Never code, finding messages or suggestions, block details, history notes or data values.
  A strict allow-list (`publicStateErrors`) is checked on every save and load; free text it doesn't
  keep reads back as "(withheld: not kept in public state)".
- Local runs push state to the issue when an item escalates (`escalate(…, { pushState })`), so a
  CI resume can pick it up. The local token must belong to a factory account listed in `FACTORY_LOGINS`.
- The #58 resolve workflow and the #20 review workflow use the issue-comment store. The review
  workflow accepts no other (ADR 0015).

## Consequences
Needs only `issues: write`: no state commits, no `contents: write`, no external store. State survives
as long as the issue, and every edit is visible in the comment's edit history, so it is auditable.
The issue is not a full record: finding text and block details stay in the PR review comment, the
escalation issue and local logs. Fork PRs get a read-only token, so they cannot write state.
A person with write access can edit or delete the factory's comment. The store reads the edit history
(through GraphQL, as REST doesn't have it), so an edit stops the item safely. A deletion can't be seen.
