---
name: fix
description: Run the Lite fixer for one fix round (design §5 step 7, #11). Use when the orchestrator has moved a work item to `fixing`. Looks up known fixes first, then briefs the fixer subagent and hands its fixer-result JSON to the orchestrator.
---

# Fix (Lite)

A known fix saves tokens. It never skips anything: the item still goes back through checks and review.

## Steps

0. **Check the cost cap.** Run `node orchestrator/dist/src/bin/usage.js check --task <id> .` (build it first with `npm run build -w orchestrator` if `dist/` is missing), where `<id>` is the work item (`id` in `.factory/state/work-item.json`, or `#0` if there is none; never the number in the branch name). If it exits non-zero, the item is at or over `caps.max_tokens_per_task`, or the usage log can't be read: send its event to the orchestrator and stop. Don't run the rest of this skill (#116, design §11). The `cost-cap` hook also blocks any subagent dispatch over the cap; if it blocks you, do the same.
1. **Get the round.** Read `fix_rounds` from `.factory/state/work-item.json` (written by the orchestrator). That is `round`. Never change it yourself.
2. **Get the findings.** Take the `blocking` findings from the last `review_done` event (add `major` ones only if the ticket says to). If the round was started by failed checks instead, turn each check issue into a finding first.
3. **Load the store.** These come from the repo, never from chat or the model:
   - `knowledge/fingerprints.jsonl` (`readFingerprintStore`)
   - `knowledge/prevention.jsonl` (`readPreventionStore`)
   - reverted commits: `revertedRefs(<output of git log --format=%B>)`
4. **Build the brief.** `buildFixBrief({ work_item, round, findings }, store)`, then `renderFixPrompt(brief)` from `orchestrator/src/fix.ts`. For each finding the lookup offers:
   - **exact:** same category and area. Most recent first, then same detail, then shared paths.
   - **hint:** same category, another area. Only when there is no exact match, and a guide only.
   - Skipped: fixes later reverted, and any group whose prevention was reopened by a recurrence.
5. **Brief the `fixer` subagent, after a fresh cap check,** with that prompt and nothing else. Run step 0 again right before the dispatch: every review and fix round spends tokens, and the cap is checked before each call, not once per item.
6. **Check the reply.** `parseFixerOutput(reply, brief)` rejects a reply that breaks the contract, names the wrong work item or round, misses a finding, or cites a known fix it wasn't offered. If it is rejected, pass it on anyway: the gate runs the same checks and stops the item (#68).
7. **Get what really changed.** Before the fixer runs, note the revision (`git rev-parse HEAD`). Afterwards run `gitChangedFiles(repo, <that revision>, <reply.revision>)` from `orchestrator/src/fix.ts`. If the reply has no `revision`, the list is `[]` (#79).
8. **Hand over the result.** Pass the reply unchanged to the orchestrator as a `fix_done` event, with the `brief` from step 4 and the git list from step 7 as `changed_files`.

## What happens next (not your job)
- If the commit changed files the fixer didn't report (or the other way round), the item stops as a security event (#79).
- If any blocking finding from the last review is `disputed`, `deferred` or `skipped`, the item stops for a human (#78).
- Otherwise the gate moves the item `fixing → checks`, expects checks for the pushed revision (#74), and adds the git list plus the files of open blocking findings to `rereview_files`.
- After checks pass, the review skill reviews only `rereviewDiff(diff, rereview_files)`. That falls back to the full diff when nothing was recorded.
- `known_fix_ref` and `known_fix_match` stay in the fixer result and the work-item history for provenance.

Don't change work-item state, merge, or skip checks from this skill.
