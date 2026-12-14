---
name: review
description: Run the Lite reviewer on the current branch's change (design §5 step 6). Use after deterministic checks pass and the risk tier is known. Produces reviewer-findings JSON for the orchestrator.
---

# Review (Lite)

One reviewer subagent per change (ADR 0006). The reviewer must never see the author's reasoning, so you pass it a fixed brief and nothing else.

## Steps

1. **Get the tier.** Read `risk_tier` from `.factory/state/work-item.json` (written by the orchestrator). If it is missing, use `medium` (design §6). Never pick a lower tier yourself.
2. **Get the diff.** Run `git diff --no-color <base>...HEAD`, where `<base>` is the PR's base branch. Use plain `git diff`, not `git log -p` or `format-patch`: they include commit messages, which are author reasoning.
   After a fix round, if the work item has `rereview_files`, pass the diff through `rereviewDiff(diff, rereview_files)` (`orchestrator/src/fix.ts`). The orchestrator builds that list from git (what the fix commits really changed) plus the files of still-open blocking findings, never from the fixer's own list (#11, #78, #79).
3. **Compute the risk for the whole change.** Run `computeRisk()` (`orchestrator/src/risk.ts`) on every file in the full `git diff --name-only <base>...HEAD`, at this revision. This is the tier floor and the list of files the review must stay inside (#70). Do it again after every fix round: the fixer may have touched new paths.
4. **Pick the checklist** from this skill's `checklists/` folder:
   | Tier | File |
   |---|---|
   | low | `low.md` |
   | medium | `medium.md` |
   | high | `high.md` (includes `medium.md`; pass both) |
5. **Brief the `reviewer` subagent.** The prompt contains only these sections, in order: `work_item`, `risk_tier`, the checklist text, the untrusted-input rule, the changed-file list, and the diff. Do not add your plan, a summary of the change, the ticket text, or what you think it does. `buildReviewBrief` and `renderReviewPrompt` in `orchestrator/src/review.ts` produce this exact prompt.
6. **Hand over the result.** Pass the reviewer's reply unchanged to the orchestrator as a `review_done` event, with the risk result from step 3 as `risk`. Don't edit or filter findings. `parseReviewerOutput` rejects anything that doesn't match the contract, names a file outside the diff, or leaves a brief file out of `files_reviewed`. The gate runs the same checks itself, so a rejected reply stops the item; it never passes (#68).

## What happens next (not your job)
The orchestrator's gate decides (ADR 0002):
- It refuses `review_done` without the computed risk. It takes the higher of the computed tier and any tier the reviewer reports or suggests, so a reviewer can't lower it (ADR 0005, #70). With a repo, it records that tier for hooks through `transitionAndRecord`.
- A review that doesn't cover the change (or the re-review files) or reports on files outside it is blocked as ambiguous.
- Lite, high tier: after this one review, the item is blocked for the human owner. `escalation.high_risk_to_human` in `.factory/config.yml` controls whether an issue is raised.
- Blocking findings start a fix round; otherwise the item is `ready`.

Don't change work-item state or apply fixes from this skill.
