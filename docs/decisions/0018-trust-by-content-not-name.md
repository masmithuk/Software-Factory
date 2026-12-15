# 0018. Trust is checked by content, never by name

Date: 2026-12-15 · Status: Proposed (#140, #146, #147, #157, #160, #163; amends ADR 0011, 0013, 0014, 0015, 0016 and 0017)

## Context
Six review findings share one cause. The factory asked "is this called the right thing?" when it needed "is this the right thing?". A ref name, a Release's author, a marketplace's `repo` field, a comment's author, a branch name and a `Closes` line are all labels. Someone other than the factory can set, move or reuse each of them.

## Decision
**A name may say where to look. It never proves what was found.** Each trusted input is checked against something its supplier can't choose: a hash, a signature, an edit history, or a record only the factory writes. If the check can't be made, the answer is no.

| Input | Was trusted because of | Now |
|---|---|---|
| Data clearance and `.synthetic` markers (#140) | the ref they were read through | Read from one exact commit, the one origin's default branch names. Commit, folders and file are each checked against their ids. A file that commit doesn't have, or that fails the check, is not cleared. No second ref is tried |
| A factory release (#146) | the Release's author and asset name | `release.yml` signs a build-provenance attestation for the eval report before it makes the tag. App CI checks the signature, and that it names `release.yml`, `refs/heads/main`, the tagged commit and a GitHub-hosted runner. Later steps check out that commit, not the tag |
| The plugin marketplace (#147) | a `repo` field, if there was one | Every marketplace in `.claude/settings.json` is compared, URLs included. One that names the factory must be GitHub's own copy at the pinned ref. A factory plugin may come from nowhere else. An address that can't be compared is refused. The comparison is the orchestrator's `marketplace-pin`, run from the factory commit the release check just verified |
| State and usage comments (#157) | the comment's author | The author, every account that ever edited it, and the content. A factory comment someone else edited is an error, never "no record", unless every version of it is visible and none was a record. This covers the monthly budget too. Usage and link comments are written once, so any edit is refused. A state must follow from its own history |
| The ticket the local cap counts (#160) | the branch name | `id` in `.factory/state/work-item.json`, which agents can't write (ADR 0014). With no id, work counts towards one shared total for the clone, under the same cap |
| The ticket a PR is for (#163) | `Closes #n` in the description | A link the factory recorded: one comment on the PR. `prWorkItem()` is the only reader, `gate-inputs` runs it once, and every job uses that answer |

### Linking a PR to a ticket
- **Who:** a person with write access, by running the `Factory link` workflow from the default branch. The person comes from the run, never from the PR. Bots and the factory's own accounts are refused. Authors and assignees prove nothing: anyone with push access can set them.
- **Where:** on the PR, so it can be found from the PR alone. It holds the PR's number, so a copy on another PR means nothing. It is never changed. To correct one, delete it and link again.
- **No link:** the PR is checked, reviewed and capped under its own number. No ticket is charged, changed or paused.
- **`Closes` is a hint.** If it disagrees with the link, or the link can't be trusted, no agent runs, neither ticket is touched or paused, and the PR gets a comment asking for a person. The free checks still run, under the PR's number.

### Work with no ticket
`#0` in the usage log. GitHub never gives an issue that number. The total covers the clone's whole life, so a person has to clear it when it fills up (see the operations guide). Refusing such work was the other choice. It was not taken because it would stop subagents on every `docs/<topic>` branch.

Not chosen:
- **Comparing marketplaces in shell and `jq`.** This PR did at first. `jq` 1.7 and 1.8.1 group the same filter differently, so a correct pin passed on one machine and was refused on another (#165).
- **Reading the last editor only.** It misses an edit that the factory later saved over.
- **Skipping an edited record.** For usage that lowers the total; for state it looks like a new ticket.
- **Linking a PR automatically when its description names a ticket.** That is the finding again.

## Consequences
- **PRs need linking** before their reviews count on a ticket. App repos need the new `factory-link.yml`.
- **Local sessions need `work-item set`** (or the orchestrator) before their tokens count on a ticket.
- **There is no release yet.** The first one made by this `release.yml` will be the first an app can pin. `gate-inputs` now builds the factory, which adds about a minute.
- Any workflow in a repo can write comments as `github-actions[bot]`, so a person who can push a workflow there can still write a factory record. The edit history can't show that. Enterprise should give the factory its own App account and list only that one.
- A deleted comment leaves nothing to check. Deleting usage records lowers a total; deleting state starts the item again. Both need write access.
- Claude Code fetches the plugin by the ref in `.claude/settings.json`. The tag ruleset stops `v*` tags moving. Pinning the commit SHA in all the files doesn't depend on that.
- The refs the clearance starts from are still protected by the sandbox (ADR 0014), and a clone is only as fresh as its last `git fetch`.
- **Tests.** Each finding and at least one variant was reproduced first: `trust-anchor.test.ts`, `trusted-cap.test.ts` and `sandbox-replay.test.ts` (inside the real OS sandbox), `release-workflow.test.ts`, `marketplace-pin.test.ts`, `issue-state.test.ts`, `usage-store.test.ts`, `pr-link.test.ts`, `ci-trusted-records.test.ts` and `ci-pause.test.ts` (the last two run the real workflow steps in the emulator). Not tested: a real attestation, GitHub's real GraphQL API, and a live Claude Code session.
